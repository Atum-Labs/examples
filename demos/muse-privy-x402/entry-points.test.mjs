// Tests for the entry points as the agent and the wallet admin run them: as their own process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, symlinkSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKILL_DIR = path.dirname(fileURLToPath(import.meta.url));

// The skill dir can be reached through a symlink (a linked install, macOS's /tmp): each entry point
// must still run, not exit 0 having printed nothing.
test('every entry point runs when reached through a symlinked dir', { skip: existsSync(path.join(SKILL_DIR, 'config.json')) && 'a local config.json would make balance reach the network' }, () => {
  const link = path.join(mkdtempSync(path.join(tmpdir(), 'atum-pay-link-')), 'skill');
  symlinkSync(SKILL_DIR, link, 'dir');
  const spawn = (file, args = []) => spawnSync(process.execPath, [path.join(link, file), ...args], { env: {}, encoding: 'utf8' });

  const balance = spawn('atum-pay.mjs', ['balance']);
  assert.equal(balance.status, 2, balance.stdout + balance.stderr);
  assert.equal(balance.stdout.trim().split('\n').at(-1), 'next: fix-setup');
  // With no arguments each of the others prints its usage or what is missing, and exits 2.
  for (const file of ['pay-x402.mjs', 'bundle.mjs', 'wallet-admin.mjs', 'coinbase-wallet-admin.mjs', 'refund-admin.mjs']) {
    const { status, stdout, stderr } = spawn(file);
    assert.equal(status, 2, `${file}: ${stdout}${stderr}`);
    assert.notEqual((stdout + stderr).trim(), '', file);
  }
});
