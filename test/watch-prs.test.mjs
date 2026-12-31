import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const workflow = await readFile(new URL('../.github/workflows/watch.yml', import.meta.url), 'utf8');
const script = workflow.replaceAll('\r\n', '\n').split('          script: |\n')[1]
  .split('\n').map(line => line.slice(12)).join('\n');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const watch = new AsyncFunction('github', 'context', 'core', 'require', script);
const require = createRequire(import.meta.url);
const repo = { owner: 'owner', repo: 'market' };
const base = 'a'.repeat(40);
const latest = 'b'.repeat(40);
const widget = '@scope/widget';
function update(version, name = widget) {
  return {
    entry: { name, version }, path: 'plugins/' + name.replace('/', '__') + '.json',
    from: '1.9.0', report: { risk: { level: 'low', flags: [] } },
  };
}

function pr(number, version, name = widget) {
  const ref = 'upgrade/' + createHash('sha256').update(name + '@' + version).digest('hex').slice(0, 24);
  const source = { full_name: 'owner/market' };
  return {
    number, title: `Update ${name} to ${version}`, state: 'open', draft: false, user: { login: 'github-actions[bot]' },
    base: { ref: 'main', repo: source }, head: { ref, repo: source },
  };
}

function fixture(open, updates) {
  const f = { main: base, effects: [], warnings: [], summary: '', comparisons: 0 };
  const refs = new Set(open.map(p => 'refs/heads/' + p.head.ref));
  const fs = {
    readdir: async () => ['bad.json', '@scope__widget.json', 'other.json'],
    readFile: async file => {
      if (file === 'reports/updates.json') return JSON.stringify(updates);
      if (file === 'plugins/bad.json') return '{';
      const name = file === 'plugins/other.json' ? 'other' : widget;
      return JSON.stringify({ name, version: '1.9.0' });
    },
  };
  const github = {
    paginate: async (method, params) => {
      assert.equal(method, github.rest.pulls.list);
      assert.deepEqual(params, { ...repo, state: 'open', base: 'main', per_page: 100 });
      return structuredClone(open);
    },
    rest: {
      pulls: {
        list: async ({ head, base, state }) => ({
          data: open.filter(p => head === repo.owner + ':' + p.head.ref && p.state === state && p.base.ref === base),
        }),
        create: async () => { f.effects.push('create'); return { data: { number: 99 } }; },
      },
      repos: {
        getBranch: async () => ({ data: { commit: { sha: f.main } } }),
        compareCommitsWithBasehead: async args => {
          assert.deepEqual(args, { ...repo, basehead: base + '...' + latest, per_page: 1, page: 1 });
          f.comparisons++;
          return { data: {
            status: 'ahead', behind_by: 0, merge_base_commit: { sha: base },
            files: [{ filename: 'plugins/other.json', status: 'modified' }], ...f.diff,
          } };
        },
        getContent: async ({ ref }) => { assert.equal(ref, base); return { data: { sha: 'blob' } }; },
        createOrUpdateFileContents: async () => f.effects.push('write'),
      },
      git: {
        createRef: async ({ sha, ref }) => {
          assert.equal(sha, f.main);
          if (refs.has(ref)) throw Object.assign(new Error('Already exists'), { status: 422 });
          refs.add(ref);
          f.effects.push('ref');
        },
      },
      actions: {
        createWorkflowDispatch: async ({ inputs }) => {
          f.effects.push('dispatch ' + inputs.pr);
          f.main = f.afterDispatch ?? f.main;
        },
      },
    },
  };
  const core = {
    info() {}, warning(message) { f.warnings.push(message); },
    summary: { addRaw(text) { f.summary += text; return this; }, async write() {} },
  };
  f.github = github;
  f.core = core;
  f.run = () => watch(github, { repo, sha: base }, core, id => id === 'node:fs/promises' ? fs : require(id));
  return f;
}

