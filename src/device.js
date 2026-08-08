import nodeFs from 'node:fs';
import path from 'node:path';

/**
 * Device *inference* — the thing this tool deliberately does not rely on by default.
 *
 * `--no-probe` runs on this alone. It is kept honest rather than naive: it resolves
 * symlinks/junctions first and compares `stat().dev`, which is strictly better than
 * the drive-letter comparison most implementations reach for. It is still inference,
 * and the README explains where it diverges from reality.
 */

/**
 * Resolve a path through symlinks, junctions and 8.3 short names.
 *
 * `realpathSync.native` matters on Windows: it is the call that follows a junction
 * onto its true volume. Comparing unresolved paths is exactly the bug this tool
 * is about.
 */
export function realPath(p, options = {}) {
  const fs = options.fs ?? nodeFs;
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p);
  } catch {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  }
}

/**
 * Describe the volume a directory lives on.
 *
 * Returns `dev` (0 or null when the platform would not tell us), the filesystem
 * root after resolution, and a short label for the report's DEVICE column.
 */
export function describeDevice(dir, options = {}) {
  const fs = options.fs ?? nodeFs;
  const resolved = realPath(dir, options);

  let dev = null;
  let error = null;
  try {
    dev = fs.statSync(resolved).dev;
  } catch (err) {
    error = err.code ?? String(err);
  }

  const root = path.parse(resolved).root;

  return {
    dev,
    root,
    realPath: resolved,
    label: deviceLabel({ dev, root }),
    // `dev === 0` happens on some Windows filesystems and network paths: libuv has
    // no volume serial to report. Inference is blind there; probing is not.
    known: dev !== null && dev !== 0,
    error,
  };
}

/** Compact, platform-appropriate identity for the DEVICE column. */
export function deviceLabel({ dev, root }) {
  if (process.platform === 'win32') {
    if (root) {
      const trimmed = root.replace(/[\\/]+$/, '');
      if (trimmed) return trimmed;
      return root;
    }
    return dev ? `dev:${dev}` : '?';
  }
  if (dev === null || dev === undefined) return '?';
  return `dev:${dev}`;
}

/**
 * Compare two device descriptions without touching the disk.
 *
 * Returns `null` — explicitly "unknown" — when either side has no usable device
 * number, rather than guessing "same". Silently guessing is how inference-based
 * tools produce confident wrong answers.
 */
export function sameDevice(a, b) {
  if (!a.known || !b.known) {
    if (process.platform === 'win32' && a.root && b.root) {
      return a.root.toLowerCase() === b.root.toLowerCase();
    }
    return null;
  }
  return a.dev === b.dev;
}
