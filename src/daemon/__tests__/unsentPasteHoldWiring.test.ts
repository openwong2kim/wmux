// Wiring guard for #3393's unsent-paste hold (unsentPasteHold.ts).
//
// Source-shape assertions, following paneDeliveryLockWiring.test.ts: the
// writers, the RPC and the tracker's listener live inside registerRpcHandlers
// and startDaemon, which cannot be constructed in a unit test. The hold's
// behaviour is covered in unsentPasteHold.test.ts.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { isAppOnlyDaemonMethod } from '../../shared/daemonFirstParty';

describe('unsent-paste hold daemon wiring', () => {
  // A Windows checkout has CRLF line ends (core.autocrlf): the line matches below need LF.
  const src = fs.readFileSync(path.join(__dirname, '..', 'index.ts'), 'utf-8').replace(/\r\n/g, '\n');

  function block(start: string, length = 2_000): string {
    const at = src.indexOf(start);
    if (at < 0) throw new Error(`not found: ${start}`);
    return src.slice(at, at + length);
  }

  function listenerBody(): string {
    const lines = src.split('\n');
    const startIdx = lines.findIndex((l) => l.includes('agentProcessTracker.setStateChangeListener('));
    const endIdx = lines.findIndex((l, i) => i > startIdx && l === '  });');
    return lines.slice(startIdx, endIdx).join('\n');
  }

  it("the tracker's edges reach the hold with one call, and the listener broadcasts what it did before", () => {
    const body = listenerBody();
    expect(body.match(/unsentPasteHolds\?\.agentState\(sessionId, state\.alive\);/g)).toHaveLength(1);
    expect(body.match(/unsentPasteHolds/g)).toHaveLength(1);
    // The one broadcast, unchanged: the death edge's agent.processExit.
    expect(body.match(/broadcast\(/g)).toHaveLength(1);
    expect(body).toMatch(/const exitEvent = agentProcessExitEvent\(sessionId, state\);\s*if \(exitEvent\) pipeServer\.broadcast\(exitEvent\);/);
  });

  it('keys the daemon types into a dialog over the box pass over a hold instead of clearing it', () => {
    // Stepwise keys (approvals, prompts, the headless answer's digit).
    expect(block('function writeStepKeyOf(', 400)).toContain("passedOverByDialogKey(sessionId, revision, 'a dialog key');");
    // An approval's answer, and the usage-limit menu's Esc.
    expect(src).toContain("passedOverByDialogKey(sessionId, managed.bridge.getKeyInputRevision(), 'an approval answer');");
    expect(src).toContain("passedOverByDialogKey(sessionId, managed.bridge.noteInput('\\x1b', { selfWrite: true }), 'the usage-limit menu key');");
  });

  it('a session ending clears its hold', () => {
    expect(src).toContain("sessionManager.on('session:died', (payload: { id: string }) => unsentPasteHolds?.sessionEnded(payload.id));");
    expect(src).toContain("sessionManager.on('session:destroyed', (payload: { id: string }) => unsentPasteHolds?.sessionEnded(payload.id));");
  });

  it("main's report is first-party only, in the lock methods' budget, and taken only while main holds the pane", () => {
    const rpc = block("pipeServer.onRpc('daemon.session.unsentPasteV1'", 850);
    expect(rpc).toContain("firstPartyOnly(ctx.clientId, 'daemon.session.unsentPasteV1')");
    expect(rpc.indexOf('paneLocks.holds(id, token, ctx.clientId)')).toBeLessThan(rpc.indexOf("unsentPasteHolds?.report(id, 'main delivery', token, shown,"));
    expect(isAppOnlyDaemonMethod('daemon.session.unsentPasteV1')).toBe(true);
  });

  it("main's take-back is first-party only, and types only while main still holds the pane", () => {
    const rpc = block("pipeServer.onRpc('daemon.session.takeBackPasteV1'", 1_300);
    expect(rpc).toContain("firstPartyOnly(ctx.clientId, 'daemon.session.takeBackPasteV1')");
    expect(rpc.indexOf('!paneLocks.holds(id, token, ctx.clientId)')).toBeLessThan(rpc.indexOf('unsentPasteHolds.free(id, locked)'));
    expect(rpc).toContain('const locked = (): boolean => paneLocks.holds(id, token, ctx.clientId);');
    expect(rpc).toContain("unsentPasteHolds.takeBack(id, 'main delivery', shown, { onlyCopy: params['onlyCopy'] === true, locked, token, pasteId: pasteIdOf(params) })");
    expect(isAppOnlyDaemonMethod('daemon.session.takeBackPasteV1')).toBe(true);
  });

  it('the box watch reads the pane itself, is told by the holds, and reaches main by event and session list', () => {
    const watch = block('unsentBoxWatch = new UnsentBoxWatch({', 1_100);
    expect(watch).toContain('frame: (id) => presenceDeps.frame(id),');
    expect(watch).toContain("onChange: (id, inBox) => pipeServer.broadcast({ type: 'session.unsentPaste', sessionId: id, data: { inBox } }),");
    expect(watch).toContain('holdsInputMidTurn(presence.slug)');
    expect(watch).toContain('${treePaused(id)}');
    expect(src).toContain('    watch: unsentBoxWatch,\n');
    expect(src).toContain('...(unsentBoxWatch?.inBox(s.id) ? { unsentInBox: true as const } : {})');
  });

  it('the agent state read carries the hold, its clears applied', () => {
    expect(block('function agentStateFor(id: string, withTranscriptOffset = false)', 3_000)).toContain('unsentPasteHeld: unsentPasteHolds?.held(id) === true,');
    expect(block('function agentStateFor(id: string, withTranscriptOffset = false)', 3_300)).toContain('unsentPasteIds: { ...(unsentPasteHolds?.pasteIds(id) ?? { erased: [] }), ...unsentBoxWatch?.pasteIds(id) },');
    expect(block("pipeServer.onRpc('daemon.session.unsentPasteV1'", 950)).toContain('pasteIdOf(params)');
  });

  it('the funnel runs under the hold, which takes back or records a paste it left unsubmitted, under the pane lock', () => {
    const funnel = block('const deliverPromptToSessionNow = async (', 2_000);
    const locked = funnel.slice(funnel.indexOf('paneLocks.runLocked('));
    expect(locked).toMatch(/^paneLocks\.runLocked\(id, `daemon:\$\{writer\}`, PANE_LOCK_DAEMON_WAIT_MS, \(\) => deliverUnderHold\(\{/);
    expect(locked).toContain('holds: unsentPasteHolds,');
    expect(locked).toContain('text: prompt,');
    expect(locked).toContain('deliver: (onWrite) => deliverPromptToSessionLocked(id, agentSlug, incarnationId, prompt, { ...opts, onWrite }, writer, author, trust),');
    expect(locked).toContain('...(opts.onWrite ? { onWrite: opts.onWrite } : {}),');
    // Its own-text check is the delivery presence at the Enter, the wake nudge's; the erase is one counted Ctrl+U.
    expect(locked).toContain('presence: (check) => deliveryPresence(presenceDeps, id, agentSlug, check),');
    expect(locked).toContain('eraseLine: () => eraseLineIn(id),');
    expect(block('const eraseLineIn = (id: string): boolean => {', 300)).toMatch(/managed\.ptyProcess\.write\('\\x15'\);\s*managed\.bridge\.noteInput\('\\x15'\);/);
  });

  it('wmux\'s own unsent paste is not a person\'s draft: the nudges and the continue reach the take-back', () => {
    expect(block('const personDraft = (id: string): boolean =>', 200)).toContain('unsentPasteHolds?.held(id) !== true');
    expect(block("pipeServer.onRpc('daemon.deliverCallerNudgeV1'", 1_200)).toContain('input: () => nudgeInput(id),');
    expect(block('const leaseNudge = async (', 900)).toContain('input: () => nudgeInput(ptyId),');
    const next = block('const deliverContinueMessage = async (', 1_800);
    expect(next).not.toContain('bridge.hasDraft()');
    expect(next).toContain('if (personDraft(id)');
  });

  it('the owner\'s prompt is never erased by a later delivery, and no key goes into a paused tree', () => {
    expect(block('const deliverPromptToSessionNow = async (', 2_300)).toContain("onlyCopy: author === 'owner',");
    expect(block('const eraseLineIn = (id: string): boolean => {', 250)).toContain('if (!managed || treePaused(id)) return false;');
  });

  it('the chat sends and the wake nudge take a held paste back first, then consult the hold', () => {
    expect(block('const afterTakeBack =', 250)).toMatch(/await unsentPasteHolds\?\.freeAndSettle\(id\);\s*return send\(\);/);
    expect(block('channelWakeWorkerRef = new ChannelWakeWorker({', 900)).toContain('await unsentPasteHolds?.free(id)');
    expect(block("paneLock: (id, send) => paneLocks.runLocked(id, 'hermes-chat'", 300)).toContain('unsentPaste: { held: (id) => unsentPasteHolds?.held(id) === true');
    expect(block("paneLock: (id, send) => paneLocks.runLocked(id, 'native-chat'", 300)).toContain('unsentPaste: { held: (id) => unsentPasteHolds?.held(id) === true');
    expect(block('channelWakeWorkerRef = new ChannelWakeWorker({', 1_000)).toContain("unsentPaste: { held: (id) => unsentPasteHolds?.heldFor(id, 'channel wake nudge') === true");
  });
});
