// What Explorer starts: like the app, it starts the pane host detached and ends.
import { spawn } from 'node:child_process';
spawn(process.execPath, [new URL('./npty-host.mjs', import.meta.url).pathname.slice(1), process.argv[2]], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
