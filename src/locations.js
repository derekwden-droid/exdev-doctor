import nodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { realPath } from './device.js';

/**
 * Find an executable on PATH without spawning anything.
 *
 * Doing the lookup ourselves means "tool not installed" is a silent, instant skip
 * instead of a failed spawn whose stderr we would have to suppress and guess about.
 */
export function which(cmd, options = {}) {
  const fs = options.fs ?? nodeFs;
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const isWin = platform === 'win32';

  const exts = isWin
    ? (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];
  const dirs = (env.PATH || env.Path || '').split(isWin ? ';' : ':').filter(Boolean);

  for (const dir of dirs) {
    for (const ext of exts) {
      const full = path.join(dir, cmd + ext);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch {
        // Unreadable PATH entry — keep looking.
      }
    }
  }
  return null;
}

/** CSI and OSC escape sequences. */
// Built from a string so no raw control byte ever lives in this file.
const ANSI_PATTERN = new RegExp(
  '\\u001B\\[[0-?]*[ -/]*[@-~]' + // CSI: colour and cursor sequences
    '|\\u001B\\][^\\u0007\\u001B]*(?:\\u0007|\\u001B\\\\)', // OSC: titles, hyperlinks
  'g',
);

export function stripAnsi(value) {
  return String(value).replace(ANSI_PATTERN, '');
}

/**
 * Run a resolved executable and return trimmed stdout, or null on any failure.
 *
 * On Windows, npm/pnpm/yarn are `.cmd` shims. Recent Node refuses to spawn those
 * directly, and `shell: true` is deprecated for argument-passing, so we invoke
 * cmd.exe explicitly. The doubled outer quotes are required: `cmd /s /c` strips
 * the first and last quote of the whole command line before parsing it.
 *
 * The output is a path we are about to stat and write into, so it gets sanitised
 * twice over: the child is told not to colourise, and any escape sequence that
 * arrives anyway is stripped. Yarn colourises its output when FORCE_COLOR is set
 * in the environment even though it is writing to a pipe, and an escape sequence
 * embedded in a path silently breaks every check downstream of it.
 */
export function runTool(resolvedExe, args, options = {}) {
  const platform = options.platform ?? process.platform;
  const ext = path.extname(resolvedExe).toLowerCase();
  const common = {
    encoding: 'utf8',
    timeout: options.timeout ?? 20000,
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    cwd: options.cwd,
    env: { ...(options.env ?? process.env), NO_COLOR: '1', FORCE_COLOR: '0' },
    maxBuffer: 1024 * 1024,
  };

  try {
    let stdout;
    if (platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
      const line = `"${[`"${resolvedExe}"`, ...args].join(' ')}"`;
      const comspec = (options.env ?? process.env).ComSpec || 'cmd.exe';
      stdout = execFileSync(comspec, ['/d', '/s', '/c', line], {
        ...common,
        windowsVerbatimArguments: true,
      });
    } else {
      stdout = execFileSync(resolvedExe, args, common);
    }

    const value = stripAnsi(stdout).trim();
    if (!value || value === 'undefined' || value === 'null') return null;
    // Some tools emit a banner line; the path is the last non-empty line.
    const lines = value.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const last = lines.length ? lines[lines.length - 1] : null;
    // A tool that answered with a warning rather than a path must be ignored,
    // not turned into a bogus directory by path.resolve().
    return last && path.isAbsolute(last) ? last : null;
  } catch {
    // Tool present but unhappy (wrong version, no such subcommand, offline).
    // Skipping silently is the documented behaviour.
    return null;
  }
}

