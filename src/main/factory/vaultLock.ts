// ─── Lock all: whether keys and sign-ins may be used now ───────────────────
//
// The owner's lock over every stored key and every connection sign-in. The
// key store owns it and keeps it across restarts (secretStore.ts `lock`);
// this is the running app's copy, for the places that use a sign-in or send
// a value without asking the store (connectors/workerGateway.ts, the
// connection check and terminal, pty:create). Not covered: the Claude API
// key and the account vault.

let locked = false;
let generation = 0;
const listeners = new Set<() => void>();

export function isVaultLocked(): boolean {
  return locked;
}

/** Moves on every Lock all. What was given out under an earlier number is
 *  not used, also when the owner unlocked in between. */
export function vaultLockGeneration(): number {
  return generation;
}

/** Told on every Lock all: close what holds a key or a sign-in. */
export function onVaultLocked(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** The key store's alone. */
export function setVaultLocked(on: boolean): void {
  locked = on;
  if (!on) return;
  generation += 1;
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch (err) {
      console.warn('[factory] lock all: something using a key was not closed', err instanceof Error ? err.message : '');
    }
  }
}
