import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('the committed benchmark results are exactly what the code produces today', () => {
  const out = join(mkdtempSync(join(tmpdir(), 'gateway-bench-')), 'results.json');
  execFileSync(process.execPath, [new URL('../scripts/benchmark.mjs', import.meta.url).pathname], { env: { ...process.env, BENCHMARK_OUT: out }, stdio: 'ignore' });
  const fresh = JSON.parse(readFileSync(out, 'utf8'));
  const committed = JSON.parse(readFileSync(new URL('../docs/results.json', import.meta.url), 'utf8'));
  assert.deepEqual(fresh, committed, 'run npm run benchmark and update the README numbers');
});

test('the README quotes the tight-budget run from the committed results', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const committed = JSON.parse(readFileSync(new URL('../docs/results.json', import.meta.url), 'utf8'));
  assert.match(readme, new RegExp(`hard-blocked ${committed.runs['gateway-tight-budgets'].blockedByBudget} requests`));
});
