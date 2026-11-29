import { describe, expect, it } from 'vitest';
import { OPENCODE_IMAGE } from './dockerImage.js';
import { dockerNames } from './dockerNames.js';
import {
  bindMount,
  CONTAINER_DATA,
  containerXdgEnv,
  envArgs,
  gateRunArgs,
  HARDENING,
  headlessExecArgs,
  headlessExecRunId,
  headlessKillArgs,
  withoutHostAccountDirs,
  interactiveRunArgs,
  rewritePaths,
  serviceRunArgs,
  userArgs,
  volumeMounts,
} from './dockerRunArgs.js';

const names = dockerNames({ projectRoot: '/p', ticketId: 7, core: 'opencode' });
const WT = '/Users/me/my repo/.karst/worktrees/t7';
const base = { names, core: 'opencode' as const, user: undefined, authFile: undefined, hostWorktreePath: WT, args: [WT], env: {} };

describe('interactiveRunArgs', () => {
  it('builds the exact argv: internal network, volumes, hardening, clone cwd', () => {
    expect(interactiveRunArgs(base)).toEqual([
      'run', '--interactive', '--tty', '--rm', '--init', '--name', names.container,
      '--network', names.network, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--mount', `type=volume,source=${names.repoVolume},target=/work`,
      '--mount', `type=volume,source=${names.dataVolume},target=/home/node/.local/share/opencode`,
      ...envArgs({}, 'opencode'), '--workdir', '/work/repo',
      OPENCODE_IMAGE, 'opencode1', '/work/repo',
    ]);
  });

  it('never mounts the docker socket, a host worktree or .git, never privileged', () => {
    const argv = interactiveRunArgs({ ...base, authFile: '/h/auth.json', user: { uid: 1001, gid: 1002 } }).join(' ');
    expect(argv).not.toMatch(/privileged|docker\.sock|type=bind,source=\/Users|\.git/);
  });

  it('mounts the v1 auth file read-only over the data volume', () => {
    const argv = interactiveRunArgs({ ...base, authFile: '/h d/auth.json' });
    expect(argv).toContain('type=bind,source=/h d/auth.json,target=/home/node/.local/share/opencode/auth.json,readonly');
  });

  it('runs as the host uid with a writable HOME on linux', () => {
    const argv = interactiveRunArgs({ ...base, user: { uid: 1001, gid: 1002 } });
    expect(argv.join(' ')).toContain('--user 1001:1002 --env HOME=/home/node --tmpfs /home/node:uid=1001,gid=1002,mode=0700');
  });

  it('launches opencode2 by its image name', () => {
    expect(interactiveRunArgs({ ...base, core: 'opencode2', args: ['--standalone'] }).slice(-2)).toEqual(['opencode2', '--standalone']);
  });

  it('wraps an opencode2 launch in the model-state merge shell before exec', () => {
    const seed = '{"recent":[{"providerID":"opencode-go","modelID":"deepseek-v4.1-flash"}],"favorite":[],"variant":{}}';
    const argv = interactiveRunArgs({
      ...base,
      core: 'opencode2',
      args: ['--standalone'],
      env: { KARST_OPENCODE2_MODEL_STATE_JSON: seed },
    });
    expect(argv.slice(-6, -1)).toEqual(['sh', '-c', expect.any(String), 'karst-opencode2', 'opencode2']);
    expect(argv.at(-1)).toBe('--standalone');
    const script = argv[argv.indexOf('-c') + 1]!;
    expect(script).toContain('XDG_STATE_HOME');
    expect(script).toContain('model.json');
    expect(script).toContain('exec "$@"');
    // The env key still rides by name, so the seed content never lands in `ps`.
    expect(argv).toContain('KARST_OPENCODE2_MODEL_STATE_JSON');
    expect(argv).not.toContain(seed);
  });

  it('does not wrap another core even when the seed env is present', () => {
    expect(
      interactiveRunArgs({ ...base, env: { KARST_OPENCODE2_MODEL_STATE_JSON: '{}' } }).slice(-2),
    ).toEqual(['opencode1', '/work/repo']);
  });
});

