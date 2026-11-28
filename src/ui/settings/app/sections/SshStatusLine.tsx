/**
 * The readiness line of ONE declared ssh remote (D825, @arch:AC-35).
 *
 * Both the per-core chooser and the Remotes table show it, so the words and the
 * warning colour cannot drift between them. The line names what the launch
 * does: `prompted (no sandbox on a direct remote)` for `mode: direct`, and
 * `sandboxed` for `mode: docker` (@arch:AC-67).
 *
 * An UNCONFIRMED remote runs zero ssh (D553), so it gets the confirm action
 * instead of a probe. The preflight reason carries its own fix hint (it names
 * the missing tool); warnings sit under an ok status in the warn colour.
 */
import { Fragment, type ReactNode } from 'react';
import type { RemoteMode } from '../../../../manifest/types.js';
import type { SshBackendStatus } from '../../../../agent/effectiveBackend.js';
import { Button } from '../primitives/Button.js';

/** What a launch does on this mode, in the words the operator sees. */
export function sshModeText(mode: RemoteMode): string {
  return mode === 'docker' ? 'sandboxed' : 'prompted (no sandbox on a direct remote)';
}

/** An unconfirmed remote's reason; the only failure the UI can repair here. */
export function isRemoteUnconfirmed(name: string, status: SshBackendStatus): boolean {
  return !status.ok && status.reason === `ssh remote ${name} not confirmed`;
}

/**
 * A reason, with a backticked command (`sbx login`, `ssh devbox`) as `<code>`.
 * The split is pure React — never raw HTML.
 */
function reasonNode(reason: string, keyBase: string): ReactNode {
  return reason.split(/(`[^`]*`)/).map((part, index) =>
    part.startsWith('`') && part.endsWith('`') && part.length > 1 ? (
      <code key={`${keyBase}:${index}`}>{part.slice(1, -1)}</code>
    ) : (
      <Fragment key={`${keyBase}:${index}`}>{part}</Fragment>
    ),
  );
}

export interface SshStatusLineProps {
  readonly name: string;
  readonly mode: RemoteMode;
  readonly status: SshBackendStatus | undefined;
  readonly testId: string;
  /** The confirm action for an unconfirmed remote; absent hides the button. */
  readonly onConfirm?: () => void;
}

export function SshStatusLine({ name, mode, status, testId, onConfirm }: SshStatusLineProps) {
  const modeText = sshModeText(mode);
  if (status === undefined) {
    return (
      <span className="field-help backend-status ssh-status" data-testid={testId}>
        {modeText} · not checked
      </span>
    );
  }
  if (!status.ok) {
    return (
      <span className="backend-status ssh-status is-error" data-testid={testId}>
        <span className="backend-ssh-mode">{modeText} · </span>
        <span role="alert">{reasonNode(status.reason, testId)}</span>
        {isRemoteUnconfirmed(name, status) && onConfirm !== undefined ? (
          <Button className="ssh-confirm" variant="secondary" size="sm" onClick={onConfirm}>
            Confirm…
          </Button>
        ) : null}
      </span>
    );
  }
  return (
    <span className="backend-status ssh-status" data-testid={testId}>
      <span className="backend-ssh-mode">{modeText}</span> · {name} ok
      {(status.warnings ?? []).map((warning) => (
        <span className="backend-status-warning" key={warning} data-testid={`${testId}-warning`}>
          {warning}
        </span>
      ))}
    </span>
  );
}
