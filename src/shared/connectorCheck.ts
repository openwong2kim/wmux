/** Read-only MCP discovery. A successful check does not grant tools to a session. */
export const CONNECTOR_CHECK_IPC = 'connectors:check';
/** Why a connection's keys, or its sign-in, are not used now. */
export type ConnectorKeyRefusal = 'keys-locked' | 'missing-key' | 'key-ended' | 'key-rule-unknown' | 'key-rules-unreadable' | 'not-recorded';
export type ConnectorCheckResult =
  | { status: 'ready'; toolCount: number; toolNames?: string[]; /** The tools the server marks `readOnlyHint: true`, in every entry of that name, and not destructive (a hint, never a grant). */ readOnlyToolNames?: string[]; /** What it calls them: its own text, plain and short. */ toolTitles?: Record<string, string>; checkedAt: number }
  /** `forbidden`: the server knows who asks and says no (403). */
  | { status: 'auth-required'; forbidden?: true }
  | { status: ConnectorKeyRefusal | 'unsupported' | 'unavailable' | 'timeout' | 'failed' | 'changed' | 'busy' };
