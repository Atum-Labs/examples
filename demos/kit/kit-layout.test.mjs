// Tests for the kit's layout, the rules every demo built from it relies on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const KIT = path.dirname(fileURLToPath(import.meta.url));
const DEMOS = path.dirname(KIT);
const JOBS = path.join(DEMOS, '..', 'jobs');

/** The files under `dir`, relative to it, skipping node_modules. */
function walk(dir, rel = '') {
  return readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules') return [];
    const name = path.join(rel, entry.name);
    return entry.isDirectory() ? walk(dir, name) : [name];
  });
}

const kitModules = () => walk(KIT).filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs') && !f.startsWith(`test${path.sep}`));

// A bundler that ships a demo as one flat folder, as an agent skill is shipped, refuses two modules with
// one name, so a clash would only surface when some demo first imports both.
test('every kit module has a name no other kit module or job module has', () => {
  const kitNames = kitModules().map((f) => path.basename(f));
  assert.deepEqual(kitNames.filter((name, i) => kitNames.indexOf(name) !== i), []);
  const jobNames = new Set(
    readdirSync(JOBS).flatMap((job) => (existsSync(path.join(JOBS, job, 'src')) ? walk(path.join(JOBS, job, 'src')).map((f) => path.basename(f)) : [])),
  );
  assert.deepEqual(kitNames.filter((name) => jobNames.has(name)), []);
});

// Each demo installs its own node_modules and the kit resolves the demo's once shipped: a version that
// differs would test one package and ship another.
test('every demo that imports the kit pins the kit\'s packages at the kit\'s versions', () => {
  const kitPkg = JSON.parse(readFileSync(path.join(KIT, 'package.json'), 'utf8'));
  const kitLock = JSON.parse(readFileSync(path.join(KIT, 'package-lock.json'), 'utf8'));
  const demos = readdirSync(DEMOS, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name !== 'kit' && existsSync(path.join(DEMOS, d.name, 'package.json')))
    .filter((d) => walk(path.join(DEMOS, d.name)).some((f) => f.endsWith('.mjs') && readFileSync(path.join(DEMOS, d.name, f), 'utf8').includes("from '../kit/")));
  assert.ok(demos.length > 0, 'at least one demo imports the kit');
  for (const { name } of demos) {
    const pkg = JSON.parse(readFileSync(path.join(DEMOS, name, 'package.json'), 'utf8'));
    const lock = JSON.parse(readFileSync(path.join(DEMOS, name, 'package-lock.json'), 'utf8'));
    for (const [dep, version] of Object.entries(kitPkg.dependencies)) {
      assert.equal(pkg.dependencies?.[dep], version, `${name}: ${dep}`);
      assert.equal(lock.packages[`node_modules/${dep}`]?.version, kitLock.packages[`node_modules/${dep}`].version, `${name}: ${dep} in package-lock.json`);
    }
  }
});

// The kit imports the job's entry.ts and authorization.ts, which resolve their packages from the job's
// node_modules: a version that differs would run two copies of one package in a purchase.
test('the kit pins every package it shares with the job it imports at the job\'s version', () => {
  const kitPkg = JSON.parse(readFileSync(path.join(KIT, 'package.json'), 'utf8'));
  const jobPkg = JSON.parse(readFileSync(path.join(JOBS, 'x402-make-payments-standard-scheme', 'package.json'), 'utf8'));
  for (const [dep, version] of Object.entries(kitPkg.dependencies)) {
    if (jobPkg.dependencies?.[dep]) assert.equal(version, jobPkg.dependencies[dep], dep);
  }
});

// The kit is the same for every stack: what differs (chains, tokens, caps, names) comes from the demo.
test('no kit module imports from a demo', () => {
  for (const file of kitModules()) {
    const text = readFileSync(path.join(KIT, file), 'utf8');
    for (const [, spec] of text.matchAll(/from '(\.[^']+)'/g)) {
      const target = path.resolve(KIT, path.dirname(file), spec);
      assert.ok(target.startsWith(`${KIT}${path.sep}`) || target.startsWith(`${path.resolve(JOBS)}${path.sep}`), `${file} imports ${spec}`);
    }
  }
});