test('watch reports superseded and overlapping bot proposals even without new updates', async () => {
  const f = fixture([
    pr(1, '1.9.0-rc.1'), pr(2, '1.9.0'), pr(3, '1.10.0'), pr(4, '2.0.0'),
    { ...pr(5, '1.0.0'), user: { login: 'contributor' } }, { ...pr(6, '1.0.1'), draft: true },
    { ...pr(7, '1.0.2'), head: { ...pr(7, '1.0.2').head, repo: { full_name: 'fork/market' } } },
    { ...pr(8, '1.0.3'), title: 'Update @scope/widget to 1.0.4' }, pr(9, 'invalid'), pr(10, '1.0.5', 'bad'),
  ], []);
  await f.run();
  assert.deepEqual(f.effects, []);
  assert.match(f.summary, /aaaaaaa/);
  assert.match(f.summary, /#1.*1\.9\.0-rc\.1.*older/);
  assert.match(f.summary, /#2.*1\.9\.0.*same/);
  assert.match(f.summary, /#3.*1\.10\.0.*#4.*2\.0\.0/);
  assert.doesNotMatch(f.summary, /#[5-9]|#10/);
});

test('watch skips changed entries but checks unaffected upgrades against the verified new main', async () => {
  for (const next of [[], [pr(2, '2.0.0', 'other')]]) {
    const f = fixture([pr(1, '1.10.0'), ...next], [update('1.10.0'), update('2.0.0', 'other'), update('3.0.0', 'third')]);
    f.afterDispatch = latest;
    await f.run();
    assert.equal(f.comparisons, 1);
    assert.deepEqual(f.effects, ['dispatch 1', 'ref', 'write', 'create', 'dispatch 99']);
  }
});

test('watch reads the pinned entry and rechecks main before creating a branch', async () => {
  const f = fixture([], [update('2.0.0', 'other')]);
  const read = f.github.rest.repos.getContent;
  f.github.rest.repos.getContent = args => { f.main = latest; return read(args); };
  await f.run();
  assert.equal(f.comparisons, 1);
  assert.deepEqual(f.effects, []);
});

test('watch stops on unverified base changes instead of reusing a stale scan', async () => {
  const file = { filename: 'plugins/a.json', status: 'modified' };
  for (const diff of [
    { status: 'diverged' }, { behind_by: 1 }, { merge_base_commit: { sha: latest } },
    { files: undefined }, { files: [] }, { files: Array(300).fill(file) },
    { files: [{ ...file, filename: 'policy.json' }] }, { files: [{ ...file, status: 'renamed' }] },
  ]) {
    const f = fixture([pr(1, '1.10.0')], [update('1.10.0'), update('2.0.0', 'other')]);
    f.afterDispatch = latest;
    f.diff = diff;
    await assert.rejects(f.run(), /Main changed/);
    assert.deepEqual(f.effects, ['dispatch 1']);
  }
});

test('watch refuses a main that changes again during comparison', async () => {
  const f = fixture([pr(1, '1.10.0')], [update('1.10.0'), update('2.0.0', 'third')]);
  f.afterDispatch = latest;
  const compare = f.github.rest.repos.compareCommitsWithBasehead;
  f.github.rest.repos.compareCommitsWithBasehead = args => { f.main = 'c'.repeat(40); return compare(args); };
  await assert.rejects(f.run(), /Main changed/);
  assert.equal(f.comparisons, 1);
  assert.deepEqual(f.effects, ['dispatch 1']);
});

test('watch skips a PR that is no longer eligible after listing open upgrades', async () => {
  for (const change of [{ state: 'closed' }, { draft: true }, { base: { ref: 'other' } }, { head: pr(3, '3.0.0').head }]) {
    const second = pr(2, '2.0.0', 'other');
    const f = fixture([pr(1, '1.10.0'), second], [update('1.10.0'), update('2.0.0', 'other')]);
    const dispatch = f.github.rest.actions.createWorkflowDispatch;
    f.github.rest.actions.createWorkflowDispatch = args => {
      Object.assign(second, change);
      return dispatch(args);
    };
    await f.run();
    assert.deepEqual(f.effects, ['dispatch 1']);
  }
});

test('watch rechecks an exact PR opened after the summary snapshot', async () => {
  const open = [];
  const f = fixture(open, [update('2.0.0')]);
  f.core.summary.write = async () => open.push(pr(4, '2.0.0'));
  await f.run();
  assert.deepEqual(f.effects, ['dispatch 4']);
});

test('a failed exact lookup stops writes but summary pagination is advisory', async () => {
  const f = fixture([], [update('2.0.0')]);
  f.github.paginate = async () => { throw new Error('Summary failed'); };
  f.github.rest.pulls.list = async () => { throw new Error('List failed'); };
  await assert.rejects(f.run(), /List failed/);
  assert.ok(f.warnings.some(message => message.includes('Summary failed')));
  assert.deepEqual(f.effects, []);
});

test('an exact branch gets rechecked, while an older PR does not block a later version', async () => {
  const open = [{ ...pr(1, '1.10.0'), title: 'Edited' }];
  const f = fixture(open, [update('1.10.0')]);
  await f.run();
  assert.deepEqual(f.effects, ['dispatch 1']);
  const next = fixture(open, [update('2.0.0')]);
  await next.run();
  assert.deepEqual(next.effects, ['ref', 'write', 'create', 'dispatch 99']);
});

test('summary failures do not block upgrades and concurrent runs create only one PR', async () => {
  const f = fixture([], [update('2.0.0')]);
  f.core.summary.write = async () => { throw new Error('Summary unavailable'); };
  await Promise.all([f.run(), f.run()]);
  assert.deepEqual(f.effects, ['ref', 'write', 'create', 'dispatch 99']);
  assert.ok(f.warnings.some(message => message.includes('Summary unavailable')));
  assert.ok(f.warnings.some(message => message.includes('Branch already exists')));
});
