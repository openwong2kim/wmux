// The build job runs this in the checkout under test: trace-calls.ts becomes the
// second import of the app and of the daemon (the first one says that it has to
// stay the first), and the app's bundle keeps its names, so that a call can be
// read back to its function.
//   node put-trace-in.mjs <trace-calls.ts>
import fs from 'node:fs';

fs.copyFileSync(process.argv[2], 'src/shared/traceCalls.ts');
const edits = [
  ['src/main/index.ts', /(import '\.\.\/shared\/exeSearchGuard';)(\r?\n)/, "$1$2import '../shared/traceCalls';$2"],
  ['src/daemon/index.ts', /(import '\.\.\/shared\/exeSearchGuard';)(\r?\n)/, "$1$2import '../shared/traceCalls';$2"],
  ['vite.main.config.ts', /( {2}build: \{)(\r?\n)/, '$1$2    minify: false,$2'],
];
for (const [file, from, to] of edits) {
  const text = fs.readFileSync(file, 'utf8');
  if (!from.test(text)) throw new Error(`${file} is not as expected`);
  fs.writeFileSync(file, text.replace(from, to));
}
