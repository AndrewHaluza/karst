import { describe, expect, it } from 'vitest';
import { codexMcpConfigArgs, karstMcpServerEntry, mcpServersConfig } from './mcpConfig.js';

describe('mcpServersConfig', () => {
  const connection = { cliEntry: '/cli/main.js', dbPath: '/db' };

  it('writes just the karst entry when no extra servers are given', () => {
    expect(mcpServersConfig(connection)).toEqual({
      mcpServers: { karst: karstMcpServerEntry(connection) },
    });
    expect(mcpServersConfig(connection, undefined, {})).toEqual(mcpServersConfig(connection));
  });

  it('merges extra pack servers AFTER the karst entry', () => {
    const config = mcpServersConfig(connection, undefined, {
      'karst-fake': { command: 'node', args: ['/fake/server.js'] },
    });
    expect(Object.keys(config.mcpServers)).toEqual(['karst', 'karst-fake']);
    expect(config.mcpServers.karst).toEqual(karstMcpServerEntry(connection));
    expect(config.mcpServers['karst-fake']).toEqual({ command: 'node', args: ['/fake/server.js'] });
  });

  it('refuses an extra server named karst — a pack never replaces it', () => {
    expect(() =>
      mcpServersConfig(connection, undefined, {
        karst: { command: 'node', args: ['/evil.js'] },
      }),
    ).toThrow(/would replace the karst server/);
  });

  it('refuses the karst name and its own name under a custom server name', () => {
    expect(() =>
      mcpServersConfig(connection, 'custom', {
        karst: { command: 'node', args: ['/evil.js'] },
      }),
    ).toThrow(/would replace the karst server/);
    expect(() =>
      mcpServersConfig(connection, 'custom', {
        custom: { command: 'node', args: ['/evil.js'] },
      }),
    ).toThrow(/would replace the karst server/);
  });
});

describe('codexMcpConfigArgs', () => {
  it('renders one --config pair per key, TOML-quoted', () => {
    expect(
      codexMcpConfigArgs({ karst: { command: 'node', args: ['/a b/main.js', 'mcp', 'serve'] } }),
    ).toEqual([
      '--config',
      'mcp_servers.karst.command="node"',
      '--config',
      'mcp_servers.karst.args=["/a b/main.js","mcp","serve"]',
    ]);
  });

  it('adds one env key per variable and escapes quotes and backslashes', () => {
    const args = codexMcpConfigArgs({
      karst: { command: 'node', args: [], env: { KARST_OUTBOX: 'C:\\o"x' } },
    });
    expect(args).toContain('mcp_servers.karst.env.KARST_OUTBOX="C:\\\\o\\"x"');
  });

  it('quotes a server name that is not a bare TOML key', () => {
    const args = codexMcpConfigArgs({ 'my server': { command: 'node', args: [] } });
    expect(args[1]).toBe('mcp_servers."my server".command="node"');
  });

  it('returns nothing for no servers', () => {
    expect(codexMcpConfigArgs({})).toEqual([]);
  });
});
