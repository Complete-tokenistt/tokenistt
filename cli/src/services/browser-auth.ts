import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { hostname } from 'node:os';
import { AuthError, NetworkError, UsageError } from '../core/errors.js';

const loopback = '127.0.0.1';
const callbackPath = '/tokenistt/callback';
const setupHelp = 'Run `tokenistt setup --agent-prompt` for instructions to give your AI coding agent, or run `tokenistt setup` for guided local setup. If your team runs Tokenistt, ask for its gateway and dashboard URLs.';

export function dashboardFor(apiUrl: string, override?: string): URL {
  const dashboard = new URL(override ?? apiUrl);
  if (!override) {
    if (dashboard.port === '3100') dashboard.port = '3101';
    else if (dashboard.port === '3000') dashboard.port = '3001';
    else throw new UsageError('Pass --dashboard-url to identify the dashboard for this gateway.');
  }
  if (!['https:', 'http:'].includes(dashboard.protocol) || dashboard.username || dashboard.password ||
      (dashboard.protocol === 'http:' && !['localhost', loopback, '[::1]'].includes(dashboard.hostname))) {
    throw new UsageError('Use an HTTPS dashboard URL or an HTTP dashboard on this computer.');
  }
  return dashboard;
}

async function readService(url: string): Promise<unknown> {
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(3000) });
    if (response.ok) return await response.json();
  } catch {
    return null;
  }
  return null;
}

export async function checkBrowserLogin(apiUrl: string, dashboard: URL): Promise<void> {
  const gateway = new URL(apiUrl).href.replace(/\/$/, '');
  const [health, discovery] = await Promise.all([
    readService(`${gateway}/health`),
    readService(new URL('/api/cli/connection', dashboard).href),
  ]);
  const gatewayReady = !!health && typeof health === 'object' && 'status' in health && health.status === 'healthy';
  const dashboardReady = !!discovery && typeof discovery === 'object' && 'protocol' in discovery && discovery.protocol === 'tokenistt-cli-loopback-v1';
  if (!gatewayReady && !dashboardReady) {
    throw new NetworkError(`No Tokenistt gateway at ${gateway} or browser-ready dashboard at ${dashboard.origin}. Installing the CLI does not start these services.`, setupHelp);
  }
  if (!gatewayReady) throw new NetworkError(`The Tokenistt gateway at ${gateway} is unavailable.`, setupHelp);
  if (!dashboardReady) {
    throw new NetworkError(`The dashboard at ${dashboard.origin} is unavailable or does not support browser login.`, 'Start or update the dashboard, pass `login --dashboard-url <url>`, or use an existing key with `login --api-key-stdin`.');
  }
  if (!('gateway' in discovery) || discovery.gateway !== gateway) {
    throw new UsageError(`The dashboard at ${dashboard.origin} is connected to a different gateway.`, 'Use the gateway and dashboard URLs from the same installation.');
  }
}

function openBrowser(url: string) {
  const [command, ...args] = process.platform === 'win32'
    ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url]
    : [process.platform === 'darwin' ? 'open' : 'xdg-open', url];
  const browser = spawn(command, args, { stdio: 'ignore', windowsHide: true, detached: true });
  browser.on('error', () => {}); // The printed link is available if no browser launcher is installed.
  browser.unref();
}

export async function authorizeInBrowser(
  apiUrl: string,
  dashboard: URL,
  showLink: (url: string) => void,
  verify: (key: string) => Promise<void>,
  launch: boolean,
): Promise<void> {
  const gateway = new URL(apiUrl).href.replace(/\/$/, '');
  const state = randomBytes(32).toString('hex');
  const stateBytes = Buffer.from(state);
  let finish!: () => void;
  let fail!: (error: Error) => void;
  let verifying = false;
  const complete = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
  // The timeout and callback can settle while the caller is still opening the browser.
  void complete.catch(() => {});
  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Type', 'text/plain; charset=utf-8');
    if (request.method !== 'POST' || request.url !== callbackPath || request.headers.origin !== dashboard.origin) {
      response.writeHead(403).end('This callback accepts approval from the selected Tokenistt dashboard.');
      return;
    }
    try {
      let body = '';
      for await (const chunk of request) {
        body += chunk;
        if (body.length > 4096) {
          response.writeHead(413).end('Authorization response is too large.');
          return;
        }
      }
      const fields = new URLSearchParams(body);
      const returnedState = Buffer.from(fields.get('state') ?? '');
      const key = fields.get('key') ?? '';
      if (verifying || returnedState.length !== stateBytes.length || !timingSafeEqual(returnedState, stateBytes) ||
          fields.get('gateway') !== gateway || !key.startsWith('tktt_live_')) {
        response.writeHead(400).end('Authorization details did not match this login. Return to the terminal and check the gateway URL.');
        return;
      }
      verifying = true;
      try {
        await verify(key);
        response.end('Tokenistt CLI connected. You can close this tab and return to your terminal.', finish);
      } catch (error) {
        response.writeHead(502).end('The gateway did not verify the credential. See the terminal for details.', () => {
          fail(error instanceof Error ? error : new AuthError('Gateway verification failed.'));
        });
      }
    } catch {
      if (!response.headersSent) response.writeHead(400).end('Authorization response could not be read.');
    }
  });
  server.requestTimeout = 15_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, loopback, resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new AuthError('Could not start the local authorization callback.');
  }

  const url = new URL('/cli/connect', dashboard);
  url.searchParams.set('port', String(address.port));
  url.searchParams.set('state', state);
  url.searchParams.set('gateway', gateway);
  url.searchParams.set('device', hostname().slice(0, 60));
  const timeout = setTimeout(() => fail(new AuthError('Browser authorization expired.', 'Run tokenistt login to try again.')), 180_000);
  try {
    showLink(url.href);
    if (launch) openBrowser(url.href);
    await complete;
  } finally {
    clearTimeout(timeout);
    server.close();
    server.closeAllConnections();
  }
}
