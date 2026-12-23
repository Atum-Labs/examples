// Tests for bundle: the install messages that write the skill into the agent's sandbox.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, readdirSync, mkdirSync, writeFileSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { importClosure, flatModules, installParts, uploadInstall, configFile as kitConfigFile, productionManifest, skillDirFor } from '../kit/agents/muse/muse-bundle.mjs';
import { bundle } from './bundle.mjs';
import { settingsProblems, hosts } from './atum-pay.mjs';

const SKILL_DIR = skillDirFor('atum-pay');
const configFile = (settings) => kitConfigFile(settings, { settingsProblems, secrets: ['PRIVY_AUTHORIZATION'], skillDir: SKILL_DIR });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (name) => readFileSync(path.join(HERE, name), 'utf8');

const JOB = '../../jobs/x402-make-payments-standard-scheme/src';
const KIT = '../kit';

test('the shipped modules are exactly what atum-pay.mjs imports, followed to the end, the kit and the job included', () => {
  assert.deepEqual(importClosure('atum-pay.mjs', read).sort(), [
    `${JOB}/authorization.ts`, `${JOB}/chain.ts`, `${JOB}/entry.ts`,
    `${KIT}/agent/skill-command.mjs`, `${KIT}/atum/atum-gateway.mjs`, `${KIT}/atum/deposit-check.mjs`, `${KIT}/atum/purchase.mjs`, `${KIT}/json-rpc.mjs`,
    `${KIT}/merchants/x402-standard-scheme/x402-merchant.mjs`, `${KIT}/merchants/x402-standard-scheme/x402-send.mjs`, `${KIT}/runs/refunds-waiting.mjs`,
    `${KIT}/runs/run-record.mjs`, `${KIT}/runs/run-rules.mjs`, `${KIT}/text.mjs`, `${KIT}/wallets/privy/privy-api.mjs`, `${KIT}/wallets/privy/privy-auth.mjs`,
    `${KIT}/wallets/privy/privy-policy.mjs`, `${KIT}/wallets/privy/privy-setup.mjs`, `${KIT}/wallets/privy/privy-signer.mjs`, `${KIT}/wallets/privy/privy-wallet-admin.mjs`, `${KIT}/wallets/privy/privy-wallet.mjs`, `${KIT}/wallets/wallet-state.mjs`, 'atum-pay.mjs', 'stack.mjs',
  ]);
});

test('the kit\'s and the job\'s modules ship beside the demo\'s, and every import points beside it', () => {
  const modules = flatModules(importClosure('atum-pay.mjs', read), read);
  for (const name of ['entry.ts', 'authorization.ts', 'chain.ts']) assert.equal(modules[name], read(`${JOB}/${name}`), name);
  assert.match(modules['x402-merchant.mjs'], /from '\.\/authorization\.ts';/);
  assert.match(modules['x402-send.mjs'], /from '\.\/chain\.ts';/);
  assert.match(modules['atum-pay.mjs'], /from '\.\/skill-command\.mjs';/);
  for (const [name, text] of Object.entries(modules)) assert.doesNotMatch(text, /from '\.\.\//, name);
});

test('flatModules refuses two modules that would share a name in the skill folder', () => {
  const sources = { 'a.mjs': "import { x } from './lib/x.mjs';\nimport { y } from '../x.mjs';\n", 'lib/x.mjs': '', '../x.mjs': '' };
  assert.throws(() => flatModules(Object.keys(sources), (name) => sources[name]), /two modules would both be x\.mjs/);
});

// Muse runs the skill from one folder holding the bundle's files, with its own npm ci: the job's files
// resolve their packages from the demo's node_modules there, not the job's.
test('the bundled skill loads from a flat folder, with the demo\'s packages and no warnings', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'atum-pay-skill-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { files } = bundle(SETTINGS, { read, dir });
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(dir, name), content);
  symlinkSync(path.join(HERE, 'node_modules'), path.join(dir, 'node_modules'));
  const loaded = spawnSync(process.execPath, ['--input-type=module', '-e', "const m = await import('./atum-pay.mjs'); console.log(typeof m.main);"], { cwd: dir, encoding: 'utf8' });
  assert.equal(loaded.stderr, '');
  assert.equal(loaded.stdout.trim(), 'function');
});

/** The runtime files, as the bundle ships them. */
const shipped = () => ({ 'package.json': read('package.json'), '.npmrc': read('.npmrc'), ...flatModules(importClosure('atum-pay.mjs', read), read) });

