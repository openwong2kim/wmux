/**
 * Source guard: every create that applies a workspace profile also takes the
 * workspace's shell through the one resolver (resolvePaneShell, directly or
 * through withPaneShell / withPaneShellThen / withPaneShellFrom), and none of
 * them fills the global default shell on its own first: that is what put the
 * global default ahead of the workspace before the resolver.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const RENDERER = path.resolve(__dirname, '../..');

/** The creates that apply the workspace profile, each through the resolver. */
const CALL_SITES = [
  'components/Git/connectGithub.ts',
  'components/Layout/EmptyLeafFunnel.tsx',
  'components/Palette/CommandPalette.tsx',
  'components/Pane/CustomAgentResumePill.tsx',
  'hooks/surfacePtyCreate.ts',
  'hooks/useRpcBridge.ts',
  'utils/accountLogin.ts',
  'utils/createTerminalSurface.ts',
  'utils/projectCommands.ts',
] as const;

const RESOLVER_CALL = /\b(withPaneShell|withPaneShellThen|withPaneShellFrom|resolvePaneShell)\(/g;

function read(rel: string): string {
  return fs.readFileSync(path.join(RENDERER, rel), 'utf8');
}

/** Code without comments, so a comment naming a helper proves nothing. */
function code(rel: string): string {
  return read(rel).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function rendererSources(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) rendererSources(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe('workspace shell call sites', () => {
  it('lists exactly the files that apply a workspace profile to a create', () => {
    const applying = rendererSources(RENDERER)
      .map((f) => path.relative(RENDERER, f).replace(/\\/g, '/'))
      .filter((rel) => rel !== 'utils/ptyCreateOptions.ts' && /\bwithWorkspaceProfile\(/.test(code(rel)))
      .sort();
    expect(applying).toEqual([...CALL_SITES].sort());
  });

  it('routes each of the 11 profile-applying creates through the resolver', () => {
    let creates = 0;
    let resolved = 0;
    for (const rel of CALL_SITES) {
      const src = code(rel);
      const profileCalls = src.match(/\bwithWorkspaceProfile\(/g)?.length ?? 0;
      const resolverCalls = src.match(RESOLVER_CALL)?.length ?? 0;
      creates += profileCalls;
      resolved += resolverCalls;
      expect(resolverCalls, `${rel}: one resolver call per withWorkspaceProfile`).toBe(profileCalls);
    }
    expect(creates).toBe(11);
    expect(resolved).toBe(11);
  });

  it('no profile-applying create fills the global default shell itself', () => {
    for (const rel of CALL_SITES) {
      const src = code(rel);
      const direct = src.match(/\bwithDefaultShell\(/g)?.length ?? 0;
      // useRpcBridge's mcp.claimWorkspace starts the first pane of a workspace
      // it has just made (no profile, no withWorkspaceProfile): the global
      // default is the whole rule there.
      const allowed = rel === 'hooks/useRpcBridge.ts' ? 1 : 0;
      expect(direct, `${rel}: withDefaultShell outside the resolver`).toBe(allowed);
    }
  });
});
