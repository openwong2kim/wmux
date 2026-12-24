import { beforeEach, afterEach, describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunHistoryStore } from '../RunHistoryStore';
import type { HookAgentEventData } from '../../hooks/HookIngest';
let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(),'wmux-history-')); });
afterEach(() => fs.rmSync(root,{recursive:true,force:true}));
const signal = (kind: HookAgentEventData['signal']['kind'], status: HookAgentEventData['status'], ts = 100): HookAgentEventData => ({
  source:'hook',decision:'emit',hookKind:kind,status,agent:'Claude Code',message:'Result summary',
  signal:{kind,agent:'claude',agentSessionId:'agent-1',cwd:'/repo',payload:{},ts},
});
describe('durable phone results', () => {
  it('records authoritative completed and failed results, deduplicates replay, survives restart', () => {
    const store = new RunHistoryStore(root);
    store.ingest('pane',{},signal('agent.stop','complete'));
    store.ingest('pane',{},signal('agent.stop','complete'));
    store.ingest('pane',{},signal('agent.stop_failure','error',200));
    expect(new RunHistoryStore(root).list().entries.map(x=>x.outcome)).toEqual(['failed','completed']);
    if (process.platform !== 'win32') expect(fs.statSync(path.join(root,'phone-run-history.json')).mode & 0o777).toBe(0o600);
  });
  it('keeps the typed failure on a failed entry only, and re-validates it on load', () => {
    const failure = { reason: 'rate-limited' as const, provider: 'claude' as const, providerCode: 'rate_limit', message: 'You hit your limit', at: 150, turnId: 't1:abc.2' };
    const store = new RunHistoryStore(root);
    store.ingest('pane',{},signal('agent.stop','complete'),undefined,failure);
    store.ingest('pane',{},signal('agent.stop_failure','error',200),undefined,failure);
    const [failed, completed] = new RunHistoryStore(root).list().entries;
    expect(failed).toMatchObject({ outcome: 'failed', failure });
    expect(completed?.failure).toBeUndefined();
    // A tampered file: a bad reason drops the failure, a bad optional field drops only that field.
    const file = path.join(root,'phone-run-history.json');
    const raw = JSON.parse(fs.readFileSync(file,'utf8'));
    raw.entries[1].failure = { ...failure, turnId: 'not-a-turn', providerCode: 'bad code!' };
    raw.entries.push({ ...raw.entries[1], id: 'x', failure: { ...failure, reason: 'meltdown' } });
    fs.writeFileSync(file, JSON.stringify(raw));
    const reloaded = new RunHistoryStore(root).list().entries;
    expect(reloaded[0]?.failure).toBeUndefined();
    expect(reloaded[1]?.failure).toEqual({ reason: 'rate-limited', provider: 'claude', message: 'You hit your limit', at: 150 });
  });
  // The notify bridge names the turn `turn-id`, the hooks bridge `turn_id`.
  it.each(['turn-id', 'turn_id'])('records a Codex turn its relay reported failed once, and not its Stop (%s) as completed', (field) => {
    const failure = { reason: 'quota' as const, provider: 'codex' as const, providerCode: 'usageLimitExceeded', at: 300, turnId: 't1:c.1' };
    const store = new RunHistoryStore(root);
    store.codexTurnFailed('pane',{},'Codex CLI','turn-9',failure);
    store.codexTurnFailed('pane',{},'Codex CLI','turn-9',failure);
    const stop = (turn: string, at: number): HookAgentEventData => ({ ...signal('agent.stop','complete',at), agent:'Codex CLI',
      signal:{ kind:'agent.stop', agent:'codex', agentSessionId:'thread-1', cwd:'/repo', payload:{ [field]: turn }, ts:at } });
    store.ingest('pane',{},stop('turn-9', 400));
    store.ingest('pane',{},stop('turn-10', 500));
    expect(new RunHistoryStore(root).list().entries.map(e => [e.outcome, e.failure?.providerCode])).toEqual([['completed', undefined], ['failed', 'usageLimitExceeded']]);
  });
  it('never treats subagent completion, idle detector or a continuing lead as done', () => {
    const store = new RunHistoryStore(root);
    store.ingest('pane',{},signal('agent.subagent_stop','complete'));
    store.ingest('pane',{},signal('agent.stop','running'));
    store.ingest('pane',{}, {...signal('agent.stop','complete'),source:'detector'});
    expect(store.list().entries).toEqual([]);
  });
  it('retains active work across restart and marks a lost pane interrupted exactly once', () => {
    const store = new RunHistoryStore(root);
    store.ingest('pane',{},signal('agent.tool_started','running'));
    const restarted = new RunHistoryStore(root);
    restarted.interrupted('pane',200);
    restarted.interrupted('pane',300);
    restarted.interrupted('idle-shell',300);
    expect(new RunHistoryStore(root).list().entries.map(x=>x.outcome)).toEqual(['interrupted']);
  });
  it('reconciles only active panes missing after daemon recovery', () => {
    const store = new RunHistoryStore(root);
    store.ingest('gone',{},signal('agent.tool_started','running'));
    store.ingest('restored',{},signal('agent.tool_started','running'));
    const restarted = new RunHistoryStore(root);
    restarted.reconcileLiveSessions(new Set(['restored']));
    expect(restarted.list().entries.map(x=>x.sessionId)).toEqual(['gone']);
  });
  it('a pane exiting after completion does not invent an interruption', () => {
    const store = new RunHistoryStore(root);
    store.ingest('pane',{},signal('agent.activity','running'));
    store.ingest('pane',{},signal('agent.stop','complete',200));
    store.interrupted('pane',300);
    expect(store.list().entries.map(x=>x.outcome)).toEqual(['completed']);
  });
  it('surfaces persistence failure and retries without losing the result', () => {
    const store = new RunHistoryStore(root);
    fs.rmdirSync(root);
    fs.writeFileSync(root,'block writes');
    expect(() => store.ingest('pane',{},signal('agent.stop','complete'))).toThrow();
    expect(() => store.list()).toThrow();
    fs.unlinkSync(root);
    fs.mkdirSync(root);
    expect(store.list().entries).toHaveLength(1);
    expect(new RunHistoryStore(root).list().entries).toHaveLength(1);
  });
  it('recovers the last durable generation when the primary is missing', () => {
    const store = new RunHistoryStore(root);
    store.ingest('pane',{},signal('agent.stop','complete',1));
    store.ingest('pane',{},signal('agent.stop','complete',2));
    fs.unlinkSync(path.join(root,'phone-run-history.json'));
    expect(new RunHistoryStore(root).list().entries.map(x=>x.at)).toEqual([1]);
    expect(fs.existsSync(path.join(root,'phone-run-history.json'))).toBe(true);
  });
  it('pages newest first and exposes the next offset', () => {
    const store = new RunHistoryStore(root);
    for (let ts = 1; ts <= 3; ts++) store.ingest('pane',{},signal('agent.stop','complete',ts));
    expect(store.list(0,2)).toMatchObject({entries:[{at:3},{at:2}],nextOffset:2});
    expect(store.list(2,2)).toMatchObject({entries:[{at:1}],nextOffset:null});
  });
  it('excludes internal brain panes and bounds summaries', () => {
    const store = new RunHistoryStore(root);
    store.ingest('brain-test', {WMUX_ROLE:'orchestrator'},signal('agent.stop','complete'));
    store.ingest('ordinary-id', {WMUX_BRAIN_PTY:'1'},signal('agent.stop','complete'));
    expect(store.list().entries).toEqual([]);
    store.ingest('pane',{}, {...signal('agent.stop','complete'),message:'x'.repeat(900)+'\u001b[31m'});
    expect(store.list().entries[0].summary.length).toBe(600);
  });
  it('replaces the line of one completed entry, cleaned and capped, with one write', () => {
    const store = new RunHistoryStore(root);
    const id = store.ingest('pane',{},signal('agent.stop','complete',1))!;
    store.ingest('pane',{},signal('agent.stop','complete',2));
    expect(store.ingest('pane',{},signal('agent.stop','complete',2))).toBeUndefined();
    expect(store.ingest('pane',{},signal('agent.stop_failure','error',3))).toBeUndefined();
    store.setSummary(id,'a\nb' + 'x'.repeat(900));
    const file = path.join(root,'phone-run-history.json');
    const summaries = new RunHistoryStore(root).list().entries.map(x=>x.summary);
    expect(summaries).toEqual(['Result summary','Result summary','a b' + 'x'.repeat(597)]);
    const before = fs.readFileSync(file+'.bak','utf8');
    store.setSummary(id,'a\nb' + 'x'.repeat(900));
    store.setSummary(id,' \n ');
    store.setSummary('gone','text');
    expect(fs.readFileSync(file+'.bak','utf8')).toBe(before);
  });
});
