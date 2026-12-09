// The bot's work_item RPC over its own work items (botWorkItems.ts).
//
// Text a bot stores here comes back in later wakes, so it is written only by
// a wake known clean, in a conversation that took in no outside text: any
// other wake may move an item's status or add a link it owns, never write
// words. Taint follows where a wake started, not what it read, so a label on
// stored text would not hold: such text is never stored. The gate is judged
// again inside the write's own turn, as workflow.create does.
import type { RpcContext } from '../../shared/rpc';
import type { BotProfile } from '../../shared/bot';
import type { LedgerEntry } from '../../shared/ledger';
import type { Handoff } from '../../shared/handoff';
import type { BotTaskPr } from '../../shared/botTask';
import {
  WORK_ITEM_LIMITS, WORK_ITEM_LINK_KINDS, WORK_ITEM_RPC, WORK_ITEM_STATUSES, isOpenWorkItemStatus, workItemStale,
  type WorkItem, type WorkItemLink, type WorkItemLinkView, type WorkItemStatus, type WorkItemView,
} from '../../shared/botWorkItem';
import { registerFactoryRpcModule, type FactoryRouter } from './factoryHost';
import {
  BotWorkItemStore, botAdd, botLink, botUpdate, prepareFields, prepareText, reconcileAsks, refuse, setBotWorkItemStore,
  type AskOpen, type DoneGuard, type OpenWork, type Refusal,
} from './botWorkItems';
import { liveTaskPrs } from './botTasks';
import { getBotDirectory } from './botStore';
import { getBotRuntime } from './BotRuntime';
import { GUEST_TURN_STARTS_NO_WORKERS, guestOfRunningWake, runningWakeTainted, type GuestProvenance } from './wakeTaint';
import { TAINTED_CONVERSATION_SAVES_NOTHING, conversationTainted } from './conversationMarks';
import { getTaskLedger } from '../deck/taskLedgerHost';
import { getBotWorkflowStore } from './botWorkflow';
import { getHandoffRouter } from './handoffRouter';
import { isWakeStoppedByOwner } from './factoryStop';

/** What a wake that may not store words is told. */
export const WORK_ITEM_TEXT_REFUSAL = 'this wake took in outside text (or wmux cannot tell where it came from), so it stores no words in a work item; you may still move an item\'s status or link your own work to it. Tell the owner what you would note';

export interface WorkItemPorts {
  store: BotWorkItemStore;
  profile(botId: string): BotProfile | null;
  turn(botId: string): { wakeId: string } | null;
  guestSourced(botId: string): GuestProvenance;
  wakeTainted(botId: string): boolean;
  conversationTainted(botId: string): boolean;
  rows(): LedgerEntry[];
  workflowOwned(id: string, botId: string, workspaceId: string): boolean;
  handoff(id: string): Handoff | null | undefined;
  /** The question card of an ask, once raised. */
  questionCard(handoffId: string): string | null;
  /** Each linked task's pull request, from the repository facts main holds. */
  taskPrs?(bot: BotProfile, taskIds: readonly string[]): Promise<Map<string, BotTaskPr>>;
  active(): boolean;
}

/** The open work of an item's own task links: workers still running (or
 *  waiting for input) per the ledger, and open pull requests. A link main
 *  cannot judge (gone, no row, no PR known, a lookup that throws) is left
 *  out: unknown never blocks. */
export function openWorkOf(item: WorkItem, bot: Pick<BotProfile, 'id' | 'workspaceId'>, p: Pick<WorkItemPorts, 'rows' | 'workflowOwned' | 'handoff'>, prs: ReadonlyMap<string, BotTaskPr>): OpenWork {
  const work: OpenWork = { workers: [], prs: [] };
  let rows: LedgerEntry[] = [];
  try { rows = p.rows(); } catch { rows = []; }
  for (const l of item.links) {
    if (l.kind !== 'task' || !linkOwned(l, bot, p)) continue;
    const status = rows.find((r) => r.id === l.id)?.status;
    if (status === 'working' || status === 'input_required') work.workers.push(l.id);
    const pr = prs.get(l.id);
    if (pr?.state === 'open' && !work.prs.includes(pr.number)) work.prs.push(pr.number);
  }
  return work;
}

/** Read/write ownership is the token-bound bot of its own workspace. */
function owner(ctx: RpcContext | undefined, p: WorkItemPorts): BotProfile | null {
  if (!p.active() || ctx?.origin !== 'local' || !ctx.bot || ctx.commanderWorkspace !== ctx.bot.workspaceId) return null;
  const bot = p.profile(ctx.bot.botId);
  return bot && bot.workspaceId === ctx.bot.workspaceId ? bot : null;
}

