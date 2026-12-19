import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import http from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const host = '127.0.0.1';
const defaultPort = 31955;

export function studioHostPort(args) {
  if (args.length === 0) return defaultPort;
  if (args.length !== 2 || args[0] !== '--port' || !/^[1-9][0-9]{0,4}$/.test(args[1]) || Number(args[1]) > 65535) {
    throw new Error('Usage: Start MONOLITH Studio, or run with --port 31955.');
  }
  return Number(args[1]);
}

const adminHeaders = {
  'Cache-Control': 'no-store',
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
};

export function createStudioHostControl(hostKey, studioPort) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(hostKey) || !Number.isInteger(studioPort) || studioPort < 1 || studioPort > 65535) {
    throw new Error('Invalid Studio host configuration.');
  }
  const control = http.createServer({ maxHeaderSize: 8192, requestTimeout: 10_000 }, (req, res) => {
    const address = control.address();
    if (!address || typeof address !== 'object' || req.socket.remoteAddress !== host ||
        req.headers.host !== `${host}:${address.port}` ||
        (req.headers['sec-fetch-site'] && !['none', 'same-origin'].includes(req.headers['sec-fetch-site']))) {
      res.writeHead(403, adminHeaders).end('This control page is for the host computer only.');
      return;
    }
    if (req.method !== 'GET' || req.url !== '/') {
      res.writeHead(404, adminHeaders).end('Not found.');
      return;
    }
    res.writeHead(200, adminHeaders).end(`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>MONOLITH Studio Host</title>
<style>body{background:#0c0c0e;color:#eee;font:16px system-ui;max-width:42rem;margin:8vh auto;padding:1.25rem;line-height:1.55}h1{color:#56e8ef}input{box-sizing:border-box;width:100%;padding:.7rem;background:#18181f;color:#fff;font:1rem monospace;border:1px solid #777}a{color:#7ad7ef}</style>
<main><h1>MONOLITH Studio Host</h1>
<p>Keep the launcher running while friends are connected.</p>
<ol><li>Testing alone? <a href="http://${host}:${studioPort}/">Open your local Studio</a>. For friends on the internet, open your own HTTPS address for this Studio first.</li>
<li>Open <strong>Settings → Collaboration</strong>, paste this host key and choose <strong>Create session</strong>.</li>
<li>Copy the Studio invite and send it to friends privately. They open it in their browser and confirm Join.</li></ol>
<label for="key">Host key (just for you)</label><input id="key" readonly value="${hostKey}" autocomplete="off" spellcheck="false">
<p>Never share this control page or host key. Only forward the Studio port (${studioPort}), not this page's port. Restarting the launcher ends the room and gives you a new key.</p></main></html>`);
  });
  return control;
}

async function main() {
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Install Node.js 24 LTS, then start Studio again.');
  const port = studioHostPort(process.argv.slice(2));
  const bundle = resolve(root, 'server.mjs');
  const nodeArgs = existsSync(bundle) ? [bundle] : ['--import', 'tsx', resolve(root, 'server.ts')];
  // Do not accidentally launch an unbuilt/development page, or a regular DAW build.
  if (!existsSync(resolve(root, 'dist/studio-browser-pilot.txt'))) {
    throw new Error('Browser Studio files are missing. Use the Host ZIP, or run npm run studio:host:build from the source directory.');
  }
  const hostKey = randomBytes(32).toString('base64url');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(MONOLITH_|NODE_OPTIONS$|NODE_PATH$)/i.test(key)));
  Object.assign(env, { HOST: host, PORT: String(port), NODE_ENV: 'production', MONOLITH_STUDIO_ENABLED: '1', MONOLITH_SELF_HOST_CREATE_KEY: hostKey });
  // Leave Discord tickets, external STUN/TURN, and WAV sharing off in the Host kit.
  const child = spawn(process.execPath, nodeArgs, { cwd: root, env, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  const control = createStudioHostControl(hostKey, port);
  let stopping = false;
  const timer = setTimeout(() => stop(1, 'Studio did not start. Check that the Studio port is free.'), 20_000);
  function stop(code, message) {
    if (stopping) return;
    stopping = true;
    clearTimeout(timer);
    if (message) console.error(message);
    control.close();
    if (!child.killed && child.exitCode === null) child.kill();
    process.exitCode = code;
  }
  child.once('error', () => stop(1, 'Unable to start the Studio process.'));
  child.once('exit', (code) => stop(code === 0 ? 0 : 1, code === 0 ? undefined : 'Studio stopped. Check the port and Node.js version before retrying.'));
  process.once('SIGINT', () => stop(0));
  process.once('SIGTERM', () => stop(0));
  process.once('SIGHUP', () => stop(0));
  let stdout = '';
  let started = false;
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout = (stdout + chunk).slice(-2048);
    if (started || stopping || !stdout.replaceAll("\r\n", "\n").includes(`collab WS running on http://${host}:${port}\n`)) return;
    started = true;
    control.once('error', () => stop(1, 'Unable to open the local host control page.'));
    control.listen(0, host, () => {
      clearTimeout(timer);
      const admin = `http://${host}:${control.address().port}/`;
      console.log(`Studio: http://${host}:${port}/\nHost controls: ${admin}`);
      console.log(`For internet guests, expose only Studio port ${port} through your HTTPS tunnel. Keep the host control page private.\nPress Ctrl+C to stop Studio.`);
    });
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
