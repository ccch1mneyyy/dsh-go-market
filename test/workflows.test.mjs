import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const publishWorkflow = await readFile(new URL('../.github/workflows/publish.yml', import.meta.url), 'utf8');

test('publish workflow only builds and deploys from main', () => {
  assert.match(publishWorkflow, /jobs:\n  build:\n    if: github\.ref == 'refs\/heads\/main'\n/);
});
