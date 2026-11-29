import type { RemoteDef } from '../../manifest/types.js';
import type { SshCore } from '../sandboxCores.js';
import {
  mergeClaudeTrust,
  mergeCodexTrustToml,
  trustKeyFor,
  trustKeysFor,
} from '../workspaceTrust.js';
import { sshArgv, type SshProcess } from './sshProcess.js';

/**
 * Remote pre-trust (D555, edit 5; `@arch:AC-30`).
 *
 * A karst-owned cwd is pre-trusted on the HOST by `agent/workspaceTrust.ts`.
 * A `mode: direct` session opens in `<ws>/repo` on the REMOTE, and claude's
 * folder-trust dialog ("Do you trust the files in this folder?", default `No,
 * exit`) would kill it there just as it did on the host — with no transcript.
 *
 * The record shapes come from `workspaceTrust.ts`, not from this file: for
 * claude the exact key set and entry come from `mergeClaudeTrust` applied to an
 * empty document, and for codex the exact TOML block comes from
 * `mergeCodexTrustToml` applied to an empty file. The remote script merges that
 * record into the file it finds and writes it ATOMICALLY (same-dir temp +
 * rename), never replacing a file it cannot parse.
 *
 * `remoteCwd` is the remote repository root inside the sandbox; the host has no
 * such tree, so `trustKeysFor`/`trustKeyFor` reduce to exactly that absolute
 * path (the key the CLI records when the launch cwd IS the repo root).
 *
 * Transport: the script goes over stdin (`ssh … sh -c 'node -'`), so no file
 * content, path or key value ever appears on the argv (`ps` on a shared VM).
 *
 * Best-effort, like the host: any failure, including a transport failure,
 * calls `warn` and returns. It never throws and never blocks the launch — the
 * launch-exit detection reports the real failure.
 */

/** The step writes nothing to stdout; anything larger than this is a broken remote. */
export const SSH_TRUST_MAX_STDOUT_BYTES = 8 * 1024;

