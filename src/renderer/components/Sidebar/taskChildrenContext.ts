// #3021 — which task rows hold tasks of their own, for the rollups and fold
// rules below them. Empty while every task's owner is a plain workspace, so
// at depth 1 every reader sees exactly what it saw before.

import { createContext, useContext } from 'react';

const EMPTY: ReadonlyMap<string, readonly string[]> = new Map();

export const TaskChildrenContext = createContext<ReadonlyMap<string, readonly string[]>>(EMPTY);

export function useTaskChildren(): ReadonlyMap<string, readonly string[]> {
  return useContext(TaskChildrenContext);
}
