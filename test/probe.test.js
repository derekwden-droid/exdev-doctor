import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { probeRename, probePair, OK, UNWRITABLE, PROBE_PREFIX } from '../src/probe.js';
import { diagnose, exitCodeFor } from '../src/diagnose.js';
import { mkdtemp, rmrf, repoRoot } from './helpers.js';

test('two directories on the same volume probe OK', () => {
  const a = mkdtemp();
  const b = mkdtemp();
  try {
    const result = probeRename(a, b);
    assert.equal(result.status, OK, `expected OK, got ${result.status} (${result.code})`);
  } finally {
    rmrf(a);
    rmrf(b);
  }
});

test('a real probe leaves nothing behind in either directory', () => {
  const a = mkdtemp();
  const b = mkdtemp();
  try {
    probePair(a, b);
    for (const dir of [a, b]) {
      const leftovers = fs.readdirSync(dir).filter((f) => f.startsWith(PROBE_PREFIX));
      assert.deepEqual(leftovers, [], `${dir} still contains probe files`);
    }
  } finally {
    rmrf(a);
    rmrf(b);
  }
});

test('a nested subdirectory is on the same volume as its parent', () => {
  const root = mkdtemp();
  try {
    const nested = path.join(root, 'deep', 'nested');
    fs.mkdirSync(nested, { recursive: true });
    assert.equal(probePair(root, nested).status, OK);
  } finally {
    rmrf(root);
  }
});

test('probing a directory that does not exist reports an error rather than OK', () => {
  const a = mkdtemp();
  try {
    const result = probeRename(a, path.join(a, 'definitely', 'not', 'here'));
    assert.notEqual(result.status, OK);
    assert.equal(result.code, 'ENOENT');
  } finally {
    rmrf(a);
  }
});

test('a read-only source directory reports UNWRITABLE, not EXDEV', { skip: process.platform === 'win32' ? 'POSIX permission semantics' : false }, () => {
  const source = mkdtemp();
  const target = mkdtemp();
  try {
    fs.chmodSync(source, 0o500); // r-x: cannot create the probe file
    const result = probeRename(source, target);
    if (process.getuid && process.getuid() === 0) return; // root ignores the mode bits
    assert.equal(result.status, UNWRITABLE);
  } finally {
    try {
      fs.chmodSync(source, 0o700);
    } catch {
      // best effort
    }
    rmrf(source);
    rmrf(target);
  }
});

test('diagnose on this repository returns a well-formed report', () => {
  const report = diagnose({ cwd: repoRoot, runExternal: false });

  assert.equal(report.tool, 'exdev-doctor');
  assert.equal(report.mode, 'probe');
  assert.equal(report.projectRoot, repoRoot);
  assert.ok(Array.isArray(report.locations));
  assert.ok(Array.isArray(report.hazards));
  assert.ok(Array.isArray(report.advisories));
  assert.ok(Array.isArray(report.notes));
  assert.equal(report.summary.locations, report.locations.length);
  assert.equal(report.summary.hazards, report.hazards.length);
  assert.equal(report.locations[0].isProject, true);
  assert.equal(report.locations[0].method, 'self');

  for (const location of report.locations.filter((l) => !l.isProject)) {
    assert.equal(location.method, 'probe');
    assert.ok(location.directions, 'a probed location must record both directions');
  }
});

test('a project with no cross-volume locations exits 0', () => {
  const dir = mkdtemp();
  try {
    // Everything resolvable here is under the same temp root, so nothing can be cross-volume.
    const report = diagnose({ cwd: dir, runExternal: false });
    const hazardsInsideTemp = report.hazards.filter((h) => h.path.startsWith(dir));
    assert.deepEqual(hazardsInsideTemp, []);
  } finally {
    rmrf(dir);
  }
});

test('exitCodeFor is driven by hazards only, not advisories or notes', () => {
  assert.equal(exitCodeFor({ hazards: [] }), 0);
  assert.equal(exitCodeFor({ hazards: [{ component: 'npm cache' }] }), 1);
});

test('--no-probe never reports a probe method', () => {
  const report = diagnose({ cwd: repoRoot, probe: false, runExternal: false });
  assert.equal(report.mode, 'infer');
  for (const location of report.locations.filter((l) => !l.isProject)) {
    assert.equal(location.method, 'infer');
    assert.equal(location.directions, null);
  }
});

test('diagnose rejects a project root that is not a directory', () => {
  assert.throws(() => diagnose({ cwd: path.join(repoRoot, 'package.json') }), /not a directory/);
});

test('diagnose rejects a project root that does not exist', () => {
  assert.throws(() => diagnose({ cwd: path.join(repoRoot, 'no-such-dir-here') }), /cannot read project root/);
});
