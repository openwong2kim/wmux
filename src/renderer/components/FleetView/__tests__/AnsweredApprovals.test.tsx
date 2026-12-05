// @vitest-environment jsdom
//
// Fleet → Approvals, "Answered": a dialog's row says where it was answered
// and, only when the daemon recorded it, the option picked, its scope and the
// rule it saved. A dialog answered in the pane with no recorded option says
// so, and an older record (none of the new fields) still reads as answered.
import { describe, it, expect, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import AnsweredApprovals from '../AnsweredApprovals';
import type { AnsweredApprovalView } from '../../../../shared/answeredApproval';

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function mount(rows: AnsweredApprovalView[]): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  const r = createRoot(container);
  root = r;
  act(() => r.render(<AnsweredApprovals rows={rows} />));
  return container;
}

afterEach(() => {
  const r = root;
  if (r) act(() => r.unmount());
  container?.remove();
  root = null;
  container = null;
});

const row = (over: Partial<AnsweredApprovalView>): AnsweredApprovalView => ({
  id: 'a', sessionId: 'pty-a', agent: 'claude', toolName: 'Bash', summary: 'npm test', answeredAt: 1_700_000_000_000, where: 'desk', ...over,
});

function open(el: HTMLElement): void {
  act(() => (el.querySelector('[data-answered-toggle]') as HTMLButtonElement).click());
}
const text = (el: HTMLElement, id: string, part: string): string | null | undefined =>
  el.querySelector(`[data-answered-row="${id}"] [data-answered-${part}]`)?.textContent;

describe('Fleet Answered group', () => {
  it('is collapsed with a count, and opens on its toggle', () => {
    const el = mount([row({ id: 'a' }), row({ id: 'b' })]);
    const toggle = el.querySelector('[data-answered-toggle]') as HTMLButtonElement;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('Answered (2)');
    expect(el.querySelectorAll('[data-answered-row]')).toHaveLength(0);
    open(el);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(el.querySelectorAll('[data-answered-row]')).toHaveLength(2);
  });

  it('renders nothing with no rows', () => {
    expect(mount([]).querySelector('[data-answered-approvals]')).toBeNull();
  });

  it.each([
    ['once', 'Yes', 'Once'],
    ['session', 'Yes, allow all edits during this session (shift+tab)', 'This session'],
    ['mode', 'Yes, and use auto mode', 'Changed permission mode'],
    ['deny', 'No', 'Declined'],
  ] as const)('scope %s: the label as drawn and the scope', (scope, label, scopeText) => {
    const el = mount([row({ choiceLabel: label, choiceScope: scope })]);
    open(el);
    expect(text(el, 'a', 'where-text')).toBe('Answered at the desk');
    expect(text(el, 'a', 'label')).toBe(`“${label}”`);
    expect(text(el, 'a', 'scope')).toBe(scopeText);
    expect(el.querySelector('[data-answered-rule]')).toBeNull();
  });

  it('scope rule: the rule saved, as plain text', () => {
    const el = mount([row({ choiceLabel: 'Yes, and don’t ask again for: node *', choiceScope: 'rule', savedRule: 'Bash(node <b>*</b>)' })]);
    open(el);
    expect(text(el, 'a', 'scope')).toBe('Saved rule');
    const rule = el.querySelector('[data-answered-rule]')!;
    expect(rule.textContent).toBe('Rule: Bash(node <b>*</b>)');
    expect(rule.querySelector('b')).toBeNull();
  });

  it('answered in the pane with no recorded option: says so and names no option', () => {
    const el = mount([row({})]);
    open(el);
    expect(text(el, 'a', 'where-text')).toBe('Answered at the desk');
    expect(el.querySelector('[data-answered-label]')).toBeNull();
    expect(el.querySelector('[data-answered-scope]')).toBeNull();
  });

  it('Esc in the pane: declined at the desk, no option named', () => {
    const el = mount([row({ choiceScope: 'deny' })]);
    open(el);
    expect(text(el, 'a', 'where-text')).toBe('Declined at the desk');
    expect(el.querySelector('[data-answered-label]')).toBeNull();
    expect(el.querySelector('[data-answered-scope]')).toBeNull();
  });

  it('a remote answer from an older record (no label, no scope): approve or decline, and who', () => {
    const el = mount([
      row({ id: 'r1', where: 'remote', decision: 'approve', resolvedBy: 'device Phone (d1)' }),
      row({ id: 'r2', where: 'remote', decision: 'deny' }),
      row({ id: 'r3', where: 'remote' }),
    ]);
    open(el);
    expect(text(el, 'r1', 'where-text')).toBe('Approved from device Phone (d1)');
    expect(text(el, 'r2', 'where-text')).toBe('Declined from another device');
    expect(text(el, 'r3', 'where-text')).toBe('Answered from another device');
    expect(el.querySelector('[data-answered-label]')).toBeNull();
  });

  it('a remote answer with its option: who, the label and the scope', () => {
    const el = mount([row({ where: 'remote', decision: 'approve', resolvedBy: 'device Phone (d1)', choiceLabel: 'Yes', choiceScope: 'once' })]);
    open(el);
    expect(text(el, 'a', 'where-text')).toBe('Answered from device Phone (d1)');
    expect(text(el, 'a', 'label')).toBe('“Yes”');
    expect(text(el, 'a', 'scope')).toBe('Once');
  });
});
