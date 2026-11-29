import type { SessionCloseInfo } from '../../ui/session.js';

/**
 * The ONE rule for "does this terminal close stop the remote agent?" (D830).
 *
 * tmux keeps the remote agent alive on purpose (D555): a dropped connection and
 * a window reload both attach back to it (`@arch:AC-37`), so only an INTENDED
 * close stops it. VS Code names an intended close `user` (the tab was closed) or
 * `extension` (karst closed it: Stop, Autopilot stop, close ticket, idle end).
 *
 * Everything else KEEPS the agent:
 * - `process` with ANY code, including 0: a tmux detach (`prefix d`) exits the
 *   client cleanly, and the session must keep running for the next attach.
 * - `shutdown` (the IDE is going away) and `unknown` (some VS Code builds).
 * - `replace` / `recovery`: karst's own disposal, `replace` immediately followed
 *   by a launch that kills and recreates the session itself (D555).
 * - no `reason` at all: a revived terminal often reports no `exitStatus`.
 *
 * vscode-free and pure, so the table is testable without the editor.
 */
export function sshCloseStopsAgent(info: SessionCloseInfo | undefined): boolean {
  return info?.reason === 'user' || info?.reason === 'extension';
}
