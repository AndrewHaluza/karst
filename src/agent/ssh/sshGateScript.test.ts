import { describe, expect, it } from 'vitest';
import { dockerKillRetryScript } from './sshDockerGate.js';
import { sweepScript } from './sshGateScript.js';

/**
 * The gate scripts are STRINGS, and the rules that matter for a second gate
 * sitting beside a first one (D830, part C) live in their text: TERM before
 * KILL, the pgid file kept on a failed kill, and the live run ids passed as
 * positional parameters. The behaviour under a real `sh` is
 * `sshGateScript.integration.test.ts`.
 */

const WS = '/srv/karst/karst-0123abcd-7-claude';
const RUN_ID = 'aaaaaaaaaaaaaaaa';

describe('sweepScript (D830, edit 8)', () => {
  it('escalates TERM to KILL, and a failure keeps the pgid file for the next sweep', () => {
    const script = sweepScript(WS, []);
    const termAt = script.indexOf('kill -TERM "-$p"');
    const killAt = script.indexOf('kill -KILL "-$p"');
    const failedAt = script.indexOf('if alive; then failed="$id"; continue; fi');
    const removedAt = script.indexOf('rm -f -- "$f" "$ws/gate-$id.owner" "$ws/gates/$id.exit"');
    expect(termAt).toBeGreaterThanOrEqual(0);
    expect(termAt).toBeLessThan(killAt);
    expect(killAt).toBeLessThan(failedAt);
    // The file is removed only by a branch that a surviving group never reaches.
    expect(failedAt).toBeLessThan(removedAt);
    expect(script).toContain('an earlier gate group is still alive after KILL');
    expect(script.indexOf('exit 1')).toBeLessThan(script.indexOf('exit 0'));
  });

  it('passes the live run ids as positional parameters and never as script text', () => {
    const script = sweepScript(WS, [RUN_ID], 3);
    expect(script).toContain(`set -- '${RUN_ID}'`);
    expect(script).toContain('skip=0; for l in "$@"; do [ "$l" = "$id" ] && skip=1; done');
    expect(script).toContain(`[ "$i" -lt 3 ]`);
    expect(sweepScript(WS, [])).toContain('set --\n');
  });

  it.each([[-1], [1.5], [Number.NaN]])('refuses the grace %j', (grace) => {
    expect(() => sweepScript(WS, [], grace)).toThrow('ssh gate: invalid sweep grace');
  });

  it.each(['', 'xyz', `${RUN_ID}-suffix`])('refuses the live run id %j', (id) => {
    expect(() => sweepScript(WS, [id])).toThrow('ssh gate: invalid run id');
  });
});

describe('dockerKillRetryScript (D830, part C)', () => {
  it.each([[-1], [2.5]])('refuses the settle %j', (settle) => {
    expect(() => dockerKillRetryScript([], settle)).toThrow('ssh docker gate: invalid settle');
  });

  it('kills only recorded pids that are not live here, and keeps an unusable pid numeric', () => {
    const script = dockerKillRetryScript([RUN_ID], 0);
    expect(script).toContain('# karst-ssh-docker-kill-retry');
    expect(script).toContain(`set -- '${RUN_ID}'`);
    expect(script).toContain('if [ -n "$p" ] && [ "$p" -le 1 ]; then p=\'\'; fi');
    expect(script).toContain('kill -KILL "$p"');
    expect(script).toContain('rm -f -- "$f"');
    expect(script).toContain('an earlier gate process is still alive after KILL');
    expect(script).toContain(`[ "$i" -lt 0 ]`);
    expect(script.indexOf('exit 1')).toBeLessThan(script.indexOf('exit 0'));
  });
});
