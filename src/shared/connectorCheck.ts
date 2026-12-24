/** Read-only MCP discovery. A successful check does not grant tools to a session. */
export const CONNECTOR_CHECK_IPC = 'connectors:check';
/** Why a connection's keys, or its sign-in, are not used now. */
export type ConnectorKeyRefusal = 'keys-locked' | 'missing-key' | 'key-ended' | 'key-rule-unknown' | 'key-rules-unreadable' | 'not-recorded';
export type ConnectorCheckResult =
  | { status: 'ready'; toolCount: number; toolNames?: string[]; /** The tools the server marks `readOnlyHint: true` (a hint, never a grant). */ readOnlyToolNames?: string[]; checkedAt: number }
  | { status: 'auth-required' | ConnectorKeyRefusal | 'unsupported' | 'unavailable' | 'timeout' | 'failed' | 'changed' | 'busy' };
