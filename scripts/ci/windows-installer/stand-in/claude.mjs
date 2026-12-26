// The stand-in for a coding agent. The file name matters: the daemon attributes
// a `node <path>` process to an agent by the script's base name.
import { run } from './stand-in.mjs';

run({ name: 'claude', agent: true });
