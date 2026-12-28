import { describe, expect, it } from 'vitest';
import { nativeArchs } from '../lib/package-arch.mjs';

const reader = (bytes) => (offset, length) => bytes.subarray(offset, offset + length);
const archsOf = (bytes) => nativeArchs(reader(bytes));

function pe(machine) {
  const b = Buffer.alloc(256);
  b.write('MZ', 0, 'latin1');
  b.writeUInt32LE(128, 60);
  b.write('PE\0\0', 128, 'latin1');
  b.writeUInt16LE(machine, 132);
  return b;
}
function elf(machine) {
  const b = Buffer.alloc(64);
  b.writeUInt32BE(0x7f454c46, 0);
  b[4] = 2;
  b[5] = 1;
  b.writeUInt16LE(machine, 18);
  return b;
}
function macho(cpu) {
  const b = Buffer.alloc(64);
  b.writeUInt32LE(0xfeedfacf, 0);
  b.writeUInt32LE(cpu, 4);
  return b;
}

describe('the processors a native file runs on', () => {
  it('reads Windows, Linux and macOS files', () => {
    expect([archsOf(pe(0x8664)), archsOf(pe(0xaa64)), archsOf(pe(0x014c))]).toEqual([['x64'], ['arm64'], ['ia32']]);
    expect([archsOf(elf(62)), archsOf(elf(183))]).toEqual([['x64'], ['arm64']]);
    expect([archsOf(macho(0x01000007)), archsOf(macho(0x0100000c))]).toEqual([['x64'], ['arm64']]);
  });

  it('names every processor of a universal macOS file', () => {
    const b = Buffer.alloc(64);
    b.writeUInt32BE(0xcafebabe, 0);
    b.writeUInt32BE(2, 4);
    b.writeUInt32BE(0x01000007, 8);
    b.writeUInt32BE(0x0100000c, 28);
    expect(archsOf(b)).toEqual(['x64', 'arm64']);
  });

  it('names a processor it does not know, so the package check fails on it', () => {
    expect(archsOf(elf(243))).toEqual(['elf-243']);
  });

  it('passes over anything else', () => {
    const javaClass = Buffer.alloc(64);
    javaClass.writeUInt32BE(0xcafebabe, 0);
    javaClass.writeUInt32BE(65, 4);
    const dosOnly = Buffer.alloc(64);
    dosOnly.write('MZ', 0, 'latin1');
    dosOnly.writeUInt32LE(4096, 60);
    expect([archsOf(Buffer.from('{}')), archsOf(Buffer.alloc(64)), archsOf(javaClass), archsOf(dosOnly)]).toEqual([null, null, null, null]);
  });
});