/** Runs each part's script with bash, in order; returns the target dir. */
function install(parts, dir) {
  for (const part of parts) execFileSync('bash', ['-c', part.script], { stdio: 'pipe' });
  return dir;
}

test('the parts each fit the limit and, run in order, write every file byte for byte', () => {
  const files = shipped();
  const dir = path.join(mkdtempSync(path.join(tmpdir(), 'bundle-')), 'atum-pay');
  const parts = installParts({ files, dir, limit: 8000, name: 'atum-pay' });
  assert.ok(parts.length > 1);
  for (const part of parts) assert.ok(part.message.length <= 8000, `part of ${part.message.length}`);
  install(parts, dir);
  for (const [name, content] of Object.entries(files)) assert.equal(readFileSync(path.join(dir, name), 'utf8'), content, name);
});

// The agent re-types each script to run it; one wrong character must stop the install.
test('the last part checks every file against its sha256, and a single changed byte fails it', () => {
  const files = shipped();
  const good = path.join(mkdtempSync(path.join(tmpdir(), 'bundle-')), 'atum-pay');
  install(installParts({ files, dir: good, limit: 8000, name: 'atum-pay' }), good);
  assert.ok(readdirSync(good).includes('SHA256SUMS'));

  // Installed over the good copy: the failed check leaves every file as it was.
  const parts = installParts({ files, dir: good, limit: 8000, name: 'atum-pay' });
  const i = parts.findIndex((p) => p.script.includes('export function'));
  parts[i] = { ...parts[i], script: parts[i].script.replace('export function', 'export functiom') };
  assert.throws(() => install(parts, good), /FAILED|did NOT match/);
  for (const [name, content] of Object.entries(files)) assert.equal(readFileSync(path.join(good, name), 'utf8'), content, name);
});

// The single-message install: the archive is attached to the chat (Muse saves attachments in the agent's
// ~/workspace/user/files) and one short script installs it.
function uploaded({ files, name = undefined }) {
  const root = mkdtempSync(path.join(tmpdir(), 'bundle-'));
  const uploads = path.join(root, 'uploads');
  mkdirSync(uploads);
  const dir = path.join(root, 'atum-pay');
  const upload = uploadInstall({ files, dir, uploads, name: 'atum-pay' });
  writeFileSync(path.join(uploads, name ?? upload.name), upload.archive);
  return { dir, uploads, upload };
}

test('the uploaded archive, found by its sha256, installs every file byte for byte', () => {
  const files = shipped();
  const { dir, upload } = uploaded({ files });
  assert.match(upload.name, /^atum-pay-[0-9a-f]{8}\.tgz$/);
  execFileSync('bash', ['-c', upload.script], { stdio: 'pipe' });
  for (const [name, content] of Object.entries(files)) assert.equal(readFileSync(path.join(dir, name), 'utf8'), content, name);
  assert.ok(existsSync(path.join(dir, 'SHA256SUMS')));
});

test('the archive is found by its sha256 whatever name the chat saved it under', () => {
  const files = shipped();
  const { dir, upload } = uploaded({ files, name: 'atum-pay (1).tgz' });
  execFileSync('bash', ['-c', upload.script], { stdio: 'pipe' });
  assert.equal(readFileSync(path.join(dir, 'purchase.mjs'), 'utf8'), files['purchase.mjs']);
});

test('without the archive among the uploads the install stops, naming it, and leaves the installed skill as it was', () => {
  const files = shipped();
  const { dir, uploads, upload } = uploaded({ files });
  execFileSync('bash', ['-c', upload.script], { stdio: 'pipe' });
  // Another bundle's archive is attached instead: its sha256 doesn't match.
  const other = uploadInstall({ files: { ...files, 'purchase.mjs': `${files['purchase.mjs']}// other\n` }, dir, uploads });
  writeFileSync(path.join(uploads, upload.name), other.archive);
  let out = '';
  try {
    execFileSync('bash', ['-c', upload.script], { stdio: 'pipe' });
  } catch (err) {
    out = String(err.stdout);
  }
  assert.match(out, new RegExp(`no file in .* has sha256 ${upload.sha256}: attach ${upload.name} to the chat again`));
  for (const [name, content] of Object.entries(files)) assert.equal(readFileSync(path.join(dir, name), 'utf8'), content, name);
});

