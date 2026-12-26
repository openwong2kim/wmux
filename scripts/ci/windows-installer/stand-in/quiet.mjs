// A long-lived program that neither prints nor reads: a background job.
import { run } from './stand-in.mjs';

run({ name: 'quiet', silent: true });
