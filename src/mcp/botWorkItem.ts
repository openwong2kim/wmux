import { z } from 'zod';
import { WORK_ITEM_LIMITS, WORK_ITEM_RPC, WORK_ITEM_STATUSES } from '../shared/botWorkItem';
import { registerToolModule } from './toolModules';

registerToolModule({
  name: 'bot-work-item',
  tools: ['work_item'],
  register(host, deps) {
    host.tool('work_item',
      'Your work items, kept across sessions. add, update, link (your task, workflow or ask handoff id), close (done or cancelled), list (closed: true returns recentlyClosed: what you closed lately).', {
        action: z.enum(['add', 'update', 'link', 'close', 'list']),
        n: z.number().int().positive().optional(),
        title: z.string().max(WORK_ITEM_LIMITS.titleChars).optional(),
        done_means: z.string().max(WORK_ITEM_LIMITS.doneMeansChars).optional(),
        note: z.string().max(WORK_ITEM_LIMITS.noteChars).optional(),
        waiting_on: z.string().max(WORK_ITEM_LIMITS.waitingOnChars).optional(),
        status: z.enum(WORK_ITEM_STATUSES).optional(),
        link: z.object({ kind: z.enum(['task', 'workflow', 'ask']), id: z.string().max(WORK_ITEM_LIMITS.linkIdChars) }).optional(),
        force: z.boolean().optional().describe('Close as done while a linked worker runs or its PR is open; needs reason.'),
        reason: z.string().max(WORK_ITEM_LIMITS.reasonChars).optional(),
        closed: z.boolean().optional(),
      }, async ({ action, n, title, done_means, note, waiting_on, status, link, force, reason, closed }) => ({
        ...(await deps.callRpc(WORK_ITEM_RPC, {
          action,
          ...(n !== undefined ? { n } : {}),
          ...(title !== undefined ? { title } : {}),
          ...(done_means !== undefined ? { doneMeans: done_means } : {}),
          ...(note !== undefined ? { note } : {}),
          ...(waiting_on !== undefined ? { waitingOn: waiting_on } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(link !== undefined ? { link } : {}),
          ...(force !== undefined ? { force } : {}),
          ...(reason !== undefined ? { reason } : {}),
          ...(closed !== undefined ? { closed } : {}),
        })),
      }));
  },
});
