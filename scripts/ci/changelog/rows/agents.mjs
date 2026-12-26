// Rows 9 (#4025), 10 (#3938, #3970), 12 (#3862, #3863) and 15 (#3856, #3858) of
// changelog-to-try.md, macOS. Its stand-ins: agents-claude.mjs (the agent),
// gh-switch.mjs and agents-gh.mjs (GitHub). Each row has a limit of its own and
// a row that throws does not take the others with it.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const title = 'Rows 9, 10, 12 and 15: a held Enter, a message left in the box, checks of a finished task, Close finished tasks';
export const minutes = 18;

const HERE = path.resolve(import.meta.dirname, '..');
const ROOT = path.join(os.homedir(), 'agents-rows');
const CTL = path.join(ROOT, 'panes');
const CLAUDE = '/usr/local/bin/claude';
const PR = (n) => `https://github.com/wmux-test-agents/app/pull/${n}`;
const short = (v, n = 300) => (typeof v === 'string' ? v : JSON.stringify(v) ?? '').replace(/\s+/g, ' ').slice(0, n);
const str = (v) => JSON.stringify(v);

export async function before(h) {
  fs.mkdirSync(CTL, { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'checks.json'), '{}');
  h.command('gh', path.join(HERE, 'gh-switch.mjs'));
  const file = path.join(os.homedir(), 'gh-state.json');
  let map = {};
  try { map = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* the first one */ }
  map[path.join(fs.realpathSync(ROOT), 'app')] = path.join(HERE, 'agents-gh.mjs');
  fs.writeFileSync(file, JSON.stringify(map, null, 2));
}

export default async function (h) {
  // Another row may have a `claude` of its own: this one stands there only meanwhile.
  const other = fs.existsSync(CLAUDE) ? fs.readFileSync(CLAUDE) : null;
  const bin = path.join(ROOT, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'claude.mjs'), `import ${str(path.join(HERE, 'agents-claude.mjs'))};\n`);
  h.command('claude', path.join(bin, 'claude.mjs'), { AGENTS_DIR: CTL, AGENTS_RESOURCES: h.resources, AGENTS_HOOKS: path.resolve(HERE, '../../../integrations/claude/bin/wmux-bridge.mjs') });
  try {
    for (const [name, mins, fn] of [['9 (#4025)', 2.6, heldEnter], ['10 (#3938)', 8, leftInBox], ['12 (#3862, #3863)', 4.2, checks], ['15 (#3856)', 3, closeFinished]]) {
      h.log(`--- row ${name}`);
      const state = { over: false };
      // Nothing of a row that is out of time acts on the window or is counted later.
      const own = new Proxy(h, { get: (t, k) => (typeof t[k] === 'function' ? (...a) => { if (state.over) throw new Error(`row ${name} is over`); return t[k](...a); } : t[k]) });
      let timer;
      try {
        await Promise.race([fn(own), new Promise((_, no) => { timer = setTimeout(() => no(new Error(`not done in ${mins} minutes`)), mins * 60_000); })]);
      } catch (err) {
        h.expect(`${name}: went to its end`, false, short(err.stack ?? err, 700));
        await h.shot(`row-${name.split(' ')[0]}-stopped-here`);
      }
      state.over = true;
      clearTimeout(timer);
      await toPanes(h).catch(() => {});
    }
  } finally {
    fs.cpSync(CTL, path.join(h.dir, 'panes'), { recursive: true, filter: (f) => !/\.(port|hide|end)$/.test(f) });
    if (fs.existsSync(path.join(ROOT, 'gh.log'))) fs.copyFileSync(path.join(ROOT, 'gh.log'), path.join(h.dir, 'gh.log'));
    if (other) {
      const tmp = path.join(os.tmpdir(), 'claude-before');
      fs.writeFileSync(tmp, other);
      execFileSync('sudo', ['install', '-m', '755', tmp, CLAUDE]);
    } else execFileSync('sudo', ['rm', '-f', CLAUDE]);
  }
}

// ---- the window