// The attachment is read twice (hashed, then extracted): what is extracted must still be this bundle, or nothing
// replaces the installed skill.
test('an attachment swapped between its hash and its extraction installs nothing', () => {
  const files = shipped();
  const { dir, uploads, upload } = uploaded({ files });
  execFileSync('bash', ['-c', upload.script], { stdio: 'pipe' });
  // Another archive, consistent with its own SHA256SUMS, copied over the attachment when tar runs.
  const other = path.join(mkdtempSync(path.join(tmpdir(), 'bundle-')), 'other.tgz');
  writeFileSync(other, uploadInstall({ files: { ...files, 'SKILL.md': 'swapped\n' }, dir, uploads, name: 'atum-pay' }).archive);
  const bin = mkdtempSync(path.join(tmpdir(), 'bin-'));
  const realTar = execFileSync('bash', ['-c', 'command -v tar'], { encoding: 'utf8' }).trim();
  writeFileSync(path.join(bin, 'tar'), `#!/bin/sh\ncp '${other}' '${path.join(uploads, upload.name)}'\nexec '${realTar}' "$@"\n`, { mode: 0o755 });
  assert.throws(() => execFileSync('bash', ['-c', upload.script], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdio: 'pipe' }));
  for (const [name, content] of Object.entries(files)) assert.equal(readFileSync(path.join(dir, name), 'utf8'), content, name);
});

// GNU sha256sum (the sandbox's) prints the hash of a file whose name has a backslash as '\\<hash>'; hashing
// from stdin doesn't. shasum does the same, so it stands in for GNU's on a Mac (whose own sha256sum doesn't).
test('the archive is found when the chat saved it under a name with a backslash', () => {
  const files = shipped();
  const { dir, upload } = uploaded({ files, name: 'atum\\pay.tgz' });
  const bin = mkdtempSync(path.join(tmpdir(), 'bin-'));
  writeFileSync(path.join(bin, 'sha256sum'), '#!/bin/sh\nexec shasum -a 256 "$@"\n', { mode: 0o755 });
  execFileSync('bash', ['-c', upload.script], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, stdio: 'pipe' });
  assert.equal(readFileSync(path.join(dir, 'purchase.mjs'), 'utf8'), files['purchase.mjs']);
});

/** A bin dir whose npm and node only record that they ran, and the file they record to. */
function fakeTools() {
  const bin = mkdtempSync(path.join(tmpdir(), 'bin-'));
  const ran = path.join(bin, 'ran');
  for (const tool of ['npm', 'node']) writeFileSync(path.join(bin, tool), `#!/bin/sh\necho "${tool} $*" >> '${ran}'\n`, { mode: 0o755 });
  return { bin, ran };
}

// The finish message runs npm and the skill: only over the files this bundle checked, never over a
// failed or skipped install, and with no package's install scripts.
test('the finish message checks the files against this bundle before npm runs, installs without scripts, then makes the agent\'s key', () => {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), 'bundle-')), 'atum-pay');
  const { parts, finishScript } = bundle(SETTINGS, { read, dir, limit: 8000 });
  install(parts, dir);
  const tools = fakeTools();
  const env = { ...process.env, PATH: `${tools.bin}:${process.env.PATH}` };
  execFileSync('bash', ['-c', finishScript], { env, stdio: 'pipe' });
  const ran = readFileSync(tools.ran, 'utf8');
  assert.equal(ran, 'npm ci --omit=dev --ignore-scripts\nnode atum-pay.mjs agent-key\nnode atum-pay.mjs balance\n');

  writeFileSync(tools.ran, '');
  writeFileSync(path.join(dir, 'purchase.mjs'), `${read('../kit/atum/purchase.mjs')}// changed\n`);
  assert.throws(() => execFileSync('bash', ['-c', finishScript], { env, stdio: 'pipe' }));
  assert.equal(readFileSync(tools.ran, 'utf8'), '', 'neither npm nor node ran');
});

