import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { diagnose, exitCodeFor, DiagnoseError } from './diagnose.js';
import { renderText, renderJson } from './report.js';

const HELP = `exdev-doctor - find cross-volume rename hazards in a JavaScript toolchain

USAGE
  exdev-doctor [options]

Resolves the directories your toolchain renames files between (project, temp dir,
npm/pnpm/yarn caches, config dirs, node_modules, build output) and probes each one
with a real rename to find the pairs that fail with EXDEV.

OPTIONS
  --cwd <path>   Diagnose this project directory instead of the current one
  --json         Emit the full report as JSON
  --quiet        Print hazards only; nothing at all when there are none
  --no-probe     Infer from device numbers instead of probing (faster, less reliable)
  --no-color     Disable ANSI colour (also honours the NO_COLOR env var)
  -h, --help     Show this help
  -v, --version  Show the version

EXIT CODES
  0  no hazards found
  1  at least one cross-volume (EXDEV) hazard found
  2  could not run

Two kinds of finding never set exit 1. Cross-volume config directories (%APPDATA%,
~/.local/share) are listed under ADVISORY, because that is simply what a machine
with two drives looks like. Permission and read-only failures are listed under
NOTES, because they are not volume problems.`;

/** Hand-rolled so the package can keep a genuinely empty dependency tree. */
export function parseArgs(argv) {
  const options = {
    cwd: null,
    json: false,
    quiet: false,
    probe: true,
    color: null,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--cwd': {
        const value = argv[i + 1];
        if (!value || value.startsWith('-')) {
          throw new DiagnoseError('--cwd requires a path argument');
        }
        options.cwd = value;
        i += 1;
        break;
      }
      case '--json':
        options.json = true;
        break;
      case '--quiet':
      case '-q':
        options.quiet = true;
        break;
      case '--no-probe':
        options.probe = false;
        break;
      case '--no-color':
      case '--no-colour':
        options.color = false;
        break;
      case '--color':
        options.color = true;
        break;
      case '-h':
      case '--help':
        options.help = true;
        break;
      case '-v':
      case '--version':
        options.version = true;
        break;
      default: {
        if (arg.startsWith('--cwd=')) {
          options.cwd = arg.slice('--cwd='.length);
          if (!options.cwd) throw new DiagnoseError('--cwd requires a path argument');
          break;
        }
        throw new DiagnoseError(`unknown option: ${arg}`);
      }
    }
  }

  return options;
}

function readVersion() {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8'));
    return pkg.version;
  } catch {
    return 'unknown';
  }
}

/** Colour is on only for a real TTY, and NO_COLOR always wins. */
function shouldUseColor(explicit, env, stream) {
  if (explicit !== null) return explicit;
  if (env.NO_COLOR) return false;
  if (env.FORCE_COLOR && env.FORCE_COLOR !== '0') return true;
  return Boolean(stream && stream.isTTY);
}

export function run(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const env = io.env ?? process.env;

  let options;
  try {
    options = parseArgs(argv);
  } catch (err) {
    stderr.write(`exdev-doctor: ${err.message}\n\nRun 'exdev-doctor --help' for usage.\n`);
    return 2;
  }

  if (options.help) {
    stdout.write(HELP + '\n');
    return 0;
  }
  if (options.version) {
    stdout.write(readVersion() + '\n');
    return 0;
  }

  let report;
  try {
    report = diagnose({ cwd: options.cwd ?? undefined, probe: options.probe, env });
  } catch (err) {
    stderr.write(`exdev-doctor: ${err.message}\n`);
    return 2;
  }

  if (options.json) {
    stdout.write(renderJson(report) + '\n');
    return exitCodeFor(report);
  }

  const text = renderText(report, {
    color: shouldUseColor(options.color, env, stdout),
    quiet: options.quiet,
  });
  if (text) stdout.write(text + '\n');

  return exitCodeFor(report);
}
