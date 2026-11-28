/**
 * The sandbox backend selector on the Agents page (arch:AC-32, arch:AC-35): one
 * row per core with only the values that core can use, what each core actually
 * resolves to, and the readiness of the selected backend in that row. Opt-in;
 * host is the default and choosing it deletes the core's key.
 *
 * SET-46: the row names the core by its display name and mark, never the raw id
 * (`agy` is `Antigravity CLI`), and the segments read `Host` / `sbx` / `Docker`.
 * SET-47: each non-host selection explains itself in ITS row — the command the
 * operator must run is rendered as code — instead of in one block after the
 * table. SET-48: the segments are the shared radio-group primitive, so arrow
 * keys move the choice and the focus together.
 *
 * D825 adds the ssh choices (`arch:AC-67`): one `ssh: <name>` per DECLARED
 * remote the core may use there — a direct remote takes the four ssh cores, a
 * docker remote only opencode/opencode2, and agy never. Above three choices the
 * radio group becomes a labeled select (`@ui:SG-13`), so several remotes cannot
 * overflow the row. The probe covers every declared remote (D827), and the
 * status line shows the mode (`prompted` / `sandboxed`), the preflight reason,
 * its warnings and — for an unconfirmed remote — the confirm action (D553).
 */
import { Fragment, type ReactNode, useEffect } from 'react';
import type { Manifest, RemoteDef } from '../../../../manifest/types.js';
import {
  allowedBackends,
  BACKEND_CORE_PROVIDER,
  BACKEND_CORES,
  backendCoreKey,
  parseSshBackend,
  sshAllowed,
  wantedBackends,
  type AgentBackends,
  type BackendCore,
  type CoreBackend,
} from '../../../../agent/backendChoices.js';
import type { BackendStatus } from '../../../../agent/effectiveBackend.js';
import { SSH_DOCKER_CORES } from '../../../../agent/sandboxCores.js';
import type { BackendStatuses } from '../../state.js';
import { useSettingsApp } from '../SettingsAppContext.js';
import { Button } from '../primitives/Button.js';
import { Field } from '../primitives/Field.js';
import { SegmentedControl } from '../primitives/SegmentedControl.js';
import { AgentCoreIcon } from './AgentCoreIcon.js';
import { providerLabel } from './presetDraft.js';
import { SshStatusLine } from './SshStatusLine.js';

const NO_SANDBOX_NOTE = 'no sandbox yet';

/** The segment copy: `sbx` stays lowercase because that is the product's name. */
const BACKEND_TEXT: Readonly<Record<'host' | 'sbx' | 'docker', string>> = {
  host: 'Host',
  sbx: 'sbx',
  docker: 'Docker',
};

/** The label of one choice; an `ssh:` value keeps the remote name the user typed. */
function choiceLabel(value: CoreBackend): string {
  const remote = parseSshBackend(value);
  if (remote !== undefined) return `ssh: ${remote}`;
  return value in BACKEND_TEXT ? BACKEND_TEXT[value as 'host' | 'sbx' | 'docker'] : value;
}

function setCoreBackend(core: BackendCore, value: CoreBackend): (draft: Manifest) => Manifest {
  return (draft) => {
    const kept = Object.entries(draft.agentBackends ?? {}).filter(([key]) => key !== core);
    const entries = value === 'host' ? kept : [...kept, [core, value]];
    const manifest = { ...draft };
    delete manifest.agentBackends;
    return entries.length === 0 ? manifest : { ...manifest, agentBackends: Object.fromEntries(entries) as AgentBackends };
  };
}

/** One choice in a row; the select and the radio group both read it. */
interface BackendChoice {
  readonly value: CoreBackend;
  readonly label: string;
}

/** The ssh choices a core may use: only a declared remote whose mode accepts the core. */
function sshChoices(core: BackendCore, remotes: Readonly<Record<string, RemoteDef>>): readonly BackendChoice[] {
  if (!sshAllowed(core)) return [];
  const key = backendCoreKey(core);
  return Object.entries(remotes)
    .filter(([, def]) =>
      def.mode !== 'docker' || (SSH_DOCKER_CORES as readonly string[]).includes(key),
    )
    .map(([name]) => ({ value: `ssh:${name}` as CoreBackend, label: `ssh: ${name}` }));
}

/**
 * A backend's readiness for one row. A command inside backticks (`sbx login`)
 * renders as `<code>`; the split is pure React — never raw HTML.
 */
