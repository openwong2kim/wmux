/**
 * Office programs on Windows can be worked in without their window: no front,
 * no pointer, no keys. Said with the app state, before an agent starts to
 * click. A hint, never a block. See docs/computer-use-windows.md, Office.
 */

// A refusal is an answer, not an obstacle: the same work through the window
// would go around it.
const LIMITS = 'If the user or a company policy refuses it, do not do the same through the window: tell the user. It also fails when the program runs as administrator and wmux does not.';

// Excel, Word: creating the object starts a second, hidden program without the
// user's files, so the open one is attached to. Only .NET Framework has that
// call, so it is powershell.exe and not pwsh.
const attach = (name: string, does: string, progId: string) =>
  `${name} can be driven without this window, the front or the mouse: its object model ${does}. In powershell.exe (not pwsh): [Runtime.InteropServices.Marshal]::GetActiveObject('${progId}') is the open one; New-Object starts another. With several running you get the first, so check that it holds the document in this window's title, by its FullName. If you cannot tell which file this window shows, ask the user. Change or save a document only if the user asked for work in it. ${LIMITS}`;

const HINTS: Readonly<Record<string, string>> = {
  'outlook.exe': `Classic Outlook can be driven without this window, the front or the mouse: its object model reads, searches, drafts and files mail and calendar items. In powershell.exe: New-Object -ComObject Outlook.Application. Send only what the user asked to send. ${LIMITS}`,
  'excel.exe': attach('Excel', 'reads and changes the open workbooks', 'Excel.Application'),
  'winword.exe': attach('Word', 'reads and changes the open documents', 'Word.Application'),
  'powerpnt.exe': attach('PowerPoint', 'reads and changes the open presentations', 'PowerPoint.Application'),
  'olk.exe': 'New Outlook has no object model. Its website does the same work in the browser_* tools without this window: outlook.office.com (work or school) or outlook.live.com. The user may have to sign in there once.',
};

/** `appId`: AppInfo.id, on Windows the lower-cased path of the program. A macOS bundle id never matches. */
export function officeHint(appId: string): string | undefined {
  const exe = /\\([^\\]+)$/.exec(appId)?.[1].toLowerCase();
  return exe !== undefined && Object.prototype.hasOwnProperty.call(HINTS, exe) ? HINTS[exe] : undefined;
}
