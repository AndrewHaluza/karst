/**
 * Best-effort observation of a VS Code terminal's lifecycle.
 *
 * VS Code exposes a terminal's OUTPUT only through the proposed
 * `window.onDidWriteTerminalData` event. A shipped extension cannot use a
 * proposed API (it is absent from the stable runtime and an extension cannot
 * enable it), so karst observes only the terminal's CLOSE here. The graph
 * transport's optional `onDidWriteData` seam stays available to a host that
 * really can observe writes, but the VS Code host does not wire it — a launch
 * failure therefore records its own reason without a captured provider line.
 */

import * as vscode from 'vscode';
import { sessionCloseReasonOf, type SessionCloseInfo, type SessionTerminal } from './session.js';

/** Wire a terminal's close to `handler`, with its exit code, exactly once. */
export function observeTerminalClose(
  terminal: vscode.Terminal,
  handler: (exitCode?: number) => void,
): void {
  const sub = vscode.window.onDidCloseTerminal((closed) => {
    if (closed === terminal) {
      sub.dispose();
      handler(closed.exitStatus?.code);
    }
  });
}

/**
 * The `SessionTerminal` form of the same observation (D830): the exit code AND
 * why VS Code closed the terminal, so `sshCloseStopsAgent` can tell an intended
 * close (`user`/`extension`) from a detach, a shutdown or a disposal karst
 * itself initiated. A revived terminal often reports no `exitStatus` at all:
 * `reason` is then absent and the remote agent is kept.
 */
export function observeSessionTerminalClose(
  terminal: vscode.Terminal,
  handler: (info: SessionCloseInfo) => void,
): void {
  const sub = vscode.window.onDidCloseTerminal((closed) => {
    if (closed !== terminal) return;
    sub.dispose();
    const exit = closed.exitStatus;
    if (exit === undefined) {
      handler({});
      return;
    }
    handler({
      ...(exit.code !== undefined ? { code: exit.code } : {}),
      reason: sessionCloseReasonOf(exit.reason),
    });
  });
}

/** `SessionTerminal` over a real VS Code terminal. */
export function wrapSessionTerminal(terminal: vscode.Terminal): SessionTerminal {
  return {
    show: (preserveFocus) => terminal.show(preserveFocus),
    sendText: (text, addNewLine = true) => terminal.sendText(text, addNewLine),
    dispose: () => terminal.dispose(),
    onDidClose: (handler) => observeSessionTerminalClose(terminal, handler),
  };
}
