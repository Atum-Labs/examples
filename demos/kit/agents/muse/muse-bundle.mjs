// The Muse install of a skill: what installs it into the agent's sandbox, which can't fetch from a private
// repo. An archive attached to the chat with one message that installs it, or the same files as shell
// scripts the agent re-types, each small enough for one chat message. Both check every file against its
// sha256. A demo's bundle.mjs calls bundle() with its own files, settings check and secrets.
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

// A relative import: the demo's own modules, the kit's (../kit/...), and the job's (../../jobs/...),
// whose payment the demo runs. The job's files import each other only for types, which Node strips, so
// nothing in them is followed.
const LOCAL_IMPORT = /^((?:import|export)\s[^;]*?from ')(\.{1,2}\/[^']+)(';)/gm;

/** Where `spec`, imported by `from`, is, relative to the demo's folder. */
const resolveImport = (from, spec) => path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));

/** The local modules `entry` imports, followed to the end, `entry` included, as paths relative to the demo's folder. */
export function importClosure(entry, read) {
  const seen = new Set();
  const visit = (name) => {
    if (seen.has(name)) return;
    seen.add(name);
    for (const [, , spec] of read(name).matchAll(LOCAL_IMPORT)) visit(resolveImport(name, spec));
  };
  visit(entry);
  return [...seen];
}

/**
 * The modules of `closure` as the flat skill folder holds them: each under its own file name, with
 * every local import pointing at that name. The kit's and the job's files arrive beside the demo's, and
 * the installed skill reads them from there. Kit and job files must have unique names for this.
 */
export function flatModules(closure, read) {
  const flat = new Map(closure.map((name) => [name, path.posix.basename(name)]));
  const names = [...flat.values()];
  const clash = names.find((name, i) => names.indexOf(name) !== i);
  if (clash) throw new Error(`two modules would both be ${clash} in the skill folder`);
  return Object.fromEntries(
    closure.map((name) => [flat.get(name), read(name).replace(LOCAL_IMPORT, (_, head, spec, tail) => `${head}./${flat.get(resolveImport(name, spec))}${tail}`)]),
  );
}

const DELIM = 'ATUM_PAY_EOF';
// Room in each message for its header, the script's own lines and the code fence.
const FRAME = 1200;

const quote = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`;

/** SHA256SUMS for `files` ({ name: content }), as sha256sum -c reads it. */
export function sha256sums(files) {
  return Object.entries(files).map(([name, content]) => `${createHash('sha256').update(content).digest('hex')}  ${name}\n`).join('');
}

// sha256sum on Linux (the sandbox), shasum on a Mac (where the tests run too).
const SUM = 'sum() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }';

/** One chat message: what it is, and the script to run. */
function message(index, total, dir, script, name) {
  const text = `Part ${index} of ${total} of the ${name} skill. Run this shell script exactly as written in your terminal; it only writes (and, in the last part, removes the old probe's) files under ${dir}. Then tell me it is done.

\`\`\`bash
${script}
\`\`\`
`;
  return { message: text, script };
}

/**
 * The install messages for `files` ({ name: content }) into `dir`, each at most `limit` characters.
 * Every file is cut into numbered chunks under dir/.parts; the last message joins them. A part sent
 * twice only rewrites its own chunks.
 */
export function installParts({ files, dir, limit, name }) {
  const head = `set -eu\nD=${quote(dir)}\nmkdir -p "$D/.parts"`;
  const scripts = [];
  let current = head;
  // Room left in the current part for a chunk's lines, after its own heredoc lines.
  const room = (name) => limit - FRAME - current.length - `\n\ncat > "$D/.parts/${name}.000" <<'${DELIM}'\n${DELIM}`.length;
  for (const [name, content] of Object.entries(files)) {
    if (!content.endsWith('\n')) throw new Error(`${name} must end with a newline`);
    if (content.includes(DELIM)) throw new Error(`${name} contains the heredoc delimiter ${DELIM}`);
    let index = 0;
    let body = '';
    const close = () => {
      current += `\n\ncat > "$D/.parts/${name}.${String(index).padStart(3, '0')}" <<'${DELIM}'\n${body}${DELIM}`;
      index += 1;
      body = '';
    };
    for (const line of content.split(/(?<=\n)/)) {
      if (body.length + line.length > room(name)) {
        if (body) close();
        if (line.length > room(name)) {
          scripts.push(current);
          current = head;
        }
        if (line.length > room(name)) throw new Error(`a line of ${line.length} characters doesn't fit a part`);
      }
      body += line;
    }
    close();
  }
  scripts.push(current);
  const names = Object.keys(files);
  const join = [
    `set -eu\nD=${quote(dir)}\ncd "$D"`,
    SUM,
    'rm -rf .parts/out\nmkdir .parts/out',
    ...names.map((name) => `cat ".parts/${name}."* > .parts/out/${quote(name)}`),
    `cat > .parts/out/SHA256SUMS <<'${DELIM}'\n${sha256sums(files)}${DELIM}`,
    ...placeChecked(names),
  ].join('\n');
  scripts.push(join);
  return scripts.map((script, i) => message(i + 1, scripts.length, dir, script, name));
}

