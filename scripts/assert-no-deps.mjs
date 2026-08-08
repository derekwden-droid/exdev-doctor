/**
 * Enforce the zero-dependency claim in CI.
 *
 * A diagnostic tool that drags in a dependency tree undercuts its own argument:
 * you cannot credibly diagnose someone's toolchain while adding forty packages
 * to it. The README states this, so CI has to be the thing that keeps it true
 * rather than a promise that quietly rots.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));

const problems = [];

for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']) {
  const names = Object.keys(pkg[field] ?? {});
  if (names.length > 0) {
    problems.push(`package.json declares ${field}: ${names.join(', ')}`);
  }
}

// Anything imported must come from node: itself or from inside this package.
const sourceDirs = ['src', 'bin', 'scripts', 'test'];
const importPattern = /(?:^|\s)(?:import|export)[\s\S]*?from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

for (const dir of sourceDirs) {
  const full = path.join(repoRoot, dir);
  if (!fs.existsSync(full)) continue;

  for (const entry of fs.readdirSync(full)) {
    if (!entry.endsWith('.js') && !entry.endsWith('.mjs')) continue;

    const source = fs.readFileSync(path.join(full, entry), 'utf8');
    for (const match of source.matchAll(importPattern)) {
      const specifier = match[1] ?? match[2];
      if (!specifier) continue;
      const isNodeBuiltin = specifier.startsWith('node:');
      const isRelative = specifier.startsWith('.') || specifier.startsWith('/');
      if (!isNodeBuiltin && !isRelative) {
        problems.push(`${dir}/${entry} imports a third-party module: ${specifier}`);
      }
    }
  }
}

if (problems.length > 0) {
  console.error('assert-no-deps: FAIL');
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

console.log('assert-no-deps: PASS (no declared dependencies, no third-party imports)');
