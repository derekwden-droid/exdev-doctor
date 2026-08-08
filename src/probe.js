import nodeFs from 'node:fs';
import path from 'node:path';

/**
 * Probe outcomes.
 *
 * OK          the rename succeeded — these two directories are on the same volume
 *             *as far as rename(2) is concerned*, which is the only definition that matters.
 * EXDEV       the kernel refused the rename because the paths straddle a filesystem
 *             boundary. This is the hazard the tool exists to find.
 * UNWRITABLE  we could not complete the probe because of permissions, a read-only
 *             mount, or a lock. Not a volume problem — reported separately.
 * ERROR       something else went wrong (missing path, disk full, name too long).
 */
export const OK = 'OK';
export const EXDEV = 'EXDEV';
export const UNWRITABLE = 'UNWRITABLE';
export const ERROR = 'ERROR';

/**
 * Never produced by a probe — only by `--no-probe`, when inference has no device
 * number to compare and refuses to guess. Its existence is the point: the fast
 * mode can come back with no answer, and the slow mode never does.
 */
export const UNKNOWN = 'UNKNOWN';

export const PROBE_PREFIX = '.exdev-doctor-probe-';
const PROBE_CONTENT = 'exdev-doctor probe file; safe to delete\n';

/** Error codes that mean "you may not write here", as opposed to "different volume". */
const PERMISSION_CODES = new Set(['EACCES', 'EPERM', 'EROFS', 'ETXTBSY']);

let counter = 0;

/** Collision-proof and greppable, so an orphan left by a killed process is identifiable. */
export function probeToken() {
  counter += 1;
  return `${process.pid}-${Date.now().toString(36)}-${counter}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Turn a thrown fs error into one of the four outcomes.
 *
 * `phase` is 'source' when we could not even create the probe file, and 'rename'
 * when the file existed and the rename itself was refused. The distinction changes
 * the advice: an unwritable source is a different problem from an unwritable target.
 */
export function classifyError(err, phase = 'rename') {
  const code = err && err.code ? err.code : null;

  if (code === 'EXDEV') {
    return {
      status: EXDEV,
      code,
      detail: 'rename() was refused because the paths are on different filesystems',
    };
  }

  if (PERMISSION_CODES.has(code)) {
    return {
      status: UNWRITABLE,
      code,
      detail:
        phase === 'source'
          ? 'cannot create files in the source directory (permissions, read-only mount, or a lock)'
          : 'rename() was refused for permission reasons (permissions, read-only mount, or a lock)',
    };
  }

  if (code === 'ENOENT') {
    return {
      status: ERROR,
      code,
      detail:
        phase === 'source'
          ? 'source directory does not exist'
          : 'target directory does not exist (or vanished mid-probe)',
    };
  }

  if (code === 'ENOSPC') {
    return { status: ERROR, code, detail: 'no space left on device' };
  }

  if (code === 'ENAMETOOLONG') {
    return { status: ERROR, code, detail: 'resulting path was too long for this filesystem' };
  }

  return {
    status: ERROR,
    code,
    detail: err && err.message ? err.message : 'unknown failure',
  };
}

/**
 * Empirically test whether a file can be renamed from `fromDir` into `toDir`.
 *
 * This is the whole point of the tool: we do not infer the answer from device
 * numbers or drive letters, we perform the exact operation we are asking about
 * and record what the kernel says. Nothing is left behind — cleanup runs in a
 * `finally` on every path, including the early return.
 */
export function probeRename(fromDir, toDir, options = {}) {
  const fs = options.fs ?? nodeFs;
  const token = options.token ?? probeToken();
  const src = path.join(fromDir, `${PROBE_PREFIX}${token}.tmp`);
  const dst = path.join(toDir, `${PROBE_PREFIX}${token}.tmp`);

  const pair = { from: fromDir, to: toDir };
  let result;

  try {
    try {
      fs.writeFileSync(src, PROBE_CONTENT);
    } catch (err) {
      // Cannot even stage the file — the `finally` below still runs.
      return { ...classifyError(err, 'source'), ...pair };
    }

    try {
      fs.renameSync(src, dst);
      result = { status: OK, code: null, detail: null };
    } catch (err) {
      result = classifyError(err, 'rename');
    }
  } finally {
    for (const file of [src, dst]) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        // Best effort. A probe file we failed to remove must never mask the result.
      }
    }
  }

  return { ...result, ...pair };
}

/** Rank of severity, used to fold two directional probes into one verdict. */
const SEVERITY = { [OK]: 0, [UNWRITABLE]: 1, [ERROR]: 2, [EXDEV]: 3 };

/**
 * Probe both directions and fold them into a single verdict.
 *
 * Direction matters. EXDEV is symmetric, but writability is not: a read-only npm
 * cache and a read-only project fail in opposite directions, and real toolchains
 * move files both ways (npm unpacks cache -> node_modules; a bundler writes
 * tmp -> project). The worst of the two outcomes wins.
 */
export function probePair(fromDir, toDir, options = {}) {
  const forward = probeRename(fromDir, toDir, options);
  const reverse = probeRename(toDir, fromDir, options);

  const worst = SEVERITY[reverse.status] > SEVERITY[forward.status] ? reverse : forward;

  return {
    status: worst.status,
    code: worst.code,
    detail: worst.detail,
    directions: { forward, reverse },
  };
}
