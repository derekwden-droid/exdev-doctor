import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { which, nearestExistingDir, collectLocations, runTool, stripAnsi } from '../src/locations.js';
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

test('stripAnsi removes colour codes from a captured path', () => {
  const ESC = String.fromCharCode(27);
  // Yarn colourises its output when FORCE_COLOR is set, even writing to a pipe.
  // An escape sequence inside a path breaks every check downstream of it.
  assert.equal(stripAnsi(`${ESC}[32m/home/u/.cache/yarn${ESC}[39m`), '/home/u/.cache/yarn');
  assert.equal(stripAnsi(`${ESC}[1m${ESC}[2mC:\\npm-cache${ESC}[0m`), 'C:\\npm-cache');
  assert.equal(stripAnsi('/plain/path'), '/plain/path');
});

test('stripAnsi removes OSC sequences such as hyperlinks', () => {
  const ESC = String.fromCharCode(27);
  const BEL = String.fromCharCode(7);
  assert.equal(stripAnsi(`${ESC}]8;;http://example.com${BEL}/real/path`), '/real/path');
});

test('runTool ignores output that is not an absolute path', () => {
  // A tool that answers with a warning must be skipped, not turned into a
  // directory by path.resolve().
  const node = process.execPath;
  assert.equal(runTool(node, ['-e', 'console.log("Warning: something happened")']), null);
  assert.equal(runTool(node, ['-e', 'console.log("")']), null);
  assert.equal(runTool(node, ['-e', 'process.exit(1)']), null);
});

test('runTool returns an absolute path and strips colour a child emits anyway', () => {
  const node = process.execPath;
  const expected = process.platform === 'win32' ? 'C:\\some\\dir' : '/some/dir';
  const script = `process.stdout.write('\\u001B[32m' + ${JSON.stringify(expected)} + '\\u001B[39m\\n')`;
  assert.equal(runTool(node, ['-e', script]), expected);
});

test('runTool tells child processes not to colourise in the first place', () => {
  const node = process.execPath;
  const script = 'console.log(process.env.NO_COLOR + "," + process.env.FORCE_COLOR)';
  const out = runTool(node, ['-e', script], { env: { ...process.env, FORCE_COLOR: '1' } });
  // Not an absolute path, so runTool returns null; assert via a path-shaped answer.
  assert.equal(out, null);

  const pathish = process.platform === 'win32' ? 'C:\\' : '/';
  const echo = `console.log(${JSON.stringify(pathish)} + process.env.FORCE_COLOR)`;
  assert.equal(runTool(node, ['-e', echo], { env: { ...process.env, FORCE_COLOR: '1' } }), `${pathish}0`);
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