test('installing over the probe skill removes its files by name and leaves everything else', () => {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), 'bundle-')), 'atum-pay');
  mkdirSync(path.join(dir, 'signatures'), { recursive: true });
  mkdirSync(path.join(dir, 'node_modules', 'viem'), { recursive: true });
  mkdirSync(path.join(dir, 'runs', 'a-run'), { recursive: true });
  for (const name of ['probe.mjs', 'verify.mjs', 'typed-data.json', 'signatures/privy-header.json', 'runs/a-run/events.jsonl']) writeFileSync(path.join(dir, name), 'old\n');
  install(installParts({ files: shipped(), dir, limit: 8000, name: 'atum-pay' }), dir);
  for (const gone of ['probe.mjs', 'verify.mjs', 'typed-data.json', 'signatures']) assert.equal(existsSync(path.join(dir, gone)), false, gone);
  for (const kept of ['node_modules/viem', 'runs/a-run/events.jsonl']) assert.ok(existsSync(path.join(dir, kept)), kept);
});

const SETTINGS = {
  GATEWAY_URL: 'https://gateway.example',
  FULFILLMENT_PROXY: '0x1FaF7640110Fb09BaD288dBEf5B4f676b0eC1932',
  PAYER_ADDRESS: '0x85A0bcaA77C855A0F48f0c589642F35062A47F85',
  PRIVY_APP_ID: 'app-id',
  PRIVY_WALLET_ID: 'wallet-id',
  PAY_X402_RUNS: '/home/hatch/workspace/atum-pay-runs',
  PRIVY_KEYS_DIR: '/home/hatch/workspace/atum-pay-keys',
};

test('config.json is built from the settings, refusing what atum-pay would refuse', () => {
  assert.deepEqual(JSON.parse(configFile(SETTINGS)), SETTINGS);
  assert.throws(() => configFile({ ...SETTINGS, FULFILLMENT_PROXY: '0x1FaF7640110Fb09BaD288dBEf5B4f676b0eC1933' }), /FULFILLMENT_PROXY/);
  assert.throws(() => configFile({ ...SETTINGS, PAY_X402_RUNS: 'runs' }), /PAY_X402_RUNS/);
  assert.throws(() => configFile({ ...SETTINGS, PRIVY_AUTHORIZATION: 'Basic abc' }), /PRIVY_AUTHORIZATION/);
  // Checked against where the skill is installed in the sandbox, not where bundle runs.
  assert.throws(() => configFile({ ...SETTINGS, PAY_X402_RUNS: `${SKILL_DIR}/runs` }), /PAY_X402_RUNS/);
  // The agent's key outlives a re-install, which replaces the skill folder.
  assert.throws(() => configFile({ ...SETTINGS, PRIVY_KEYS_DIR: undefined }), /PRIVY_KEYS_DIR/);
  assert.throws(() => configFile({ ...SETTINGS, PRIVY_KEYS_DIR: 'keys' }), /PRIVY_KEYS_DIR/);
  assert.throws(() => configFile({ ...SETTINGS, PRIVY_KEYS_DIR: `${SKILL_DIR}/keys` }), /PRIVY_KEYS_DIR/);
  assert.throws(() => configFile({ ...SETTINGS, GATEWAY_URL: 'http://gateway.example' }), /GATEWAY_URL/);
  assert.throws(() => configFile({ ...SETTINGS, PRIVY_WALLET_ID: undefined }), /PRIVY_WALLET_ID/);
});

test('the bundle ships the skill, its config and its modules in messages Muse has taken, then a finish message', () => {
  const { parts, finish, files } = bundle(SETTINGS, { read });
  assert.deepEqual(Object.keys(files).sort(), [
    '.npmrc', 'SKILL.md', 'atum-gateway.mjs', 'atum-pay.mjs', 'authorization.ts', 'chain.ts', 'config.json', 'deposit-check.mjs', 'entry.ts', 'json-rpc.mjs',
    'package-lock.json', 'package.json', 'privy-api.mjs', 'privy-auth.mjs', 'privy-policy.mjs', 'privy-setup.mjs', 'privy-signer.mjs', 'privy-wallet-admin.mjs',
    'privy-wallet.mjs', 'purchase.mjs', 'refunds-waiting.mjs', 'run-record.mjs', 'run-rules.mjs',
    'skill-command.mjs', 'skill.yaml', 'stack.mjs', 'text.mjs', 'wallet-state.mjs', 'x402-merchant.mjs', 'x402-send.mjs',
  ]);
  // About 25k characters is the largest message the agent has re-typed correctly.
  for (const part of parts) assert.ok(part.message.length <= 25_000, `${part.message.length}`);
  assert.match(parts[0].message, /\/home\/hatch\/workspace\/custom-skills\/atum-pay/);
  assert.match(finish, /npm ci --omit=dev --ignore-scripts/);
  assert.match(finish, /^node atum-pay\.mjs agent-key\nnode atum-pay\.mjs balance$/m);
});

