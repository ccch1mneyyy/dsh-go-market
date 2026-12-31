import { readFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import semver from 'semver';
import { metadata, inspect, filename } from './core.mjs';
export function newer(entry, packument) {
  const version = packument['dist-tags']?.latest;
  return semver.valid(version) === version && semver.gt(version, entry.version) ? { ...entry, version } : null;
}
export async function collectUpdates({
  readdirImpl = readdir,
  readFileImpl = readFile,
  metadataImpl = metadata,
  inspectImpl = inspect,
  onError = (message) => console.error(message),
} = {}) {
  const updates = [];
  for (const file of (await readdirImpl('plugins')).filter((f) => f.endsWith('.json')).sort()) {
    try {
      const entry = JSON.parse(await readFileImpl('plugins/' + file, 'utf8'));
      const packument = await metadataImpl(entry.name);
      const next = newer(entry, packument);
      if (!next) continue;
      const report = await inspectImpl(next, { packument });
      if (report.status !== 'passed') {
        onError(`${entry.name}@${next.version}: ${report.denials.join(', ')}`);
        continue;
      }
      updates.push({ path: 'plugins/' + filename(next.name), entry: next, from: entry.version, report });
    } catch (error) {
      // One deleted package, registry error or malformed entry must not stop
      // upgrade PRs for every other plugin in the catalog.
      onError(`${file}: ${error?.message ?? error}`);
    }
  }
  return updates;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const updates = await collectUpdates();
  await mkdir('reports', { recursive: true });
  await writeFile('reports/updates.json', JSON.stringify(updates, null, 2) + '\n');
  console.log(`${updates.length} checked upgrades`);
}
