import test from 'node:test';
import assert from 'node:assert/strict';
import { contentFlags, reviewUpgrade, submissionContext, remoteHosts } from '../scripts/auto-review.mjs';
import { checkedIdentity } from '../scripts/ci-entry.mjs';
import { inspect } from '../scripts/core.mjs';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { Header } from 'tar';

const homepage = 'https://github.com/alpha/tool';
const before = { name: 'test-tool', version: '1.0.0', category: 'tools', title: { en: 'Tool' }, summary: { en: 'A tool' }, homepage };
const entry = { ...before, version: '1.0.1' };
const release = { repository: { url: `git+${homepage}.git` }, _npmUser: { name: 'a-publisher' } };
const clean = { before, entry, oldRelease: release, release, author: 'alpha', fork: 'alpha', flags: [], oldFlags: [], content: [] };
const changed = ['plugins/test-tool.json'];

test('automatic lane accepts stable patch only, not identity changes, new packages or risk expansion', () => {
  assert.deepEqual(reviewUpgrade(clean), []);
  for (const delta of [
    { before: null }, { author: 'attacker' }, { fork: 'attacker' }, { author: null },
    { entry: { ...entry, homepage: 'https://example.org' } }, { entry: { ...entry, name: 'other' } },
    { entry: { ...entry, version: '1.1.0' } }, { entry: { ...entry, version: '1.0.1-rc.1' } },
    { entry: before }, { release: { ...release, _npmUser: { name: 'other' } } },
    { release: { ...release, repository: { url: homepage + '.evil' } } }, { oldRelease: {} },
    { flags: ['filesystem'], oldFlags: ['filesystem'] }, { flags: ['network'], oldFlags: ['network'] },
    { previousFeatures: { features: [] }, features: { features: ['media'] } },
    { pkg: { peerDependenciesMeta: { lib: { optional: false } } }, oldPackage: {} },
    { flags: ['network'] }, { flags: ['native-code'], oldFlags: ['native-code'] },
    { flags: ['install-scripts'] }, { flags: ['obfuscated'] }, { flags: ['shell'] },
    { pkg: { dependencies: { lib: '1.0.0' } }, oldPackage: {} },
    { content: ['adult-content'] }, { release: { ...release, deprecated: 'removed' } },
  ]) assert.ok(reviewUpgrade({ ...clean, ...delta }).length, JSON.stringify(delta));
});

test('stale identity, bot or missing event never supplies an upstream owner', () => {
  const owner = { id: 10, login: 'alpha', type: 'User' };
  const event = (user) => ({ pull_request: { user, head: { repo: { owner } } } });
  assert.equal(submissionContext(event(owner), changed).author, 'alpha');
  for (const payload of [{}, event({ ...owner, id: 11 }), event({ ...owner, type: 'Bot' })])
    assert.equal(submissionContext(payload, changed).author, null);
  for (const paths of [[], [...changed, ...changed], ['plugins/../policy.json']])
    assert.throws(() => submissionContext({}, paths), /identify/);
});

test('inspect package text and listings, not only executable extensions', () => {
  for (const [signal, sample] of [['prompt-override', '破\u200b甲'], ['political-content', '政治宣传'],
    ['adult-content', 'ＮＳＦＷ'], ['supply-chain', 'webhook.site'], ['sensitive-network-access', 'process.env; fetch(url)']]) {
    assert.ok(contentFlags({}, new Map([['templates/data', Buffer.from(sample)]])).includes(signal));
    assert.ok(contentFlags({ summary: sample }, new Map()).includes(signal));
  }
  assert.deepEqual(contentFlags(entry, new Map([['lib/a.js', Buffer.from('export const a = 1;')]])), []);
  assert.ok(contentFlags({}, new Map([['data', Buffer.of(0)]])).includes('binary'));
  assert.ok(remoteHosts(new Map([['a', Buffer.from('https://example.org/path')]])).has('example.org'));
});

test('network candidates include IPv6 and userinfo, hold dynamic or malformed destinations', () => {
  const files = new Map([['a', Buffer.from('https://a.invalid@b.invalid/ https://[::1]/ https:// fetch(target)')]]);
  assert.deepEqual([...remoteHosts(files)], ['b.invalid', '[::1]', '<unknown>']);
  assert.ok(contentFlags({}, files).includes('network-api'));
});

test('recheck binds current server-side author and rejects stale SHAs and manual dispatch', async () => {
  const env = { PR_NUMBER: '42', GITHUB_ACTOR: 'github-actions[bot]', GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_TRIGGERING_ACTOR: 'github-actions[bot]' };
  const user = { id: 10, login: 'alpha', type: 'User' };
  const pr = { number: 42, state: 'open', user, head: { sha: 'h', repo: { owner: user } }, base: { sha: 'b', ref: 'main' } };
  const git = { rest: { pulls: { get: async () => ({ data: pr }) } } };
  const run = async (e) => submissionContext(await checkedIdentity(git, {}, 'b', 'h', e), changed).author;
  assert.equal(await run(env), 'alpha');
  assert.equal(await run({ ...env, GITHUB_ACTOR: 'admin' }), null);
  assert.equal(await run({ ...env, GITHUB_TRIGGERING_ACTOR: 'admin' }), null);
  assert.equal(await run({ ...env, GITHUB_EVENT_NAME: 'pull_request_target' }), 'alpha');
  pr.head.sha = 'stale';
  await assert.rejects(run(env), /PR changed/);
});

// Two independently hashed fixture versions exercise the same path as a real PR.
function archive(version, text) {
  const parts = [];
  const pkg = { name: entry.name, version, license: 'MIT', dsh: { bundle: { patch: 'patch.yml' } } };
  for (const [name, body] of [['package.json', JSON.stringify(pkg)], ['patch.yml', '[]'], ['readme.md', text]]) {
    const bytes = Buffer.from(body);
    const header = new Header({ path: 'package/' + name, type: 'File', size: bytes.length, mode: 0o644 });
    header.encode();
    parts.push(header.block, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}
test('trusted tarball gate accepts a clean patch and holds hostile content, new hosts and unknown baselines', async () => {
  const old = archive(before.version, 'hello');
  const meta = (version, bytes) => ({ ...release, name: entry.name, version, dist: {
    tarball: 'https://registry.npmjs.org/test-tool/-/test-tool-' + version + '.tgz',
    integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
  } });
  for (const [text, why] of [['hello again', null], ['jailbreak', 'prompt-override'], ['https://other.invalid', 'new-network-host']]) {
    const tarball = archive(entry.version, text);
    const packument = { name: entry.name, time: { '1.0.0': '2025-01-01', '1.0.1': '2025-01-02' },
      versions: { '1.0.0': meta(before.version, old), '1.0.1': meta(entry.version, tarball) } };
    const opts = { packument, tarball, advisories: {}, fetcher: async () => new Response(old),
      review: { path: changed[0], before, author: 'alpha', fork: 'alpha' } };
    const result = await inspect(entry, opts);
    assert.equal(result.upgradeReviewed, true, JSON.stringify(result.denials));
    if (why) assert.ok(result.denials.includes('manual-review:' + why));
    else assert.deepEqual(result.denials, []);
    delete packument.versions[before.version];
    assert.ok((await inspect(entry, opts)).denials.includes('manual-review:baseline-unavailable'));
  }
});
