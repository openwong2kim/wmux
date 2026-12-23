// A Hermes 0.22.5 install as its installer leaves it, for the My Hermes tests.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const COMMIT = 'bf0203a794a07aac3ff764972ab9087baa4e4f4e';

/** `<root>/hermes-agent` (checkout, install stamp, launchers), the record of
 *  its environment under `<root>/installs`, and the `hermes` at `exe`.
 *  `version` null: no stamp. `acp` null: the environment is gone. */
export function writeHermesInstall(root: string, exe: string, o: { version?: string | null; acp?: boolean | null; stamp?: Record<string, unknown> } = {}): void {
  const write = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode: 0o755 });
  };
  const checkout = path.join(root, 'hermes-agent');
  write(path.join(checkout, 'hermes_cli', '__init__.py'), 'def __getattr__(name):\n    ...\n');
  write(path.join(checkout, '.git', 'HEAD'), `${COMMIT}\n`);
  if (o.version !== null) write(path.join(checkout, 'install-stamp.json'), JSON.stringify({ schemaVersion: 2, commit: COMMIT, updateMechanism: 'self', baseVersion: o.version ?? '0.22.5', distance: 0, ...o.stamp }));
  const key = crypto.createHash('sha256').update(fs.realpathSync.native(checkout)).digest('hex').slice(0, 16);
  const venv = path.join(root, 'installs', key, 'environments', 'e1', 'venv');
  write(path.join(root, 'installs', key, 'facts.json'), JSON.stringify({ packages: { venv: { environment: venv, extras: ['all'] } }, schema: 1 }));
  if (o.acp !== null) {
    const site = path.join(venv, 'lib', 'python3.14', 'site-packages');
    fs.mkdirSync(o.acp === false ? site : path.join(site, 'acp'), { recursive: true });
  }
  const launcher = path.join(checkout, '.hermes', 'bin', 'hermes');
  write(launcher, `#!/bin/sh\nexec ${path.join(root, 'tools', 'python', 'bin', 'python3')} -I -c 'x' "$@"\n`);
  write(exe, `#!/bin/sh\nexec ${launcher} "$@"\n`);
}