/** Why the bot's running wake may not store words now, or null. Fails
 *  closed: anything the gate cannot tell refuses. */
export function workItemTextRefusal(botId: string, p: Pick<WorkItemPorts, 'guestSourced' | 'wakeTainted' | 'conversationTainted'>): string | null {
  try {
    if (p.guestSourced(botId) !== false) return GUEST_TURN_STARTS_NO_WORKERS;
    if (p.wakeTainted(botId) !== false) return WORK_ITEM_TEXT_REFUSAL;
    if (p.conversationTainted(botId) !== false) return `${WORK_ITEM_TEXT_REFUSAL} (${TAINTED_CONVERSATION_SAVES_NOTHING})`;
    return null;
  } catch {
    return WORK_ITEM_TEXT_REFUSAL;
  }
}

/** Whether the bot owns what a link names. */
export function linkOwned(link: WorkItemLink, bot: Pick<BotProfile, 'id' | 'workspaceId'>, p: Pick<WorkItemPorts, 'rows' | 'workflowOwned' | 'handoff'>): boolean {
  try {
    if (link.kind === 'task') {
      const row = p.rows().find((r) => r.id === link.id);
      return row?.dispatch?.origin.kind === 'bot' && row.dispatch.origin.botId === bot.id && row.ownerWorkspaceId === bot.workspaceId;
    }
    if (link.kind === 'workflow') return p.workflowOwned(link.id, bot.id, bot.workspaceId);
    const h = p.handoff(link.id);
    return !!h && h.kind === 'ask_person' && h.from.kind === 'bot' && h.from.botId === bot.id && h.from.workspaceId === bot.workspaceId;
  } catch {
    return false;
  }
}

export function askOpenOf(p: Pick<WorkItemPorts, 'handoff'>): AskOpen {
  return (id) => {
    try {
      const h = p.handoff(id);
      if (h === undefined) return null;
      if (h === null) return false;
      return h.status === 'queued' || h.status === 'delivered';
    } catch {
      return null;
    }
  };
}

/** A link as read back: gone, or with the question card it raised. */
export function linkView(link: WorkItemLink, bot: Pick<BotProfile, 'id' | 'workspaceId'>, p: Pick<WorkItemPorts, 'rows' | 'workflowOwned' | 'handoff' | 'questionCard'>): WorkItemLinkView {
  const view: WorkItemLinkView = { kind: link.kind, id: link.id };
  if (!linkOwned(link, bot, p)) view.gone = true;
  else if (link.kind === 'ask') {
    const card = p.questionCard(link.id);
    if (card) view.cardId = card;
  }
  return view;
}

export function itemView(item: WorkItem, bot: Pick<BotProfile, 'id' | 'workspaceId'>, p: Pick<WorkItemPorts, 'rows' | 'workflowOwned' | 'handoff' | 'questionCard'>, now: number): WorkItemView {
  return { ...item, links: item.links.map((l) => linkView(l, bot, p)), stale: workItemStale(item, now), events: item.events };
}

/** What the bot reads back: no event log. */
function botItem(view: WorkItemView): Omit<WorkItemView, 'events'> {
  const rest: Partial<WorkItemView> = { ...view };
  delete rest.events;
  return rest as Omit<WorkItemView, 'events'>;
}

const TEXT_KEYS = ['title', 'doneMeans', 'note', 'waitingOn'] as const;
const isStatus = (v: unknown): v is WorkItemStatus => typeof v === 'string' && (WORK_ITEM_STATUSES as readonly string[]).includes(v);

function parseLink(v: unknown): WorkItemLink | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  if (typeof r.kind !== 'string' || !(WORK_ITEM_LINK_KINDS as readonly string[]).includes(r.kind)) return null;
  if (typeof r.id !== 'string' || !r.id.trim() || r.id.length > WORK_ITEM_LIMITS.linkIdChars) return null;
  return { kind: r.kind as WorkItemLink['kind'], id: r.id.trim() };
}

