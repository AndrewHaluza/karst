/**
 * The `remotes` field rules (T1387, D553), shared by the manifest loader and
 * the Settings editor.
 *
 * Dependency-free ON PURPOSE: `schema.ts` imports this file and supplies the
 * user's home for `keyPath`, while the Settings webview imports it too. The
 * webview cannot import `schema.ts` because that module reads `node:os`, so a
 * second copy of these patterns in the webview would drift from the security
 * boundary. There is ONE implementation.
 *
 * Each validator returns the sentence the manifest error carries after
 * `<where>.<field>` — or the whole sentence for `name`. `undefined` means the
 * value is acceptable.
 */

const REMOTE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,30}$/;
const REMOTE_HOST_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;
const BRACKETED_IPV6_PATTERN = /^\[[0-9A-Fa-f:.]+\]$/;
const REMOTE_USER_PATTERN = /^[a-z_][a-z0-9_-]{0,31}$/;
const REMOTE_DIR_PATTERN = /^\/[A-Za-z0-9._/-]+$/;
const REMOTE_KEY_PATH_CHARS = /^[A-Za-z0-9._/-]+$/;
const TILDE_SSH_DIR = '~/.ssh/';

/** One `remotes` field a Settings row edits. */
export type RemoteFieldName =
  | 'name'
  | 'host'
  | 'user'
  | 'port'
  | 'keyPath'
  | 'mode'
  | 'remoteDir'
  | 'allowHostServices';

function remoteDirError(value: unknown): string | undefined {
  if (typeof value !== 'string' || !REMOTE_DIR_PATTERN.test(value)) {
    return 'must be an absolute POSIX path like /srv/karst';
  }
  const segments = value.split('/').slice(1);
  if (segments.length < 2 || segments.some((s) => s === '' || s === '.' || s === '..')) {
    return 'must be an absolute POSIX path with at least two segments and no . or .. segment';
  }
  return undefined;
}

/**
 * A key file under `~/.ssh/` or its absolute form. `home` is the user's home
 * when the caller knows it (`schema.ts`); the Settings webview does not, so an
 * absolute form is checked for the shape and the host's Save stays the final
 * check. The `~/.ssh/` form is always checked in full.
 */
function remoteKeyPathError(value: unknown, home?: string): string | undefined {
  if (typeof value !== 'string') return 'must be a path under ~/.ssh/';
  const absSshDir = home === undefined ? undefined : `${home.replace(/\/+$/, '')}/.ssh/`;
  const rest = value.startsWith(TILDE_SSH_DIR)
    ? value.slice(TILDE_SSH_DIR.length)
    : absSshDir !== undefined && value.startsWith(absSshDir)
      ? value.slice(absSshDir.length)
      : undefined;
  if (rest !== undefined) {
    return !REMOTE_KEY_PATH_CHARS.test(rest) || value.split('/').includes('..')
      ? 'must be a key path under ~/.ssh/ with no .. segment'
      : undefined;
  }
  if (home !== undefined) return 'must be a key path under ~/.ssh/ with no .. segment';
  // No home to compare against: accept the absolute shape only, so a valid
  // `/home/<user>/.ssh/id_ed25519` never reads as an error in the editor.
  const absoluteSsh = value.startsWith('/') && value.includes('/.ssh/');
  if (!absoluteSsh) return 'must be a key path under ~/.ssh/ with no .. segment';
  return !REMOTE_KEY_PATH_CHARS.test(value.slice(1)) || value.split('/').includes('..')
    ? 'must be a key path under ~/.ssh/ with no .. segment'
    : undefined;
}

/** Why one `remotes` field is invalid; `undefined` when it is acceptable. */
export function remoteFieldError(
  field: RemoteFieldName,
  value: unknown,
  home?: string,
): string | undefined {
  switch (field) {
    case 'name':
      return typeof value === 'string' && REMOTE_NAME_PATTERN.test(value)
        ? undefined
        : `invalid remote name '${String(value)}' (expected ${REMOTE_NAME_PATTERN.source})`;
    case 'host':
      return typeof value === 'string'
        && (REMOTE_HOST_PATTERN.test(value) || BRACKETED_IPV6_PATTERN.test(value))
        ? undefined
        : 'must be a hostname or an address, and must not start with -';
    case 'user':
      return typeof value === 'string' && REMOTE_USER_PATTERN.test(value)
        ? undefined
        : 'must be a POSIX user name';
    case 'port':
      return value === undefined
        || (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535)
        ? undefined
        : 'must be a whole number from 1 to 65535';
    case 'mode':
      return value === 'direct' || value === 'docker' ? undefined : "must be 'direct' or 'docker'";
    case 'remoteDir':
      return remoteDirError(value);
    case 'keyPath':
      return value === undefined ? undefined : remoteKeyPathError(value, home);
    case 'allowHostServices':
      return value === undefined || typeof value === 'boolean' ? undefined : 'must be a boolean';
  }
}
