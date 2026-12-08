import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { enableCliCompileCache, type CompileCacheDeps } from '../compileCache';

const HOME = path.join(path.sep, 'home', 'u');

function deps(over: { env?: NodeJS.ProcessEnv; dirs?: string[] } = {}) {
  const dirs = new Set(over.dirs ?? [path.join(HOME, '.wmux')]);
  const enable = vi.fn<(dir: string) => unknown>();
  const d: CompileCacheDeps = { env: over.env ?? {}, homedir: HOME, isDirectory: (dir) => dirs.has(dir), enable };
  return Object.assign(d, { enable });
}

describe('enableCliCompileCache', () => {
  it('keeps the cache in the wmux data dir', () => {
    const d = deps();
    expect(enableCliCompileCache(d)).toBe(path.join(HOME, '.wmux', 'cli-compile-cache'));
    expect(d.enable).toHaveBeenCalledWith(path.join(HOME, '.wmux', 'cli-compile-cache'));
  });

  it('follows WMUX_DATA_SUFFIX to the isolated instance data dir', () => {
    const d = deps({ env: { WMUX_DATA_SUFFIX: '-verify' }, dirs: [path.join(HOME, '.wmux'), path.join(HOME, '.wmux-verify')] });
    expect(enableCliCompileCache(d)).toBe(path.join(HOME, '.wmux-verify', 'cli-compile-cache'));
    expect(d.enable).toHaveBeenCalledWith(path.join(HOME, '.wmux-verify', 'cli-compile-cache'));
  });

  it('stays off when the data dir does not exist: the CLI creates no directory for it', () => {
    const d = deps({ env: { WMUX_DATA_SUFFIX: '-new' } });
    expect(enableCliCompileCache(d)).toBeNull();
    expect(d.enable).not.toHaveBeenCalled();
  });

  it('keeps another cache beside it under its own name (the MCP server)', () => {
    const d = deps();
    expect(enableCliCompileCache({ ...d, dirName: 'mcp-compile-cache' })).toBe(path.join(HOME, '.wmux', 'mcp-compile-cache'));
    expect(d.enable).toHaveBeenCalledWith(path.join(HOME, '.wmux', 'mcp-compile-cache'));
  });

  it('is a no-op on Node without module.enableCompileCache', () => {
    expect(enableCliCompileCache({ ...deps(), enable: undefined })).toBeNull();
  });
});

describe('the CLI build', () => {
  const script = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../package.json'), 'utf8')).scripts['build:cli'] as string;

  it('makes index.js the cache entry and keeps the bundle out of it', () => {
    // Every shim, symlink and installer runs cli-bundle/index.js: it must be
    // the entry, and the bundle a separate file, or the cache covers nothing.
    expect(script).toContain('esbuild dist/cli/cli/compileCacheEntry.js --bundle --platform=node --outfile=dist/cli-bundle/index.js --external:./wmux-cli.js');
    expect(script).toContain('esbuild dist/cli/cli/index.js --bundle --platform=node --outfile=dist/cli-bundle/wmux-cli.js');
    expect(fs.readFileSync(path.join(__dirname, '../compileCacheEntry.ts'), 'utf8')).toContain("require('./wmux-cli.js')");
  });
});

describe('the MCP build', () => {
  const build = fs.readFileSync(path.join(__dirname, '../../../scripts/build-mcp.js'), 'utf8');
  const entry = fs.readFileSync(path.join(__dirname, '../../mcp/compileCacheEntry.ts'), 'utf8');

  it('makes index.js the cache entry and keeps the server out of it', () => {
    // Agent configs run mcp-bundle/index.js: it must be the entry, and the
    // server a separate file, or the cache covers nothing.
    expect(build).toMatch(/entryPoints: \['dist\/mcp\/mcp\/compileCacheEntry\.js'\][\s\S]*?outfile,\s*external: \['\.\/server\.js'\]/);
    expect(build).toMatch(/entryPoints: \['dist\/mcp\/mcp\/entry\.js'\][\s\S]*?outfile: serverFile,/);
    expect(entry).toContain("require('./server.js')");
    expect(entry).toContain("dirName: 'mcp-compile-cache'");
  });

  it('writes nothing to stdout before the server: stdout is the MCP stream', () => {
    expect(entry).not.toMatch(/console\.(log|info)|process\.stdout/);
  });
});
