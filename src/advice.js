import path from 'node:path';

/**
 * Per-component consequence and fix text.
 *
 * Every string here describes something that actually follows from a cross-volume
 * rename. No invented failure modes: where the realistic consequence is mild, the
 * component is marked `advisory` instead of `hazard` and does not fail the run.
 *
 * All text is ASCII. It is printed to consoles that still default to code page 437.
 */

/** Severity levels. Only `hazard` sets exit code 1. */
export const HAZARD = 'hazard';
export const ADVISORY = 'advisory';

/**
 * Config and state directories are the exception.
 *
 * If your projects live on a second drive, %APPDATA% and ~/.local/share are on the
 * system drive by definition -- that is the normal, healthy layout, not a fault.
 * The rename that actually matters for these directories is temp -> config, not
 * project -> config, so a cross-volume result here is information, not a problem.
 * Reporting it as a failure would make every correct setup look broken.
 */
const ADVISORY_IDS = new Set(['appdata', 'localappdata', 'xdg-data-home', 'xdg-cache-home']);

export function severityFor(location) {
  return location.ids.every((id) => ADVISORY_IDS.has(id)) ? ADVISORY : HAZARD;
}

/** A concrete directory on the project's own volume, to use in fix commands. */
function suggestDir(projectRoot, name, platform) {
  if (platform === 'win32') {
    const root = path.parse(path.resolve(projectRoot)).root; // e.g. "F:\"
    return path.join(root, name);
  }
  return path.join(projectRoot, '.cache', name);
}

const q = (p) => `"${p}"`;

function tempFix(projectRoot, platform) {
  const dir = suggestDir(projectRoot, 'tmp', platform);
  if (platform === 'win32') {
    return [
      `this shell only:  $env:TEMP = ${q(dir)}; $env:TMP = ${q(dir)}`,
      `permanently:      setx TEMP ${q(dir)}; setx TMP ${q(dir)}   (applies to new shells; sign out and in for GUI apps)`,
    ];
  }
  return [`export TMPDIR=${q(dir)}   (add it to your shell profile to make it stick)`];
}

/**
 * @returns {{severity: string, consequence: string, fixes: string[]}}
 */
export function adviceFor(location, context) {
  const { projectRoot, platform } = context;
  const ids = new Set(location.ids);
  const severity = severityFor(location);

  if (ids.has('os-tmpdir') || ids.has('env-temp') || ids.has('env-tmp') || ids.has('env-tmpdir')) {
    return {
      severity,
      consequence:
        'The temp directory is on a different volume from the project. Write-temp-then-rename ' +
        'is the standard way to update a file atomically, so anything that stages output in temp ' +
        'and moves it into the project fails: bundler output, generated config, test snapshots, ' +
        'lockfile rewrites.',
      fixes: tempFix(projectRoot, platform),
    };
  }

  if (ids.has('npm-cache')) {
    const dir = suggestDir(projectRoot, 'npm-cache', platform);
    return {
      severity,
      consequence:
        'npm unpacks packages into its cache and then moves them into node_modules. Across a ' +
        'volume boundary that move cannot be a rename, so installs fall back to copying every ' +
        'file, which is far slower, and any code path that assumes rename() works surfaces EXDEV.',
      fixes: [`npm config set cache ${q(dir)}`],
    };
  }

  if (ids.has('npm-prefix')) {
    const dir = suggestDir(projectRoot, 'npm-global', platform);
    return {
      severity,
      consequence:
        'Global installs (npm i -g) stage into a temp directory and move the result into the ' +
        'global prefix. This bites when the staging area and the prefix are on different volumes.',
      fixes: [`npm config set prefix ${q(dir)}`],
    };
  }

  if (ids.has('pnpm-store')) {
    const dir = suggestDir(projectRoot, 'pnpm-store', platform);
    return {
      severity,
      consequence:
        'pnpm links packages out of its content-addressable store into node_modules. Hard links ' +
        'cannot cross a volume boundary at all, so pnpm copies instead. You lose the disk-space ' +
        'saving and the install speed that are the whole reason to use pnpm.',
      fixes: [`pnpm config set store-dir ${q(dir)}`],
    };
  }

  if (ids.has('yarn-cache')) {
    const dir = suggestDir(projectRoot, 'yarn-cache', platform);
    return {
      severity,
      consequence:
        'yarn moves packages from its cache into node_modules. Across volumes that becomes a ' +
        'full copy and yarn cannot use its hard-link optimisation.',
      fixes: [
        `Yarn 1.x:      yarn config set cache-folder ${q(dir)}`,
        `Yarn 2+/Berry: yarn config set cacheFolder ${q(dir)}`,
      ],
    };
  }

  if (ids.has('node-modules')) {
    return {
      severity,
      consequence: location.symlink
        ? 'node_modules is a symlink or junction pointing onto another volume. Every package ' +
          'manager moves staged files from the project into node_modules, and pnpm hard-links ' +
          'into it. Neither can cross the boundary. This is the most damaging layout in this list.'
        : 'node_modules resolves onto a different volume from the project. Package managers move ' +
          'staged files into it, so installs degrade to copying or fail outright.',
      fixes: [
        'Put node_modules back on the project volume (remove the link and reinstall), or move the whole project onto the volume node_modules lives on.',
      ],
    };
  }

  if (ADVISORY_IDS.has(location.id) || location.ids.some((id) => ADVISORY_IDS.has(id))) {
    return {
      severity,
      consequence:
        'The project and this config/state directory are on different volumes. That is the normal ' +
        'layout when your projects live on a second drive, and it is not by itself a problem: the ' +
        'writes tools make here come from the temp directory, not from your project.',
      fixes: [
        'No action needed, provided the temp dir row above shows the same DEVICE as this row. If it does not, fix the temp dir.',
      ],
    };
  }

  if (ids.has('build-next') || ids.has('build-dist') || ids.has('build-build')) {
    return {
      severity,
      consequence:
        'The build output directory is on a different volume from the project source. Bundlers ' +
        'commonly write to a staging directory and rename the finished artifact into place; that ' +
        'rename fails here.',
      fixes: [
        'Point the build output at a directory on the project volume, or remove the link that redirects it.',
      ],
    };
  }

  return {
    severity,
    consequence:
      'This directory is on a different volume from the project, so files cannot be renamed between them.',
    fixes: ['Move it onto the project volume, or make the tool copy-then-delete instead of renaming.'],
  };
}

/** Advice for a pair the probe could not complete because of permissions. */
export function unwritableAdvice(location, context) {
  const { platform } = context;
  return {
    consequence:
      `The probe could not complete against ${location.label} because the filesystem refused ` +
      'the write. This is a permissions or locking problem rather than a volume problem, but it ' +
      'breaks the same installs.',
    fixes:
      platform === 'win32'
        ? [
            'Check the directory is not read-only and that your user has write access.',
            'Antivirus and file-sync agents (OneDrive, Dropbox) also hold locks that surface this way.',
          ]
        : [
            'Check ownership and permissions on the directory.',
            'A read-only mount (EROFS) reports the same way; check the mount options.',
          ],
  };
}