describe('envArgs', () => {
  it('passes adapter keys by name, remaps XDG onto the core store, adds proxy and terminal keys', () => {
    expect(envArgs({ OPENCODE_CONFIG_CONTENT: '{"secret":1}', XDG_DATA_HOME: '/host/x/data' }, 'opencode2')).toEqual([
      '--env', 'OPENCODE_CONFIG_CONTENT',
      '--env', 'XDG_DATA_HOME=/home/node/.local/share/opencode/xdg/data',
      '--env', 'HTTPS_PROXY=http://karst-proxy:3128', '--env', 'HTTP_PROXY=http://karst-proxy:3128',
      '--env', 'https_proxy=http://karst-proxy:3128', '--env', 'http_proxy=http://karst-proxy:3128',
      '--env', 'NO_PROXY=localhost,127.0.0.1', '--env', 'no_proxy=localhost,127.0.0.1',
      '--env', 'TERM', '--env', 'COLORTERM',
    ]);
  });

  it('maps the V1 data home to where its auth.json is seeded, never the v2 xdg subtree', () => {
    // A folder/managed account sets the HOST XDG_DATA_HOME; opencode v1 appends `/opencode` to it,
    // and `seedOpencode1Credentials` writes `/home/node/.local/share/opencode/auth.json`.
    expect(envArgs({ XDG_DATA_HOME: '/host/accounts/a/share' }, 'opencode')).toContain('XDG_DATA_HOME=/home/node/.local/share');
    expect(envArgs({ XDG_DATA_HOME: '/host/accounts/a/share' }, 'opencode')).not.toContain('XDG_DATA_HOME=/home/node/.local/share/opencode/xdg/data');
    expect(containerXdgEnv('opencode').XDG_DATA_HOME).toBe('/home/node/.local/share');
  });

  it('the v1 data home is the parent of the seeded auth.json (one store, one lookup)', () => {
    // opencode v1 reads `$XDG_DATA_HOME/opencode/auth.json`; the seed writes `${CONTAINER_DATA}/auth.json`.
    expect(`${containerXdgEnv('opencode').XDG_DATA_HOME!}/opencode/auth.json`).toBe(`${CONTAINER_DATA}/auth.json`);
  });

  it('maps all four XDG dirs of the v2 store', () => {
    expect(containerXdgEnv('opencode2')).toEqual({
      XDG_DATA_HOME: '/home/node/.local/share/opencode/xdg/data',
      XDG_CONFIG_HOME: '/home/node/.local/share/opencode/xdg/config',
      XDG_CACHE_HOME: '/home/node/.local/share/opencode/xdg/cache',
      XDG_STATE_HOME: '/home/node/.local/share/opencode/xdg/state',
    });
  });
});

describe('bindMount', () => {
  it('builds a bind value and refuses comma or newline paths', () => {
    expect(bindMount('/a b', '/t', true)).toBe('type=bind,source=/a b,target=/t,readonly');
    expect(bindMount('/a', '/t', false)).toBe('type=bind,source=/a,target=/t');
    expect(() => bindMount('/a,readonly=false', '/t', true)).toThrow(/unsafe bind path/);
    expect(() => bindMount('/a\nb', '/t', true)).toThrow(/unsafe bind path/);
  });
});

describe('rewritePaths', () => {
  it('rewrites the worktree path exactly and as a prefix, leaves others', () => {
    expect(rewritePaths([WT, `${WT}/src/a.ts`, `${WT}x`, '--model', 'm'], WT)).toEqual(
      ['/work/repo', '/work/repo/src/a.ts', `${WT}x`, '--model', 'm'],
    );
  });
  it('accepts a worktree path with a trailing slash', () => {
    expect(rewritePaths(['/w/a/b'], '/w/a/')).toEqual(['/work/repo/b']);
  });
});

describe('userArgs / volumeMounts', () => {
  it('is empty off linux', () => {
    expect(userArgs(undefined)).toEqual([]);
  });
  it('can mount the clone read-only', () => {
    expect(volumeMounts(names, { repoReadonly: true })[1]).toBe(`type=volume,source=${names.repoVolume},target=/work,readonly`);
  });
});

