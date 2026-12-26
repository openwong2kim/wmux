// The update server and the release page, on this disposable machine only: the
// app asks its real addresses (src/main/updater/AutoUpdater.ts) and the hosts
// file sends them here, with a certificate this machine trusts for the test.
// It offers one build to every older version, as the real ones do.
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { log, ps, psQuote, sha256, TEMP } from './lib.mjs';

const HOSTS = path.join(process.env.SystemRoot, 'System32', 'drivers', 'etc', 'hosts');
const NAMES = ['update.electronjs.org', 'github.com'];

export async function offer({ file, version }) {
  const pfx = path.join(TEMP, 'update-check.pfx');
  const r = await ps(`$c = New-SelfSignedCertificate -DnsName ${NAMES.map(psQuote).join(',')} -CertStoreLocation Cert:\\LocalMachine\\My; $p = ConvertTo-SecureString 'update-check' -AsPlainText -Force; Export-PfxCertificate -Cert $c -FilePath ${psQuote(pfx)} -Password $p | Out-Null; $s = New-Object System.Security.Cryptography.X509Certificates.X509Store 'Root','LocalMachine'; $s.Open('ReadWrite'); $s.Add($c); $s.Close(); $c.Thumbprint`);
  if (!fs.existsSync(pfx)) throw new Error(`no certificate: ${r.err}`);
  const name = path.basename(file);
  const url = `https://github.com/openwong2kim/wmux/releases/download/v${version}/${name}`;
  const manifest = JSON.stringify({ version, setupExe: name, sha256: sha256(file), url });
  const asked = [];
  const server = https.createServer({ pfx: fs.readFileSync(pfx), passphrase: 'update-check' }, (req, res) => {
    asked.push(`${req.method} ${req.headers.host}${req.url}`);
    const json = (text) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(text); };
    if (/^\/openwong2kim\/wmux\/win32\//.test(req.url)) {
      const from = req.url.split('/').at(-1);
      if (from === version) { res.writeHead(204); res.end(); } else json(JSON.stringify({ name: `v${version}`, notes: 'a test', url }));
    } else if (req.url.endsWith('/releases/latest/download/update-manifest.json')) json(manifest);
    else if (url.endsWith(req.url)) { res.writeHead(200, { 'content-length': fs.statSync(file).size, 'content-type': 'application/octet-stream' }); fs.createReadStream(file).pipe(res); } else { res.writeHead(404); res.end(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(443, '127.0.0.1', resolve); });
  const before = fs.readFileSync(HOSTS, 'utf8');
  fs.writeFileSync(HOSTS, `${before}\r\n${NAMES.map((n) => `127.0.0.1 ${n}`).join('\r\n')}\r\n`);
  await ps('Clear-DnsClientCache');
  log(`an update server on this machine offers ${version} (${name})`);
  return { asked, close() { fs.writeFileSync(HOSTS, before); server.closeAllConnections(); server.close(); } };
}