/**
 * The lines that check the files staged in .parts/out against their SHA256SUMS and, only then, move them
 * into the skill dir, then drop the staging dir and the probe skill's files.
 */
function placeChecked(names) {
  return [
    '(cd .parts/out && sum -c SHA256SUMS)',
    // Only now, with every file checked, do they replace what is installed.
    ...[...names, 'SHA256SUMS'].map((name) => `mv .parts/out/${quote(name)} ${quote(name)}`),
    'rm -r .parts',
    // The probe skill's files, by name: never a wildcard, never anything else in the folder.
    'rm -rf probe.mjs verify.mjs typed-data.json signatures',
  ];
}

/** A gzipped ustar archive of `files` ({ name: content }), flat, owned by root, dated 0: the same files give the same bytes. */
export function tarball(files) {
  const blocks = [];
  for (const [name, content] of Object.entries(files)) {
    const body = Buffer.from(content);
    const header = Buffer.alloc(512);
    const field = (offset, length, value) => header.write(value, offset, length, 'ascii');
    const octal = (offset, length, n) => field(offset, length, `${n.toString(8).padStart(length - 1, '0')}\0`);
    if (Buffer.byteLength(name) > 99) throw new Error(`${name}: name too long for the archive`);
    field(0, 100, name);
    octal(100, 8, 0o644);
    octal(108, 8, 0);
    octal(116, 8, 0);
    octal(124, 12, body.length);
    octal(136, 12, 0);
    field(148, 8, '        ');
    field(156, 1, '0');
    field(257, 6, 'ustar\0');
    field(263, 2, '00');
    let sum = 0;
    for (const byte of header) sum += byte;
    field(148, 8, `${sum.toString(8).padStart(6, '0')}\0 `);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks), { level: 9 });
}

/**
 * The install from one archive attached to the chat: `script` finds the upload in `uploads` by its sha256
 * (whatever name it was saved under), extracts it to a staging dir, checks every file and moves them into
 * `dir`. The archive carries SHA256SUMS, checked like the parts' last step.
 */
export function uploadInstall({ files, dir, uploads, name: skill }) {
  const sums = sha256sums(files);
  const archive = tarball({ ...files, SHA256SUMS: sums });
  const sha256 = createHash('sha256').update(archive).digest('hex');
  const name = `${skill}-${sha256.slice(0, 8)}.tgz`;
  const script = [
    `set -eu\nD=${quote(dir)}\nU=${uploads}`,
    SUM,
    'F=""',
    // From stdin: GNU sha256sum escapes the hash of a name with a backslash.
    `for f in "$U"/*; do [ -f "$f" ] && [ "$(sum < "$f" | cut -d' ' -f1)" = ${sha256} ] && F="$f" && break; done`,
    `[ -n "$F" ] || { echo "no file in $U has sha256 ${sha256}: attach ${name} to the chat again"; exit 1; }`,
    'mkdir -p "$D"\ncd "$D"',
    'rm -rf .parts\nmkdir -p .parts/out',
    'tar -xzf "$F" -C .parts/out',
    // What was extracted must be this bundle's files, whatever the attachment held by then: its SHA256SUMS is
    // checked against the digest pinned here before placeChecked checks each file against it and moves any.
    `printf '%s  SHA256SUMS\\n' ${createHash('sha256').update(sums).digest('hex')} | (cd .parts/out && sum -c -) || { echo "${name} changed during the install: attach it again"; exit 1; }`,
    ...placeChecked(Object.keys(files)),
  ].join('\n');
  return { archive, sha256, name, script };
}

/**
 * package.json and package-lock.json cut to what runs: the dev-only packages dropped from both, every
 * other lockfile entry kept as tested (version, resolved URL, integrity), so `npm ci` installs exactly
 * the production tree CI ran.
 */
export function productionManifest(packageText, lockText) {
  const { devDependencies: _dev, ...pkg } = JSON.parse(packageText);
  const lock = JSON.parse(lockText);
  const packages = Object.fromEntries(
    Object.entries(lock.packages)
      .filter(([name, entry]) => name === '' || !entry.dev)
      .map(([name, entry]) => {
        if (name !== '') return [name, entry];
        const { devDependencies: _rootDev, ...root } = entry;
        return [name, root];
      }),
  );
  return { 'package.json': `${JSON.stringify(pkg, null, 2)}\n`, 'package-lock.json': `${JSON.stringify({ ...lock, packages }, null, 2)}\n` };
}

