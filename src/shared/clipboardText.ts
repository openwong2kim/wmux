/**
 * Text as this platform's clipboard expects it. Windows apps take CRLF line
 * endings from the clipboard; Windows Terminal and Notepad put them there, and
 * an LF-only paste into PowerShell over Remote Desktop fails (#3616). On win32
 * every lone `\n` becomes `\r\n` (an existing `\r\n` stays one); other
 * platforms get the text unchanged.
 *
 * `platform` is the OS the clipboard belongs to: `window.electronAPI.platform`
 * in the renderer, which on the web client is the browser's own OS.
 */
export function toPlatformClipboardText(text: string, platform: string | undefined): string {
  return platform === 'win32' ? text.replace(/\r?\n/g, '\r\n') : text;
}
