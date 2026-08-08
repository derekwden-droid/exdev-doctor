import test from 'node:test';
import assert from 'node:assert/strict';

import { renderText, renderJson, wrap } from '../src/report.js';
import { adviceFor, severityFor, HAZARD, ADVISORY } from '../src/advice.js';

const ESC = String.fromCharCode(27);

function fakeReport(overrides = {}) {
  return {
    tool: 'exdev-doctor',
    mode: 'probe',
    platform: 'linux',
    node: 'v20.0.0',
    durationMs: 3,
    projectRoot: '/project',
    projectDevice: { label: 'dev:1', dev: 1, root: '/' },
    locations: [
      {
        id: 'project',
        ids: ['project'],
        label: 'project root',
        sources: ['cwd'],
        path: '/project',
        isProject: true,
        status: 'OK',
        device: { label: 'dev:1' },
        symlink: null,
        viaAncestor: false,
        probedPath: '/project',
      },
    ],
    hazards: [],
    advisories: [],
    notes: [],
    summary: { locations: 1, hazards: 0, advisories: 0, ok: 0, unwritable: 0, errors: 0, unknown: 0 },
    ...overrides,
  };
}

const hazard = {
  component: 'npm cache',
  id: 'npm-cache',
  ids: ['npm-cache'],
  path: '/home/u/.npm',
  device: 'dev:2',
  projectDevice: 'dev:1',
  code: 'EXDEV',
  severity: HAZARD,
  consequence: 'npm moves packages out of its cache.',
  fixes: ['npm config set cache "/project/.cache/npm"'],
};

test('wrap never splits a token, so commands stay copy-pasteable', () => {
  const longPath = '"/some/very/long/path/that/exceeds/the/width"';
  const lines = wrap(`npm config set cache ${longPath}`, 20);

  assert.deepEqual(lines, ['npm config set cache', longPath]);
  // The token is longer than the width and must survive intact anyway.
  assert.ok(longPath.length > 20);
  assert.equal(lines.join(' '), `npm config set cache ${longPath}`);
});

test('wrap preserves explicit newlines', () => {
  assert.deepEqual(wrap('a\nb', 40), ['a', 'b']);
});

test('wrap handles an empty string', () => {
  assert.deepEqual(wrap('', 10), ['']);
});

test('a clean report says so and mentions no hazards', () => {
  const text = renderText(fakeReport(), { color: false });
  assert.match(text, /No hazards\./);
  assert.match(text, /COMPONENT/);
  assert.doesNotMatch(text, /HAZARDS/);
});

test('a clean report in quiet mode prints absolutely nothing', () => {
  assert.equal(renderText(fakeReport(), { color: false, quiet: true }), '');
});

test('hazards are rendered with their consequence and fix', () => {
  const text = renderText(fakeReport({ hazards: [hazard] }), { color: false });
  assert.match(text, /HAZARDS \(1\)/);
  assert.match(text, /npm cache/);
  assert.match(text, /npm moves packages out of its cache\./);
  assert.match(text, /npm config set cache/);
});

test('quiet mode prints hazards but drops the table and advisories', () => {
  const text = renderText(fakeReport({ hazards: [hazard], advisories: [{ ...hazard, severity: ADVISORY, component: 'APPDATA' }] }), {
    color: false,
    quiet: true,
  });
  assert.match(text, /HAZARDS \(1\)/);
  assert.doesNotMatch(text, /COMPONENT/);
  assert.doesNotMatch(text, /ADVISORY/);
});

test('advisories are reported separately and framed as not-a-problem', () => {
  const advisory = { ...hazard, component: 'APPDATA', id: 'appdata', ids: ['appdata'], severity: ADVISORY };
  const text = renderText(fakeReport({ advisories: [advisory] }), { color: false });

  assert.match(text, /No hazards\./);
  assert.match(text, /ADVISORY \(1\)/);
  assert.match(text, /Exit code is unaffected/);
  assert.doesNotMatch(text, /HAZARDS/);
});

