// Rows 16 (#4017, #3993, #3998) and 17 (#3953, #3974) of changelog-to-try.md:
// what an agent does in a tab of the built-in browser, told by the page itself.
//
//   await browserRows(h)
// h, from the script that started the packaged app:
//   evaluate(js)          an expression in the main window, its value back
//   send(method, params)  a DevTools command to the main window
//   startInPane(line)     types a line into a pane at its prompt and presses Enter;
//                         a second terminal pane must be visible beside it
//   shot(name)            a picture
//   check(ok, what, detail), log(text)
//   dir                   a folder of its own; resources  the app's resources folder
//   node                  the Node to write into the line (default: this one)
import fs from 'node:fs';
import path from 'node:path';
import { servePage } from './page.mjs';

const MAC = process.platform === 'darwin';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (t) => String(t).replace(/\s+/g, ' ').slice(0, 260);

export async function browserRows(h) {
  const { check, log } = h;
  const page = await servePage();
  const portFile = path.join(h.dir, 'agent-port');
  fs.rmSync(portFile, { force: true });
  await h.startInPane(`node "${path.join(import.meta.dirname, 'agent.mjs')}" "${portFile}" "${h.resources}"`.replace(/^node/, h.node ?? 'node'));
  for (let i = 0; i < 60 && !fs.existsSync(portFile); i++) await sleep(500);
  if (!fs.existsSync(portFile)) { check(false, '16: the stand-in agent runs in a pane'); page.close(); return null; }
  const port = fs.readFileSync(portFile, 'utf8');
  const ask = async (m) => {
    const r = await (await fetch(`http://127.0.0.1:${port}`, { method: 'POST', body: JSON.stringify(m), signal: AbortSignal.timeout(90_000) })).json();
    if (r.error) throw new Error(r.error);
    return r.ok;
  };
  const record = [];
  const call = async (id, tool, args = {}) => {
    const t0 = Date.now();
    const r = await ask({ do: 'call', id, tool, args });
    record.push({ at: t0, ms: Date.now() - t0, id, tool, args, ...r });
    log(`           ${id} ${tool} ${JSON.stringify(args).slice(0, 120)} (${Date.now() - t0} ms)${r.isError ? ' REFUSED' : ''}: ${short(r.text)}`);
    return r;
  };
  /** A step of its own: one that throws does not take the next ones with it. */
  const step = async (name, fn) => { log(`--- ${name}`); try { return await fn(); } catch (err) { check(false, `${name}: could be tried`, short(err.stack ?? err)); return null; } };

  // ---- the window, as a person uses it
  const press = async (js) => {
    const at = await h.evaluate(`(() => { const e = ${js}; if (!e) return null; const r = e.getBoundingClientRect(); return r.width ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null; })()`);
    if (!at) return false;
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await h.send('Input.dispatchMouseEvent', { type, ...at, ...(type !== 'mouseMoved' && { button: 'left', clickCount: 1, buttons: type === 'mousePressed' ? 1 : 0 }) });
    await sleep(300);
    return true;
  };
  const enter = async () => { for (const type of ['keyDown', 'keyUp']) await h.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' && { text: '\r' }) }); };
  const TERMINALS = `[...document.querySelectorAll('textarea[aria-label="Terminal input"], textarea.xterm-helper-textarea')].filter((t) => { const p = t.closest('[data-surface-id]') ?? t.parentElement.parentElement; const r = p.getBoundingClientRect(); return r.width > 50 && r.height > 50 && t.checkVisibility(); })`;
  /** Gives the agent's own terminal the focus and says whether a key goes there. */
  const focusAgent = async () => {
    const n = await h.evaluate(`${TERMINALS}.length`);
    for (let i = 0; i < n; i++) {
      await h.evaluate(`${TERMINALS}[${i}].focus()`);
      await ask({ do: 'keys' });
      await h.send('Input.insertText', { text: 'z' });
      await sleep(400);
      if ((await ask({ do: 'keys' })).text.includes('z')) return i;
    }
    return -1;
  };
  const agentPane = async () => { const i = await focusAgent(); return i < 0 ? null : h.evaluate(`(() => { const r = (${TERMINALS}[${i}].closest('[data-surface-id]') ?? ${TERMINALS}[${i}].parentElement.parentElement).getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom }; })()`); };
  const tabsNow = async (id) => { const r = await call(id, 'browser_tabs', { action: 'list' }); const m = /\{[\s\S]*\}/.exec(r.text); try { return JSON.parse(m[0]).tabs ?? []; } catch { return []; } };
  const loaded = (tab, ms = 20_000) => (page.events(tab).some((e) => e.what === 'load') ? true : page.first((e) => e.tab === tab && e.what === 'load', ms));
  /** The person: New browser in the other pane, the address, Enter. Returns the tab's surface. */
  const personOpens = async (tab, id) => {
    const before = await h.evaluate(`[...document.querySelectorAll('[data-browser-panel]')].map((p) => p.dataset.browserPanel)`);
    const mine = await agentPane();
    const outside = `((e) => { const r = e.getBoundingClientRect(); const a = ${JSON.stringify(mine)}; return r.width && e.checkVisibility() && !(a && r.left >= a.l - 2 && r.right <= a.r + 2 && r.bottom <= a.t + 60 && r.bottom > a.t - 60); })`;
    if (!await press(`[...document.querySelectorAll('[data-pane-action="new-browser"]')].find(${outside})`)) {
      await press(`[...document.querySelectorAll('[data-pane-actions="overflow"]')].find(${outside})`);
      await press(`document.querySelector('[data-pane-menu-action="new-browser"]')`);
    }
    let surface = null;
    for (let i = 0; i < 40 && !surface; i++) { await sleep(300); surface = await h.evaluate(`[...document.querySelectorAll('[data-browser-panel]')].map((p) => p.dataset.browserPanel).find((s) => !${JSON.stringify(before)}.includes(s)) ?? null`); }
    if (!surface) return null;
    await sleep(2500);
    await press(`document.querySelector('[data-browser-panel="${surface}"] input[type="text"]')`);
    await h.send('Input.insertText', { text: page.url(tab) });
    await sleep(200);
    await enter();
    if (!await loaded(tab)) log(`           the page of ${tab} did not load`);
    if (id) log(`           the agent's list: ${JSON.stringify((await tabsNow(id)).map((t) => [t.surfaceId, t.mine, t.url]))}`);
    return surface;
  };

  // ---- the agent
  const refOf = (text, name) => { for (const line of text.split('\n')) if (line.includes(name)) { const m = /ref="?(\w+)"?/.exec(line); if (m) return m[1]; } return null; };
  const smartOf = (text, name) => { for (const line of text.split('\n')) if (line.includes(name)) { const m = /\[(\d+)\]/.exec(line); if (m) return Number(m[1]); } return null; };
  const since = async (tab, act) => { const n = page.events(tab).length; const r = await act(); await sleep(500); return { r, events: page.events(tab).slice(n) }; };
  const lane = (text) => (/Clicked at viewport/.test(text) ? 'live page' : /need a live browser page/.test(text) ? 'no live page' : `other: ${short(text)}`);

  const matrix = [];
  /** The first call is the coordinate click without keys: it says which way the server reaches the tab. */
  async function shift(tab, id, surfaceId) {
    const at = surfaceId ? { surfaceId } : {};
    const first = await call(id, 'browser_click', { x: 5, y: 5, ...at });
    const row = { tab, lane: lane(first.text), terminalHadTheFocus: await focusAgent() >= 0 };
    await ask({ do: 'keys' });
    const snapshot = await call(id, 'browser_snapshot', { full: true, ...at });
    const [source, target, plain] = ['Drag from here', 'Drop it here', 'Plain button'].map((n) => refOf(snapshot.text, n));
    const gesture = async (name, tool, args, keys, wanted) => {
      const { r, events } = await since(tab, () => call(id, tool, { ...args, modifiers: keys, ...at }));
      const mouse = events.filter((e) => /^(mouse|click)/.test(e.what));
      const names = keys.map((k) => (k === 'Control' ? 'ctrl' : k.toLowerCase()));
      const all = mouse.length > 0 && mouse.every((e) => names.every((k) => e.held.includes(k)) && e.held.length === names.length);
      row[name] = r.isError ? `refused: ${short(r.text).slice(0, 110)}` : all && wanted(mouse) ? 'keys held' : `WRONG ${JSON.stringify(mouse.map((e) => [e.what, e.on, ...e.held]))}`;
      row[`${name}: typed`] = events.filter((e) => e.what === 'keydown').length;
      row[`${name}: events when refused`] = r.isError ? mouse.length : 0;
    };
    const clicked = (on) => (m) => m.some((e) => e.what === 'mousedown' && e.on === on) && m.some((e) => e.what === 'click' && e.on === on);
    const dragged = (m) => m[0].what === 'mousedown' && m[0].on === 'source' && m.filter((e) => e.what === 'mousemove').length > 1 && m.some((e) => e.what === 'mouseup');
    await gesture('click', 'browser_click', { ref: plain }, ['Shift'], clicked('plain'));
    await gesture('click, two keys', 'browser_click', { ref: plain }, ['Shift', 'Alt'], clicked('plain'));
    await gesture('click, Meta', 'browser_click', { ref: plain }, ['Meta'], clicked('plain'));
    await gesture('drag', 'browser_drag', { sourceRef: source, targetRef: target }, ['Shift'], dragged);
    await gesture('coordinate click', 'browser_click', { x: 60, y: 80 }, ['Shift'], clicked('source'));
    row.after = (await since(tab, () => call(id, 'browser_click', { ref: plain, ...at }))).events.filter((e) => e.what === 'click').map((e) => e.held.join('+') || 'no key').join() || 'no click';
    row.inTheTerminal = (await ask({ do: 'keys' })).hex;
    matrix.push(row);
    log(`           ${JSON.stringify(row)}`);
    const parts = ['click', 'click, two keys', 'click, Meta', 'drag'];
    check(parts.every((p) => row[p] === 'keys held'), `16 (#4017) ${tab}: clicks and drags by ref hold the keys`, `${row.lane}; ${parts.map((p) => `${p}: ${row[p]}`).join('; ')}`);
    check(parts.every((p) => row[`${p}: typed`] === 0) && row.inTheTerminal === '', `16 (#4017) ${tab}: nothing is typed anywhere`, `terminal had the focus: ${row.terminalHadTheFocus}; terminal: ${row.inTheTerminal || 'nothing'}`);
    check(row.after === 'no key', `16 ${tab}: a plain click afterwards holds no key`, row.after);
    log(`           coordinate click with Shift (the entry does not promise it by name): ${row['coordinate click']}`);
    return row;
  }

  const tab = {};
  await step('16: the server starts', async () => { const s = await ask({ do: 'start', id: 'one' }); check(!s.error, '16: the packaged MCP server answers', JSON.stringify(s)); const names = await ask({ do: 'tools', id: 'one' }); log(`           ${names.length} tools listed; not among them: ${['browser_open', 'browser_click', 'browser_drag', 'browser_type', 'browser_tabs'].filter((n) => !names.includes(n)).join() || 'none'}`); });
  await step('16: a tab the agent opens', async () => {
    await agentPane();
    // The other terminal gets the focus, so the tab does not cover the agent's.
    await h.evaluate(`(() => { const all = ${TERMINALS}; (all.find((t) => t !== document.activeElement) ?? all[0])?.focus(); })()`);
    await call('one', 'browser_open', { url: page.url('agent') });
    await loaded('agent');
    const listed = await tabsNow('one');
    tab.agent = listed.find((t) => t.mine === true)?.surfaceId;
    if (!tab.agent) throw new Error(`no tab of the agent's own: ${JSON.stringify(listed)}`);
    await sleep(1500);
    await shift('agent', 'one');
    await h.shot('16-agent-tab');
  });
  await step('16: a second tab the agent opens, while connected', async () => {
    await call('one', 'browser_tabs', { action: 'new', url: page.url('agent-second') });
    await loaded('agent-second');
    await sleep(1500);
    await shift('agent-second', 'one');
  });
  await step('16: a tab the person opens while the server is connected', async () => {
    tab.person = await personOpens('person', 'one');
    if (!tab.person) { check(false, '16: the person can open a tab'); return; }
    await shift('person', 'one', tab.person);
    await h.shot('16-person-tab');
  });
  await step('16: a tab that was there before the server connected', async () => {
    tab.before = await personOpens('before');
    if (!tab.before) { check(false, '16: the person can open another tab'); return; }
    await ask({ do: 'start', id: 'two' });
    await shift('before', 'two', tab.before);
  });
  await step('16: after a reload', async () => {
    await call('one', 'browser_tabs', { action: 'select', surfaceId: tab.person }); // it may lie behind another
    await sleep(800);
    const again = page.first((e) => e.tab === 'person' && e.what === 'load', 20_000);
    const pressed = await press(`[...document.querySelectorAll('[data-browser-panel="${tab.person}"] button')].find((b) => /reload|refresh/i.test(b.title))`);
    const did = await again;
    check(did, '16: Reload loads the page again', `the button was there: ${pressed}`);
    if (!did) return;
    await sleep(1000);
    await shift('person', 'one', tab.person);
    matrix.at(-1).tab = 'person, reloaded';
  });

  const at = { surfaceId: tab.agent };
  await step('16: text and keys while a terminal has the focus', async () => {
    const focused = await focusAgent() >= 0;
    log(`           the agent's terminal has the focus: ${focused}`);
    let snapshot = await call('one', 'browser_snapshot', { full: true, ...at });
    await ask({ do: 'keys' });
    const typed = await since('agent', () => call('one', 'browser_type', { ref: refOf(snapshot.text, 'Your nickname'), text: 'hello 한글 ok', ...at }));
    const value = typed.events.filter((e) => e.what === 'input').at(-1)?.value;
    let terminal = await ask({ do: 'keys' });
    check(focused && value === 'hello 한글 ok' && terminal.hex === '', '16 (#3993): typed text lands in the page, none in the terminal', `field ${JSON.stringify(value)}, terminal ${terminal.hex || 'nothing'}, terminal had the focus: ${focused}`);
    for (const [key, code] of [['Minus', 'Minus'], ['Equal', 'Equal'], ['Backquote', 'Backquote'], ['NumpadEnter', 'NumpadEnter'], ['Shift', 'ShiftLeft'], ['Tab', 'Tab']]) {
      const { r, events } = await since('agent', () => call('one', 'browser_press_key', { key, ...at }));
      const got = events.filter((e) => e.what === 'keydown').map((e) => e.code);
      check(!r.isError && got.length === 1 && got[0] === (code === 'NumpadEnter' ? 'Enter' : code), `16 (#4017): the key ${key} arrives`, `${got.join() || 'no key'}${r.isError ? `; ${short(r.text)}` : ''}`);
    }
    if (MAC) for (const key of ['Meta+c', 'Meta+x', 'Meta+v']) {
      const { r, events } = await since('agent', () => call('one', 'browser_press_key', { key, ...at }));
      check(r.isError && events.length === 0, `16 (#3993): ${key} is refused and nothing is sent`, `${short(r.text)}; ${events.length} events`);
    }
    terminal = await ask({ do: 'keys' });
    check(terminal.hex === '', '16 (#3993): no key went to the terminal', terminal.hex || 'nothing');
  });

  for (const [name, kind, surfaceId] of [['agent', 'no live page', tab.agent], ['person', 'live page', tab.person]]) {
    if (!surfaceId) continue;
    const at = { surfaceId };
    await step(`17, ${kind}: what the listing holds`, async () => {
      const snapshot = await call('one', 'browser_snapshot', { full: true, ...at });
      const smart = await call('one', 'browser_smart_snapshot', { full: true, ...at });
      fs.writeFileSync(path.join(h.dir, `snapshot-${name}.txt`), `${snapshot.text}\n\n=====\n\n${smart.text}`);
      for (const [tool, r] of [['browser_snapshot', snapshot], ['browser_smart_snapshot', smart]]) {
        check(/Send me the newsletter/.test(r.text) && /Your nickname/.test(r.text), `17 (#3953) ${kind}: ${tool} has the labels of the checkbox and the field`);
        check(!/Never shown field/.test(r.text), `17 (#3953) ${kind}: ${tool} leaves out the field the page does not show`);
      }
      await call('one', 'browser_click', { ref: refOf(snapshot.text, 'Open the menu'), ...at });
      const open = await call('one', 'browser_snapshot', { full: true, ...at });
      check(/Duplicate row/.test(open.text) && /Archive row/.test(open.text) && !/Duplicate row/.test(snapshot.text), `17 (#3953) ${kind}: the choices of an open menu are in the listing`);
      const some = await call('one', 'browser_snapshot', { q: 'nickname', full: true, ...at });
      check(/Your nickname/.test(some.text) && !/Plain button/.test(some.text), `17 (#3953) ${kind}: the listing can be filtered by text`, short(some.text));
    });
    await step(`17, ${kind}: a label in capitals, a double click, a drop-down list`, async () => {
      const snapshot = await call('one', 'browser_snapshot', { full: true, ...at });
      const smart = await call('one', 'browser_smart_snapshot', { full: true, ...at });
      const line = snapshot.text.split('\n').find((l) => /log in/i.test(l));
      for (const [by, args] of [['ref', { ref: refOf(snapshot.text, 'Log in') ?? refOf(snapshot.text, 'LOG IN') }], ['smartRef', { smartRef: smartOf(smart.text, 'Log in') ?? smartOf(smart.text, 'LOG IN') }]]) {
        const { r, events } = await since(name, () => call('one', 'browser_click', { ...args, ...at }));
        check(!r.isError && events.some((e) => e.what === 'click' && e.on === 'login'), `17 (#3974) ${kind}: a click on "LOG IN" by ${by}`, `${short(r.text)}; listed as ${short(line)}`);
      }
      const twice = await since(name, () => call('one', 'browser_click', { ref: refOf(snapshot.text, 'Press me twice'), double: true, ...at }));
      const count = (w) => twice.events.filter((e) => e.what === w && e.on === 'twice').length;
      check(count('dblclick') === 1 && count('click') === 2, `17 (#3953) ${kind}: a double click is one`, `${count('dblclick')} double, ${count('click')} single`);
      for (const [tool, args] of [['browser_type', { text: 'Green' }], ['browser_fill', null]]) {
        const ref = refOf(snapshot.text, 'Colour');
        const list = await since(name, () => call('one', tool, args ? { ref, ...args, ...at } : { fields: [{ ref, value: 'Green' }], ...at }));
        const changed = list.events.filter((e) => e.what === 'input').map((e) => e.value).join() || 'nothing changed';
        check(list.r.isError && /browser_select/.test(list.r.text), `17 (#3974) ${kind}: ${tool} on a drop-down list says to choose`, `${short(list.r.text)}; in the page: ${changed}`);
      }
    });
    await step(`17, ${kind}: more elements than fit`, async () => {
      await call('one', 'browser_navigate', { url: page.url(`${name}-many`, '&many=3000'), ...at });
      await loaded(`${name}-many`);
      const r = await call('one', 'browser_snapshot', { full: true, ...at });
      const said = /\+?(\d+) more elements? not listed|truncated|cursor/i.exec(r.text);
      check(said, `17 (#3953) ${kind}: the agent is told how many did not fit`, said ? r.text.split('\n').filter((l) => /not listed|truncated|cursor/i.test(l)).map(short).join(' | ') : `${r.text.length} characters, the end: ${short(r.text.slice(-200))}`);
    });

  }

  await step('16: Take over in the middle of a drag', async () => {
    await call('one', 'browser_navigate', { url: page.url('agent-slow', '&slow=250'), ...at });
    await loaded('agent-slow');
    await sleep(800);
    const snapshot = await call('one', 'browser_snapshot', { full: true, ...at });
    const button = `[...document.querySelectorAll('[data-browser-panel="${tab.agent}"] [data-browser-agent-take-over]')][0]`;
    const moved = page.first((e) => e.tab === 'agent-slow' && e.what === 'mousemove', 20_000);
    const drag = since('agent-slow', () => call('one', 'browser_drag', { sourceRef: refOf(snapshot.text, 'Drag from here'), targetRef: refOf(snapshot.text, 'Drop it here'), ...at }));
    const during = await moved;
    const pressed = during && await h.evaluate(`(() => { const b = ${button}; if (b) b.click(); return !!b; })()`);
    const { r, events } = await drag;
    await h.shot('16-taken-over');
    check(pressed, '16 (#3998): Take over is there during a drag');
    const released = events.filter((e) => e.what === 'released');
    check(r.isError && released.length === 1 && released[0].on === 'source', '16 (#3998): the drag is let go where it began', `released on ${released.map((e) => e.on).join() || 'nothing'}; ${short(r.text)}`);
    const next = await since('agent-slow', () => call('one', 'browser_click', { ref: refOf(snapshot.text, 'Plain button'), ...at }));
    check(next.r.isError && !next.events.length, '16 (#3998): the agent is held back afterwards', short(next.r.text));
    await h.evaluate(`document.querySelector('[data-browser-panel="${tab.agent}"] [data-browser-agent-hand-back]')?.click()`);
  });

  const stderr = {};
  for (const id of ['one', 'two']) stderr[id] = await ask({ do: 'stderr', id }).catch(() => '');
  fs.writeFileSync(path.join(h.dir, 'browser-rows.json'), JSON.stringify({ matrix, record, events: page.all, stderr }, null, 1));
  log(`16, every tab:\n${matrix.map((m) => JSON.stringify(m)).join('\n')}`);
  page.close();
  return matrix;
}
