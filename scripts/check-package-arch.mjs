#!/usr/bin/env node
// Fails when a packaged wmux holds a native file built for another processor.
//
//   node scripts/check-package-arch.mjs <packaged app dir> <x64|arm64>
//
// Walks the package (not the inside of app.asar: native files are unpacked
// from it) and reads the header of every PE, Mach-O and ELF file. One that
// also runs on the wanted processor (a universal Mach-O) passes.
// Exit 0 with the number of files checked; 1 with the offending paths, or when
// there was nothing to check; 2 on a usage error.
import fs from 'node:fs';
import { nativeFiles } from './lib/package-arch.mjs';

const [root, arch] = process.argv.slice(2);
if (!root || !['x64', 'arm64'].includes(arch) || !fs.existsSync(root)) {
  console.error('usage: node scripts/check-package-arch.mjs <packaged app dir> <x64|arm64>');
  process.exit(2);
}
const files = nativeFiles(root);
const foreign = files.filter((f) => !f.archs.includes(arch));
for (const f of foreign) console.error(`${f.file}: built for ${f.archs.join(', ')}, not ${arch}`);
if (files.length === 0) console.error(`no native file under ${root}`);
if (foreign.length > 0 || files.length === 0) process.exit(1);
console.log(`package arch check: all ${files.length} native files run on ${arch}`);
