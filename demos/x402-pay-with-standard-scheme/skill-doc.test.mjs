// Tests that SKILL.md, the text the agent follows, matches what atum-pay does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STEPS, COMMANDS } from './atum-pay.mjs';
import { main as walletAdmin } from './wallet-admin.mjs';

const skill = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'SKILL.md'), 'utf8');

test('SKILL.md says what to do for every step atum-pay can print', () => {
  for (const step of STEPS) assert.match(skill, new RegExp(`^### \`next: ${step}`, 'm'), step);
});

test('every command SKILL.md shows is one atum-pay runs, and nothing else is run', () => {
  const shown = [...skill.matchAll(/node atum-pay\.mjs ([\w-]+)/g)].map(([, c]) => c);
  assert.ok(shown.length > 0);
  for (const command of shown) assert.ok(COMMANDS.includes(command), command);
  assert.doesNotMatch(skill, /pay-x402\.mjs|wallet-admin\.mjs|npx |--new-purchase|--signer/);
});

// The README's setup is run as written: a command or option it shows that the script lacks stops the setup halfway.
test('every wallet-admin and atum-pay command the README shows is one the script runs, with options it takes', async () => {
  const readme = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'README.md'), 'utf8');
  const usage = await walletAdmin(['no-such-command'], { PAYER_ADDRESS: '0x85A0bcaA77C855A0F48f0c589642F35062A47F85' }).then(() => '', (err) => err.message);
  const forms = Object.fromEntries(usage.replace(/^usage: /, '').split(' | ').map((form) => [form.replace(/^wallet-admin /, '').split(' ')[0], form]));
  const shown = [...readme.matchAll(/node wallet-admin\.mjs (\w+)((?: --[\w-]+)*)/g)];
  assert.ok(shown.length > 0);
  for (const [line, command, options] of shown) {
    assert.ok(forms[command], `${line}: no wallet-admin ${command}`);
    for (const option of options.trim().split(' ').filter(Boolean)) assert.ok(forms[command].includes(option), `${line}: ${command} takes no ${option}`);
  }
  for (const [, command] of readme.matchAll(/node atum-pay\.mjs ([\w-]+)/g)) assert.ok(COMMANDS.includes(command), command);
});

// Values that come from deployment config go stale and read as promises.
test('SKILL.md promises no deployment values', () => {
  assert.doesNotMatch(skill, /0x1FaF|\d+\s*(min|minutes|s\b|seconds)|currently|today/i);
});

/** The text of the `## <title>` section. */
const section = (title) => skill.split(/^## /m).find((s) => s.startsWith(`${title}\n`)) ?? '';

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
