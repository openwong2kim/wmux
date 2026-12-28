#!/usr/bin/env node
// Keep the scripted worker identifiable as Claude in the daemon's process
// table. The native reclaim path must stop it; an unrecognized Node script
// can keep running after its task ends and hold the next worker's slot.
import { answerProbe } from './probes.mjs';

const code = answerProbe('claude', process.argv.slice(2));
if (code !== null) process.exit(code);
await import('./fake-claude.mjs');
