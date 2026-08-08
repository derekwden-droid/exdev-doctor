import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { parseArgs } from '../src/cli.js';
import { DiagnoseError } from '../src/diagnose.js';
import { cliPath, repoRoot, mkdtemp, rmrf } from './helpers.js';

const ESC = String.fromCharCode(27);

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    encoding: 'utf8',
    cwd: options.cwd ?? repoRoot,
    env: { ...process.env, ...options.env },
    timeout: 120000,
  });
}

test('--help exits 0 and documents usage', () => {
  const result = runCli(['--help']);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /USAGE/);
  assert.match(result.stdout, /EXIT CODES/);
});

test('every flag listed in --help is actually accepted by the parser', () => {
  const help = runCli(['--help']).stdout;
  const optionsBlock = help.split('OPTIONS')[1].split('EXIT CODES')[0];

  const flags = [...new Set(optionsBlock.match(/(?:^|[\s,])(--?[a-z][a-z-]*)/gm) ?? [])].map((m) =>
    m.trim().replace(/^,/, '').trim(),
  );

  assert.ok(flags.length >= 7, `expected the documented flags, found ${flags.join(' ')}`);

  for (const flag of flags) {
    const argv = flag === '--cwd' ? [flag, repoRoot] : [flag];
    assert.doesNotThrow(() => parseArgs(argv), `documented flag ${flag} is not implemented`);
  }
});

test('--version prints the version from package.json', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const result = runCli(['--version']);
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), pkg.version);
});

test('an unknown flag exits 2 and says so on stderr', () => {
  const result = runCli(['--nope']);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown option: --nope/);
  assert.equal(result.stdout, '');
});

test('--cwd without a value exits 2', () => {
  const result = runCli(['--cwd']);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--cwd requires a path/);
});

test('--cwd pointing at a missing directory exits 2', () => {
  const result = runCli(['--cwd', path.join(repoRoot, 'no-such-directory')]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /cannot read project root/);
});

test('--cwd pointing at a file exits 2', () => {
  const result = runCli(['--cwd', path.join(repoRoot, 'package.json')]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /not a directory/);
});

test('parseArgs accepts --cwd=<path> as well as --cwd <path>', () => {
  assert.equal(parseArgs(['--cwd=/tmp/x']).cwd, '/tmp/x');
  assert.equal(parseArgs(['--cwd', '/tmp/x']).cwd, '/tmp/x');
  assert.throws(() => parseArgs(['--cwd=']), DiagnoseError);
});

test('parseArgs defaults to probing, and --no-probe turns it off', () => {
  assert.equal(parseArgs([]).probe, true);
  assert.equal(parseArgs(['--no-probe']).probe, false);
});

test('--json emits parseable JSON with the documented shape', () => {
  const dir = mkdtemp();
  try {
    const result = runCli(['--json', '--cwd', dir]);

    const report = JSON.parse(result.stdout);
    assert.equal(report.tool, 'exdev-doctor');
    assert.equal(report.mode, 'probe');
    for (const key of ['locations', 'hazards', 'advisories', 'notes']) {
      assert.ok(Array.isArray(report[key]), `${key} should be an array`);
    }
    assert.equal(typeof report.summary.hazards, 'number');
    assert.equal(report.projectRoot, path.resolve(dir));

    // The contract, stated environment-independently: the exit code tracks the
    // hazard count. A CI runner whose temp dir really is on another volume must
    // still pass this.
    assert.equal(result.status, report.hazards.length > 0 ? 1 : 0);
  } finally {
    rmrf(dir);
  }
});

test('--quiet prints nothing at all when there are no hazards', () => {
  const dir = mkdtemp();
  try {
    const report = JSON.parse(runCli(['--json', '--cwd', dir]).stdout);
    const result = runCli(['--quiet', '--cwd', dir]);

    if (report.hazards.length === 0) {
      assert.equal(result.stdout, '', 'quiet mode must be silent when there is nothing to report');
      assert.equal(result.status, 0);
    } else {
      assert.match(result.stdout, /HAZARDS/);
      assert.doesNotMatch(result.stdout, /COMPONENT/, 'quiet mode must still drop the table');
      assert.equal(result.status, 1);
    }
  } finally {
    rmrf(dir);
  }
});

test('colour is emitted when forced and suppressed by --no-color', () => {
  const dir = mkdtemp();
  try {
    const coloured = runCli(['--cwd', dir], { env: { FORCE_COLOR: '1', NO_COLOR: '' } });
    const plain = runCli(['--cwd', dir, '--no-color'], { env: { FORCE_COLOR: '1', NO_COLOR: '' } });

    assert.ok(coloured.stdout.includes(ESC), 'FORCE_COLOR should produce ANSI codes');
    assert.ok(!plain.stdout.includes(ESC), '--no-color must suppress every ANSI code');
  } finally {
    rmrf(dir);
  }
});

test('NO_COLOR is honoured without any flag', () => {
  const dir = mkdtemp();
  try {
    const result = runCli(['--cwd', dir], { env: { NO_COLOR: '1' } });
    assert.ok(!result.stdout.includes(ESC));
  } finally {
    rmrf(dir);
  }
});

test('the CLI leaves no probe files in the directory it inspected', () => {
  const dir = mkdtemp();
  try {
    runCli(['--cwd', dir]);
    const leftovers = fs.readdirSync(dir).filter((f) => f.startsWith('.exdev-doctor-probe-'));
    assert.deepEqual(leftovers, []);
  } finally {
    rmrf(dir);
  }
});
