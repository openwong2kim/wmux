// #3846 — whether a PreToolUse permission gate raised now may hold the tool
// call for an answer. It may only when a gate can be answered at all (the web
// server runs with input allowed) and somebody is there to answer it (a
// stream or a paired device with the input grant). Otherwise the call is
// handed straight back to Claude Code's own permission flow, with no verdict,
// instead of waiting out the gate deadline for an answer that cannot come.
//
// A check that throws counts as "somebody may answer": the gate then waits as
// it always has. Never an allow either way: this only decides whether to
// wait.

export interface GateArmingChecks {
  /** A gate can be answered at all (gateAnswerable in the daemon). */
  answerable: () => boolean;
  /** Somebody could answer it now (WebTerminalServer.hasGateAnswerer). */
  hasAnswerer: () => boolean;
}

export function shouldArmGate(checks: GateArmingChecks): boolean {
  if (!checks.answerable()) return false;
  try {
    return checks.hasAnswerer();
  } catch {
    return true;
  }
}
