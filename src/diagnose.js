import nodeFs from 'node:fs';
import path from 'node:path';

import { collectLocations } from './locations.js';
import { describeDevice, sameDevice } from './device.js';
import { probePair, OK, EXDEV, UNWRITABLE, ERROR, UNKNOWN } from './probe.js';
import { adviceFor, unwritableAdvice, HAZARD, ADVISORY } from './advice.js';

export class DiagnoseError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DiagnoseError';
  }
}

/**
 * Run the full diagnosis.
 *
 * Default mode probes: for every location it performs a real rename against the
 * project root and records what the kernel said. `probe: false` falls back to
 * comparing resolved device numbers, which is faster and less trustworthy.
 */
export function diagnose(options = {}) {
  const fs = options.fs ?? nodeFs;
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const probeEnabled = options.probe !== false;
  const startedAt = Date.now();

  const projectRoot = path.resolve(options.cwd ?? process.cwd());

  let stat;
  try {
    stat = fs.statSync(projectRoot);
  } catch (err) {
    throw new DiagnoseError(`cannot read project root ${projectRoot}: ${err.code ?? err.message}`);
  }
  if (!stat.isDirectory()) {
    throw new DiagnoseError(`project root is not a directory: ${projectRoot}`);
  }

  const locations = collectLocations({
    ...options,
    cwd: projectRoot,
    cwdExplicit: options.cwd != null,
    fs,
    env,
    platform,
  });
  const project = locations.find((l) => l.isProject);
  if (!project) {
    throw new DiagnoseError(`could not resolve project root ${projectRoot}`);
  }

  const projectDevice = describeDevice(project.probePath, { fs });

  // Two components can legitimately probe the same directory (an absent npm prefix
  // is probed via %APPDATA%, which is also a component). Probe it once.
  const probeCache = new Map();
  const cachedProbe = (targetDir) => {
    const key = platform === 'win32' ? targetDir.toLowerCase() : targetDir;
    if (!probeCache.has(key)) {
      probeCache.set(key, probePair(project.probePath, targetDir, { fs }));
    }
    return probeCache.get(key);
  };

  const results = locations.map((location) => {
    const device = location.isProject ? projectDevice : describeDevice(location.probePath, { fs });

    const base = {
      id: location.id,
      ids: location.ids,
      label: location.label,
      sources: location.sources,
      path: location.path,
      realPath: location.realPath,
      exists: location.exists,
      probedPath: location.probePath,
      viaAncestor: location.viaAncestor,
      symlink: location.symlink,
      isProject: location.isProject,
      device: {
        label: device.label,
        dev: device.dev,
        root: device.root,
        known: device.known,
      },
    };

    if (location.isProject) {
      return { ...base, status: OK, code: null, detail: null, method: 'self', directions: null };
    }

    if (!probeEnabled) {
      const same = sameDevice(projectDevice, device);
      const status = same === null ? UNKNOWN : same ? OK : EXDEV;
      return {
        ...base,
        status,
        code: null,
        detail:
          same === null
            ? 'no usable device number on at least one side; inference cannot answer this'
            : `device ${device.label} vs project ${projectDevice.label}`,
        method: 'infer',
        directions: null,
      };
    }

    const probe = cachedProbe(location.probePath);
    return {
      ...base,
      status: probe.status,
      code: probe.code,
      detail: probe.detail,
      method: 'probe',
      directions: probe.directions,
    };
  });

  const context = { projectRoot, platform };

  // Every EXDEV pair is real and measured. Severity decides whether it is something
  // to fix (exit 1) or just the normal shape of a two-drive machine (exit 0).
  const crossVolume = results
    .filter((r) => r.status === EXDEV)
    .map((r) => ({
      component: r.label,
      id: r.id,
      ids: r.ids,
      path: r.path,
      realPath: r.realPath,
      device: r.device.label,
      projectDevice: projectDevice.label,
      code: 'EXDEV',
      ...adviceFor(r, context),
    }));

  const hazards = crossVolume.filter((c) => c.severity === HAZARD);
  const advisories = crossVolume.filter((c) => c.severity === ADVISORY);

  const notes = results
    .filter((r) => r.status === UNWRITABLE || r.status === ERROR || r.status === UNKNOWN)
    .map((r) => ({
      component: r.label,
      id: r.id,
      path: r.path,
      status: r.status,
      code: r.code,
      detail: r.detail,
      ...(r.status === UNWRITABLE
        ? unwritableAdvice(r, context)
        : { consequence: r.detail ?? 'could not determine', fixes: [] }),
    }));

  return {
    tool: 'exdev-doctor',
    mode: probeEnabled ? 'probe' : 'infer',
    platform,
    node: process.version,
    projectRoot,
    projectDevice: {
      label: projectDevice.label,
      dev: projectDevice.dev,
      root: projectDevice.root,
    },
    locations: results,
    hazards,
    advisories,
    notes,
    summary: {
      locations: results.length,
      hazards: hazards.length,
      advisories: advisories.length,
      ok: results.filter((r) => r.status === OK && !r.isProject).length,
      unwritable: results.filter((r) => r.status === UNWRITABLE).length,
      errors: results.filter((r) => r.status === ERROR).length,
      unknown: results.filter((r) => r.status === UNKNOWN).length,
    },
    durationMs: Date.now() - startedAt,
  };
}

/** 0 = clean, 1 = hazards found. (2 is reserved for "could not run" and set by the CLI.) */
export function exitCodeFor(report) {
  return report.hazards.length > 0 ? 1 : 0;
}
