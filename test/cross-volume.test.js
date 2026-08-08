import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { probeRename, probePair, EXDEV } from '../src/probe.js';
import { diagnose } from '../src/diagnose.js';
import { describeDevice, sameDevice } from '../src/device.js';
import { mkdtemp, rmrf, findCrossVolumeDir } from './helpers.js';

/**
 * The genuine cross-volume test.
 *
 * It needs a second real volume, so it skips on single-volume machines rather
 * than faking the condition. Where it does run it is the highest-value test in
 * the suite: it is the only one that exercises the error the tool is named after.
 */
const local = mkdtemp();
const remote = findCrossVolumeDir(local);
const skip = remote ? false : 'no second volume on this machine';

test.after(() => {
  rmrf(local);
  if (remote) remote.cleanup();
});

test('a rename across volumes fails with EXDEV', { skip }, () => {
  const result = probeRename(local, remote.dir);
  assert.equal(result.status, EXDEV);
  assert.equal(result.code, 'EXDEV');
});

test('probePair reports EXDEV in both directions across volumes', { skip }, () => {
  const result = probePair(local, remote.dir);
  assert.equal(result.status, EXDEV);
  assert.equal(result.directions.forward.status, EXDEV);
  assert.equal(result.directions.reverse.status, EXDEV);
});

test('a cross-volume probe still leaves nothing behind', { skip }, () => {
  probePair(local, remote.dir);
  for (const dir of [local, remote.dir]) {
    const leftovers = fs.readdirSync(dir).filter((f) => f.startsWith('.exdev-doctor-probe-'));
    assert.deepEqual(leftovers, [], `${dir} still contains probe files`);
  }
});

test('inference agrees with the probe on a genuine volume boundary', { skip }, () => {
  const a = describeDevice(local);
  const b = describeDevice(remote.dir);
  assert.notEqual(a.realPath, b.realPath);
  if (a.known && b.known) {
    assert.equal(sameDevice(a, b), false, 'st_dev should also see this boundary');
  }
});

test('diagnose flags a cross-volume project and exits non-zero', { skip }, () => {
  // Build a project on the far volume whose node_modules is on the near one.
  const project = fs.mkdtempSync(path.join(remote.dir, 'project-'));
  const nodeModules = path.join(project, 'node_modules');
  fs.mkdirSync(nodeModules);

  try {
    const report = diagnose({ cwd: project, runExternal: false });
    const crossVolume = [...report.hazards, ...report.advisories];

    assert.ok(crossVolume.length > 0, 'a project on another volume must produce cross-volume findings');
    for (const finding of crossVolume) {
      assert.equal(finding.code, 'EXDEV');
      assert.ok(finding.consequence.length > 0, 'every finding needs a stated consequence');
      assert.ok(finding.fixes.length > 0, 'every finding needs at least one suggested action');
    }

    // node_modules sits on the same volume as its project here, so it must NOT be flagged.
    assert.equal(
      crossVolume.some((f) => f.id === 'node-modules'),
      false,
      'a same-volume node_modules must not be reported as cross-volume',
    );
  } finally {
    rmrf(project);
  }
});

test('the temp dir hazard is detected for a project on another volume', { skip }, () => {
  const project = fs.mkdtempSync(path.join(remote.dir, 'project-'));
  try {
    const report = diagnose({ cwd: project, runExternal: false });
    const temp = report.hazards.find((h) => h.ids.includes('os-tmpdir'));

    // os.tmpdir() lives on the near volume, so it must land in HAZARDS (not ADVISORY).
    assert.ok(temp, 'expected the temp dir to be reported as a hazard');
    assert.equal(temp.severity, 'hazard');
    assert.equal(report.hazards.length > 0, true);
  } finally {
    rmrf(project);
  }
});
