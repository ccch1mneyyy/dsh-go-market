import { createHash } from 'node:crypto';
import semver from 'semver';

const UPDATE_TITLE = /^Update ((?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*) to (\S+)$/;
const ENTRY_PATH = /^plugins\/(?:@[a-z0-9][a-z0-9._~-]*__)?[a-z0-9][a-z0-9._~-]*\.json$/;

export function upgradeBranch({ name, version }) {
  return 'upgrade/' + createHash('sha256').update(name + '@' + version).digest('hex').slice(0, 24);
}

export function isOpenUpgrade(pr, repo) {
  const fullName = repo.owner + '/' + repo.repo;
  return pr?.state === 'open' && pr.draft === false && pr.user?.login === 'github-actions[bot]' &&
    Number.isSafeInteger(pr.number) && pr.number > 0 &&
    pr.base?.ref === 'main' && pr.base.repo?.full_name === fullName &&
    pr.head?.repo?.full_name === fullName && /^upgrade\/[0-9a-f]{24}$/.test(pr.head.ref);
}

// Main may advance while a batch is running. Reuse a scan only for unchanged
// entries when all intervening changes are confined to the plugin catalog.
export async function startBatch(github, repo, scan) {
  const main = async () => (await github.rest.repos.getBranch({ ...repo, branch: 'main' })).data.commit.sha;
  const rerun = 'Main changed; rerun against new base';
  if (await main() !== scan) throw new Error(rerun);
  const changes = new Map([[scan, new Set()]]);
  return async path => {
    const head = await main();
    if (!changes.has(head)) {
      if (!/^[0-9a-f]{40}$/.test(head)) throw new Error(rerun);
      const { data } = await github.rest.repos.compareCommitsWithBasehead({
        ...repo, basehead: scan + '...' + head, per_page: 1, page: 1,
      });
      // Compare returns at most 300 changed files on its first page.
      const files = data.files;
      if (data.status !== 'ahead' || data.behind_by !== 0 || data.merge_base_commit?.sha !== scan ||
          !Array.isArray(files) || !files.length || files.length >= 300 ||
          !files.every(f => ENTRY_PATH.test(f.filename) && !f.previous_filename &&
            ['added', 'modified', 'removed'].includes(f.status)) ||
          await main() !== head) throw new Error(rerun);
      changes.set(head, new Set(files.map(f => f.filename)));
    }
    return changes.get(head).has(path) ? null : head;
  };
}

// Titles are hints for reviewers only. Never use them to decide what to open or recheck.
export async function upgradeSummary(github, repo, base, fs) {
  const pulls = await github.paginate(github.rest.pulls.list, { ...repo, state: 'open', base: 'main', per_page: 100 });
  const open = new Map(pulls.filter(pr => isOpenUpgrade(pr, repo)).map(pr => [pr.head.ref, pr]));
  const byName = new Map();
  for (const [branch, pr] of open) {
    const match = typeof pr.title === 'string' && UPDATE_TITLE.exec(pr.title);
    if (!match) continue;
    const [, name, version] = match;
    if (semver.valid(version) !== version || branch !== upgradeBranch({ name, version })) continue;
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push({ number: pr.number, version });
  }
  const stale = [], overlapping = [];
  for (const file of (await fs.readdir('plugins')).sort()) {
    if (!file.endsWith('.json')) continue;
    // Use only the scanned checkout. A malformed manifest must not stop unrelated upgrades.
    let entry;
    try {
      entry = JSON.parse(await fs.readFile('plugins/' + file, 'utf8'));
    } catch {
      continue;
    }
    const proposals = byName.get(entry?.name);
    if (!proposals || typeof entry.version !== 'string' || semver.valid(entry.version) !== entry.version) continue;
    const newer = [];
    const label = `\`${entry.name}\` (main ${entry.version})`;
    for (const { number, version } of proposals) {
      const link = `[#${number}](https://github.com/${repo.owner}/${repo.repo}/pull/${number}) ${version}`;
      if (semver.gt(version, entry.version)) newer.push(link);
      else stale.push(`- ${label} — ${link} (${version === entry.version ? 'same' : 'older'})`);
    }
    if (newer.length > 1) overlapping.push(`- ${label} — ${newer.join(', ')}`);
  }
  return [
    `## Existing watcher PRs before new proposals (main \`${base.slice(0, 7)}\`)`,
    'Targets inferred from watcher titles and branch names. Verify each diff before taking action.',
    `### At or below main (${stale.length})`, stale.join('\n'),
    `### Packages with multiple proposals above main (${overlapping.length})`, overlapping.join('\n'),
  ].join('\n\n');
}
