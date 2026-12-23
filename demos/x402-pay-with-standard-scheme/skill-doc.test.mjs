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