/** Walk up until we hit a directory that actually exists. */
export function nearestExistingDir(target, options = {}) {
  const fs = options.fs ?? nodeFs;
  let current = path.resolve(target);

  for (;;) {
    try {
      if (fs.statSync(current).isDirectory()) return current;
    } catch {
      // keep climbing
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function isDirectory(p, fs) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Detect a symlink/junction. On Windows, libuv reports junctions as symlinks here. */
function readLink(p, fs) {
  try {
    const stat = fs.lstatSync(p);
    if (!stat.isSymbolicLink()) return null;
    return { target: fs.readlinkSync(p) };
  } catch {
    return null;
  }
}

/**
 * Resolve every location worth probing.
 *
 * Anything we cannot resolve — tool not installed, variable unset, directory
 * absent with no existing ancestor — is dropped silently. A diagnostic that
 * shouts about optional tooling you never installed is noise.
 */
export function collectLocations(options = {}) {
  const fs = options.fs ?? nodeFs;
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const projectRoot = path.resolve(options.cwd ?? process.cwd());
  const runExternal = options.runExternal !== false;

  const raw = [];
  const add = (id, label, source, value, extra = {}) => {
    if (!value || typeof value !== 'string') return;
    const trimmed = stripAnsi(value).trim();
    // Only absolute paths get in. A relative or malformed value would otherwise be
    // resolved against the cwd and probed as though it were a real location.
    if (!trimmed || !path.isAbsolute(trimmed)) return;
    raw.push({ id, label, source, path: path.resolve(trimmed), ...extra });
  };

  add('project', 'project root', options.cwdExplicit ? '--cwd' : 'cwd', projectRoot);

  add('os-tmpdir', 'temp dir', 'os.tmpdir()', os.tmpdir());
  if (platform === 'win32') {
    add('env-temp', 'temp dir', '%TEMP%', env.TEMP);
    add('env-tmp', 'temp dir', '%TMP%', env.TMP);
  } else {
    add('env-tmpdir', 'temp dir', '$TMPDIR', env.TMPDIR);
  }

  if (runExternal) {
    const npm = which('npm', { fs, env, platform });
    if (npm) {
      const toolOpts = { cwd: projectRoot, env, platform };
      add('npm-cache', 'npm cache', 'npm config get cache', runTool(npm, ['config', 'get', 'cache'], toolOpts));
      add('npm-prefix', 'npm global prefix', 'npm config get prefix', runTool(npm, ['config', 'get', 'prefix'], toolOpts));
    }

    const pnpm = which('pnpm', { fs, env, platform });
    if (pnpm) {
      add('pnpm-store', 'pnpm store', 'pnpm store path', runTool(pnpm, ['store', 'path'], { cwd: projectRoot, env, platform }));
    }

    const yarn = which('yarn', { fs, env, platform });
    if (yarn) {
      add('yarn-cache', 'yarn cache', 'yarn cache dir', runTool(yarn, ['cache', 'dir'], { cwd: projectRoot, env, platform }));
    }
  }

  if (platform === 'win32') {
    add('appdata', 'APPDATA', '%APPDATA%', env.APPDATA);
    add('localappdata', 'LOCALAPPDATA', '%LOCALAPPDATA%', env.LOCALAPPDATA);
  } else {
    const home = env.HOME || os.homedir();
    if (env.XDG_DATA_HOME) {
      add('xdg-data-home', 'XDG data home', '$XDG_DATA_HOME', env.XDG_DATA_HOME);
    } else if (home) {
      const fallback = path.join(home, '.local', 'share');
      if (isDirectory(fallback, fs)) {
        add('xdg-data-home', 'XDG data home', '$XDG_DATA_HOME (default)', fallback);
      }
    }
    if (env.XDG_CACHE_HOME) {
      add('xdg-cache-home', 'XDG cache home', '$XDG_CACHE_HOME', env.XDG_CACHE_HOME);
    } else if (home) {
      const fallback = path.join(home, '.cache');
      if (isDirectory(fallback, fs)) {
        add('xdg-cache-home', 'XDG cache home', '$XDG_CACHE_HOME (default)', fallback);
      }
    }
  }

  const nodeModules = path.join(projectRoot, 'node_modules');
  const link = readLink(nodeModules, fs);
  if (link || isDirectory(nodeModules, fs)) {
    add('node-modules', 'node_modules', link ? 'symlink in project' : 'project', nodeModules, {
      symlink: link ? { target: link.target } : null,
    });
  }

  for (const [id, dir] of [
    ['build-next', '.next'],
    ['build-dist', 'dist'],
    ['build-build', 'build'],
  ]) {
    const full = path.join(projectRoot, dir);
    if (isDirectory(full, fs)) add(id, `${dir}/`, 'build output', full);
  }

  return finalize(raw, { fs, platform, projectRoot });
}

/**
 * Resolve, merge and mark up the raw candidates.
 *
 * Locations that resolve to the same real directory (`os.tmpdir()` and `%TEMP%`
 * almost always do) collapse into a single row that lists every source, so the
 * report shows each distinct directory exactly once.
 *
 * Merging keys on the resolved *configured* path, not on the directory we end up
 * probing. A directory that does not exist yet is probed via its nearest existing
 * ancestor, and keying on that would fold, say, an absent npm prefix into %APPDATA%
 * and make a whole component vanish from the report.
 */
function finalize(raw, { fs, platform, projectRoot }) {
  const byKey = new Map();
  const order = [];

  for (const item of raw) {
    const exists = isDirectory(item.path, fs);
    const probeTarget = exists ? item.path : nearestExistingDir(item.path, { fs });
    if (!probeTarget) continue; // nothing on this path exists — nothing honest to probe

    const resolvedProbe = realPath(probeTarget, { fs });
    const remainder = exists ? '' : path.relative(probeTarget, item.path);
    const resolved = remainder ? path.join(resolvedProbe, remainder) : resolvedProbe;
    const key = platform === 'win32' ? resolved.toLowerCase() : resolved;

    const existing = byKey.get(key);
    if (existing) {
      if (!existing.ids.includes(item.id)) existing.ids.push(item.id);
      if (!existing.sources.includes(item.source)) existing.sources.push(item.source);
      if (item.symlink && !existing.symlink) existing.symlink = item.symlink;
      continue;
    }

    const location = {
      id: item.id,
      ids: [item.id],
      label: item.label,
      sources: [item.source],
      path: item.path,
      realPath: resolved,
      exists,
      probePath: probeTarget,
      viaAncestor: !exists,
      symlink: item.symlink ?? null,
      isProject: item.id === 'project',
    };
    byKey.set(key, location);
    order.push(location);
  }

  // The project row always leads the table.
  order.sort((a, b) => Number(b.isProject) - Number(a.isProject));

  const project = order.find((l) => l.isProject);
  if (project) project.path = projectRoot;

  return order;
}
