// ─── Failing required checks on the panes' PRs (main/metadata/PrCiTodos.ts) ─
//
// Read while the Inbox is open: on open, and again whenever main says the
// list changed. Main lists none while "Show pull request status" is off.
import { useEffect, useState } from 'react';
import type { ElectronAPI } from '../../../preload/preload';
import type { PrCiTodo } from '../../../shared/prCiTodo';

type MetadataBridge = Partial<Pick<ElectronAPI['metadata'], 'prCiTodos' | 'onPrCiTodosChanged'>>;
// Read at each call: the preload bridge, or a test's stub.
const bridge = (): MetadataBridge => (globalThis as { electronAPI?: { metadata?: MetadataBridge } }).electronAPI?.metadata ?? {};

const NONE: readonly PrCiTodo[] = [];

export function usePrCiTodos(open: boolean): readonly PrCiTodo[] {
  const [todos, setTodos] = useState<readonly PrCiTodo[]>(NONE);
  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    const read = () => {
      void bridge().prCiTodos?.().then(
        (list) => { if (alive && Array.isArray(list)) setTodos(list); },
        () => undefined,
      );
    };
    const off = bridge().onPrCiTodosChanged?.(read);
    read();
    return () => {
      alive = false;
      off?.();
      setTodos(NONE);
    };
  }, [open]);
  return todos;
}
