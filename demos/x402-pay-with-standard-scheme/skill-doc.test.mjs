// Tests that SKILL.md, the text the agent follows, matches what atum-pay does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STEPS, COMMANDS } from './atum-pay.mjs';

const skill = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'SKILL.md'), 'utf8');

test('SKILL.md says what to do for every step atum-pay can print', () => {
  for (const step of STEPS) assert.match(skill, new RegExp(`^### \`next: ${step}`, 'm'), step);
});

test('every command SKILL.md shows is one atum-pay runs, and nothing else is run', () => {
  const shown = [...skill.matchAll(/node atum-pay\.mjs (\w+)/g)].map(([, c]) => c);
  assert.ok(shown.length > 0);
  for (const command of shown) assert.ok(COMMANDS.includes(command), command);
  assert.doesNotMatch(skill, /pay-x402\.mjs|wallet-admin\.mjs|npx |--new-purchase|--signer/);
});

// Values that come from deployment config go stale and read as promises.
test('SKILL.md promises no deployment values', () => {
  assert.doesNotMatch(skill, /0x1FaF|\d+\s*(min|minutes|s\b|seconds)|currently|today/i);
});

/** The text of the `## <title>` section. */
const section = (title) => skill.split(/^## /m).find((s) => s.startsWith(`${title}\n`)) ?? '';

// What the skill must cover: setup (the credential to add), balance, preview before buy, pay, status, the
// release delay, and what a refund looks like.
test('setup names the credential to add and the hosts to approve', () => {
  const setup = section('Setup');
  assert.match(setup, /custom\.privy/);
  assert.match(setup, /access_token/);
  assert.match(setup, /Authorization/);
  assert.match(setup, /Always/);
  for (const host of ['api.privy.io', 'gateway', 'RPC', 'merchant']) assert.ok(setup.includes(host), host);
});

test('balance, preview before buy, pay and status each have their instructions', () => {
  assert.match(skill, /node atum-pay\.mjs balance/);
  const buying = section('Buying');
  assert.ok(buying.indexOf('preview') < buying.indexOf('node atum-pay.mjs buy'), 'preview comes before buy');
  assert.match(section('Checking a purchase'), /node atum-pay\.mjs status <run-dir>/);
});

test('the release delay is described as behavior', () => {
  assert.match(section('Checking a purchase'), /after Base finalizes/);
});

test('refunds say when a deposit comes back and what the user sees', () => {
  const refunds = section('Refunds');
  assert.match(refunds, /never used/);
  assert.match(refunds, /comes back/);
  assert.match(refunds, /tell-wallet-admin/);
});

// A call Muse cuts off prints no `next:` line; the one rule must still say what to do, and it is
// never another buy.
test('the one rule says what to do when a command ends without a next: line', () => {
  const rule = section('The one rule');
  assert.match(rule, /without a `next:` line/);
  assert.match(rule, /`run: <run-dir>`.*\n?.*node atum-pay\.mjs resume <run-dir>/);
  assert.match(rule, /no `run:` line.*\n?.*node atum-pay\.mjs balance/);
  assert.match(section('Never'), /cut off/);
  // A preview prints run: too, but resuming one would end ask-then-buy with no quote shown.
  assert.match(rule, /preview that was cut off.*\n?.*run the preview again/);
});

test('tell-wallet-admin says it names a payment id or, without one, the run dir', () => {
  const walletAdmin = skill.split(/^### /m).find((s) => s.startsWith('`next: tell-wallet-admin')) ?? '';
  assert.match(walletAdmin, /payment id/);
  assert.match(walletAdmin, /run dir/);
});

// buy pays the merchant's price at buy time, bounded only by the small-amount limit.
test('buying says the price can be higher than the preview, up to the limit', () => {
  const buying = section('Buying');
  assert.match(buying, /higher than the preview/);
  assert.match(buying, /small-amount limit/);
  assert.doesNotMatch(buying, /slightly/);
});

// Before the authorization expires status says resume (the merchant may still use it), then wait.
test('refunds say status resumes until the payment expires, then waits', () => {
  const refunds = section('Refunds');
  assert.ok(refunds.indexOf('`next: resume') > -1 && refunds.indexOf('`next: resume') < refunds.indexOf('`next: wait'), refunds);
});