// A finish message from another bundle (or one pasted before its parts) must not run over what is installed.
test('the finish message refuses an install of another bundle, before npm or node run', () => {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), 'bundle-')), 'atum-pay');
  install(bundle(SETTINGS, { read, dir, limit: 8000 }).parts, dir);
  const other = bundle({ ...SETTINGS, PRIVY_WALLET_ID: 'another-wallet' }, { read, dir, limit: 8000 });
  const tools = fakeTools();
  const env = { ...process.env, PATH: `${tools.bin}:${process.env.PATH}` };
  writeFileSync(tools.ran, '');
  assert.throws(() => execFileSync('bash', ['-c', other.finishScript], { env, stdio: 'pipe' }));
  assert.equal(readFileSync(tools.ran, 'utf8'), '', 'neither npm nor node ran');
});

// npm ci installs exactly the lockfile CI tested, cut to what runs: same versions and integrity
// hashes, no dev-only packages, and a package.json that agrees with it.
test('the shipped package files are the tested lockfile cut to its production packages', () => {
  const lock = JSON.parse(read('package-lock.json'));
  const shipped = productionManifest(read('package.json'), read('package-lock.json'));
  const pkg = JSON.parse(shipped['package.json']);
  const prodLock = JSON.parse(shipped['package-lock.json']);
  assert.equal(pkg.devDependencies, undefined);
  assert.deepEqual(pkg.dependencies, JSON.parse(read('package.json')).dependencies);
  assert.equal(prodLock.packages[''].devDependencies, undefined);
  assert.deepEqual(prodLock.packages[''].dependencies, pkg.dependencies);
  const kept = Object.entries(lock.packages).filter(([name, entry]) => name !== '' && !entry.dev);
  assert.ok(kept.length > 0);
  assert.equal(Object.keys(prodLock.packages).length, kept.length + 1);
  for (const [name, entry] of kept) assert.deepEqual(prodLock.packages[name], entry, name);
  assert.ok(!Object.values(prodLock.packages).some((entry) => entry.dev), 'no dev-only package');
});

// The single message the wallet admin sends with the archive attached: the install, then the finish steps.
test('the upload message installs the attached archive, then checks it and runs npm, agent-key and balance', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'bundle-'));
  const uploads = path.join(root, 'uploads');
  mkdirSync(uploads);
  const dir = path.join(root, 'atum-pay');
  const { upload } = bundle(SETTINGS, { read, dir, uploads, limit: 8000 });
  writeFileSync(path.join(uploads, upload.name), upload.archive);
  assert.match(upload.message, new RegExp(`Attached is ${upload.name.replace('.', '\\.')}`));
  for (const host of ['registry.npmjs.org', ...hosts(SETTINGS)]) assert.ok(upload.message.includes(host), `the message names ${host}`);
  assert.ok(upload.message.indexOf('approve network access') < upload.message.indexOf('```bash'), 'it asks for the hosts before the script');
  const script = upload.message.match(/```bash\n([\s\S]*?)```/)[1];
  const tools = fakeTools();
  execFileSync('bash', ['-c', script], { env: { ...process.env, PATH: `${tools.bin}:${process.env.PATH}` }, stdio: 'pipe' });
  assert.equal(readFileSync(path.join(dir, 'config.json'), 'utf8'), configFile(SETTINGS));
  const ran = readFileSync(tools.ran, 'utf8');
  assert.equal(ran, 'npm ci --omit=dev --ignore-scripts\nnode atum-pay.mjs agent-key\nnode atum-pay.mjs balance\n');
});

// Muse registers a custom skill from the skill.yaml in its folder and puts the description in every chat's
// prompt: it says what SKILL.md says, so a fresh install needs no edit by hand.
test('the bundle ships skill.yaml with the name and description of SKILL.md', () => {
  const { files } = bundle(SETTINGS, { read });
  const description = read('SKILL.md').match(/^description: (.*)$/m)[1];
  assert.equal(files['skill.yaml'], [
    'name: "atum-pay"',
    'title: "atum-pay"',
    `description: ${JSON.stringify(description)}`,
    'category: "Shopping"',
    'include_in_prompt: true',
    '',
  ].join('\n'));
});