test('infer mode says out loud that it did not measure anything', () => {
  const text = renderText(fakeReport({ mode: 'infer' }), { color: false });
  assert.match(text, /not measured/);
});

test('colour is entirely absent when disabled', () => {
  const text = renderText(fakeReport({ hazards: [hazard] }), { color: false });
  assert.ok(!text.includes(ESC));
});

test('colour is present when enabled', () => {
  const text = renderText(fakeReport({ hazards: [hazard] }), { color: true });
  assert.ok(text.includes(ESC));
});

test('rendered output is pure ASCII so legacy consoles do not mangle it', () => {
  const advisory = { ...hazard, component: 'APPDATA', id: 'appdata', ids: ['appdata'], severity: ADVISORY };
  const text = renderText(fakeReport({ hazards: [hazard], advisories: [advisory] }), { color: false });
  // eslint-disable-next-line no-control-regex
  const nonAscii = text.match(/[^\x00-\x7F]/g);
  assert.equal(nonAscii, null, `non-ASCII in output: ${nonAscii}`);
});

test('every advice string the tool can emit is pure ASCII', () => {
  const ids = [
    'os-tmpdir', 'env-temp', 'env-tmpdir', 'npm-cache', 'npm-prefix', 'pnpm-store',
    'yarn-cache', 'node-modules', 'appdata', 'localappdata', 'xdg-data-home',
    'xdg-cache-home', 'build-next', 'build-dist', 'build-build', 'something-else',
  ];

  for (const platform of ['win32', 'linux']) {
    for (const id of ids) {
      const location = { id, ids: [id], label: id, symlink: null };
      const advice = adviceFor(location, { projectRoot: platform === 'win32' ? 'F:\\app' : '/home/u/app', platform });
      const blob = [advice.consequence, ...advice.fixes].join(' ');
      assert.equal(blob.match(/[^\x00-\x7F]/g), null, `non-ASCII advice for ${id} on ${platform}`);
      assert.ok(advice.consequence.length > 0, `${id} needs a consequence`);
      assert.ok(advice.fixes.length > 0, `${id} needs a fix`);
    }
  }
});

test('config directories are advisories; everything else is a hazard', () => {
  for (const id of ['appdata', 'localappdata', 'xdg-data-home', 'xdg-cache-home']) {
    assert.equal(severityFor({ id, ids: [id] }), ADVISORY, `${id} should be advisory`);
  }
  for (const id of ['os-tmpdir', 'npm-cache', 'npm-prefix', 'pnpm-store', 'yarn-cache', 'node-modules']) {
    assert.equal(severityFor({ id, ids: [id] }), HAZARD, `${id} should be a hazard`);
  }
});

test('a row merging a config dir with a real component is treated as a hazard', () => {
  // If %APPDATA% and the npm prefix ever resolve to the same directory, the
  // stricter verdict has to win.
  assert.equal(severityFor({ id: 'npm-prefix', ids: ['npm-prefix', 'appdata'] }), HAZARD);
});

test('fix commands are platform-appropriate', () => {
  const win = adviceFor({ id: 'os-tmpdir', ids: ['os-tmpdir'], symlink: null }, { projectRoot: 'F:\\app', platform: 'win32' });
  assert.ok(win.fixes.some((f) => f.includes('$env:TEMP')), 'Windows advice should use PowerShell syntax');

  const posix = adviceFor({ id: 'os-tmpdir', ids: ['os-tmpdir'], symlink: null }, { projectRoot: '/home/u/app', platform: 'linux' });
  assert.ok(posix.fixes.some((f) => f.includes('TMPDIR')), 'POSIX advice should use TMPDIR');
  assert.ok(!posix.fixes.some((f) => f.includes('setx')), 'POSIX advice must not mention setx');
});

test('renderJson round-trips', () => {
  const report = fakeReport({ hazards: [hazard] });
  assert.deepEqual(JSON.parse(renderJson(report)), report);
});
