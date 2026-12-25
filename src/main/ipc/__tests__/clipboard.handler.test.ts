// @wmux-lane unit — "win32" is only a value given to process.platform with
// setPlatform below; electron and the OS calls are mocked.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * clipboard.handler — verifies that CLIPBOARD_WRITE surfaces failures
 * (invalid type, oversize, write failure) as thrown errors so the renderer
 * can react instead of silently showing "copied" toasts.
 *
 * CLIPBOARD_READ — macOS에서 Finder 파일 복사(text/uri-list 존재) 감지 시
 * osascript로 절대 POSIX 경로를 해석하고, 실패하면 readText()로 폴백하며,
 * 게이트를 통과하지 못하면(타 OS·일반 텍스트) 스폰 자체가 없음을 검증한다.
 */

// ── Module mocks (hoisted; cannot reference outer test variables) ──────────

vi.mock('electron', () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const writeText = vi.fn(async (_text: string) => undefined);
  const readText = vi.fn(async () => 'hello');
  const has = vi.fn(async (_mime: string) => false);
  const read = vi.fn(async () => [] as unknown[]);
  const createFromBuffer = vi.fn((_bytes: Buffer) => ({ isEmpty: () => true, toPNG: () => Buffer.alloc(0) }));
  const ipcMain = {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    }),
    removeHandler: vi.fn((channel: string) => {
      handlers.delete(channel);
    }),
  };
  return {
    ipcMain,
    clipboard: {
      writeText,
      readText,
      has,
      read,
    },
    app: { getPath: vi.fn(() => '/tmp') },
    nativeImage: { createFromBuffer },
    // Expose registered handlers + clipboard.writeText for tests
    __handlers: handlers,
    __writeText: writeText,
    __readText: readText,
    __has: has,
    __read: read,
    __createFromBuffer: createFromBuffer,
  };
});

vi.mock('fs', () => ({
  unlinkSync: vi.fn(),
  writeFileSync: vi.fn(),
}));

// osascript 셸아웃 경계 모킹 — 실제 프로세스를 스폰하지 않고
// 성공/실패/빈 출력 시나리오를 시뮬레이션한다.
vi.mock('node:child_process', () => {
  const execFile = vi.fn();
  return { execFile, default: { execFile } };
});

import * as electron from 'electron';
import { execFile } from 'node:child_process';
import { clearEphemeralClipboard, registerClipboardHandlers } from '../handlers/clipboard.handler';
import { IPC } from '../../../shared/constants';

// Pull the test fixtures back out of the mocked module
const handlers = (electron as unknown as { __handlers: Map<string, (...a: unknown[]) => unknown> }).__handlers;
const writeText = (electron as unknown as { __writeText: ReturnType<typeof vi.fn> }).__writeText;
const readText = (electron as unknown as { __readText: ReturnType<typeof vi.fn> }).__readText;
const clipboardHas = (electron as unknown as { __has: ReturnType<typeof vi.fn> }).__has;
const clipboardRead = (electron as unknown as { __read: ReturnType<typeof vi.fn> }).__read;
const createFromBuffer = (electron as unknown as { __createFromBuffer: ReturnType<typeof vi.fn> }).__createFromBuffer;
const execFileMock = execFile as unknown as ReturnType<typeof vi.fn>;

// execFile(file, args, opts, cb) 콜백 시그니처
type ExecFileCb = (err: Error | null, stdout: string, stderr: string) => void;

// osascript가 stdout으로 주어진 문자열을 내놓는 성공 케이스를 시뮬레이션
function mockResolverStdout(stdout: string): void {
  execFileMock.mockImplementation(
    (_file: unknown, _args: unknown, _opts: unknown, cb: unknown) => {
      (cb as ExecFileCb)(null, stdout, '');
    }
  );
}

/** The clipboard holds a copied file: Electron hands it over as a `text/uri-list`. */
function copiedFile(uriList: string): void {
  clipboardHas.mockImplementation(async (mime: string) => mime === 'text/uri-list');
  clipboardRead.mockResolvedValue([{ types: ['text/uri-list'], getType: async () => new Blob([uriList]) }]);
}

/** The clipboard holds an image, as Electron hands it over. */
function copiedImage(png: Buffer): void {
  clipboardHas.mockImplementation(async (mime: string) => mime === 'image/png');
  clipboardRead.mockResolvedValue([{ types: ['image/png'], getType: async () => new Blob([new Uint8Array(png)]) }]);
}

// process.platform을 테스트별로 바꾸고 afterEach에서 원복한다
const originalPlatform = process.platform;
function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

function getHandler(channel: string): (...args: unknown[]) => unknown {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`no handler for ${channel}`);
  return fn;
}

let stderrSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  handlers.clear();
  writeText.mockReset();
  readText.mockReset();
  readText.mockResolvedValue('hello');
  clipboardHas.mockReset();
  clipboardHas.mockResolvedValue(false);
  clipboardRead.mockReset();
  clipboardRead.mockResolvedValue([]);
  execFileMock.mockReset();
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  registerClipboardHandlers();
});

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  stderrSpy.mockRestore();
});

// ── Tests ──────────────────────────────────────────────────────────────────

describe('CLIPBOARD_WRITE — error surfacing', () => {
  it('writes text to the clipboard on the happy path', async () => {
    const handler = getHandler(IPC.CLIPBOARD_WRITE);
    await expect(handler({} as never, 'hello world')).resolves.toBeUndefined();
    expect(writeText).toHaveBeenCalledWith('hello world');
  });

  it('throws CLIPBOARD_INVALID_TYPE on non-string input (no silent return)', async () => {
    const handler = getHandler(IPC.CLIPBOARD_WRITE);
    await expect(handler({} as never, 12345 as unknown as string))
      .rejects.toThrow(/CLIPBOARD_INVALID_TYPE/);
    expect(writeText).not.toHaveBeenCalled();
  });

  it('throws CLIPBOARD_INVALID_TYPE on undefined', async () => {
    const handler = getHandler(IPC.CLIPBOARD_WRITE);
    await expect(handler({} as never, undefined as unknown as string))
      .rejects.toThrow(/CLIPBOARD_INVALID_TYPE/);
    expect(writeText).not.toHaveBeenCalled();
  });

  it('throws CLIPBOARD_TOO_LARGE when payload exceeds 1MB', async () => {
    const handler = getHandler(IPC.CLIPBOARD_WRITE);
    const huge = 'x'.repeat(1_000_001);
    await expect(handler({} as never, huge))
      .rejects.toThrow(/CLIPBOARD_TOO_LARGE/);
    expect(writeText).not.toHaveBeenCalled();
  });

  it('accepts payloads exactly at the 1MB boundary', async () => {
    const handler = getHandler(IPC.CLIPBOARD_WRITE);
    const oneMb = 'x'.repeat(1_000_000);
    await expect(handler({} as never, oneMb)).resolves.toBeUndefined();
    expect(writeText).toHaveBeenCalledWith(oneMb);
  });

  it('on Windows counts a CRLF as one character, so a copy that fit before its CRLF conversion still fits (#3616)', async () => {
    setPlatform('win32');
    const handler = getHandler(IPC.CLIPBOARD_WRITE);
    const converted = 'x\r\n'.repeat(500_000); // 1,000,000 before conversion, 1,500,000 after
    await expect(handler({} as never, converted)).resolves.toBeUndefined();
    expect(writeText).toHaveBeenCalledWith(converted);
    await expect(handler({} as never, `${converted}x`)).rejects.toThrow(/CLIPBOARD_TOO_LARGE/);
  });

  it('counts every character elsewhere, CRLF included', async () => {
    setPlatform('darwin');
    const handler = getHandler(IPC.CLIPBOARD_WRITE);
    await expect(handler({} as never, 'x\r\n'.repeat(500_000))).rejects.toThrow(/CLIPBOARD_TOO_LARGE/);
    expect(writeText).not.toHaveBeenCalled();
  });

  it('throws CLIPBOARD_WRITE_FAILED when underlying clipboard.writeText throws', async () => {
    const handler = getHandler(IPC.CLIPBOARD_WRITE);
    writeText.mockRejectedValueOnce(new Error('OpenClipboard failed: 0x800401D0'));
    await expect(handler({} as never, 'payload'))
      .rejects.toThrow(/CLIPBOARD_WRITE_FAILED.*OpenClipboard failed/);
  });

  it('CLIPBOARD_READ still works (sanity)', async () => {
    const handler = getHandler(IPC.CLIPBOARD_READ);
    await expect(handler({} as never)).resolves.toBe('hello');
  });
});

