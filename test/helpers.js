import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const cliPath = path.join(repoRoot, 'bin', 'exdev-doctor.js');

/** An fs double that records every call, so cleanup behaviour can be asserted. */
export function fakeFs({ writeError, renameError, rmError } = {}) {
  const calls = { write: [], rename: [], rm: [] };
  return {
    calls,
    writeFileSync(p) {
      calls.write.push(p);
      if (writeError) throw writeError;
    },
    renameSync(from, to) {
      calls.rename.push([from, to]);
      if (renameError) throw renameError;
    },
    rmSync(p) {
      calls.rm.push(p);
      if (rmError) throw rmError;
    },
  };
}

export function fsError(code) {
  const err = new Error(`mock ${code}`);
  err.code = code;
  return err;
}

export function mkdtemp(prefix = 'exdev-doctor-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function rmrf(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // best effort
  }
}

/**
 * Find a writable directory on a *genuinely different* volume, or null.
 *
 * This deliberately confirms the difference by probing rather than by trusting
 * st_dev: st_dev is only the shortlist. A candidate is accepted only when a real
 * rename to it actually fails with EXDEV, which is the property the test needs.
 *
 * Returns `{ dir, cleanup }` or null when the machine has only one volume, in
 * which case the cross-volume test skips instead of pretending to pass.
 */
export function findCrossVolumeDir(fromDir) {
  let fromDev;
  try {
    fromDev = fs.statSync(fromDir).dev;
  } catch {
    return null;
  }

  const candidates = [];
  if (process.platform === 'win32') {
    for (const letter of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
      candidates.push(`${letter}:\\`);
    }
  } else {
    candidates.push('/dev/shm', '/run/shm', '/tmp', '/var/tmp', os.tmpdir(), os.homedir(), '/');
    if (process.env.RUNNER_TEMP) candidates.push(process.env.RUNNER_TEMP);
  }

  for (const candidate of candidates) {
    let dev;
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isDirectory()) continue;
      dev = stat.dev;
    } catch {
      continue;
    }
    if (dev === fromDev) continue;

    let dir;
    try {
      dir = fs.mkdtempSync(path.join(candidate, 'exdev-doctor-xvol-'));
    } catch {
      continue; // not writable — keep looking
    }

    // Confirm empirically that this really is cross-volume for rename().
    const src = path.join(fromDir, `.exdev-doctor-xvol-check-${process.pid}.tmp`);
    const dst = path.join(dir, 'check.tmp');
    let confirmed = false;
    try {
      fs.writeFileSync(src, 'x');
      fs.renameSync(src, dst);
    } catch (err) {
      confirmed = err.code === 'EXDEV';
    } finally {
      for (const f of [src, dst]) {
        try {
          fs.rmSync(f, { force: true });
        } catch {
          // best effort
        }
      }
    }

    if (confirmed) return { dir, cleanup: () => rmrf(dir) };
    rmrf(dir);
  }

  return null;
}