export interface RemoteTrustInput {
  readonly ssh: SshProcess;
  readonly remote: RemoteDef;
  /** The ControlMaster socket dir (D554, Part A.2), already verified private. */
  readonly controlDir: string;
  readonly core: SshCore;
  /** The remote repository root the agent opens in (`<ws>/repo`). */
  readonly remoteCwd: string;
  /** Only for the warning text; a remote definition carries no name. */
  readonly remoteName?: string;
  readonly warn?: (message: string) => void;
  readonly debug?: (message: string) => void;
  readonly signal?: AbortSignal;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The input of the D830 trust REMOVAL: the same seam and target as the record, no core (both files are cleaned). */
export interface RemoteTrustRemovalInput {
  readonly ssh: SshProcess;
  readonly remote: RemoteDef;
  /** The ControlMaster socket dir (D554, Part A.2), already verified private. */
  readonly controlDir: string;
  /** The remote repository root whose trust entry goes away (`<ws>/repo`). */
  readonly remoteCwd: string;
  /** Only for the warning text; a remote definition carries no name. */
  readonly remoteName?: string;
  readonly warn?: (message: string) => void;
  readonly debug?: (message: string) => void;
  readonly signal?: AbortSignal;
}

/** The `realpath, else realpath(dir)+basename` resolution shared by both scripts. */
const REALPATH_JS = String.raw`
function targetOf(file) {
  try { return fs.realpathSync(file); } catch (e) {
    try { return path.join(fs.realpathSync(path.dirname(file)), path.basename(file)); } catch (e2) { return file; }
  }
}`;

/**
 * The remote claude merge. `keys` is derived host-side from the pure merge, so
 * the record shape cannot drift from `@arch:AC-30`. The merge itself is the
 * same shallow one: keep every other top-level key and every other field of the
 * project entry.
 */
function claudeScript(keys: readonly string[]): string {
  return String.raw`const fs = require('node:fs');
const path = require('node:path');
const keys = ${JSON.stringify(keys)};
${REALPATH_JS}
const file = process.env.CLAUDE_CONFIG_DIR
  ? path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json')
  : path.join(process.env.HOME || '', '.claude.json');
let text = null;
try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') process.exit(0); }
let doc = {};
if (text !== null && text.trim() !== '') {
  try { doc = JSON.parse(text); } catch (e) { process.exit(0); }
}
if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) process.exit(0);
const projects = doc.projects && typeof doc.projects === 'object' && !Array.isArray(doc.projects) ? doc.projects : {};
let changed = false;
for (const key of keys) {
  const entry = projects[key] && typeof projects[key] === 'object' && !Array.isArray(projects[key]) ? projects[key] : {};
  if (entry.hasTrustDialogAccepted === true) continue;
  projects[key] = Object.assign({}, entry, { hasTrustDialogAccepted: true });
  changed = true;
}
if (!changed) process.exit(0);
doc.projects = projects;
const target = targetOf(file);
fs.mkdirSync(path.dirname(target), { recursive: true });
const tmp = target + '.karst-trust-' + process.pid + '.tmp';
fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
fs.renameSync(tmp, target);
`;
}

/**
 * The remote codex merge. `block` (the header plus `trust_level = "trusted"`)
 * comes from the pure merge (`mergeCodexTrustToml` on an empty file); the scan
 * accepts both TOML string styles so an existing table is never duplicated (a
 * redefined table is a parse error for codex).
 */
function codexScript(key: string, block: string): string {
  return String.raw`const fs = require('node:fs');
const path = require('node:path');
const key = ${JSON.stringify(key)};
const block = ${JSON.stringify(block)};
${REALPATH_JS}
const dir = process.env.CODEX_HOME || path.join(process.env.HOME || '', '.codex');
const file = path.join(dir, 'config.toml');
let text = '';
try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') process.exit(0); }
const lines = text.split('\n');
const escaped = JSON.stringify(key).slice(1, -1);
const isHeader = (line) => {
  const m = /^\s*\[\s*projects\s*\.\s*(?:"((?:\\.|[^"\\])*)"|'([^']*)')\s*\]\s*(?:#.*)?$/.exec(line);
  return m !== null && (m[1] === escaped || m[2] === key);
};
const at = lines.findIndex(isHeader);
let next;
if (at === -1) {
  const base = text.replace(/\s+$/, '');
  next = (base === '' ? '' : base + '\n\n') + block;
} else {
  let end = lines.length;
  for (let i = at + 1; i < lines.length; i++) { if (/^\s*\[/.test(lines[i])) { end = i; break; } }
  let trust = -1;
  for (let i = at + 1; i < end; i++) { if (/^\s*trust_level\s*=/.test(lines[i])) { trust = i; break; } }
  if (trust === -1) {
    next = lines.slice(0, at + 1).concat(['trust_level = "trusted"'], lines.slice(at + 1)).join('\n');
  } else if (/^\s*trust_level\s*=\s*"trusted"\s*(?:#.*)?$/.test(lines[trust])) {
    process.exit(0);
  } else {
    const copy = lines.slice();
    copy[trust] = 'trust_level = "trusted"';
    next = copy.join('\n');
  }
}
const target = targetOf(file);
fs.mkdirSync(path.dirname(target), { recursive: true });
const tmp = target + '.karst-trust-' + process.pid + '.tmp';
fs.writeFileSync(tmp, next, { mode: 0o600 });
fs.renameSync(tmp, target);
`;
}

/** The remote node program for a core, or `undefined` for a core with no folder-trust prompt. */
function trustScript(core: SshCore, remoteCwd: string): string | undefined {
  if (core === 'claude') {
    const merged = mergeClaudeTrust(undefined, remoteCwd).next;
    const projects = (merged as { projects?: Record<string, unknown> }).projects ?? {};
    return claudeScript(Object.keys(projects));
  }
  if (core === 'codex') {
    return codexScript(
      trustKeyFor(remoteCwd),
      mergeCodexTrustToml('', remoteCwd).text,
    );
  }
  return undefined;
}

/**
 * D830, part D: the remote REMOVAL program. It deletes the cwd trust entry that
 * `ensureRemoteWorkspaceTrusted` added for a workspace that karst is deleting —
 * claude `projects[<cwd>]` in `~/.claude.json` and the codex
 * `[projects."<cwd>"]` table in `~/.codex/config.toml` (both files are targeted:
 * the ticket's core may have changed since the entry was written). Every other
 * key, every other project and the core's own session folders are untouched;
 * both writes are atomic (same-dir temp + rename) and a file it cannot parse is
 * left exactly as it is. It exits 1 when a file exists but could not be written,
 * so the caller warns; a missing file or a missing entry is success.
 *
 * The cwd, the keys and the table header travel over stdin, never on an argv.
 */
function removalScript(remoteCwd: string): string {
  const keys = trustKeysFor(remoteCwd);
  return String.raw`const fs = require('node:fs');
const path = require('node:path');
const keys = ${JSON.stringify(keys)};
${REALPATH_JS}
let failed = false;
function writeAtomic(target, text) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = target + '.karst-untrust-' + process.pid + '.tmp';
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, target);
}
// claude: delete projects[<key>] and keep every other key and project.
try {
  const file = process.env.CLAUDE_CONFIG_DIR
    ? path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json')
    : path.join(process.env.HOME || '', '.claude.json');
  let text = null;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') failed = true; }
  if (text !== null && text.trim() !== '') {
    let doc = null;
    try { doc = JSON.parse(text); } catch (e) { doc = null; }
    if (doc !== null && typeof doc === 'object' && !Array.isArray(doc)) {
      const projects = doc.projects;
      if (projects !== null && typeof projects === 'object' && !Array.isArray(projects)) {
        let changed = false;
        for (const key of keys) {
          if (Object.prototype.hasOwnProperty.call(projects, key)) { delete projects[key]; changed = true; }
        }
        if (changed) writeAtomic(targetOf(file), JSON.stringify(doc, null, 2) + '\n');
      }
    }
  }
} catch (e) { failed = true; }
// codex: drop the trust_level line of the table; keep the table when it holds other keys.
try {
  const dir = process.env.CODEX_HOME || path.join(process.env.HOME || '', '.codex');
  const file = path.join(dir, 'config.toml');
  let text = null;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') failed = true; }
  if (text !== null) {
    const escaped = JSON.stringify(keys[0]).slice(1, -1);
    const isHeader = (line) => {
      const m = /^\s*\[\s*projects\s*\.\s*(?:"((?:\\.|[^"\\])*)"|'([^']*)')\s*\]\s*(?:#.*)?$/.exec(line);
      return m !== null && (m[1] === escaped || m[2] === keys[0]);
    };
    const lines = text.split('\n');
    const at = lines.findIndex(isHeader);
    if (at !== -1) {
      let end = lines.length;
      for (let i = at + 1; i < lines.length; i++) { if (/^\s*\[/.test(lines[i])) { end = i; break; } }
      const body = lines.slice(at + 1, end);
      const kept = body.filter((line) => !/^\s*trust_level\s*=/.test(line));
      // A comment counts as content: it never deletes a line it did not add.
      const hasContent = kept.some((line) => line.trim() !== '');
      let next;
      if (hasContent) {
        next = lines.slice(0, at + 1).concat(kept, lines.slice(end)).join('\n');
      } else {
        let to = end;
        while (to < lines.length && lines[to].trim() === '') to += 1;
        let from = at;
        if (from > 0 && lines[from - 1].trim() === '') from -= 1;
        next = lines.slice(0, from).concat(lines.slice(to)).join('\n');
        // A file that ended with a newline keeps one: only the removed table goes away.
        if (next !== '' && text.endsWith('\n') && !next.endsWith('\n')) next += '\n';
      }
      if (next !== text) writeAtomic(targetOf(file), next);
    }
  }
} catch (e) { failed = true; }
process.exit(failed ? 1 : 0);
`;
}

function describeRemovalFailure(input: RemoteTrustRemovalInput, detail: string): string {
  const where = input.remoteName === undefined ? '' : ` on '${input.remoteName}'`;
  return `ssh trust: the folder trust entry of ${input.remoteCwd}${where} was not removed (${detail}) — the workspace removal continues`;
}

/**
 * D830, part D: drop the remote folder-trust entry of a workspace karst is
 * deleting. Never throws: a failure, including a transport failure, calls
 * `warn` and the dispose still succeeds (the dir is already gone).
 */
export async function removeRemoteWorkspaceTrust(input: RemoteTrustRemovalInput): Promise<void> {
  try {
    const result = await input.ssh.runWithStdin(
      sshArgv(input.remote, input.controlDir, 'node -'),
      Buffer.from(removalScript(input.remoteCwd), 'utf8'),
      { maxStdoutBytes: SSH_TRUST_MAX_STDOUT_BYTES, ...(input.signal ? { signal: input.signal } : {}) },
    );
    if (result.code !== 0) {
      const detail = result.transport === true ? `ssh transport failed: ${result.stderr.trim()}` : `exit ${String(result.code)}`;
      input.warn?.(describeRemovalFailure(input, detail));
      return;
    }
    input.debug?.(`ssh trust: folder trust entry removed for ${input.remoteCwd}`);
  } catch (error) {
    input.warn?.(describeRemovalFailure(input, describeError(error)));
  }
}

function describeFailure(input: RemoteTrustInput, detail: string): string {
  const where = input.remoteName === undefined ? input.core : `${input.core} on '${input.remoteName}'`;
  return `ssh trust: ${where} folder trust not recorded (${detail}) — launch continues`;
}

/**
 * Record the remote folder trust for `input.core` in `<ws>/repo`. No-op for a
 * core without a trust prompt (`opencode`, `opencode2`). Never throws.
 */
export async function ensureRemoteWorkspaceTrusted(input: RemoteTrustInput): Promise<void> {
  const script = trustScript(input.core, input.remoteCwd);
  if (script === undefined) return;
  try {
    const result = await input.ssh.runWithStdin(
      sshArgv(input.remote, input.controlDir, 'node -'),
      Buffer.from(script, 'utf8'),
      { maxStdoutBytes: SSH_TRUST_MAX_STDOUT_BYTES, ...(input.signal ? { signal: input.signal } : {}) },
    );
    if (result.code !== 0) {
      const detail = result.transport === true ? `ssh transport failed: ${result.stderr.trim()}` : `exit ${String(result.code)}`;
      input.warn?.(describeFailure(input, detail));
      return;
    }
    input.debug?.(`ssh trust: ${input.core} folder trust recorded for ${input.remoteCwd}`);
  } catch (error) {
    input.warn?.(describeFailure(input, describeError(error)));
  }
}