/** Back from Settings, Fleet or a dialog to the page with the panes. */
async function toPanes(h) {
  for (let i = 0; i < 4; i++) {
    const page = await h.evaluate(`[...document.querySelectorAll('[role="dialog"]')].some((d) => d.checkVisibility()) ? 'dialog' : document.querySelector('[data-rail-page="settings"]') ? 'settings' : document.querySelector('[data-workspaces-page]')?.hasAttribute('inert') ? 'page' : ''`);
    if (!page) return;
    if (page === 'page') await h.press(`document.querySelector('[data-sidebar-nav="home"]')`);
    else await h.key('Escape');
    await h.sleep(500);
  }
}
async function openSettings(h, tab) {
  await toPanes(h);
  const open = `!!document.querySelector('[data-rail-page="settings"]')`;
  await h.press(`document.querySelectorAll('[data-onboarding-target="settings-button"]')`);
  // The rail's button opens a menu that has Settings in it; the sidebar's own opens the page.
  if (!await h.evaluate(open)) await h.press(h.q('[role="menuitem"]', /^settings/i));
  if (!await h.waitFor('Settings', () => h.evaluate(open), 8000)) throw new Error('Settings did not open');
  await h.press(`document.querySelector('[data-settings-tab="${tab}"]')`);
  await h.sleep(400);
}
/** Tab would bring it there: the element has the keyboard. False without the element. */
const focus = (h, js) => h.evaluate(`(() => { const e = ${js}; if (!e) return false; e.scrollIntoView({ block: 'nearest' }); e.focus(); return document.activeElement === e; })()`);
/** A held Enter on what has the focus; how many repeats the window got. */
async function holdEnter(h) {
  await h.evaluate(`(() => { if (window.__held === undefined) addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.repeat) window.__held += 1; }, true); window.__held = 0; })()`);
  await h.key('Enter', { repeat: 20 });
  return h.evaluate('window.__held');
}

// ---- row 9