describe('headless exec', () => {
  it('execs through the fixed pid script with the command as argv', () => {
    expect(headlessExecArgs('c', 'r1', 'opencode1', ['run', '--', 'a b; rm -rf /'])).toEqual([
      'exec', '--interactive', '--workdir', '/work/repo', 'c',
      'sh', '-c', 'echo $$ > "/tmp/karst-run-$1.pid"; shift; exec "$@"', 'karst-run', 'r1',
      'opencode1', 'run', '--', 'a b; rm -rf /',
    ]);
  });
  it('kills by the recorded pid', () => {
    expect(headlessKillArgs('c', 'r1')).toEqual(['exec', 'c', 'sh', '-c', 'f="/tmp/karst-run-$1.pid"; [ -f "$f" ] && kill -KILL "$(cat "$f")" 2>/dev/null; rm -f "$f"', 'karst-kill', 'r1']);
  });
  it('reads the pid-file run id back from headless exec argv, and nothing from any other argv', () => {
    const args = headlessExecArgs('c', 'r1', 'npm', ['test'], { A: '1' }, '/ws/env/docker.env');
    expect(headlessExecRunId(args)).toBe('r1');
    expect(headlessExecRunId(['exec', 'c', 'sh', '-c', 'npm test'])).toBeUndefined();
    expect(headlessExecRunId(gateRunArgs(names, undefined, 'g', 'npm', ['test'], {}))).toBeUndefined();
    const pid = args.indexOf('karst-run');
    const at = (i: number, v: string): string[] => args.map((a, j) => (j === i ? v : a));
    expect(headlessExecRunId(at(pid, 'karst-kill'))).toBeUndefined();
    expect(headlessExecRunId(at(pid - 2, '-x'))).toBeUndefined();
    expect(headlessExecRunId(at(pid + 1, '../x'))).toBeUndefined();
    expect(headlessExecRunId(args.slice(0, pid + 1))).toBeUndefined();
    expect(headlessExecRunId(args.slice(pid - 1))).toBeUndefined();
    expect(headlessExecRunId(args.slice(pid - 2))).toBe('r1');
  });
  it('refuses an unsafe run id', () => {
    expect(() => headlessExecArgs('c', '../x', 'a', [])).toThrow(/unsafe run id/);
    expect(() => headlessKillArgs('c', '')).toThrow(/unsafe run id/);
  });
});

describe('reaping init (zombies)', () => {
  it('every container that hosts repo processes runs docker --init', () => {
    // Without tini as PID 1 a killed tree's last descendant becomes a ZOMBIE
    // under PID 1 and `kill(pid, 0)` answers "alive" forever, so killTree's
    // "is it gone?" contract — and the repo's own process-tree suites — read a
    // corpse as a survivor.
    expect(interactiveRunArgs(base)).toContain('--init');
    expect(gateRunArgs(names, undefined, 'karst-g', 'npm', ['test'], {})).toContain('--init');
    expect(serviceRunArgs(names, undefined)).toContain('--init');
  });

  it('stays out of HARDENING, so the throwaway git/chown one-shots stay lean', () => {
    // dockerClone's one-shots only run git; they never host a process tree.
    expect(HARDENING).not.toContain('--init');
  });
});

describe('interactiveRunArgs bridge mount', () => {
  it('adds exactly one rw bind for the bridge dir at /karst-bridge/<id>', () => {
    const plain = interactiveRunArgs(base);
    const withBridge = interactiveRunArgs({ ...base, ticketId: 7, bridgeDir: '/g/events/7' });
    expect(withBridge).toContain('type=bind,source=/g/events/7,target=/karst-bridge/7');
    expect(withBridge.join(' ')).not.toContain('readonly,target=/karst-bridge');
    expect(withBridge.length).toBe(plain.length + 2);
  });
  it('throws when bridgeDir is set without ticketId (programming error)', () => {
    expect(() => interactiveRunArgs({ ...base, bridgeDir: '/g/events/7' })).toThrow('karst: a bridge mount needs a ticketId');
  });
  it('omits the bridge mount without bridgeDir', () => {
    expect(interactiveRunArgs(base).join(' ')).not.toContain('karst-bridge');
  });
  it('mounts <bridgeDir>/antigravity/gemini at /home/node/.gemini for antigravity core when bridgeDir is set', () => {
    const withBridge = interactiveRunArgs({ ...base, core: 'antigravity', ticketId: 7, bridgeDir: '/g/events/7' });
    expect(withBridge).toContain('type=bind,source=/g/events/7/antigravity/gemini,target=/home/node/.gemini');
    expect(withBridge.join(' ')).not.toContain('readonly,target=/home/node/.gemini');
  });
  it('mounts <bridgeDir>/antigravity/gemini at /home/node/.gemini for agy core when bridgeDir is set', () => {
    const withBridge = interactiveRunArgs({ ...base, core: 'agy', ticketId: 7, bridgeDir: '/g/events/7' });
    expect(withBridge).toContain('type=bind,source=/g/events/7/antigravity/gemini,target=/home/node/.gemini');
  });
  it('does not mount /home/node/.gemini for opencode even when bridgeDir is set', () => {
    const withBridge = interactiveRunArgs({ ...base, core: 'opencode', ticketId: 7, bridgeDir: '/g/events/7' });
    expect(withBridge.join(' ')).not.toContain('/home/node/.gemini');
  });
});