export function registerWorkItemRpc(router: FactoryRouter, p: WorkItemPorts, now: () => number = Date.now): void {
  const writes = new Map<string, number>();
  const askOpen = askOpenOf(p);

  router.register(WORK_ITEM_RPC, async (raw, ctx) => {
    const bot = owner(ctx, p);
    if (!bot) return refuse('NOT_AUTHORIZED', 'work_item is for the bot that owns the items');
    const turn = p.turn(bot.id);
    if (!turn || isWakeStoppedByOwner(turn.wakeId)) return refuse('FAILED_PRECONDITION', 'use work_item during one of your wakes');
    const params = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    const action = params.action;

    // Questions answered or dropped since: their needs_you items go back to working.
    await p.store.mutate(bot.id, 'system', (file, at) => ({ ok: reconcileAsks(file, askOpen, at) }));

    if (action === 'list') {
      if (params.closed !== undefined && typeof params.closed !== 'boolean') return refuse('INVALID_ARGUMENT', 'closed is true or false');
      const file = p.store.read(bot.id);
      if (!file) return refuse('UNAVAILABLE', 'your work items cannot be read now');
      if (params.closed === true) {
        // What the bot finished lately (kept WORK_ITEM_LIMITS.closedDays):
        // number, title, status and the PR of a linked task, nothing more.
        // An owner-cancelled stub kept past the window (for its title) is not listed.
        const cutoff = now() - WORK_ITEM_LIMITS.closedDays * 86_400_000;
        const closed = file.items.filter((i) => !isOpenWorkItemStatus(i.status) && (i.closedAt ?? i.updatedAt) > cutoff)
          .sort((a, b) => (b.closedAt ?? b.updatedAt) - (a.closedAt ?? a.updatedAt))
          .slice(0, WORK_ITEM_LIMITS.closedList);
        const taskIds = [...new Set(closed.flatMap((i) => i.links.filter((l) => l.kind === 'task').map((l) => l.id)))];
        let prs = new Map<string, BotTaskPr>();
        try { prs = await (p.taskPrs ?? (async () => new Map<string, BotTaskPr>()))(bot, taskIds); } catch { prs = new Map(); }
        return {
          ok: true,
          recentlyClosed: closed.map((i) => {
            const pr = i.links.filter((l) => l.kind === 'task').map((l) => prs.get(l.id)).find((x) => x !== undefined);
            return { n: i.n, title: i.title, status: i.status, ...(pr ? { pr: pr.number } : {}) };
          }),
        };
      }
      const at = now();
      const open = file.items.filter((i) => isOpenWorkItemStatus(i.status));
      return { ok: true, items: open.map((i) => botItem(itemView(i, bot, p, at))), closed: file.items.length - open.length };
    }
    if (action !== 'add' && action !== 'update' && action !== 'link' && action !== 'close') {
      return refuse('INVALID_ARGUMENT', 'action is add, update, link, close or list');
    }

    const used = writes.get(turn.wakeId) ?? 0;
    if (used >= WORK_ITEM_LIMITS.writesPerWake) return refuse('RESOURCE_EXHAUSTED', `at most ${WORK_ITEM_LIMITS.writesPerWake} work item writes in one wake`);

    const writesText = action === 'add' || TEXT_KEYS.some((k) => params[k] !== undefined) || params.reason !== undefined;
    if (writesText) {
      const why = workItemTextRefusal(bot.id, p);
      if (why) return refuse('FAILED_PRECONDITION', `work_item: ${why}`);
    }
    const fields = prepareFields(action === 'close' ? { ...(params.note !== undefined ? { note: params.note } : {}) } : params);
    if (!fields.ok) return refuse(fields.code === 'unsafe' ? 'PERMISSION_DENIED' : 'INVALID_ARGUMENT', fields.message);
    if (action === 'close' && TEXT_KEYS.some((k) => k !== 'note' && params[k] !== undefined)) return refuse('INVALID_ARGUMENT', 'close takes a status (done or cancelled) and an optional note');

    if (params.status !== undefined && !isStatus(params.status)) return refuse('INVALID_ARGUMENT', `status is one of ${WORK_ITEM_STATUSES.join(', ')}`);
    const status = params.status as WorkItemStatus | undefined;
    const n = params.n;
    if (action !== 'add' && (!Number.isSafeInteger(n) || Number(n) < 1)) return refuse('INVALID_ARGUMENT', 'n names the item');

    const closesDone = action === 'close' ? (status ?? 'done') === 'done' : action === 'update' && status === 'done';
    // force + reason: close as done over open work, the reason kept in the item's history.
    if (params.force !== undefined && params.force !== true) return refuse('INVALID_ARGUMENT', 'force is true or left out');
    if (params.reason !== undefined && params.force !== true) return refuse('INVALID_ARGUMENT', 'reason goes with force');
    let forceReason: string | undefined;
    if (params.force === true) {
      if (!closesDone) return refuse('INVALID_ARGUMENT', 'force is only for closing an item as done');
      if (params.reason === undefined || (typeof params.reason === 'string' && !params.reason.trim())) return refuse('INVALID_ARGUMENT', 'force needs a reason: one line on why the item is done while its work is still open');
      const r = prepareText(params.reason, WORK_ITEM_LIMITS.reasonChars, 'reason', true);
      if (!r.ok) return refuse(r.code === 'unsafe' ? 'PERMISSION_DENIED' : 'INVALID_ARGUMENT', r.message);
      forceReason = r.text;
    }

    let link: WorkItemLink | null = null;
    if (action === 'link') {
      link = parseLink(params.link);
      if (!link) return refuse('INVALID_ARGUMENT', 'link is {kind: task|workflow|ask, id}');
      if (!linkOwned(link, bot, p)) return refuse('NOT_AUTHORIZED', `no ${link.kind} ${link.id} of yours to link`);
    }
    if (action === 'close' && status !== undefined && status !== 'done' && status !== 'cancelled') return refuse('INVALID_ARGUMENT', 'close with status done or cancelled');

    // Reserved before the PR lookup's await: no other request of this wake
    // can pass the count check in between.
    writes.set(turn.wakeId, used + 1);
    // A close as done is judged against the item's open work. PR state is
    // looked up first (it reads the branch cache); ledger state in the write.
    let guard: DoneGuard | undefined;
    if (closesDone) {
      const taskIds = p.store.read(bot.id)?.items.find((i) => i.n === Number(n))?.links.filter((l) => l.kind === 'task').map((l) => l.id) ?? [];
      let prs = new Map<string, BotTaskPr>();
      try { prs = await (p.taskPrs ?? (async () => new Map<string, BotTaskPr>()))(bot, taskIds); } catch { prs = new Map(); }
      guard = { openWork: (item) => openWorkOf(item, bot, p, prs), ...(forceReason ? { forceReason } : {}) };
    }

    const result = await p.store.mutate(bot.id, 'bot', (file, at): { ok: true; item: WorkItem } | Refusal => {
      // Judged again in the write's own turn: the same wake, still allowed.
      if (p.turn(bot.id)?.wakeId !== turn.wakeId || isWakeStoppedByOwner(turn.wakeId)) return refuse('FAILED_PRECONDITION', 'the wake that asked for it has ended');
      if (writesText) {
        const why = workItemTextRefusal(bot.id, p);
        if (why) return refuse('FAILED_PRECONDITION', `work_item: ${why}`);
      }
      if (action === 'add') return botAdd(file, fields.fields, status, at);
      if (action === 'link') return botLink(file, Number(n), link as WorkItemLink, at);
      if (action === 'close') return botUpdate(file, Number(n), fields.fields, status ?? 'done', askOpen, at, guard);
      return botUpdate(file, Number(n), fields.fields, status, askOpen, at, guard);
    }, { grows: action === 'add' || action === 'link' || writesText });
    if (!result.ok) return result;
    return { ok: true, item: botItem(itemView((result as { item: WorkItem }).item, bot, p, now())) };
  });
}

