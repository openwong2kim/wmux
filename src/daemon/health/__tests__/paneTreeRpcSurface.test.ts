// Pausing or stopping a pane's tree is the owner's act in the app: no MCP
// tool, CLI verb, phone or remote PC can reach it.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ALL_RPC_METHODS } from '../../../shared/rpc';
import { METHOD_CAPABILITY } from '../../../main/mcp/methodCapabilityMap';
import { isAppOnlyDaemonMethod } from '../../../shared/daemonFirstParty';
import { PANE_TREE_RPC } from '../../../shared/paneTreeUsage';

const methods = Object.values(PANE_TREE_RPC);
const read = (rel: string): string => fs.readFileSync(path.join(__dirname, '..', '..', '..', rel), 'utf8');

describe('pane tree actions are app-only', () => {
  it('the daemon answers them only on the app\'s own connection', () => {
    for (const m of methods) expect(isAppOnlyDaemonMethod(m)).toBe(true);
  });

  it('the main pipe (MCP, CLI) has no route or capability for them', () => {
    const all = new Set<string>(ALL_RPC_METHODS);
    for (const m of methods) {
      expect(all.has(m)).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(METHOD_CAPABILITY, m)).toBe(false);
    }
  });

  it('the phone and web server, the MCP server and the remote links never name them', () => {
    for (const rel of ['daemon/web/WebTerminalServer.ts', 'mcp/index.ts', 'daemon/a2aRemote/rpc.ts']) {
      const src = read(rel);
      for (const m of methods) expect(src.includes(m)).toBe(false);
      expect(src.includes('PANE_TREE_RPC')).toBe(false);
    }
  });
});
