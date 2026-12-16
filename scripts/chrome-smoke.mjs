import { spawn } from 'node:child_process';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, resolve, sep } from 'node:path';

const root = resolve(process.cwd());
const chrome = await findChrome();
const profile = await mkdtemp(resolve(tmpdir(), 'gfeature-chrome-'));
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const pathname = decodeURIComponent(url.pathname);
    if (pathname.startsWith('/v1/gfeature/')) {
      response.setHeader('Content-Type', 'application/json');
      if (request.headers['x-token'] !== 'smoke-token' || request.headers['x-application-id'] !== 'smoke-app'
          || url.searchParams.get('environment') !== 'local' || url.searchParams.get('to_headless') !== 'true') {
        return response.writeHead(400).end('{}');
      }
      if (pathname === '/v1/gfeature/healthz' && request.method === 'GET') return response.end('{}');
      if (pathname !== '/v1/gfeature/ofrep/v1/evaluate/flags' || request.method !== 'POST') {
        return response.writeHead(404).end('{}');
      }
      let payload = '';
      for await (const chunk of request) payload += chunk;
      const variant = JSON.parse(payload).context.targetingKey;
      return response.end(JSON.stringify({ metadata: { revision: 2 },
        flags: [{ key: 'greeting', value: variant === 'remote-a', variant, reason: 'TARGETING_MATCH' }] }));
    }
    const relative = pathname === '/' ? 'browser-smoke/index.html' : pathname.slice(1);
    const file = resolve(root, relative);
    if (!file.startsWith(`${root}${sep}`)) throw new Error('invalid path');
    const body = await readFile(file);
    response.setHeader('Content-Type', extname(file) === '.js' ? 'text/javascript' : 'text/html');
    response.end(body);
  } catch {
    response.writeHead(404).end('not found');
  }
});

try {
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('smoke server did not bind');
  const html = await runChrome(chrome, profile, `http://127.0.0.1:${address.port}/`);
  if (!html.includes('data-status="pass"') || !html.includes('PASS revision=1 remote=2 rum=14')) {
    throw new Error(`browser smoke failed:\n${html.slice(-2000)}`);
  }
  console.log('Chrome smoke passed');
} finally {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  await rm(profile, { recursive: true, force: true });
}

async function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try the next known installation path.
    }
  }
  throw new Error('Google Chrome or Chromium executable was not found');
}

function runChrome(executable, userDataDir, url) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(executable, [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      `--user-data-dir=${userDataDir}`,
      '--virtual-time-budget=5000',
      '--dump-dom',
      url,
    ]);
    let stdout = '';
    let stderr = '';
    let dumped = false;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectRun(new Error(`Chrome smoke timed out: ${stderr.slice(-2000)}`));
    }, 20_000);
    child.stdout.on('data', (chunk) => {
      if (stdout.length < 1_000_000) stdout += String(chunk).slice(0, 1_000_000 - stdout.length);
      if (!dumped && stdout.includes('</html>')) {
        dumped = true;
        child.kill('SIGKILL');
      }
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 20_000) stderr += String(chunk).slice(0, 20_000 - stderr.length);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      rejectRun(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (dumped || code === 0) resolveRun(stdout);
      else rejectRun(new Error(`Chrome exited with ${code}: ${stderr}`));
    });
  });
}
