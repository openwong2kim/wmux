#!/usr/bin/env node
// Prepare an update to the screen rules (docs/screen-rules.md).
//
//   node scripts/screen-rules.mjs check  update.json
//   node scripts/screen-rules.mjs sign   update.json --key private.pem --id <key id> --out screen-rules.json
//   node scripts/screen-rules.mjs verify screen-rules.json --id <key id> --public <base64url>
//   node scripts/screen-rules.mjs public private.pem
//   node scripts/screen-rules.mjs keygen
//
// `keygen` only prints the commands: this script never makes or stores a key.
import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { buildSync } from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** Far inside the app's own budget, so a slower machine takes what passed here. */
const AUTHOR_BUDGET_MS = 60;

function fail(message) {
  console.error(`screen-rules: ${message}`);
  process.exit(1);
}

/** The app's own checks, so what passes here is what the app takes. */
async function appChecks() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-screen-rules-'));
  try {
    const outfile = path.join(dir, 'checks.mjs');
    buildSync({
      stdin: { contents: "export * from './signedUpdate'; export * from './update';", resolveDir: path.join(ROOT, 'src', 'shared', 'screenRules'), loader: 'ts' },
      bundle: true, platform: 'node', format: 'esm', outfile, logLevel: 'error',
    });
    return await import(pathToFileURL(outfile).href);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function publicOf(pem) {
  const key = createPublicKey(createPrivateKey(pem));
  if (key.asymmetricKeyType !== 'ed25519') fail('the key is not an Ed25519 key');
  return key.export({ format: 'jwk' }).x;
}

async function checked(file) {
  const app = await appChecks();
  // Signed as it is written here, so spacing in the source file does not matter.
  const payload = JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8')));
  const read = app.parseScreenRulesUpdate(JSON.parse(payload));
  if (!read.ok) fail(`the update ${read.reason}`);
  if (!app.patternsAreFast(read.update, AUTHOR_BUDGET_MS)) fail(`its patterns take more than ${AUTHOR_BUDGET_MS} ms over their slowest rows`);
  if (read.update.revision <= app.screenRulesRevision()) fail(`revision ${read.update.revision} is not above the bundled ${app.screenRulesRevision()}`);
  return { app, payload, update: read.update };
}

const { positionals: [command, file], values } = parseArgs({
  allowPositionals: true,
  options: { key: { type: 'string' }, id: { type: 'string' }, out: { type: 'string' }, public: { type: 'string' } },
});

if (command === 'keygen') {
  console.log([
    'Make the key pair on a machine you trust and keep the private half off it afterwards:',
    '  openssl genpkey -algorithm ed25519 -out screen-rules-private.pem',
    'Then print the public half, for SCREEN_RULES_KEYS in src/shared/screenRules/remote.ts:',
    '  node scripts/screen-rules.mjs public screen-rules-private.pem',
  ].join('\n'));
} else if (command === 'public' && file) {
  console.log(publicOf(fs.readFileSync(file, 'utf8')));
} else if (command === 'check' && file) {
  const { update } = await checked(file);
  console.log(`ok: revision ${update.revision}, ${Object.keys(update.rules).length} rule(s)`);
} else if (command === 'sign' && file && values.key && values.id && values.out) {
  const { app, payload, update } = await checked(file);
  const pem = fs.readFileSync(values.key, 'utf8');
  const signed = { key: values.id, signature: sign(null, app.signedBytes(payload), createPrivateKey(pem)).toString('base64'), payload };
  const text = `${JSON.stringify(signed)}\n`;
  const read = app.verifySignedScreenRules(text, { [values.id]: publicOf(pem) });
  if (!read.ok) fail(`the signed file ${read.reason}`);
  fs.writeFileSync(values.out, text);
  console.log(`signed revision ${update.revision} with ${values.id}: ${values.out}`);
} else if (command === 'verify' && file && values.id && values.public) {
  const app = await appChecks();
  const read = app.verifySignedScreenRules(fs.readFileSync(file, 'utf8'), { [values.id]: values.public });
  if (!read.ok) fail(`the file ${read.reason}`);
  console.log(`ok: revision ${read.update.revision}, ${Object.keys(read.update.rules).length} rule(s)`);
} else {
  fail('usage: check <update> | sign <update> --key <pem> --id <id> --out <file> | verify <file> --id <id> --public <key> | public <pem> | keygen');
}