/**
 * config.json's text from `settings`, refusing what the skill would refuse (`settingsProblems`) and any of
 * `secrets`: a credential reaches the agent only as a surrogate, per command.
 */
export function configFile(settings, { settingsProblems, secrets, skillDir }) {
  const problems = settingsProblems(settings, { skillDir });
  for (const key of secrets) if (key in settings) problems.push(`${key} never goes in config.json: the agent fetches a surrogate per buy`);
  if (problems.length) throw new Error(problems.join('; '));
  return `${JSON.stringify(settings, null, 2)}\n`;
}

/**
 * Muse's registration of the skill: the file it reads from the skill's folder, with SKILL.md's name and
 * description (Muse puts the description in every chat's prompt).
 */
export function skillYaml(skillMd) {
  const field = (key) => {
    const value = skillMd.match(new RegExp(`^${key}: (.*)$`, 'm'))?.[1];
    if (!value) throw new Error(`SKILL.md has no ${key}`);
    return value;
  };
  return [
    `name: ${JSON.stringify(field('name'))}`,
    `title: ${JSON.stringify(field('name'))}`,
    `description: ${JSON.stringify(field('description'))}`,
    'category: "Shopping"',
    'include_in_prompt: true',
    '',
  ].join('\n');
}

// Where Muse keeps custom skills; writing there directly avoids a second copy of the skill.
export const skillDirFor = (name) => `/home/hatch/workspace/custom-skills/${name}`;
// Where Muse saves a file attached to the chat, in the agent's home.
export const UPLOADS = '"$HOME/workspace/user/files"';
// The largest message the agent has re-typed correctly was about 25k characters.
const LIMIT = 25_000;

/**
 * The install messages for the skill `name` with `settings` as its config.json. `read(file)` reads a file of
 * the demo's folder; `entry` is the command the skill runs (its imports are followed and flattened);
 * `settingsProblems` and `secrets` are what configFile refuses; `installCommands` are the skill's commands the
 * install runs before balance (each an argument string, as `node <entry> <args>`).
 */
export function bundle(settings, { name, entry, settingsProblems, secrets = [], hosts = [], installCommands = [], read, dir = skillDirFor(name), uploads = UPLOADS, limit = LIMIT }) {
  const files = { ...productionManifest(read('package.json'), read('package-lock.json')), '.npmrc': read('.npmrc'), 'SKILL.md': read('SKILL.md'), 'skill.yaml': skillYaml(read('SKILL.md')), 'config.json': configFile(settings, { settingsProblems, secrets, skillDir: dir }) };
  Object.assign(files, flatModules(importClosure(entry, read), read));
  // Checks the installed files against this bundle's sums before npm or the skill runs: a failed or
  // skipped install stops here. No package's install scripts run.
  const sums = sha256sums(files);
  const finishScript = [
    `set -eu\ncd ${quote(dir)}`,
    SUM,
    `printf '%s  SHA256SUMS\\n' ${createHash('sha256').update(sums).digest('hex')} | sum -c -`,
    'sum -c SHA256SUMS',
    'npm ci --omit=dev --ignore-scripts',
    ...installCommands.map((args) => `node ${entry} ${args}`),
    `node ${entry} balance`,
  ].join('\n');
  // Muse asks the user to approve each host on its first request. A request made inside the install
  // script can fail without that prompt, so the message asks for every host before anything runs.
  const network = `It reaches registry.npmjs.org (for npm ci)${hosts.length ? `, ${hosts.join(', ')}` : ''} and the host of each URL it buys from. Before you run anything, ask me to approve network access to each of these hosts; I'll choose Always.`;
  const finish = `Last step for the ${name} skill. ${network} Run this in your terminal, then register ${dir} as a custom skill named "${name}" if it isn't one already, and show me the output.

\`\`\`bash
${finishScript}
\`\`\`
`;
  const archive = uploadInstall({ files, dir, uploads, name });
  const upload = {
    name: archive.name,
    archive: archive.archive,
    message: `Attached is ${archive.name}, the ${name} skill. ${network} Then run this shell script exactly as written in your terminal: it finds the attachment by its sha256, installs it into ${dir} (checking every file against its sha256 sum, running no package's install scripts), then runs npm ci and the skill's balance. Register ${dir} as a custom skill named "${name}" if it isn't one already, and show me the output.

\`\`\`bash
${archive.script}
${finishScript}
\`\`\`
`,
  };
  return { files, sums, parts: installParts({ files, dir, limit, name }), finish, finishScript, upload };
}
