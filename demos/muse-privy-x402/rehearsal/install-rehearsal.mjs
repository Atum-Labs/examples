// Rehearsal of the skill's install, as the agent runs it, in the agent sandbox's Node and npm:
// the uploaded archive with its one script, and the bundle's part scripts with its finish script, each run as
// root in a fresh docker node:24.22.1 with npm 10.9.4, into the sandbox's skill folder. Each checks every file's
// sha256, runs `npm ci --omit=dev --ignore-scripts` and `node atum-pay.mjs balance` (a read of the demo wallet on
// Arbitrum mainnet). Then `npm ls` checks the installed tree.
//
// CI's npm is node 24's npm 11, which accepts lockfiles npm 10 refuses: run this before every live install.
//
// Run: node rehearsal/install-rehearsal.mjs settings.json   (needs docker; reads the public npm registry and
// arb1.arbitrum.io). It rehearses the exact bundle Muse gets for that settings.json.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { bundle } from '../bundle.mjs';
import { skillDirFor } from '../../kit/agents/muse/muse-bundle.mjs';

const SKILL_DIR = skillDirFor('atum-pay');

// The agent sandbox's versions.
const NODE_IMAGE = 'node:24.22.1';
const NPM_VERSION = '10.9.4';

const APP = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const [settingsPath] = process.argv.slice(2);
if (!settingsPath) {
  console.error('usage: node rehearsal/install-rehearsal.mjs settings.json');
  process.exit(2);
}
const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
const { parts, finishScript, upload } = bundle(settings, { read: (name) => readFileSync(path.join(APP, name), 'utf8') });

/** Runs `steps` (shell, after npm is pinned) in a fresh container with `mounts`; returns the finish log. */
function rehearse(label, mounts, steps) {
  const out = mkdtempSync(path.join(tmpdir(), `install-rehearsal-${label}-`));
  const run = `set -eu
npm install -g npm@${NPM_VERSION} > /out/npm-install.log 2>&1
echo "node $(node --version), npm $(npm --version), user $(id -un)"
mkdir -p "$(dirname ${SKILL_DIR})"
${steps}
grep -v ': OK$' /out/finish.log | grep -v '^npm \\(notice\\|warn\\)' || true
cd ${SKILL_DIR}
npm ls --all --omit=dev > /out/npm-ls.txt 2>&1 && echo 'npm ls: ok' || { echo 'npm ls failed:'; tail -20 /out/npm-ls.txt; exit 1; }
`;
  console.log(`--- ${label}, in ${NODE_IMAGE} with npm ${NPM_VERSION} (logs in ${out})`);
  const args = ['run', '--rm', '-v', `${out}:/out`, ...mounts.flatMap((m) => ['-v', m]), NODE_IMAGE, 'bash', '-c', run];
  const docker = spawnSync('docker', args, { encoding: 'utf8' });
  if (docker.error) throw docker.error;
  process.stdout.write(docker.stdout);
  process.stderr.write(docker.stderr);
  assert.equal(docker.status, 0, `${label}: the install stopped (see the output above)`);
  const finish = readFileSync(path.join(out, 'finish.log'), 'utf8');
  assert.doesNotMatch(finish, /npm error/, `${label}: npm ci failed`);
  // balance ran: it exits 1 on a wallet problem (printed above), which is the wallet's state, not the install's.
  assert.match(finish, new RegExp(`wallet ${settings.PAYER_ADDRESS} on Arbitrum`), `${label}: atum-pay balance did not run`);
}

// The archive attached to the chat, saved where Muse saves attachments ($HOME is /root here), and its one script.
const uploads = mkdtempSync(path.join(tmpdir(), 'install-rehearsal-uploads-'));
writeFileSync(path.join(uploads, upload.name), upload.archive);
const uploadDir = mkdtempSync(path.join(tmpdir(), 'install-rehearsal-upload-'));
writeFileSync(path.join(uploadDir, 'upload.sh'), `${upload.message.match(/```bash\n([\s\S]*?)```/)[1]}`);
rehearse('upload', [`${uploads}:/root/workspace/user/files:ro`, `${uploadDir}:/scripts:ro`], `
bash /scripts/upload.sh > /out/finish.log 2>&1 || { echo "the upload install failed:"; cat /out/finish.log; exit 1; }
echo "${upload.name} installed"`);

// The same install as chat-sized parts and the finish message.
const partsDir = mkdtempSync(path.join(tmpdir(), 'install-rehearsal-parts-'));
parts.forEach((part, i) => writeFileSync(path.join(partsDir, `part-${i + 1}.sh`), `${part.script}\n`));
writeFileSync(path.join(partsDir, 'finish.sh'), `${finishScript}\n`);
rehearse('parts', [`${partsDir}:/scripts:ro`], `
for i in $(seq 1 ${parts.length}); do
  bash /scripts/part-$i.sh > /out/part-$i.log 2>&1 || { echo "part $i failed:"; cat /out/part-$i.log; exit 1; }
done
echo "parts 1-${parts.length} ran"
(cd ${SKILL_DIR} && bash /scripts/finish.sh > /out/finish.log 2>&1) || { echo "finish failed:"; cat /out/finish.log; exit 1; }`);

console.log('install rehearsal passed: the uploaded archive and the parts, every sha256, npm ci, atum-pay balance, npm ls');
