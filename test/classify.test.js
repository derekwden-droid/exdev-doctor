import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import {
  probeRename,
  probePair,
  classifyError,
  OK,
  EXDEV,
  UNWRITABLE,
  ERROR,
} from '../src/probe.js';
import { fakeFs, fsError } from './helpers.js';

test('classifyError maps EXDEV to the cross-volume verdict', () => {
  const result = classifyError(fsError('EXDEV'));
  assert.equal(result.status, EXDEV);
  assert.equal(result.code, 'EXDEV');
  assert.match(result.detail, /different filesystems/);
});

test('classifyError maps permission-shaped codes to UNWRITABLE, not EXDEV', () => {
  for (const code of ['EACCES', 'EPERM', 'EROFS', 'ETXTBSY']) {
    const result = classifyError(fsError(code));
    assert.equal(result.status, UNWRITABLE, `${code} should be UNWRITABLE`);
    assert.equal(result.code, code);
  }
});

test('classifyError distinguishes an unwritable source from an unwritable target', () => {
  const source = classifyError(fsError('EACCES'), 'source');
  const target = classifyError(fsError('EACCES'), 'rename');
  assert.equal(source.status, UNWRITABLE);
  assert.equal(target.status, UNWRITABLE);
  assert.notEqual(source.detail, target.detail);
  assert.match(source.detail, /source directory/);
});

test('classifyError maps everything else to ERROR without inventing a verdict', () => {
  for (const code of ['ENOENT', 'ENOSPC', 'ENAMETOOLONG', 'EWEIRD']) {
    const result = classifyError(fsError(code));
    assert.equal(result.status, ERROR, `${code} should be ERROR`);
  }
});

test('probeRename reports OK when the mocked rename succeeds', () => {
  const fs = fakeFs();
  const result = probeRename('/a', '/b', { fs, token: 'tok' });

  assert.equal(result.status, OK);
  assert.equal(result.code, null);
  assert.equal(result.from, '/a');
  assert.equal(result.to, '/b');
  assert.equal(fs.calls.rename.length, 1);
});

test('probeRename reports EXDEV when the mocked rename throws EXDEV', () => {
  const fs = fakeFs({ renameError: fsError('EXDEV') });
  const result = probeRename('/a', '/b', { fs, token: 'tok' });

  assert.equal(result.status, EXDEV);
  assert.equal(result.code, 'EXDEV');
});

test('probeRename reports UNWRITABLE when the probe file cannot be created', () => {
  const fs = fakeFs({ writeError: fsError('EACCES') });
  const result = probeRename('/a', '/b', { fs, token: 'tok' });

  assert.equal(result.status, UNWRITABLE);
  assert.equal(fs.calls.rename.length, 0, 'must not attempt a rename it never staged');
});

test('probeRename cleans up both paths on every outcome', () => {
  const src = path.join('/a', '.exdev-doctor-probe-tok.tmp');
  const dst = path.join('/b', '.exdev-doctor-probe-tok.tmp');

  for (const [name, options] of [
    ['success', {}],
    ['EXDEV', { renameError: fsError('EXDEV') }],
    ['unwritable source', { writeError: fsError('EACCES') }],
    ['unknown failure', { renameError: fsError('EWEIRD') }],
  ]) {
    const fs = fakeFs(options);
    probeRename('/a', '/b', { fs, token: 'tok' });
    assert.deepEqual(fs.calls.rm, [src, dst], `cleanup must run after ${name}`);
  }
});

test('probeRename survives a cleanup that itself fails', () => {
  const fs = fakeFs({ renameError: fsError('EXDEV'), rmError: fsError('EBUSY') });
  const result = probeRename('/a', '/b', { fs, token: 'tok' });
  assert.equal(result.status, EXDEV, 'a failed cleanup must not mask the verdict');
});

test('probeRename writes and renames the same unique filename', () => {
  const fs = fakeFs();
  probeRename('/a', '/b', { fs, token: 'tok' });

  const [from, to] = fs.calls.rename[0];
  assert.equal(from, path.join('/a', '.exdev-doctor-probe-tok.tmp'));
  assert.equal(to, path.join('/b', '.exdev-doctor-probe-tok.tmp'));
  assert.equal(fs.calls.write[0], from);
});

test('probePair probes both directions and the worst outcome wins', () => {
  // Forward succeeds, reverse is refused: the pair is still a hazard.
  let renameCount = 0;
  const fs = {
    writeFileSync() {},
    renameSync() {
      renameCount += 1;
      if (renameCount === 2) throw fsError('EXDEV');
    },
    rmSync() {},
  };

  const result = probePair('/a', '/b', { fs, token: 'tok' });
  assert.equal(result.status, EXDEV);
  assert.equal(result.directions.forward.status, OK);
  assert.equal(result.directions.reverse.status, EXDEV);
});

test('probePair ranks EXDEV above UNWRITABLE', () => {
  let renameCount = 0;
  const fs = {
    writeFileSync() {},
    renameSync() {
      renameCount += 1;
      throw fsError(renameCount === 1 ? 'EACCES' : 'EXDEV');
    },
    rmSync() {},
  };

  const result = probePair('/a', '/b', { fs, token: 'tok' });
  assert.equal(result.status, EXDEV, 'a volume problem outranks a permission problem');
});

test('probePair reports OK only when both directions succeed', () => {
  const fs = fakeFs();
  const result = probePair('/a', '/b', { fs, token: 'tok' });
  assert.equal(result.status, OK);
  assert.equal(fs.calls.rename.length, 2);
});
