/**
 * End-to-end smoke check, run in CI on every OS in the matrix.
 *
 * The unit and integration tests run against directories we created ourselves.
 * This runs the real binary against the runner's own workspace: an environment
 * nobody designed for the tool, on a machine whose volume layout we do not
 * control. It asserts the contract rather than a specific verdict, so it is
 * equally valid on a one-volume Linux box and a two-volume Windows runner.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(repoRoot, 'bin', 'exdev-doctor.js');

function fail(message) {
  console.error(`smoke: FAIL - ${message}`);
  process.exit(1);
}

// 1. Every module must parse and link.
const api = await import('../src/index.js');
for (const name of ['diagnose', 'probeRename', 'probePair', 'describeDevice', 'renderText']) {
  if (typeof api[name] !== 'function') fail(`src/index.js does not export ${name}()`);
}
console.log('smoke: all modules import cleanly');

// 2. The real binary, against the real workspace.
const json = spawnSync(process.execPath, [cli, '--json'], {
  encoding: 'utf8',
  cwd: repoRoot,
  timeout: 120000,
});

if (json.error) fail(`could not run the CLI: ${json.error.message}`);
if (![0, 1].includes(json.status)) {
  fail(`unexpected exit code ${json.status}\n${json.stderr}`);
}

let report;
try {
  report = JSON.parse(json.stdout);
} catch (err) {
  fail(`--json did not emit valid JSON: ${err.message}\n${json.stdout.slice(0, 400)}`);
}

if (report.tool !== 'exdev-doctor') fail('report.tool is wrong');
if (report.mode !== 'probe') fail('default mode should be probe');
if (!Array.isArray(report.locations) || report.locations.length === 0) fail('no locations resolved');
if (!report.locations[0].isProject) fail('the project root must lead the report');

const expected = report.hazards.length > 0 ? 1 : 0;
if (json.status !== expected) {
  fail(`exit code ${json.status} does not match ${report.hazards.length} hazards`);
}
console.log(
  `smoke: probed ${report.summary.locations} locations in ${report.durationMs}ms -> ` +
    `${report.summary.hazards} hazards, ${report.summary.advisories} advisories, exit ${json.status}`,
);

// 3. --no-probe must also run, and must never claim to have probed.
const inferred = spawnSync(process.execPath, [cli, '--json', '--no-probe'], {
  encoding: 'utf8',
  cwd: repoRoot,
  timeout: 120000,
});
if (![0, 1].includes(inferred.status)) fail(`--no-probe exited ${inferred.status}`);
const inferredReport = JSON.parse(inferred.stdout);
if (inferredReport.mode !== 'infer') fail('--no-probe should report infer mode');
console.log(`smoke: --no-probe ok (${inferredReport.summary.hazards} hazards)`);

// 4. Nothing may be left behind anywhere the tool touched.
for (const location of report.locations) {
  let entries;
  try {
    entries = fs.readdirSync(location.probedPath);
  } catch {
    continue; // not readable; the probe would have reported that itself
  }
  const leftovers = entries.filter((entry) => entry.startsWith('.exdev-doctor-probe-'));
  if (leftovers.length > 0) {
    fail(`probe files left in ${location.probedPath}: ${leftovers.join(', ')}`);
  }
}
console.log('smoke: no probe files left behind');

// 5. Show the human output in the CI log, on every OS.
const human = spawnSync(process.execPath, [cli], {
  encoding: 'utf8',
  cwd: repoRoot,
  timeout: 120000,
  env: { ...process.env, NO_COLOR: '1' },
});
console.log(`\n--- exdev-doctor on ${process.platform}, node ${process.version} ---`);
console.log(human.stdout.trim());
console.log(`--- exit ${human.status} ---`);

console.log('\nsmoke: PASS');