async function heldEnter(h) {
  const step = async (what, fn) => { try { await fn(); } catch (err) { h.expect(`9 (#4025): ${what}: could be tried`, false, short(err.stack ?? err, 500)); await h.shot('row9-stopped-here'); } };

  await step('an archived workspace', async () => {
    const ws = await h.workspace('put away');
    await h.press(`document.querySelector('[data-sidebar-row="${ws.id}"]')`, { button: 'right' });
    if (!await h.press(`document.querySelector('[data-workspace-action="archive"]')`)) throw new Error('no Archive in the menu of the workspace');
    if (!await h.waitFor('the Archived section', () => h.evaluate(`!!document.querySelector('[data-archived-workspaces]')`), 10_000)) throw new Error('it was not archived');
    if (await h.evaluate(`document.querySelector('[data-archived-workspaces] [aria-expanded]').getAttribute('aria-expanded')`) !== 'true') await h.press(`document.querySelector('[data-archived-workspaces] [aria-expanded]')`);
    const button = `document.querySelector('[data-archived-workspaces] button[title="Delete permanently"][aria-label^="put away"]')`;
    if (!await focus(h, button)) throw new Error('no Delete button to give the focus');
    const held = await holdEnter(h);
    const label = await h.evaluate(`${button}?.getAttribute('aria-label') ?? '(gone)'`);
    await h.shot('row9-archived-asks');
    h.expect('9 (#4025): Enter held on Delete of an archived workspace only asks', held >= 15 && /Delete\?$/.test(label), `${held} repeats; the button says "${label}"`);
    if (label === '(gone)') return;
    await h.key('Enter');
    const gone = await h.waitFor('the archived workspace is gone', () => h.evaluate(`!${button}`), 5000);
    h.expect('9 (#4025): a second press deletes the archived workspace', gone, gone ? '' : await h.evaluate(`${button}?.getAttribute('aria-label')`));
  });

  await step('a session without a pane', async () => {
    const cwd = path.join(ROOT, 'no-pane');
    fs.mkdirSync(cwd, { recursive: true });
    const id = `agents-row9-${process.pid}`;
    const made = await h.daemon('daemon.createSession', { id, cwd });
    if (made.ok === false) throw new Error(`the session: ${short(made)}`);
    const alive = async () => ((await h.daemon('daemon.listSessions', {})).result ?? []).some((s) => s.id === id && s.state !== 'dead');
    const row = `[...document.querySelectorAll('[data-orphan-sessions] button[title^="Bring back"]')].find((b) => b.getAttribute('aria-label').includes('no-pane'))?.parentElement`;
    // The list is read every 30 s.
    if (!await h.waitFor('Detached sessions shows it', () => h.evaluate(`!!${row}`), 45_000)) throw new Error('it is not in Detached sessions');
    const button = `${row}?.querySelector('button[title="Kill this session"]')`;
    if (!await focus(h, button)) throw new Error('no Kill button to give the focus');
    const held = await holdEnter(h);
    // It asks for 3 seconds only: nothing slow between the two presses.
    const asks = await h.evaluate(`(() => { const e = ${button}; return e ? { text: e.textContent.trim(), confirm: e.hasAttribute('data-orphan-kill-confirm'), focus: document.activeElement === e } : null; })()`);
    const lives = await alive();
    await h.key('Enter');
    h.expect('9 (#4025): Enter held on the end of a session without a pane only asks', held >= 15 && asks?.confirm && lives, `${held} repeats; ${short(asks)}; the session ${lives ? 'runs' : 'has ended'}`);
    const ended = await h.waitFor('the session has ended', async () => !await alive(), 10_000);
    h.expect('9 (#4025): a second press ends the session', lives && ended, ended ? '' : 'it still runs');
  });

  await step('a paired device', async () => {
    const name = 'Row nine phone';
    const was = (await h.daemon('daemon.web.status')).result;
    try {
      if (!was?.running) await h.cli('web', '--port', '7699');
      const pair = await h.json('web', 'pair', '--name', name);
      if (!pair?.code) { h.log(`           9 (#4025): revoking a paired device: not tried, no pairing code: ${short(pair)}`); return; }
      // What a phone does with the code.
      const reply = await fetch(`http://127.0.0.1:${pair.port}/api/pair?code=${pair.code}`, { signal: AbortSignal.timeout(10_000) });
      const { token } = await reply.json();
      if (!token) throw new Error(`the pairing was refused: ${reply.status}`);
      const as = async () => { const r = await fetch(`http://127.0.0.1:${pair.port}/api/config`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) }); return { status: r.status, reason: r.ok ? '' : (await r.json().catch(() => ({}))).reason }; };
      const first = await as();
      const revoked = async () => (await h.daemon('daemon.web.deviceList')).result?.devices?.find((d) => d.name === name)?.revokedAt;
      await openSettings(h, 'remote');
      await h.press(h.q('button', /^Paired devices…$/));
      const button = `[...document.querySelectorAll('.ui-group button')].find((b) => /^Revok/.test(b.textContent.trim()) && b.parentElement.textContent.includes(${str(name)}))`;
      if (!await h.waitFor('the device in the list', () => h.evaluate(`!!${button}`), 10_000)) throw new Error('the device is not in the list');
      if (!await focus(h, button)) throw new Error('Revoke does not take the focus');
      const held = await holdEnter(h);
      const text = await h.evaluate(`${button}?.textContent.trim() ?? '(gone)'`);
      await h.sleep(700);
      const early = await revoked();
      await h.shot('row9-device-asks');
      h.expect('9 (#4025): Enter held on Revoke of a paired device only asks', held >= 15 && text === 'Revoke for good?' && !early && first.status === 200, `${held} repeats; the button says "${text}"; ${early ? 'REVOKED' : 'not revoked'}; the phone was answered ${first.status}`);
      if (!early) await h.key('Enter');
      const done = await h.waitFor('it is revoked', revoked, 10_000);
      const last = await as();
      h.expect('9 (#4025): a second press revokes the device', !early && done && last.status === 401, `the phone is now answered ${last.status} ${last.reason ?? ''}`);
    } finally {
      await toPanes(h);
      if (!was?.running) await h.cli('web', '--stop');
    }
  });
}

// ---- the stand-in agents