/** The live lookups a link is checked and read back through. */
export type LinkPorts = Pick<WorkItemPorts, 'rows' | 'workflowOwned' | 'handoff' | 'questionCard'>;
export function liveLinkPorts(): LinkPorts {
  return {
    rows: () => getTaskLedger().list(),
    workflowOwned: (id, botId, ws) => getBotWorkflowStore()?.get(id, botId, ws) != null,
    handoff: (id) => { const r = getHandoffRouter(); return r ? r.get(id) : undefined; },
    questionCard: (id) => getHandoffRouter()?.questionCard(id) ?? null,
  };
}

registerFactoryRpcModule('work-items', (router, deps) => {
  const store = new BotWorkItemStore(deps.wmuxDir());
  let active = false;
  const ports: WorkItemPorts = {
    store,
    profile: (id) => getBotDirectory()?.get(id) ?? null,
    turn: (id) => getBotRuntime()?.currentTurn(id) ?? null,
    guestSourced: guestOfRunningWake,
    wakeTainted: runningWakeTainted,
    conversationTainted,
    ...liveLinkPorts(),
    taskPrs: liveTaskPrs,
    active: () => active,
  };
  registerWorkItemRpc(router, ports);
  return {
    start() { active = true; setBotWorkItemStore(store); },
    stop() { active = false; },
    async dispose() { active = false; await store.flush(); setBotWorkItemStore(null); },
  };
});
