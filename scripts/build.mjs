import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkDirectory } from './check.mjs';
import { submissionContext } from './auto-review.mjs';
import { execFileSync } from 'node:child_process';
import { digest, makeIndex, filename } from './core.mjs';
import semver from 'semver';
import { ohosSummary } from './ohos-scan.mjs';
// Only the trusted base checkout may lose an unrelated, unpublished pin.
// ci-entry writes the sole PR blob into that checkout without staging it.
export function catalogRows(rows, workflow, changed = []) {
  const submission = workflow === 'Check market submission';
  if (!submission && workflow !== 'Publish market') return rows;
  const missing = rows.filter(({ report }) => report.status === 'denied' && report.denials.length === 1 &&
    ['version-not-found', 'tarball-not-found'].includes(report.denials[0]));
  if (!missing.length) return rows;
  if (submission && (changed.length !== 1 || !rows.some(({ entry }) => 'plugins/' + filename(entry.name) === changed[0])))
    throw new Error('cannot-identify-submission');
  if (missing.length === rows.length || missing.length > Math.max(2, Math.floor(rows.length / 20)))
    throw new Error('too-many-missing-pins');
  for (const { entry } of missing) {
    if (submission && changed[0] === 'plugins/' + filename(entry.name)) throw new Error(`unapproved:${entry.name}`);
  }
  return rows.filter((row) => !missing.includes(row));
}
export function build(rows, policy, now = new Date().toISOString()) {
  if (!Array.isArray(policy.officialPackages) || !policy.blockedVersions || typeof policy.blockedVersions !== 'object')
    throw new Error('invalid-maintainer-policy');
  const plugins = {};
  for (const { entry, report } of rows) {
    if (
      report.status !== 'passed' ||
      report.denials.length ||
      report.entryHash !== digest(entry) ||
      report.version !== entry.version ||
      report.name !== entry.name
    )
      throw new Error(`unapproved:${entry.name}`);
    const blockedVersions = policy.blockedVersions[entry.name] ?? [];
    if (!Array.isArray(blockedVersions) || blockedVersions.some((v) => semver.valid(v) !== v))
      throw new Error('invalid-blocked-versions');
    if (blockedVersions.includes(entry.version)) throw new Error(`blocked-version:${entry.name}@${entry.version}`);
    if (Object.hasOwn(plugins, entry.name)) throw new Error('duplicate-package');
    plugins[entry.name] = {
      version: entry.version,
      tier: policy.officialPackages.includes(entry.name) ? 'official' : 'community',
      title: entry.title,
      summary: entry.summary,
      screenshots: entry.screenshots ?? [],
      dshGo: report.dshGo,
      risk: report.risk,
      integrity: report.integrity,
      checkedAt: report.checkedAt,
      blockedVersions,
      platforms: { ohos: ohosSummary(report.platforms.ohos) },
    };
  }
  return { index: makeIndex(rows), sidecar: { schema: 1, generatedAt: now, plugins } };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    // Always re-download and re-check. Never consume author-supplied audit reports.
    const workflow = process.env.GITHUB_ACTIONS === 'true' && !process.argv[2] ? process.env.GITHUB_WORKFLOW : '';
    const changed = workflow === 'Check market submission'
      ? execFileSync('git', ['ls-files', '-m', '-o', '-z', '--', 'plugins/'], { encoding: 'utf8' }).split('\0').filter(Boolean)
      : [];
    let review;
    if (workflow === 'Check market submission') {
      const event = JSON.parse(Buffer.from(process.env.MARKET_REVIEW_IDENTITY ?? '', 'base64').toString('utf8'));
      review = submissionContext(event, changed);
      const tracked = execFileSync('git', ['ls-files', '--cached', '--', review.path], { encoding: 'utf8' }).trim();
      if (tracked) review.before = JSON.parse(execFileSync('git', ['show', 'HEAD:' + review.path], { encoding: 'utf8' }));
    }
    const rows = await checkDirectory(process.argv[2] ?? 'plugins', { review });
    await mkdir('reports', { recursive: true });
    await writeFile(
      'reports/build-audit.json',
      JSON.stringify({ schema: 1, results: rows.map((r) => r.report) }, null, 2) + '\n',
    );
    const policy = JSON.parse(await readFile('policy.json', 'utf8'));
    for (const { entry, report } of rows) {
      if (report.denials.length) console.error(JSON.stringify({ name: entry.name, version: entry.version, denials: report.denials }));
    }
    if (review && !rows.some(({ report }) => report.upgradeReviewed)) throw new Error('submission-not-reviewed');
    const selected = catalogRows(rows, workflow, changed);
    const output = build(selected, policy);
    for (const row of rows) {
      if (!selected.includes(row)) console.warn(`::warning::Omitting ${row.entry.name}@${row.entry.version}: ${row.report.denials[0]}`);
    }
    await mkdir('dist', { recursive: true });
    await writeFile('dist/index.json', JSON.stringify(output.index, null, 2) + '\n');
    await writeFile('dist/dsh-go.json', JSON.stringify(output.sidecar, null, 2) + '\n');
    await writeFile(
      'dist/audit.json',
      JSON.stringify({ schema: 1, results: rows.map((r) => r.report) }, null, 2) + '\n',
    );
    console.log(`Built ${selected.length} pinned plugins; official format 1 validator passed.`);
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