const fileOf = (pty, kind) => path.join(CTL, `${pty.replace(/[^\w-]/g, '_')}.${kind}`);
const events = (pty) => { try { return fs.readFileSync(fileOf(pty, 'log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const inBox = (pty) => { try { return fs.readFileSync(fileOf(pty, 'box'), 'utf8'); } catch { return ''; } };
const prompts = (pty, words) => events(pty).filter((e) => e.event === 'prompt' && e.text.includes(words));

/** The agent of a pane is up and wmux knows it by its process. */
async function agentReady(h, pty) {
  if (!await h.waitFor(`the agent in ${pty}`, () => fs.existsSync(fileOf(pty, 'port')), 45_000)) throw new Error(`no agent in ${pty}: ${short((await h.screen(pty)).slice(-6))}`);
  if (!await h.waitFor(`wmux names the agent of ${pty}`, async () => (await h.daemon('daemon.deliveryPresence', { id: pty })).result?.tier === 'process', 60_000, 1000)) throw new Error(`wmux does not see an agent in ${pty}: ${short(await h.daemon('daemon.deliveryPresence', { id: pty }))}`);
}
async function agentPane(h, name, cwd) {
  const ws = await h.workspace(name, cwd);
  await h.type(ws.pty, 'claude');
  await agentReady(h, ws.pty);
  return ws;
}
const started = new Set();
async function ask(pty, message, ms = 70_000) {
  const r = await (await fetch(`http://127.0.0.1:${fs.readFileSync(fileOf(pty, 'port'), 'utf8')}`, { method: 'POST', body: JSON.stringify(message), signal: AbortSignal.timeout(ms) })).json();
  if (r.error) throw new Error(r.error);
  return r.ok;
}
/** A tool of wmux's MCP server, called by the agent of that pane. The JSON of its answer. */
async function call(h, pty, tool, args = {}) {
  if (!started.has(pty)) {
    const s = await ask(pty, { do: 'start', id: 'main' });
    if (s.error) throw new Error(`the MCP server of ${pty}: ${s.error}`);
    started.add(pty);
  }
  const r = await ask(pty, { do: 'call', id: 'main', tool, args });
  h.log(`           ${tool} ${short(args, 140)}${r.isError ? ' REFUSED' : ''}: ${short(r.text)}`);
  const text = r.text.slice(r.text.indexOf('{'), r.text.lastIndexOf('}') + 1);
  try { return JSON.parse(text); } catch { return { ok: false, text: r.text }; }
}

// ---- row 10

async function leftInBox(h) {
  const from = await agentPane(h, 'sender');
  const to = await agentPane(h, 'receiver');
  const pty = to.pty;
  const say = (message, task) => call(h, from.pty, 'send_message', { message, silent: false, ...(task ? { task_id: task } : { to: to.id, title: 'row ten' }) });
  const pasted = (words) => events(pty).filter((e) => e.event === 'paste' && e.text.includes(words)).length;
  const count = (words) => `${words}: typed ${pasted(words)}×, submitted ${prompts(pty, words).length}×`;
  const idle = () => h.waitFor('the receiver is at its prompt', () => { const last = events(pty).filter((e) => /^(prompt|turn_end)$/.test(e.event)).at(-1); return !last || last.event === 'turn_end'; }, 15_000);

  let first;
  // The window may name the agent a little after the background process does; a refused message leaves nothing behind.
  for (let i = 0; i < 6; i++) {
    first = await say('ALPHA: the task itself');
    if (first.delivery?.notified || first.delivery?.storedForLater) break;
    await h.sleep(5000);
  }
  const task = first.taskId;
  if (!task || !await h.waitFor('the task arrives', () => prompts(pty, 'ALPHA').length, 65_000)) throw new Error(`a plain message does not arrive: ${short(first)}`);

  /** A message whose text wmux types and then does not submit: the agent does not draw it in time. */
  const left = async (words) => {
    await idle();
    await h.sleep(15_000); // after its last typing wmux leaves the pane alone for ten seconds
    fs.writeFileSync(fileOf(pty, 'hide'), '');
    await h.waitFor('the agent no longer draws', () => events(pty).filter((e) => /^(hides|draws)$/.test(e.event)).at(-1)?.event === 'hides', 3000, 50);
    let r;
    try { r = await say(`${words}: a message on that task`, task); } finally { fs.rmSync(fileOf(pty, 'hide'), { force: true }); }
    await h.sleep(600);
    const ok = pasted(words) === 1 && prompts(pty, words).length === 0 && inBox(pty).includes(words);
    h.log(`           ${words} is ${ok ? 'in the box, not submitted' : 'NOT left in the box'}; wmux says ${short(r.delivery ?? r, 220)}`);
    return { ok, r };
  };

  // wmux itself takes the text back when something else waits for the pane.
  const a = await left('BRAVO');
  await h.shot('row10-left-in-the-box');
  if (!h.expect('10 (#3938): a message wmux could not submit stays in the box and wmux says so', a.ok && a.r.delivery?.pastedNotSubmitted === true, `${count('BRAVO')}; ${short(a.r.delivery ?? a.r)}`)) throw new Error('the case could not be made');
  await say('CHARLIE: a later message on that task', task);
  // At once, or with the sweep a minute later.
  await h.waitFor('both arrive', () => prompts(pty, 'BRAVO').length && prompts(pty, 'CHARLIE').length, 150_000);
  await h.sleep(7000);
  const order = events(pty).filter((e) => e.event === 'prompt').map((e) => /ALPHA|BRAVO|CHARLIE/.exec(e.text)?.[0] ?? 'other');
  const erased = events(pty).some((e) => e.event === 'erase' && e.left === '');
  await h.shot('row10-typed-again');
  h.expect('10 (#3938): it is taken back and typed again, once', erased && pasted('BRAVO') === 2 && prompts(pty, 'BRAVO').length === 1, `${count('BRAVO')}; box emptied by wmux: ${erased}`);
  h.expect('10 (#3938): and before the later message of that task, which arrives once', order.filter((o) => o !== 'other').join() === 'ALPHA,BRAVO,CHARLIE' && pasted('CHARLIE') === 1, `submitted in the order ${order.join(', ')}; ${count('CHARLIE')}`);

  /** The person at the receiver's terminal. */
  const person = async () => {
    await h.cli('focus-workspace', to.id);
    await h.sleep(600);
    const area = `[...document.querySelectorAll('textarea[aria-label="Terminal input"], textarea.xterm-helper-textarea')].find((t) => (t.closest('[data-surface-id]') ?? t.parentElement.parentElement).checkVisibility() && (t.closest('[data-surface-id]') ?? t.parentElement.parentElement).getBoundingClientRect().width > 50)`;
    await h.press(`(${area})?.closest('[data-surface-id]') ?? (${area})?.parentElement.parentElement`);
    await h.evaluate(`(${area})?.focus()`);
  };
  // The person submits the text, or clears it: nothing is typed again when the next message comes.
  for (const [words, next, act] of [
    ['DELTA', 'ECHO', 'submits'],
    ['FOXTROT', 'GOLF', 'clears'],
  ]) {
    const b = await left(words);
    if (!b.ok) { h.expect(`10 (#3938): ${words} could be left in the box`, false, count(words)); fs.rmSync(fileOf(pty, 'hide'), { force: true }); continue; }
    await person();
    if (act === 'submits') await h.key('Enter');
    else for (let i = 0; i < 12 && inBox(pty); i++) await h.key('u', { modifiers: 2 });
    const wanted = act === 'submits' ? 1 : 0;
    await h.waitFor(`the person ${act} it`, () => !inBox(pty) && prompts(pty, words).length === wanted, 5000);
    const did = !inBox(pty) && prompts(pty, words).length === wanted;
    // Nobody has typed for more than ten seconds: wmux may type into the pane again.
    await h.sleep(12_000);
    await say(`${next}: the message after it`, task);
    await h.waitFor(`${next} arrives`, () => prompts(pty, next).length, 30_000);
    await h.sleep(6000);
    h.expect(`10 (#3970): the person ${act} the text left in the box: it is not typed again`, did && pasted(words) === 1 && prompts(pty, words).length === wanted && prompts(pty, next).length === 1, `${did ? '' : `the person's key did not reach the box (${short(inBox(pty), 60)}); `}${count(words)}; ${count(next)}`);
  }
}

// ---- fan-out

async function repository(h, name) {
  const bare = path.join(ROOT, `${name}.git`);
  const dir = path.join(ROOT, name);
  await h.git(ROOT, 'init', '--bare', '-b', 'main', bare);
  await h.git(ROOT, 'init', '-b', 'main', dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  await h.git(dir, 'add', '.');
  await h.git(dir, 'commit', '-m', 'one');
  await h.git(dir, 'remote', 'add', 'origin', bare);
  await h.git(dir, 'push', '-u', 'origin', 'main');
  await h.git(dir, 'remote', 'set-head', 'origin', 'main');
  return dir;
}
/** Starts one task per title from the pane; they work until told to end. */
async function fanout(h, owner, key, titles) {
  const args = { idempotency_key: key, titles, prompt: 'KEEP-WORKING until told otherwise.' };
  let r = await call(h, owner.pty, 'fanout_start', args);
  if (r.ok === false) throw new Error(`the fan-out was refused: ${short(r)}`);
  r = await h.waitFor('the fan-out has started its tasks', async () => { const p = await call(h, owner.pty, 'fanout_start', args); if (p.ok === false) throw new Error('refused'); return p.status === 'completed' && p; }, 75_000, 2500);
  const tasks = r?.result?.tasks ?? [];
  if (tasks.length !== titles.length || tasks.some((t) => !t.taskId || !t.workspaceId || t.error)) throw new Error(`not every task started: ${short(r, 600)}`);
  const all = () => fs.readdirSync(CTL).filter((f) => f.endsWith('.log')).map((f) => f.slice(0, -4));
  for (const t of tasks) {
    const real = fs.realpathSync(t.worktreePath);
    t.pty = await h.waitFor(`the agent of ${t.title ?? t.taskId}`, () => all().find((p) => { const s = events(p).find((e) => e.event === 'start'); return s && fs.realpathSync(s.cwd) === real && prompts(p, 'KEEP-WORKING').length; }), 45_000);
    if (!t.pty) throw new Error(`no agent with its prompt in ${t.worktreePath}`);
    await agentReady(h, t.pty);
    t.rev = 1;
  }
  return tasks;
}
async function report(h, task, status, summary) {
  for (let i = 0; i < 3; i++) {
    const r = await call(h, task.pty, 'ledger_update', { task_id: task.taskId, status, expected_rev: task.rev, summary });
    if (r.entry?.rev) task.rev = r.entry.rev;
    if (r.ok) return;
    if (!r.entry) throw new Error(`the task could not report ${status}: ${short(r)}`);
  }
  throw new Error(`the task could not report ${status}`);
}
const endTurn = async (h, task) => { fs.writeFileSync(fileOf(task.pty, 'end'), ''); await h.waitFor('its turn has ended', () => events(task.pty).some((e) => e.event === 'turn_end'), 5000); };

// ---- row 12

async function checks(h) {
  const set = (states) => fs.writeFileSync(path.join(ROOT, 'checks.json'), JSON.stringify(states));
  set({ 1: 'pending', 2: 'pending', 3: 'pending' });
  const owner = await agentPane(h, 'checks', await repository(h, 'app'));
  const [red, green] = await fanout(h, owner, `row12-${process.pid}`, ['Red checks', 'Green checks']);
  const reads = (n) => { try { return fs.readFileSync(path.join(ROOT, 'gh.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.number === n); } catch { return []; } };
  /** The lines that tell the pane which started them that this task is ready. */
  const told = (task) => prompts(owner.pty, '[wmux]').filter((e) => e.text.split(';').some((c) => /ready for review/.test(c) && c.includes(task.taskId.slice(-8))));
  const lines = () => prompts(owner.pty, '[wmux]').map((e) => short(e.text, 110)).join(' | ') || 'none';
  const row = (task) => h.evaluate(`document.querySelector('[data-fleet-review-row][data-workspace-id="${task.workspaceId}"]')?.getAttribute('aria-label') ?? null`);

  await report(h, red, 'review_requested', `Done: ${PR(1)}`);
  await report(h, green, 'review_requested', `Done: ${PR(2)}`);
  const reported = Date.now();
  await endTurn(h, red);
  await endTurn(h, green);
  await h.press(`document.querySelector('[data-sidebar-nav="fleet"]')`);
  let seen = [];
  const waiting = await h.waitFor('Fleet says Waiting on checks', async () => { seen = [await row(red), await row(green)]; return seen.every((l) => l?.includes('Waiting on checks')); }, 40_000, 1000);
  await h.shot('row12-waiting-on-checks');
  h.expect('12 (#3863): Fleet says "Waiting on checks" while they run', waiting, short(seen, 500));
  // wmux asks at 0 and 30 s, then after 1, 2, 4 minutes.
  await h.waitFor('wmux has asked a second time', () => reads(1).length > 1 && reads(2).length > 1, 45_000, 500);
  await h.sleep(3000);
  h.expect('12 (#3862): the pane that started them is not told while the checks run', reads(1).length > 1 && reads(2).length > 1 && !told(red).length && !told(green).length, `${Math.round((Date.now() - reported) / 1000)} s after the report, asked ${reads(1).length} and ${reads(2).length} times; its lines: ${lines()}`);
  set({ 1: 'red', 2: 'green', 3: 'pending' });
  const settled = await h.waitFor('Fleet has the result', async () => { seen = [await row(red), await row(green)]; return seen[0]?.includes('Checks failed: unit tests') && seen[1] && !/Waiting on checks|Checks failed/.test(seen[1]); }, 60_000, 1000);
  await h.shot('row12-checks-failed');
  h.expect('12 (#3863): then "Checks failed" with the name of the check, and nothing for the green one', settled, short(seen, 500));
  await h.waitFor('the pane is told of both', () => told(red).length && told(green).length, 20_000);
  await h.sleep(8000);
  h.expect('12 (#3862): the pane is told once that the red one is ready', told(red).length === 1, `${told(red).length}×; its lines: ${lines()}`);
  h.expect('12 (#3862): the pane is told once that the green one is ready', told(green).length === 1, `${told(green).length}×`);

  // 0 minutes: told at the report, though its checks still run.
  const input = `document.querySelector('[data-setting-id="reviewnudgehold"] input')`;
  const minutesTo = async (n) => {
    await openSettings(h, 'general');
    const old = await h.evaluate(`${input}?.value ?? null`);
    await focus(h, input);
    await h.evaluate(`${input}?.select()`);
    await h.insert(String(n));
    await h.sleep(500);
    const now = await h.evaluate(`${input}?.value ?? null`);
    if (n === 0) await h.shot('row12-setting');
    await toPanes(h);
    return { old, now };
  };
  const v = await minutesTo(0);
  try {
    h.expect('12 (#3862): Settings › Git safety has the wait, 30 minutes, and takes 0', v.old === '30' && v.now === '0', short(v));
    await report(h, red, 'working', 'Again');
    await report(h, red, 'review_requested', `Done again: ${PR(3)}`);
    const t0 = Date.now();
    await h.waitFor('the pane is told', () => told(red).length > 1, 20_000);
    const ms = Date.now() - t0;
    await h.sleep(4000);
    h.expect('12 (#3862): with 0 the pane is told at once, checks still running, once', told(red).length === 2 && reads(3).every((e) => e.state === 'pending') && ms < 20_000, `${told(red).length - 1} more line(s), after ${(ms / 1000).toFixed(1)} s; checks: ${reads(3).map((e) => e.state).join() || 'not asked yet'}`);
  } finally { await minutesTo(30); }
}

// ---- row 15

async function closeFinished(h) {
  const owner = await agentPane(h, 'finished', await repository(h, 'finished'));
  const [closed, failed, running] = await fanout(h, owner, `row15-${process.pid}`, ['Closed task', 'Failed task', 'Running task']);
  h.log('           not tried: a task that is completed or cancelled while its record stays open. No pane can make one: only a bot, or a task on another PC, moves a row there. Closing the task (below) cancels its row.');
  await report(h, closed, 'review_requested', 'Done');
  await report(h, failed, 'failed', 'Could not finish');
  // This one has ended in the list of tasks too, but its agent goes on with its turn.
  await report(h, running, 'failed', 'Could not finish, still cleaning up');
  await endTurn(h, closed);
  await endTurn(h, failed);
  await h.sleep(2500);
  // Looked at, an agent that is done just sits at its prompt: what the number left out.
  const look = async (id) => { await h.press(`document.querySelector('[data-sidebar-row="${id}"]')`); await h.sleep(2000); };
  const status = (id) => h.evaluate(`document.querySelector('[data-sidebar-row="${id}"]')?.getAttribute('aria-label') ?? null`);
  await look(failed.workspaceId);
  await look(closed.workspaceId);
  const r = await call(h, owner.pty, 'channel_mission_close', { task_id: closed.taskId });
  // The window learns it within 15 s; a task on the screen then keeps its workspace.
  await h.sleep(18_000);
  const kept = await status(closed.workspaceId);
  if (r.ok === false || !kept) throw new Error(`no closed task whose agent is still there: ${short(r)}; its row: ${kept}`);
  await look(owner.id);

  const menu = `document.querySelector('[data-task-group*="${owner.id}"] [data-task-group-menu]')`;
  const item = `document.querySelector('[data-close-finished]')`;
  const open = async () => { if (await h.evaluate(`!!${item}`)) return true; if (!await focus(h, menu)) return false; await h.key('Enter'); return h.evaluate(`!!${item}`); };
  const number = () => h.evaluate(`${item}?.textContent.trim() ?? null`);
  if (!await open()) throw new Error('the menu of the task group does not open');
  let text = '';
  await h.waitFor('the number is 2', async () => { await open(); text = await number(); return /\(2\)/.test(text ?? ''); }, 25_000, 1000);
  const rows = [];
  for (const t of [closed, failed, running]) rows.push(await status(t.workspaceId));
  const works = !events(running.pty).some((e) => e.event === 'turn_end');
  await h.shot('row15-menu');
  h.expect('15 (#3856): the number counts the closed and the failed task whose agents sit at their prompt, not the one still in a turn', text === 'Close finished tasks (2)' && works, `"${text}"; rows: ${short(rows, 400)}`);

  await h.press(item);
  const confirm = await h.evaluate(`(() => { const e = document.querySelector('[data-workspace-close-confirm]'); return e ? { title: e.querySelector('p').textContent, items: [...e.querySelectorAll('[data-close-items] li')].map((l) => l.textContent) } : null; })()`);
  await h.shot('row15-asks');
  h.expect('15 (#3856): it names just those two and asks', confirm?.title === 'Close 2 finished tasks?' && confirm.items.length === 2 && !confirm.items.some((i) => /running/i.test(i)), short(confirm));
  if (!confirm) return;
  await h.press(`[...document.querySelectorAll('[data-workspace-close-confirm] button')].filter((b) => b.textContent.trim() === 'Close tasks')`);
  const there = async (t) => (await h.workspaces()).some((w) => w.id === t.workspaceId);
  await h.waitFor('both are closed', async () => !await there(closed) && !await there(failed), 45_000, 1000);
  await h.shot('row15-closed');
  const left = { closed: await there(closed), failed: await there(failed), running: await there(running) };
  const folders = [closed, failed, running].map((t) => fs.existsSync(t.worktreePath));
  h.expect('15 (#3856): those two close, with their folders', !left.closed && !left.failed && !folders[0] && !folders[1], `open: ${short(left)}; folders there: ${folders.join()}; ${short(await h.evaluate(`[...document.querySelectorAll('[role="status"], [role="alert"]')].map((e) => e.textContent.trim()).filter((t) => /task/i.test(t)).join(' | ')`), 300)}`);
  const goesOn = !events(running.pty).some((e) => e.event === 'turn_end' || e.event === 'exit');
  h.expect('15 (#3856): the one with a running turn stays and goes on', left.running && folders[2] && goesOn, short({ ...left, goesOn }));
  await endTurn(h, running);
  text = '';
  await h.waitFor('it is counted once its turn has ended', async () => { await open(); text = await number(); return /\(1\)/.test(text ?? ''); }, 20_000, 1000);
  h.expect('15 (#3856): and is counted once its turn has ended', text === 'Close finished tasks (1)', `"${text}"`);
  await h.key('Escape');
}
