import { describe, expect, it, vi } from 'vitest';
import { McpGate } from '../mcpGate';

describe('the wait for a resumed agent\'s MCP servers', () => {
  it('lets a message through at once when nothing is waited for', async () => {
    const gate = new McpGate();
    expect(gate.pass()).toBeNull();
    expect(gate.stop()).toBe(false);
    expect(gate.upInTime).toBe(true);
  });

  it('only times the servers of an agent that holds nothing back', async () => {
    const gate = new McpGate(20);
    gate.close(false);
    expect(gate.pass()).toBeNull();
    expect(gate.upInTime).toBe(false);
    gate.open();
    expect(gate.upInTime).toBe(true);
    gate.close(false);
    await vi.waitFor(() => expect(gate.isClosed).toBe(false), { timeout: 5_000 });
    expect(gate.upInTime).toBe(false);
  });

  it('gives up on a server that does not come up, and says so', async () => {
    const gate = new McpGate(20);
    gate.close();
    await gate.pass();
    expect(gate.isClosed).toBe(false);
    expect(gate.upInTime).toBe(false);
  });

  it('drops only the message that was held when it is stopped', async () => {
    const gate = new McpGate(5_000);
    gate.close();
    const held = gate.pass();
    expect(gate.stop()).toBe(true);
    await expect(held).rejects.toThrow('stopped');
    const next = gate.pass();
    gate.open();
    await next;
    expect(gate.upInTime).toBe(true);
  });
});
