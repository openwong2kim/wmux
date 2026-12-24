import { describe, expect, it } from 'vitest';
import type { AppState } from '../../../shared/computer/protocol';
import { officeHint } from '../officeHint';
import { renderAppState } from '../tool';

const OFFICE = 'c:\\program files\\microsoft office\\root\\office16\\';
const stateOf = (id: string): AppState => ({
  snapshotId: 's1',
  app: { id, name: 'App', pid: 1, path: id },
  window: { id: 'w1', appId: id, pid: 1, title: 'Inbox', bounds: { x: 0, y: 0, width: 10, height: 10 } },
  tree: 'App: App',
  screenshotStatus: { status: 'skipped' },
});
const headOf = (id: string, usedBy?: string) => {
  const first = renderAppState({ ...stateOf(id), usedBy }).content[0] as { text: string };
  return JSON.parse(first.text.split('\n\n')[0]) as { hint?: string };
};

describe('officeHint', () => {
  it('comes with the state of classic Outlook, and names both limits', () => {
    const { hint } = headOf(`${OFFICE}outlook.exe`);
    expect(hint).toContain('New-Object -ComObject Outlook.Application');
    expect(hint).toContain('company policy');
    expect(hint).toContain('administrator');
  });

  it.each([['excel.exe', 'Excel'], ['winword.exe', 'Word'], ['powerpnt.exe', 'PowerPoint']])('attaches to the open %s instead of starting another', (exe, name) => {
    const { hint } = headOf(OFFICE + exe);
    expect(hint).toContain(`GetActiveObject('${name}.Application')`);
    expect(hint).toContain('FullName');
  });

  it('is left out while another agent works in the window', () => {
    expect(headOf(`${OFFICE}excel.exe`, 'agent A')).not.toHaveProperty('hint');
  });

  it.each(['outlook.exe', 'excel.exe'])('does not send the agent of %s to the window after a refusal', (exe) => {
    expect(officeHint(OFFICE + exe)).toContain('do not do the same through the window');
  });

  it('points new Outlook to its website, not to an object model', () => {
    const hint = officeHint('c:\\program files\\windowsapps\\microsoft.outlookforwindows_1.0_x64__8wekyb3d8bbwe\\olk.exe');
    expect(hint).toContain('outlook.office.com');
    expect(hint).not.toContain('ComObject');
  });

  it.each(['c:\\windows\\notepad.exe', 'c:\\tools\\outlook.exe\\other.exe', 'c:\\tools\\myexcel.exe', 'c:\\tools\\constructor', 'com.microsoft.Outlook', 'outlook.exe'])('says nothing for %s', (id) => {
    expect(headOf(id)).not.toHaveProperty('hint');
  });
});
