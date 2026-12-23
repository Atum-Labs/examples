#!/usr/bin/env node
// bundle: builds what installs the atum-pay skill into Muse (kit/agents/muse/muse-bundle.mjs): an archive
// attached to the chat with one message that installs it, or the same files as shell scripts the agent
// re-types, each small enough for one chat message.
//
//   node bundle.mjs <settings.json>    writes dist/atum-pay-<sha>.tgz with dist/upload.txt (one message, the archive
//                                      attached), and dist/part-<n>.txt, dist/finish.txt, dist/SHA256SUMS (the
//                                      same install re-typed in chat messages, for an agent that can't take a file)
//
// settings.json holds config.json's values (no secrets: the Privy credential stays in the agent's
// credential store). Demo code.
import path from 'node:path';
import { readFileSync, writeFileSync, mkdirSync, realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { bundle as museBundle } from '../kit/agents/muse/muse-bundle.mjs';
import { settingsProblems, hosts } from './atum-pay.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** The install of the atum-pay skill with `settings` as its config.json; `opts` as the kit's bundle takes them. */
export function bundle(settings, opts) {
  return museBundle(settings, { name: 'atum-pay', entry: 'atum-pay.mjs', settingsProblems, secrets: ['PRIVY_AUTHORIZATION'], hosts: hosts(settings), installCommands: ['agent-key'], ...opts });
}

// import.meta.url has its symlinks resolved and process.argv[1] doesn't: compare the real paths.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [settingsPath] = process.argv.slice(2);
  if (!settingsPath) {
    console.error('usage: node bundle.mjs <settings.json>');
    process.exit(2);
  }
  const { sums, parts, finish, upload } = bundle(JSON.parse(readFileSync(settingsPath, 'utf8')), { read: (name) => readFileSync(path.join(HERE, name), 'utf8') });
  const dist = path.join(HERE, 'dist');
  mkdirSync(dist, { recursive: true });
  parts.forEach((part, i) => writeFileSync(path.join(dist, `part-${i + 1}.txt`), part.message));
  writeFileSync(path.join(dist, 'finish.txt'), finish);
  writeFileSync(path.join(dist, 'SHA256SUMS'), sums);
  writeFileSync(path.join(dist, upload.name), upload.archive);
  writeFileSync(path.join(dist, 'upload.txt'), upload.message);
  console.log(`in ${dist}: ${upload.name} with upload.txt (attach the archive, send the message), or the ${parts.length} parts and finish.txt`);
}
