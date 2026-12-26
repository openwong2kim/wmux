import { browserRows } from '../browser-rows.mjs';

export const title = 'Rows 16 and 17: an agent in a tab of the built-in browser';
export const minutes = 12;
export default async function (h) {
  const { pty } = await h.workspace('browser');
  const agent = await h.split(pty, 'right');
  await browserRows({ ...h, check: (ok, what, detail) => h.expect(what, ok, detail), startInPane: (line) => h.type(agent, line) });
}
