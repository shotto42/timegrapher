import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createGainRoutes } from './gain/http.mjs';

const port = Number(process.env.TIMEGRAPHER_PORT ?? 47861);
const origin = `http://127.0.0.1:${port}`;
const gain = createGainRoutes(origin);
const appId = 'mechanical-timegrapher';
const launchBrowser = process.argv.includes('--open');
const files = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']],
  ['/capture.mjs', ['capture.mjs', 'text/javascript; charset=utf-8']],
  ['/input-clock.mjs', ['input-clock.mjs', 'text/javascript; charset=utf-8']],
  ['/microphone-input.mjs', ['microphone-input.mjs', 'text/javascript; charset=utf-8']],
  ['/analyzer.mjs', ['analyzer.mjs', 'text/javascript; charset=utf-8']],
  ['/demo.mjs', ['demo.mjs', 'text/javascript; charset=utf-8']],
  ['/trace.mjs', ['trace.mjs', 'text/javascript; charset=utf-8']],
  ['/scope.mjs', ['scope.mjs', 'text/javascript; charset=utf-8']],
  ['/system-gain.mjs', ['system-gain.mjs', 'text/javascript; charset=utf-8']],
  ['/timegrapher.png', ['timegrapher.png', 'image/png']],
]);

const server = createServer(async (request, response) => {
  const target = request.url?.split('?')[0];
  if (request.headers.host !== `127.0.0.1:${port}`) {
    response.writeHead(404).end();
    return;
  }
  if (gain.matches(target)) {
    await gain.handle(target, request, response);
    return;
  }
  const route = files.get(target);
  if (!route || request.method !== 'GET') {
    response.writeHead(404).end();
    return;
  }

  try {
    const [file, type] = route;
    const contents = await readFile(new URL(`./app/${file}`, import.meta.url));
    response.writeHead(200, {
      'Content-Type': type,
      'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'",
      'Permissions-Policy': 'microphone=(self), camera=()',
      'X-Timegrapher': appId,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    }).end(contents);
  } catch {
    response.writeHead(500).end('Unable to load Timegrapher.');
  }
});

async function openBrowser() {
  const showAddress = () => console.error(`Open ${origin} in your browser.`);
  if (process.platform === 'win32') {
    const helper = fileURLToPath(new URL('./open-browser.ps1', import.meta.url));
    const opened = await new Promise(resolve => {
      const launcher = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', helper, origin], {
        stdio: ['ignore', 'inherit', 'inherit'],
        windowsHide: true,
      });
      launcher.once('error', error => {
        console.error(`Could not start the Windows browser launcher: ${error.message}`);
        resolve(false);
      });
      launcher.once('close', code => resolve(code === 0));
    });
    if (!opened) showAddress();
    return opened;
  }

  const launchers = {
    darwin: ['open'],
    linux: ['xdg-open'],
  };
  const [command, ...args] = launchers[process.platform] ?? [];
  if (!command) {
    showAddress();
    return false;
  }
  const browser = spawn(command, [...args, origin], { stdio: 'ignore' });
  browser.on('error', showAddress);
  browser.on('exit', code => { if (code) showAddress(); });
  browser.unref();
  return true;
}

async function isAlreadyRunning() {
  try {
    const response = await fetch(origin, { signal: AbortSignal.timeout(1200), redirect: 'manual' });
    const identified = response.ok && response.headers.get('X-Timegrapher') === appId;
    if (response.ok && !identified && response.body) {
      // An earlier server can still be in use after the project files are updated.
      const page = await readFile(new URL('./app/index.html', import.meta.url));
      let offset = 0;
      for await (const chunk of response.body) {
        const end = offset + chunk.length;
        if (!Buffer.from(chunk).equals(page.subarray(offset, end))) return false;
        offset = end;
      }
      return offset === page.length;
    }
    await response.body?.cancel();
    return identified;
  } catch {
    return false;
  }
}

server.on('error', async (error) => {
  if (error.code === 'EADDRINUSE' && launchBrowser && await isAlreadyRunning()) {
    console.log(`Timegrapher is already running at ${origin}.`);
    if (!await openBrowser()) process.exitCode = 1;
    return;
  }
  console.error(`Timegrapher could not start on port ${port}: ${error.message}`);
  process.exitCode = 1;
});

async function shutdown() {
  server.close();
  try { await gain.close(); }
  catch (error) { console.error(`Could not restore microphone gain: ${error.message}`); }
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

server.listen(port, '127.0.0.1', () => {
  console.log(`Timegrapher is running at ${origin}. Press Ctrl+C to quit.`);
  if (launchBrowser) openBrowser();
});
