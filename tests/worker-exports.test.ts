/**
 * Worker package exports — built-dist import check (2026-11-27).
 *
 * Regression test for the checkout re-check outage: the API loads the
 * worker's StatusPoller by DYNAMIC import through a variable
 * (`await import('@primemarketpay/worker/status-poller')`), so TypeScript
 * never resolves it at compile time — and the worker package's
 * `exports` map did not list `./status-poller` (nor
 * `./auto-withdrawal`), so the BUILT api could not load it at all
 * while `tsc -b` and every test passed. The checkout re-check silently
 * disabled itself in production and payments stalled for 40 minutes.
 *
 * This test runs the same resolution the built api performs: it reads
 * the worker package's REAL exports map, asserts every subpath the api
 * imports dynamically is listed with a dist target that exists on
 * disk, and dynamically imports each one and checks the export the
 * api actually uses. No database, no network — pure packaging.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const workerDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'packages', 'worker');

/** Subpath → the export the api's dynamic import actually uses. */
const REQUIRED: Array<{ subpath: string; exportName: string }> = [
  { subpath: './status-poller', exportName: 'StatusPoller' },
  { subpath: './auto-withdrawal', exportName: 'autoWithdrawConfigFromEnv' },
  { subpath: './sweep', exportName: 'makeCollectionSettledHandler' },
  { subpath: './embedded-worker', exportName: 'startEmbeddedWorker' },
];

test('worker package exports every subpath the api imports dynamically', async () => {
  const pkg = JSON.parse(await readFile(join(workerDir, 'package.json'), 'utf8')) as {
    exports?: Record<string, { default?: string }>;
  };
  assert.ok(pkg.exports, 'worker package.json has no exports map');
  for (const { subpath } of REQUIRED) {
    assert.ok(
      pkg.exports[subpath],
      `exports map is missing "${subpath}" — the built api cannot import it (this is the 2026-11-27 outage)`,
    );
    const target = pkg.exports[subpath]!.default;
    assert.ok(target, `exports["${subpath}"] has no default target`);
    // The dist target must exist on disk — an exports entry pointing
    // at a file the build never emitted is the same outage.
    await stat(join(workerDir, target)).then(
      () => {},
      () => assert.fail(`exports["${subpath}"] points at ${target}, which does not exist in the built dist — run npm run build`),
    );
  }
});

for (const { subpath, exportName } of REQUIRED) {
  test(`dynamic import of @primemarketpay/worker${subpath.slice(1)} resolves and exposes ${exportName}`, async () => {
    // The exact import specifier the api uses in main.ts, resolved
    // through the workspace node_modules link — the same resolution
    // the built api performs in Railway.
    const mod = (await import(`@primemarketpay/worker${subpath.slice(1)}`)) as Record<string, unknown>;
    assert.equal(
      typeof mod[exportName],
      'function',
      `@primemarketpay/worker${subpath.slice(1)} loaded but has no ${exportName} export`,
    );
  });
}