describe('CLIPBOARD_READ — macOS Finder file-copy path resolution', () => {
  it('darwin fast path: a copied file\'s URL resolves WITHOUT osascript (the paste-delay fix)', async () => {
    setPlatform('darwin');
    copiedFile('file:///Users/foo/project/out/wmux-darwin-arm64/');

    const handler = getHandler(IPC.CLIPBOARD_READ);
    // 디렉터리 trailing slash는 macOS가 준 그대로 유지된다
    await expect(handler({} as never)).resolves.toBe('/Users/foo/project/out/wmux-darwin-arm64/');
    // 빠른 경로: osascript 스폰이 없어야 한다 (매 paste 스폰이 지연의 원흉)
    expect(execFileMock).not.toHaveBeenCalled();
    expect(readText).not.toHaveBeenCalled();
  });

  it('darwin opaque bookmark (file:///.file/id=) falls back to the osascript resolver', async () => {
    setPlatform('darwin');
    copiedFile('file:///.file/id=6571367.8927864');
    mockResolverStdout('/Users/foo/project/out/wmux-darwin-arm64/\n');

    const handler = getHandler(IPC.CLIPBOARD_READ);
    await expect(handler({} as never)).resolves.toBe('/Users/foo/project/out/wmux-darwin-arm64/');
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(execFileMock.mock.calls[0][0]).toBe('/usr/bin/osascript');
  });

  it('darwin fast path NFC-normalizes NFD Korean folder names (한글 경로 깨짐)', async () => {
    setPlatform('darwin');
    const nfd = '한글'.normalize('NFD');
    copiedFile('file:///Users/foo/' + encodeURIComponent(nfd));

    const handler = getHandler(IPC.CLIPBOARD_READ);
    // NFC (composed syllables): in NFD the letters come apart and this is another string.
    await expect(handler({} as never)).resolves.toBe('/Users/foo/한글');
  });

  it('darwin readText fallback NFC-normalizes NFD text (Finder "경로명 복사")', async () => {
    setPlatform('darwin');
    readText.mockResolvedValue('/Users/foo/한글'.normalize('NFD'));

    const handler = getHandler(IPC.CLIPBOARD_READ);
    await expect(handler({} as never)).resolves.toBe('/Users/foo/한글');
  });

  it('quotes the resolved path when it contains spaces', async () => {
    setPlatform('darwin');
    copiedFile('file:///.file/id=1');
    mockResolverStdout('/Users/foo/My Folder/file.txt\n');

    const handler = getHandler(IPC.CLIPBOARD_READ);
    await expect(handler({} as never)).resolves.toBe('"/Users/foo/My Folder/file.txt"');
  });

  it('neutralizes shell metacharacters in filenames ($, backtick, ", ;) via single-quoting', async () => {
    // Finder 파일명은 사용자 통제 밖 입력이 셸로 들어가는 경계 — 큰따옴표는 $·백틱을
    // 여전히 해석하므로 부족하다(CodeRabbit 지적). 단일따옴표 안은 전부 리터럴.
    setPlatform('darwin');
    copiedFile('file:///.file/id=1');
    mockResolverStdout('/Users/foo/we$ird `name";dir\n');

    const handler = getHandler(IPC.CLIPBOARD_READ);
    await expect(handler({} as never)).resolves.toBe(`'/Users/foo/we$ird \`name";dir'`);
  });

  it("keeps a name with an apostrophe in one pair of quotes, and escapes it where it needs single ones", async () => {
    setPlatform('darwin');
    copiedFile('file:///.file/id=1');
    mockResolverStdout("/Users/foo/it's here\n");

    const handler = getHandler(IPC.CLIPBOARD_READ);
    await expect(handler({} as never)).resolves.toBe('"/Users/foo/it\'s here"');
    mockResolverStdout("/Users/foo/it's $5\n");
    await expect(handler({} as never)).resolves.toBe(`'/Users/foo/it'\\''s $5'`);
  });

  it('pastes nothing for a name with a control character, never the bare name', async () => {
    setPlatform('darwin');
    copiedFile('file:///tmp/one%09two.txt');
    readText.mockResolvedValue('one\ttwo.txt');
    await expect(getHandler(IPC.CLIPBOARD_READ)({} as never)).resolves.toBe('');
  });

  it('falls back to readText when the resolver fails (non-zero exit / timeout)', async () => {
    setPlatform('darwin');
    copiedFile('file:///.file/id=1');
    execFileMock.mockImplementation(
      (_file: unknown, _args: unknown, _opts: unknown, cb: unknown) => {
        (cb as ExecFileCb)(new Error('osascript timed out'), '', '');
      }
    );

    const handler = getHandler(IPC.CLIPBOARD_READ);
    await expect(handler({} as never)).resolves.toBe('hello');
    expect(readText).toHaveBeenCalledTimes(1);
  });

  it('falls back to readText when output is empty (browser URL exposes uri-list but no «class furl»)', async () => {
    setPlatform('darwin');
    copiedFile('file:///.file/id=1');
    // furl 가드 스크립트는 비파일 클립보드(브라우저 URL 복사 등)에서 빈 문자열을 낸다
    mockResolverStdout('\n');

    const handler = getHandler(IPC.CLIPBOARD_READ);
    await expect(handler({} as never)).resolves.toBe('hello');
    expect(readText).toHaveBeenCalledTimes(1);
  });

  it('falls back to readText when output is not an absolute path', async () => {
    setPlatform('darwin');
    copiedFile('file:///.file/id=1');
    mockResolverStdout('garbage-not-a-path\n');

    const handler = getHandler(IPC.CLIPBOARD_READ);
    await expect(handler({} as never)).resolves.toBe('hello');
  });

  it('non-darwin → readText untouched and resolver is never spawned', async () => {
    setPlatform('linux');
    // A file URL on the clipboard still stops at the darwin gate.
    copiedFile('file:///home/foo/x');

    const handler = getHandler(IPC.CLIPBOARD_READ);
    await expect(handler({} as never)).resolves.toBe('hello');
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('darwin plain text copy (no file URL) → readText, no osascript spawn, no listing of every type', async () => {
    setPlatform('darwin');

    const handler = getHandler(IPC.CLIPBOARD_READ);
    await expect(handler({} as never)).resolves.toBe('hello');
    // No osascript spawn (the paste delay's cause), and a single-format check
    // instead of listing every type.
    expect(execFileMock).not.toHaveBeenCalled();
    expect(clipboardRead).not.toHaveBeenCalled();
  });

  it('darwin copied web link (no file) → readText, no osascript spawn', async () => {
    setPlatform('darwin');
    copiedFile('https://example.com/page');

    const handler = getHandler(IPC.CLIPBOARD_READ);
    await expect(handler({} as never)).resolves.toBe('hello');
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('darwin copied file whose URL cannot be read here → osascript, never the basename text', async () => {
    setPlatform('darwin');
    copiedFile('file:///Users/foo/%E0%A4%A');
    mockResolverStdout('/Users/foo/doc.txt\n');

    const handler = getHandler(IPC.CLIPBOARD_READ);
    await expect(handler({} as never)).resolves.toBe('/Users/foo/doc.txt');
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });
});

describe('CLIPBOARD_READ_IMAGE / CLIPBOARD_HAS_IMAGE', () => {
  it('writes the clipboard image\'s PNG bytes to a temp file and answers its path', async () => {
    setPlatform('darwin');
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    copiedImage(png);
    const fs = await import('fs');

    const path = await getHandler(IPC.CLIPBOARD_READ_IMAGE)({} as never);
    expect(path).toMatch(/wmux-paste-.*\.png$/);
    expect(fs.writeFileSync).toHaveBeenCalledWith(path, png);
    await expect(getHandler(IPC.CLIPBOARD_HAS_IMAGE)({} as never)).resolves.toBe(true);
  });

  it('answers no image when the clipboard holds none', async () => {
    copiedFile('file:///Users/foo/x');
    await expect(getHandler(IPC.CLIPBOARD_READ_IMAGE)({} as never)).resolves.toBeNull();
    await expect(getHandler(IPC.CLIPBOARD_HAS_IMAGE)({} as never)).resolves.toBe(false);
  });

  it('counts an image stored in another format only (a bitmap), and pastes it converted to PNG', async () => {
    setPlatform('darwin');
    // has('image/png') says no; the item still lists an image type.
    clipboardRead.mockResolvedValue([{ types: ['image/bmp'], getType: async () => new Blob([new Uint8Array([0x42, 0x4d, 1, 2])]) }]);
    const converted = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9]);
    createFromBuffer.mockReturnValueOnce({ isEmpty: () => false, toPNG: () => converted });
    const fs = await import('fs');

    await expect(getHandler(IPC.CLIPBOARD_HAS_IMAGE)({} as never)).resolves.toBe(true);
    const path = await getHandler(IPC.CLIPBOARD_READ_IMAGE)({} as never);
    expect(fs.writeFileSync).toHaveBeenCalledWith(path, converted);
  });

  it('a busy clipboard answers no image rather than failing the call', async () => {
    const busy = new Error('OpenClipboard failed: 0x800401D0');
    clipboardHas.mockRejectedValue(busy);
    clipboardRead.mockRejectedValue(busy);
    await expect(getHandler(IPC.CLIPBOARD_HAS_IMAGE)({} as never)).resolves.toBe(false);
  });
});

describe('the pairing link at quit', () => {
  it('clearEphemeralClipboard takes the link off only while the clipboard still holds it', async () => {
    const link = 'https://desk.ts.net/pair#wmux-desktop-code=QWXZ7K9M';
    await getHandler(IPC.CLIPBOARD_WRITE_EPHEMERAL)({} as never, link, 600_000);
    readText.mockResolvedValue('something the operator copied later');
    await clearEphemeralClipboard();
    expect(writeText).not.toHaveBeenCalledWith('');

    await getHandler(IPC.CLIPBOARD_WRITE_EPHEMERAL)({} as never, link, 600_000);
    readText.mockResolvedValue(link);
    await clearEphemeralClipboard();
    expect(writeText).toHaveBeenLastCalledWith('');
  });
});
