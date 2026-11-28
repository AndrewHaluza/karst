/**
 * Settings → Agents → Sandbox → SSH remotes (`data-region="remotes"`, D825).
 *
 * The table the per-core `ssh: <name>` chooser points at (`@arch:AC-35`): one
 * row per declared remote with its name, `user@host:port`, mode, remote
 * directory, `allowHostServices`, preflight status and a Re-check.
 *
 * - Add, Change and Remove are DRAFT edits of the Agents tab; the tab's Save
 *   writes them (`remoteDraft.ts` keeps every field it does not show and
 *   repoints or clears a core choice when a remote is renamed or removed).
 * - Every field runs the SAME validator the manifest loader runs (D553,
 *   `manifest/remoteFields.ts`), and its error sits next to the field
 *   (`@ui:UI-R25`, `@ui:SG-16`). A field error blocks the Agents Save, and
 *   the host validator is the final check.
 * - `keyPath` takes a PATH. The key content is never entered or stored here.
 * - An unconfirmed remote shows the confirm action: it runs zero ssh until the
 *   user allows it (D553), so a probe there would report nothing.
 * - The preflight runs on its own message, so opening or saving the page stays
 *   fast; Re-check sends the same message as the per-core panel.
 */
import { useEffect, useState } from 'react';
import type { RemoteDef, RemoteMode } from '../../../../manifest/types.js';
import { remoteFieldError } from '../../../../manifest/remoteFields.js';
import { wantedBackends } from '../../../../agent/backendChoices.js';
import { useSettingsApp } from '../SettingsAppContext.js';
import { Button } from '../primitives/Button.js';
import { DestructiveButton } from '../primitives/DestructiveButton.js';
import { Field } from '../primitives/Field.js';
import { SshStatusLine } from './SshStatusLine.js';
import {
  newRemote,
  nextRemoteName,
  portFromText,
  remoteNames,
  remoteTarget,
  removeRemote,
  renameRemote,
  withoutField,
  writeRemote,
} from './remoteDraft.js';

const HOST_SERVICES_WARNING = 'Every user of this machine can reach the baseline host services';
const KEY_PATH_HELP = 'A path under ~/.ssh/. Karst never reads or stores the key content.';

/** The mode options, in the order the manifest grammar lists them. */
const MODE_OPTIONS = [
  { value: 'direct', label: 'direct' },
  { value: 'docker', label: 'docker' },
] as const;

function isRemoteMode(value: string): value is RemoteMode {
  return value === 'direct' || value === 'docker';
}