describe('memory flags', () => {
  const memory = { interactiveMemory: '2g', interactiveReservation: '1g', gateMemory: '3g', gateReservation: '1536m' };
  const names = dockerNames({ projectRoot: '/p', ticketId: 1, core: 'opencode' });
  const pair = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1];

  it('interactive run emits the interactive limit and reservation', () => {
    const argv = interactiveRunArgs({ ...base, memory });
    expect(pair(argv, '--memory')).toBe('2g');
    expect(pair(argv, '--memory-reservation')).toBe('1g');
  });

  it('gate run emits the gate limit and reservation', () => {
    const argv = gateRunArgs(names, undefined, 'run', 'npm', ['test'], {}, memory);
    expect(pair(argv, '--memory')).toBe('3g');
    expect(pair(argv, '--memory-reservation')).toBe('1536m');
  });

  it('adds no memory flag without limits', () => {
    expect(interactiveRunArgs(base)).not.toContain('--memory');
    expect(gateRunArgs(names, undefined, 'run', 'npm', [], {})).not.toContain('--memory-reservation');
  });
});

describe('host account folders stay out of the container', () => {
  const env = { CLAUDE_CONFIG_DIR: '/h/c', CODEX_HOME: '/h/x', ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/h/a', KARST_X: '1' };
  it('drops the account home variables and keeps the rest', () => {
    expect(withoutHostAccountDirs(env)).toEqual({ KARST_X: '1' });
  });
  it('applies to envArgs, headlessExecArgs and gateRunArgs', () => {
    expect(envArgs(env, 'opencode').join(' ')).not.toMatch(/CLAUDE_CONFIG_DIR|CODEX_HOME|ANTIGRAVITY/);
    expect(envArgs(env, 'opencode')).toContain('KARST_X');
    expect(headlessExecArgs('c', 'r1', 'x', [], env).join(' ')).not.toMatch(/\/h\//);
    expect(gateRunArgs(names, undefined, 'run', 'npm', [], env).join(' ')).not.toMatch(/\/h\//);
  });
});

/** The value of every `--env` flag, in argv order. */
const envValues = (argv: readonly string[]): string[] =>
  argv.flatMap((token, i) => (token === '--env' && argv[i + 1] !== undefined ? [argv[i + 1]!] : []));

describe('--env-file mode (remote docker, T1399)', () => {
  const ENV_FILE = '/karst/ws/env/docker.env';
  const env = {
    OPENCODE_CONFIG_CONTENT: '{"permission":{"edit":"allow"}}',
    KARST_OPENCODE2_MODEL_STATE_JSON: '{"recent":[]}',
    XDG_DATA_HOME: '/host/x/data',
    XDG_STATE_HOME: '/host/x/state',
    TERM: 'xterm-256color',
    CLAUDE_CONFIG_DIR: '/h/c',
  };

  it('leaves the LOCAL argv byte-identical: envArgs, not one --env-file', () => {
    const local = interactiveRunArgs({ ...base, env });
    const expected = envArgs(env, base.core);
    expect(local).not.toContain('--env-file');
    const workdir = local.indexOf('--workdir');
    expect(local.slice(workdir - expected.length, workdir)).toEqual(expected);
    expect(envValues(local)).toEqual(envValues(expected));
  });

  it('emits --env-file, value-form XDG remaps and PROXY_ENV only', () => {
    const argv = interactiveRunArgs({ ...base, env, envFile: ENV_FILE });
    const i = argv.indexOf('--env-file');
    expect(i).toBeGreaterThan(0);
    expect(argv[i + 1]).toBe(ENV_FILE);
    expect(envValues(argv)).toEqual([
      // opencode v1: its data home is the PARENT of the seeded auth.json dir.
      'XDG_DATA_HOME=/home/node/.local/share',
      'XDG_STATE_HOME=/home/node/.local/state',
      'HTTPS_PROXY=http://karst-proxy:3128', 'HTTP_PROXY=http://karst-proxy:3128',
      'https_proxy=http://karst-proxy:3128', 'http_proxy=http://karst-proxy:3128',
      'NO_PROXY=localhost,127.0.0.1', 'no_proxy=localhost,127.0.0.1',
    ]);
  });

  it('remaps XDG to the v2 store for an opencode2 launch', () => {
    const argv = interactiveRunArgs({ ...base, core: 'opencode2', env, envFile: ENV_FILE });
    expect(envValues(argv)).toEqual([
      'XDG_DATA_HOME=/home/node/.local/share/opencode/xdg/data',
      'XDG_STATE_HOME=/home/node/.local/share/opencode/xdg/state',
      'HTTPS_PROXY=http://karst-proxy:3128', 'HTTP_PROXY=http://karst-proxy:3128',
      'https_proxy=http://karst-proxy:3128', 'http_proxy=http://karst-proxy:3128',
      'NO_PROXY=localhost,127.0.0.1', 'no_proxy=localhost,127.0.0.1',
    ]);
  });

  it('emits ZERO by-name --env flags: every value is a K=V, and no secret or host path lands in the argv', () => {
    const argv = interactiveRunArgs({ ...base, env, envFile: ENV_FILE });
    for (const value of envValues(argv)) expect(value).toContain('=');
    const joined = argv.join(' ');
    expect(joined).not.toContain('OPENCODE_CONFIG_CONTENT');
    expect(joined).not.toContain('"permission"');
    expect(joined).not.toContain('TERM');
    expect(joined).not.toContain('COLORTERM');
    expect(joined).not.toContain('/h/c');
    expect(joined).not.toContain('/host/x');
  });

  it('keeps the opencode2 model-state prelude, with the seed in the env file only', () => {
    const seed = '{"recent":[{"providerID":"p","modelID":"m"}],"favorite":[],"variant":{}}';
    const argv = interactiveRunArgs({ ...base, core: 'opencode2', args: ['--standalone'], env: { KARST_OPENCODE2_MODEL_STATE_JSON: seed }, envFile: ENV_FILE });
    expect(argv.slice(-6, -1)).toEqual(['sh', '-c', expect.any(String), 'karst-opencode2', 'opencode2']);
    expect(argv[argv.indexOf('-c') + 1]).toContain('exec "$@"');
    expect(argv).not.toContain(seed);
    expect(argv).not.toContain('KARST_OPENCODE2_MODEL_STATE_JSON');
  });

  it('refuses an env file path with a newline, in every entry point', () => {
    expect(() => interactiveRunArgs({ ...base, envFile: '/a\nb' })).toThrow(/unsafe env file path/);
    expect(() => headlessExecArgs('c', 'r1', 'x', [], {}, '/a\rb')).toThrow(/unsafe env file path/);
    expect(() => gateRunArgs(names, undefined, 'run', 'npm', [], {}, undefined, '/a\nb')).toThrow(/unsafe env file path/);
  });

  it('headlessExecArgs adds --env-file after the non-secret karst flags, bytes unchanged without it', () => {
    expect(headlessExecArgs('c', 'r1', 'x', [], { KARST_X: '1' }, ENV_FILE)).toEqual([
      'exec', '--interactive', '--env', 'KARST_X=1', '--env-file', ENV_FILE, '--workdir', '/work/repo', 'c',
      'sh', '-c', 'echo $$ > "/tmp/karst-run-$1.pid"; shift; exec "$@"', 'karst-run', 'r1', 'x',
    ]);
    expect(headlessExecArgs('c', 'r1', 'x', [], { KARST_X: '1' })).toEqual([
      'exec', '--interactive', '--env', 'KARST_X=1', '--workdir', '/work/repo', 'c',
      'sh', '-c', 'echo $$ > "/tmp/karst-run-$1.pid"; shift; exec "$@"', 'karst-run', 'r1', 'x',
    ]);
    expect(headlessExecArgs('c', 'r1', 'x', [], {})).not.toContain('--env-file');
  });

  it('gateRunArgs adds --env-file and keeps hardening, volumes and PROXY_ENV; bytes unchanged without it', () => {
    const plain = gateRunArgs(names, undefined, 'run', 'npm', ['test'], { KARST_X: '1' });
    const remote = gateRunArgs(names, undefined, 'run', 'npm', ['test'], { KARST_X: '1' }, undefined, ENV_FILE);
    expect(plain).not.toContain('--env-file');
    const at = remote.indexOf('--env-file');
    expect(remote[at + 1]).toBe(ENV_FILE);
    // Removing exactly the `--env-file <path>` pair gives back the local argv, byte for byte.
    expect(remote.filter((_, i) => i !== at && i !== at + 1)).toEqual(plain);
    expect(remote.slice(-2)).toEqual(['npm', 'test']);
    expect(remote).toEqual(expect.arrayContaining(['--cap-drop', 'ALL', 'no-new-privileges', '--init']));
  });
});
