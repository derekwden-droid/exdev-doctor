import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { which, nearestExistingDir, collectLocations } from '../src/locations.js';
import { sameDevice, describeDevice } from '../src/device.js';
import { mkdtemp, rmrf, repoRoot } from './helpers.js';

const statOnly = (files) => ({
  statSync(p) {
    const normalised = p.split(/[\\/]/).join('/');
    if (files.has(normalised)) return { isFile: () => true, isDirectory: () => false };
    const err = new Error('ENOENT');
    err.code = 'ENOENT';
    throw err;
  },
});

test('which finds an executable on PATH using PATHEXT on Windows', () => {
  const fake = statOnly(new Set(['C:/tools/npm.CMD']));
  const found = which('npm', {
    fs: fake,
    env: { PATH: 'C:\\nope;C:\\tools', PATHEXT: '.EXE;.CMD' },
    platform: 'win32',
  });
  assert.equal(found, path.join('C:\\tools', 'npm.CMD'));
});

test('which returns null when the tool is absent, so callers can skip silently', () => {
  const fake = statOnly(new Set());
  const found = which('pnpm', {
    fs: fake,
    env: { PATH: '/usr/bin:/bin' },
    platform: 'linux',
  });
  assert.equal(found, null);
});

test('which does not apply PATHEXT on POSIX', () => {
  const fake = statOnly(new Set(['/usr/bin/yarn']));
  const found = which('yarn', { fs: fake, env: { PATH: '/usr/bin' }, platform: 'linux' });
  assert.equal(found, path.join('/usr/bin', 'yarn'));
});

test('nearestExistingDir climbs to the closest directory that exists', () => {
  const dir = mkdtemp();
  try {
    const missing = path.join(dir, 'a', 'b', 'c');
    assert.equal(nearestExistingDir(missing), dir);
  } finally {
    rmrf(dir);
  }
});

test('nearestExistingDir returns the directory itself when it exists', () => {
  const dir = mkdtemp();
  try {
    assert.equal(nearestExistingDir(dir), dir);
  } finally {
    rmrf(dir);
  }
});

test('sameDevice refuses to guess when a device number is unavailable', () => {
  const known = { known: true, dev: 1, root: '/' };
  const unknown = { known: false, dev: 0, root: '' };
  assert.equal(sameDevice(known, unknown), null, 'unknown must be null, never a confident false');
});

test('sameDevice compares device numbers when both sides are known', () => {
  assert.equal(sameDevice({ known: true, dev: 7, root: '/' }, { known: true, dev: 7, root: '/' }), true);
  assert.equal(sameDevice({ known: true, dev: 7, root: '/' }, { known: true, dev: 8, root: '/' }), false);
});

test('describeDevice resolves a real directory and labels it', () => {
  const device = describeDevice(repoRoot);
  assert.ok(device.realPath.length > 0);
  assert.ok(device.label.length > 0);
  assert.equal(typeof device.known, 'boolean');
});

test('collectLocations always puts the project root first and resolves absolute paths', () => {
  const locations = collectLocations({ cwd: repoRoot, runExternal: false });

  assert.ok(locations.length >= 2, 'expected the project plus at least a temp dir');
  assert.equal(locations[0].isProject, true);
  assert.equal(locations[0].path, repoRoot);

  for (const location of locations) {
    assert.ok(path.isAbsolute(location.path), `${location.path} should be absolute`);
    assert.ok(location.sources.length >= 1);
    assert.ok(location.probePath, 'every reported location must be probeable');
  }
});

test('collectLocations reports each distinct directory exactly once', () => {
  const locations = collectLocations({ cwd: repoRoot, runExternal: false });
  const keys = locations.map((l) =>
    process.platform === 'win32' ? l.realPath.toLowerCase() : l.realPath,
  );
  assert.equal(new Set(keys).size, keys.length, 'a directory must not appear under two rows');
});

test('collectLocations merges duplicate sources into one row', () => {
  // os.tmpdir() and %TEMP%/$TMPDIR normally agree; when they do, one row lists both.
  const locations = collectLocations({ cwd: repoRoot, runExternal: false });
  const temp = locations.find((l) => l.ids.includes('os-tmpdir'));
  assert.ok(temp, 'the temp dir should always be resolvable');
  assert.equal(new Set(temp.sources).size, temp.sources.length, 'sources must not repeat');
});

test('collectLocations includes build output directories only when they exist', () => {
  const dir = mkdtemp();
  try {
    const before = collectLocations({ cwd: dir, runExternal: false });
    assert.equal(before.some((l) => l.ids.includes('build-dist')), false);

    fs.mkdirSync(path.join(dir, 'dist'));
    const after = collectLocations({ cwd: dir, runExternal: false });
    assert.equal(after.some((l) => l.ids.includes('build-dist')), true);
  } finally {
    rmrf(dir);
  }
});

test('collectLocations skips node_modules when the project has none', () => {
  const dir = mkdtemp();
  try {
    const locations = collectLocations({ cwd: dir, runExternal: false });
    assert.equal(locations.some((l) => l.ids.includes('node-modules')), false);
  } finally {
    rmrf(dir);
  }
});

test('collectLocations detects node_modules and records a symlink when there is one', () => {
  const dir = mkdtemp();
  const target = mkdtemp();
  try {
    try {
      fs.symlinkSync(target, path.join(dir, 'node_modules'), 'junction');
    } catch {
      return; // unprivileged Windows without developer mode; the plain-dir case still runs
    }

    const locations = collectLocations({ cwd: dir, runExternal: false });
    const nodeModules = locations.find((l) => l.ids.includes('node-modules'));
    assert.ok(nodeModules, 'a symlinked node_modules must still be reported');
    assert.ok(nodeModules.symlink, 'the symlink must be recorded, not silently followed');
  } finally {
    rmrf(dir);
    rmrf(target);
  }
});
