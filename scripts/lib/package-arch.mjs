// Which processors the native files of a packaged wmux run on
// (scripts/check-package-arch.mjs).
import fs from 'node:fs';
import path from 'node:path';

const PE = { 0x8664: 'x64', 0xaa64: 'arm64', 0x014c: 'ia32' };
const ELF = { 62: 'x64', 183: 'arm64', 3: 'ia32' };
const MACHO = { 0x01000007: 'x64', 0x0100000c: 'arm64', 7: 'ia32' };

/** The processors a native file runs on, or null for any other file. `read` returns up to `length` bytes at `offset`. */
export function nativeArchs(read) {
  const head = read(0, 64);
  if (head.length < 20) return null;
  if (head.readUInt32BE(0) === 0x7f454c46) {
    const machine = head[5] === 2 ? head.readUInt16BE(18) : head.readUInt16LE(18);
    return [ELF[machine] ?? `elf-${machine}`];
  }
  if (head.readUInt32LE(0) === 0xfeedfacf || head.readUInt32LE(0) === 0xfeedface) {
    const cpu = head.readUInt32LE(4);
    return [MACHO[cpu] ?? `macho-${cpu}`];
  }
  if (head.readUInt32BE(0) === 0xcafebabe) {
    const count = head.readUInt32BE(4);
    // A Java class file starts with the same four bytes; its version reads as a far larger count.
    if (count === 0 || count > 8) return null;
    const table = read(8, count * 20);
    if (table.length < count * 20) return null;
    return Array.from({ length: count }, (_, i) => MACHO[table.readUInt32BE(i * 20)] ?? 'macho-other');
  }
  if (head.length === 64 && head.readUInt16LE(0) === 0x5a4d) {
    const pe = read(head.readUInt32LE(60), 6);
    if (pe.length < 6 || pe.readUInt32BE(0) !== 0x50450000) return null;
    const machine = pe.readUInt16LE(4);
    return [PE[machine] ?? `pe-${machine}`];
  }
  return null;
}

/** Every native file under `root` with the processors it runs on. Links are not followed. */
export function nativeFiles(root) {
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const fd = fs.openSync(full, 'r');
        try {
          const archs = nativeArchs((offset, length) => {
            const buffer = Buffer.alloc(length);
            return buffer.subarray(0, fs.readSync(fd, buffer, 0, length, offset));
          });
          if (archs) found.push({ file: path.relative(root, full), archs });
        } finally {
          fs.closeSync(fd);
        }
      }
    }
  };
  walk(root);
  return found;
}