function statusNode(core: BackendCore, backend: 'sbx' | 'docker', status: BackendStatus | undefined): ReactNode {
  const testId = `backend-status-${core}`;
  if (status === undefined) {
    return <span className="field-help backend-status" data-testid={testId}>not checked</span>;
  }
  if (status.ok) {
    return <span className="field-help backend-status" data-testid={testId}>ready</span>;
  }
  return (
    <span className="backend-status is-error" data-testid={testId} role="alert">
      <span className="backend-status-name">{backend}: </span>
      {status.reason.split(/(`[^`]*`)/).map((part, index) =>
        part.startsWith('`') && part.endsWith('`') && part.length > 1 ? (
          // The index keeps the key unique: a reason that starts and ends with a
          // command ('`sbx login`') splits into ['', '`sbx login`', ''] and the
          // two empty literal segments would otherwise share one key.
          <code key={`${testId}:${index}`}>{part.slice(1, -1)}</code>
        ) : (
          <Fragment key={`${testId}:${index}`}>{part}</Fragment>
        ),
      )}
    </span>
  );
}

/** The selected row's readiness: the ssh line names its remote, the local kinds keep their own status. */
function rowStatus(
  core: BackendCore,
  current: CoreBackend,
  remotes: Readonly<Record<string, RemoteDef>>,
  status: BackendStatuses | undefined,
  onConfirm: (name: string) => void,
): ReactNode {
  const remoteName = parseSshBackend(current);
  if (remoteName !== undefined) {
    const remote = remotes[remoteName];
    if (remote === undefined) {
      return (
        <span className="backend-status is-error" data-testid={`backend-status-${core}`} role="alert">
          ssh: remote &apos;{remoteName}&apos; is not declared
        </span>
      );
    }
    return (
      <SshStatusLine
        name={remoteName}
        mode={remote.mode}
        status={status?.ssh?.[remoteName]}
        testId={`backend-status-${core}`}
        onConfirm={() => onConfirm(remoteName)}
      />
    );
  }
  if (current === 'sbx') return statusNode(core, 'sbx', status?.sbx);
  if (current === 'docker') return statusNode(core, 'docker', status?.docker);
  return null;
}

export function BackendPanel() {
  const { state, edit, send } = useSettingsApp();
  const backends = state.draft.agentBackends;
  const remotes = state.draft.remotes ?? {};
  const want = wantedBackends(backends);
  const status = state.backendStatus ?? undefined;
  // The probe covers EVERY declared remote (D827), because a ticket may select
  // any of them. Re-run it when the declared set changes, so a saved remote
  // shows its real status without pressing Re-check.
  const remotesKey = Object.keys(remotes).sort().join(',');
  useEffect(() => {
    send.checkBackends({ sbx: want.sbx, docker: want.docker, ssh: want.ssh });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the wanted flags and the declared remotes
  }, [want.sbx, want.docker, want.ssh, remotesKey]);
  return (
    <div className="section-block" data-region="backend">
      <div className="section-head">
        <div>
          <div className="section-title">Sandbox backend</div>
          <div className="section-desc">
            Run agent sessions inside a sandbox so they ask for fewer permissions. Choose per core: host stays
            the default, and an unavailable backend falls back to a prompted host session with the reason shown.
            An <code>ssh</code> choice runs the core on a declared remote (see SSH remotes below).
          </div>
        </div>
      </div>
      <div className="form-grid">
        {BACKEND_CORES.map((core) => {
          const allowed = allowedBackends(core);
          const current = backends?.[core] ?? 'host';
          const ssh = sshChoices(core, remotes);
          const offered: readonly BackendChoice[] = [
            ...allowed.map((value) => ({ value, label: choiceLabel(value) })),
            ...ssh,
          ];
          // A saved value the row no longer offers stays visible (and repairable)
          // instead of disappearing behind the first option.
          const choices = offered.some((option) => option.value === current)
            ? offered
            : [...offered, { value: current, label: choiceLabel(current) }];
          const label = (
            <span className="backend-core">
              <AgentCoreIcon provider={BACKEND_CORE_PROVIDER[core]} />
              <span>{providerLabel(BACKEND_CORE_PROVIDER[core])}</span>
            </span>
          );
          const statusForRow = rowStatus(core, current, remotes, status, (name) => send.confirmRemote(name));
          // Above three choices a radio group overflows, so the row uses the
          // labeled select (@ui:SG-13, @ui:UI-R25).
          if (choices.length > 3) {
            return (
              <Field
                key={core}
                id={`backend-select-${core}`}
                label={label}
                control={{
                  kind: 'select',
                  name: `backend-${core}`,
                  value: current,
                  options: choices,
                  onChange: (value) => edit(setCoreBackend(core, value as CoreBackend)),
                }}
                meta={statusForRow}
              />
            );
          }
          return (
            <Fragment key={core}>
              <span className="field-label" id={`backend-label-${core}`}>
                {label}
              </span>
              <div className="field-control backend-control" data-testid={`backend-row-${core}`}>
                <SegmentedControl
                  labelId={`backend-label-${core}`}
                  value={current}
                  options={choices}
                  disabled={allowed.length === 1 && ssh.length === 0}
                  onChange={(value) => edit(setCoreBackend(core, value as CoreBackend))}
                />
                {allowed.length === 1 && ssh.length === 0 ? <span className="field-help">{NO_SANDBOX_NOTE}</span> : null}
                {statusForRow}
              </div>
            </Fragment>
          );
        })}
      </div>
      <Button
        className="backend-recheck"
        variant="secondary"
        size="sm"
        onClick={() => send.checkBackends({ sbx: want.sbx, docker: want.docker, ssh: want.ssh })}
      >
        Re-check
      </Button>
    </div>
  );
}
