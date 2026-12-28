import semver from 'semver';
import { appendFile } from 'node:fs/promises';

// The entry step has authenticated GitHub access and immutable PR coordinates.
// Hand off only server-resolved fields, not the PR body or dispatch inputs.
export async function checkedIdentity(github, repository, base, head, env) {
  const number = Number(env.PR_NUMBER);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid PR number');
  const { data: pr } = await github.rest.pulls.get({ ...repository, pull_number: number });
  if (pr.number !== number || pr.state !== 'open' || pr.head.sha !== head || pr.base.sha !== base || pr.base.ref !== 'main')
    throw new Error('PR changed during author verification');
  if (env.GITHUB_EVENT_NAME !== 'pull_request_target' && !(env.GITHUB_EVENT_NAME === 'workflow_dispatch' &&
      env.GITHUB_ACTOR === 'github-actions[bot]' && env.GITHUB_TRIGGERING_ACTOR === env.GITHUB_ACTOR)) return {};
  const { id, type, login } = pr.user;
  const owner = pr.head.repo?.owner;
  return { pull_request: { user: { id, type, login }, head: { repo: { owner: { id: owner?.id, login: owner?.login } } } } };
}


/** Read the one allowed submission from immutable Git objects, without checking out PR code. */
const ENTRY_PATH = /^plugins\/(?:@[a-z0-9][a-z0-9._~-]*__)?[a-z0-9][a-z0-9._~-]*\.json$/;
const SHA = /^[0-9a-f]{40}$/;
const MAX_ENTRY_BYTES = 16384;
const regular = (entry) => entry?.type === 'blob' && ['100644', '100755'].includes(entry.mode);

export async function submission(github, { repository, headRepository, base, head }) {
  if (!SHA.test(base) || !SHA.test(head)) throw new Error('Expected immutable base/head SHAs');
  // pulls.listFiles follows the live PR ref. Its blobs could come from another revision even
  // after checking the PR head, so compare only the captured commit IDs instead.
  const { data: comparison } = await github.rest.repos.compareCommitsWithBasehead({
    ...repository,
    basehead: `${base}...${head}`,
    per_page: 1,
    page: 1,
  });
  // GitHub returns changed files on the first page (at most 300). More than one is ineligible.
  const files = comparison.files;
  if (
    !Array.isArray(files) || files.length !== 1 ||
    !ENTRY_PATH.test(files[0].filename) || !['added', 'modified'].includes(files[0].status)
  ) throw new Error('Automatic submission accepts exactly one added/modified plugins/*.json; maintenance changes require maintainer review.');
  const file = files[0];
  const { data: commit } = await github.rest.git.getCommit({ ...headRepository, commit_sha: head });
  if (commit.sha !== head) throw new Error('Unexpected head commit');
  const { data: root } = await github.rest.git.getTree({ ...headRepository, tree_sha: commit.tree.sha });
  if (root.truncated) throw new Error('Incomplete head tree');
  const directory = root.tree.find((entry) => entry.path === 'plugins');
  if (directory?.type !== 'tree' || directory.mode !== '040000') throw new Error('Expected plugins directory');
  const { data: entries } = await github.rest.git.getTree({ ...headRepository, tree_sha: directory.sha });
  if (entries.truncated) throw new Error('Incomplete plugins tree');
  const entry = entries.tree.find((candidate) => candidate.path === file.filename.slice('plugins/'.length));
  // A symlink also has a blob containing text. Checking only that its content parses as JSON
  // would audit a regular file while the eventual checkout/publisher follows a symlink.
  if (!regular(entry) || entry.sha !== file.sha) throw new Error('Expected matching regular JSON file at head');
  const { data: blob } = await github.rest.git.getBlob({ ...headRepository, file_sha: entry.sha });
  if (blob.sha !== entry.sha || blob.size > MAX_ENTRY_BYTES || blob.encoding !== 'base64')
    throw new Error('Invalid entry blob');
  const bytes = Buffer.from(blob.content, 'base64');
  if (bytes.length !== blob.size || bytes.length > MAX_ENTRY_BYTES) throw new Error('Invalid entry size');
  const decode = (b) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(b));
  const proposed = decode(bytes);
  // Compare against the pinned base, not the merge base or the submitter's fork.
  // An old 'added' diff can target a file that is already in main.
  let previous;
  try {
    const { data } = await github.rest.repos.getContent({ ...repository, path: file.filename, ref: base });
    if (data.type !== 'file' || data.encoding !== 'base64' || data.size > MAX_ENTRY_BYTES)
      throw new Error('Invalid base entry');
    previous = decode(Buffer.from(data.content, 'base64'));
  } catch (error) {
    if (error.status !== 404 || file.status !== 'added') throw error;
  }
  if (previous !== undefined) {
    if (!previous?.name || proposed?.name !== previous.name) throw new Error('Cannot replace an existing package');
    if (semver.lt(proposed.version, previous.version)) throw new Error('Downgrade requires maintainer intervention');
  }
  if (process.env.GITHUB_ENV && process.env.CHECKED_HEAD === head && process.env.CHECKED_BASE === base) {
    const identity = await checkedIdentity(github, repository, base, head, process.env);
    const encoded = Buffer.from(JSON.stringify(identity)).toString('base64');
    await appendFile(process.env.GITHUB_ENV, `MARKET_REVIEW_IDENTITY=${encoded}\n`);
  }
  return { path: file.filename, bytes };
}