export function RemotesPanel() {
  const { state, edit, send, setPendingErrors } = useSettingsApp();
  const draft = state.draft;
  const names = remoteNames(draft);
  const remotes = draft.remotes ?? {};
  // The raw text of a name or a port being typed. Both can be invalid for a
  // moment, and the field must keep that text AND show its error. A rejected
  // port goes into the draft, so its error blocks Save (diagnostics.ts). A name
  // re-keys the row, so a rejected name stays here and is reported below.
  const [nameText, setNameText] = useState<Readonly<Record<string, string>>>({});
  const [portText, setPortText] = useState<Readonly<Record<string, string>>>({});

  // A typed name that is not committed is not in the draft: report its error so
  // the Agents Save stays blocked while the field shows it (T1415).
  const nameErrors = Object.entries(nameText).filter(
    ([name, text]) => remotes[name] !== undefined && text !== name
      && (remoteFieldError('name', text) !== undefined || remotes[text] !== undefined),
  ).length;
  useEffect(() => {
    setPendingErrors('agents', nameErrors);
  }, [setPendingErrors, nameErrors]);
  useEffect(() => () => setPendingErrors('agents', 0), [setPendingErrors]);

  const add = (): void => {
    const name = nextRemoteName(draft);
    edit((current) => writeRemote(current, name, newRemote()));
  };

  const setPort = (name: string, def: RemoteDef, text: string): void => {
    setPortText((current) => ({ ...current, [name]: text }));
    const port = portFromText(text);
    const next = withoutField(def, 'port');
    edit((current) => writeRemote(current, name, port === undefined ? next : { ...next, port }));
  };

  /**
   * The name is applied on commit (blur / Enter), never per keystroke: the row
   * is keyed by its name, so a re-key mid-word would remount the input and drop
   * the caret. The typed text stays in the field with its error until commit.
   */
  const setName = (name: string, text: string, commit: boolean): void => {
    const free = remoteFieldError('name', text) === undefined && (text === name || remotes[text] === undefined);
    const takes = commit && free;
    setNameText((current) => {
      const next = { ...current };
      delete next[name];
      // Keep a rejected or not-yet-committed text under the committed key so
      // the row shows it and its error.
      if (!takes) next[name] = text;
      return next;
    });
    if (!takes) return;
    setPortText((current) => {
      if (!(name in current)) return current;
      const next = { ...current, [text]: current[name] as string };
      delete next[name];
      return next;
    });
    edit((current) => renameRemote(current, name, text) ?? current);
  };

  return (
    <div className="section-block remotes-panel" data-region="remotes">
      <div className="section-head">
        <div>
          <div className="section-title">SSH remotes</div>
          <div className="section-desc">
            Named Linux targets. A core set to <code>ssh:&lt;name&gt;</code> runs there: prompted in{' '}
            <code>direct</code> mode, sandboxed in <code>docker</code> mode. Save the tab to write the change.
          </div>
        </div>
        <Button variant="secondary" size="sm" onClick={add}>
          + Add remote
        </Button>
      </div>

      {names.length === 0 ? (
        <div className="k-empty">
          <div className="k-empty-title">No SSH remotes declared.</div>
          <div className="k-empty-desc">
            Add a remote, then choose <code>ssh: &lt;name&gt;</code> for a core above.
          </div>
        </div>
      ) : (
        <div className="remotes-table" role="group" aria-label="SSH remotes">
          {names.map((name) => {
            const def = remotes[name] as RemoteDef;
            const shownName = nameText[name] ?? name;
            const duplicate = shownName !== name && remotes[shownName] !== undefined;
            const nameError = remoteFieldError('name', shownName) ?? (duplicate ? `remote '${shownName}' is already declared` : undefined);
            const shownPort = portText[name] ?? (def.port === undefined ? '' : String(def.port));
            const portError = remoteFieldError('port', portFromText(shownPort));
            const status = state.backendStatus?.ssh?.[name];
            const target = remoteTarget(def);
            return (
              <div className="remotes-row" data-remote={name} data-testid={`remote-row-${name}`} key={name}>
                <div className="remotes-row-head">
                  <span className="remotes-target mono">{target}</span>
                  <span className="remotes-row-actions">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => send.checkBackends(wantedBackends(draft.agentBackends))}
                    >
                      Re-check
                    </Button>
                    <DestructiveButton action="remove-remote" size="sm" onClick={() => edit((current) => removeRemote(current, name))}>
                      Remove
                    </DestructiveButton>
                  </span>
                </div>
                <div className="form-grid remotes-fields">
                  <Field
                    label="Name"
                    help="The manifest key: lowercase letters, digits and dashes."
                    error={nameError}
                    control={{
                      kind: 'input',
                      name: `f-remote-name-${name}`,
                      value: shownName,
                      placeholder: 'devbox',
                      onChange: (text) => setName(name, text, false),
                      onCommit: (text) => setName(name, text, true),
                    }}
                  />
                  <Field
                    label="Host"
                    error={remoteFieldError('host', def.host)}
                    control={{
                      kind: 'input',
                      name: `f-remote-host-${name}`,
                      value: def.host,
                      placeholder: 'devbox.internal',
                      onChange: (value) => edit((current) => writeRemote(current, name, { ...def, host: value })),
                    }}
                  />
                  <Field
                    label="User"
                    error={remoteFieldError('user', def.user)}
                    control={{
                      kind: 'input',
                      name: `f-remote-user-${name}`,
                      value: def.user,
                      placeholder: 'dev',
                      onChange: (value) => edit((current) => writeRemote(current, name, { ...def, user: value })),
                    }}
                  />
                  <Field
                    label="Port"
                    help="Blank uses 22."
                    error={portError}
                    control={{
                      kind: 'input',
                      name: `f-remote-port-${name}`,
                      value: shownPort,
                      placeholder: '22',
                      onChange: (text) => setPort(name, def, text),
                    }}
                  />
                  <Field
                    label="Key path"
                    help={KEY_PATH_HELP}
                    error={remoteFieldError('keyPath', def.keyPath)}
                    control={{
                      kind: 'input',
                      name: `f-remote-keyPath-${name}`,
                      value: def.keyPath ?? '',
                      placeholder: '~/.ssh/id_ed25519',
                      onChange: (value) => {
                        const next = withoutField(def, 'keyPath');
                        edit((current) => writeRemote(current, name, value === '' ? next : { ...next, keyPath: value }));
                      },
                    }}
                  />
                  <Field
                    label="Mode"
                    error={remoteFieldError('mode', def.mode)}
                    control={{
                      kind: 'select',
                      name: `f-remote-mode-${name}`,
                      value: def.mode,
                      options: MODE_OPTIONS,
                      onChange: (value) => {
                        if (!isRemoteMode(value)) return;
                        edit((current) => writeRemote(current, name, { ...def, mode: value }));
                      },
                    }}
                  />
                  <Field
                    label="Remote directory"
                    help="Absolute path on the remote; Karst keeps only its own workspace names."
                    error={remoteFieldError('remoteDir', def.remoteDir)}
                    control={{
                      kind: 'input',
                      name: `f-remote-remoteDir-${name}`,
                      value: def.remoteDir,
                      placeholder: '/srv/remote',
                      onChange: (value) => edit((current) => writeRemote(current, name, { ...def, remoteDir: value })),
                    }}
                  />
                  <Field
                    label="Allow baseline host services"
                    help={HOST_SERVICES_WARNING}
                    control={{
                      kind: 'checkbox',
                      name: `f-remote-allowHostServices-${name}`,
                      checked: def.allowHostServices === true,
                      onChange: (checked) => {
                        const next = withoutField(def, 'allowHostServices');
                        edit((current) => writeRemote(current, name, checked ? { ...next, allowHostServices: true } : next));
                      },
                    }}
                  />
                  <div className="remotes-status">
                    <span className="field-label">Status</span>
                    <SshStatusLine
                      name={name}
                      mode={def.mode}
                      status={status}
                      testId={`remote-status-${name}`}
                      onConfirm={() => send.confirmRemote(name)}
                    />
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
