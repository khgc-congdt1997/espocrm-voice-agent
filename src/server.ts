/**
 * Hosted mode: a link anyone can open.
 *
 * The CRM browser runs here, on the server (headless Chromium driven by Playwright). The viewer's page
 * shows a live video of it (CDP screencast -> JPEG frames over a WebSocket) next to the voice panel.
 * Microphone, VAD and audio playback run in the viewer's browser, exactly as in local mode; only the
 * transport differs (WebSocket instead of a Playwright binding). Viewers can also click, scroll and
 * type into the streamed CRM to check the result themselves.
 *
 *   npm run serve            -> http://localhost:8000/?key=<DEMO_ACCESS_KEY>
 */
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { chromium, type Browser } from 'playwright';
import { config, assertConfig } from './config.js';
import { Trace } from './trace.js';
import { EspoDriver, PAGE_SCRIPTS } from './browser/espo.js';
import { Session, type Ui } from './agent/session.js';
import { createLlm, type Llm } from './llm/llm.js';
import { handleClientMessage, PAGE_MESSAGES } from './agent/bridge.js';

const here = dirname(fileURLToPath(import.meta.url));
const OVERLAY = readFileSync(join(here, 'overlay', 'overlay.js'), 'utf8');
const PUBLIC = join(here, '..', 'public');

const PORT = Number(process.env.PORT || 8000);
const ACCESS_KEY = (process.env.DEMO_ACCESS_KEY || '').trim();
const MAX_SESSIONS = Number(process.env.MAX_SESSIONS || 3);
const MAX_MINUTES = Number(process.env.SESSION_MAX_MINUTES || 20);
const IDLE_MINUTES = Number(process.env.SESSION_IDLE_MINUTES || 6);
const VIEW = { width: Number(process.env.VIEW_WIDTH || 1440), height: Number(process.env.VIEW_HEIGHT || 900) };

let browserPromise: Promise<Browser> | null = null;
export function getBrowser(): Promise<Browser> {
  if (!browserPromise) {
    const launch = (channel?: string) => chromium.launch({ headless: true, channel, proxy: config.browser.proxy, args: ['--autoplay-policy=no-user-gesture-required', '--disable-dev-shm-usage'] });
    browserPromise = launch(config.browser.channel || undefined)
      .catch(() => launch(undefined))
      .then((b) => {
        b.on('disconnected', () => (browserPromise = null));
        return b;
      });
    browserPromise.catch(() => (browserPromise = null));
  }
  return browserPromise;
}

const keyOk = (k: string | null) => {
  if (!ACCESS_KEY) return true;
  if (!k) return false;
  const a = Buffer.from(k), b = Buffer.from(ACCESS_KEY);
  return a.length === b.length && timingSafeEqual(a, b);
};

const active = new Set<string>();

// ------------------------------------------------------------------ HTTP
const files: Record<string, [string, string]> = {
  '/': [join(PUBLIC, 'index.html'), 'text/html; charset=utf-8'],
  '/client.js': [join(PUBLIC, 'client.js'), 'application/javascript; charset=utf-8'],
};
const server = createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://x');
  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, sessions: active.size, max: MAX_SESSIONS }));
  }
  if (url.pathname === '/overlay.js') {
    res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(OVERLAY);
  }
  const f = files[url.pathname];
  if (!f) {
    res.writeHead(404);
    return res.end('not found');
  }
  res.writeHead(200, { 'content-type': f[1], 'cache-control': 'no-cache', 'permissions-policy': 'microphone=(self)' });
  res.end(readFileSync(f[0]));
});

// ------------------------------------------------------------------ WebSocket sessions
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 10 * 1024 * 1024 });

wss.on('connection', async (ws, req) => {
  const url = new URL(req.url || '/', 'http://x');
  const sendJson = (m: object) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m));
  if (!keyOk(url.searchParams.get('key'))) {
    sendJson({ type: 'ended', reason: 'This demo link needs a valid access key.' });
    return ws.close();
  }
  if (active.size >= MAX_SESSIONS) {
    sendJson({ type: 'ended', reason: `All ${MAX_SESSIONS} demo seats are in use right now. Please try again in a few minutes.` });
    return ws.close();
  }
  const id = randomUUID().slice(0, 8);
  active.add(id);
  const llm: Llm = (globalThis as any).__testLlm ?? createLlm();
  const trace = new Trace(`web-${new Date().toISOString().replace(/[:.]/g, '-')}-${id}`);
  trace.event('info', { message: `viewer connected (${req.socket.remoteAddress}); ${active.size}/${MAX_SESSIONS} sessions` });
  let closed = false;
  let lastActivity = Date.now();
  let context: Awaited<ReturnType<Browser['newContext']>> | null = null;
  let session: Session | null = null;
  const early: any[] = [];

  const cleanup = async (reason: string) => {
    if (closed) return;
    closed = true;
    active.delete(id);
    clearInterval(timer);
    trace.event('info', { message: `session ended: ${reason}` });
    try {
      session?.onStopButton();
    } catch {}
    sendJson({ type: 'ended', reason });
    try {
      ws.close();
    } catch {}
    await context?.close().catch(() => {});
  };
  const started = Date.now();
  const timer = setInterval(() => {
    if (Date.now() - started > MAX_MINUTES * 60_000) void cleanup(`The ${MAX_MINUTES}-minute demo session is over. Reload to start a new one.`);
    else if (Date.now() - lastActivity > IDLE_MINUTES * 60_000) void cleanup('Session closed after a few idle minutes. Reload to start again.');
  }, 15_000);
  ws.on('close', () => void cleanup('viewer disconnected'));

  ws.on('message', async (data, isBinary) => {
    if (isBinary) return;
    lastActivity = Date.now();
    let msg: any;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (msg.type === 'input') return void forwardInput(msg).catch(() => {});
    if (msg.type === 'ready') return; // the server replays the panel itself once the session is up
    if (!session) early.push(msg);
    else handleClientMessage(session, trace, msg);
  });

  const forwardInput = async (m: any) => {
    const page = context?.pages()[0];
    if (!page) return;
    const x = Math.max(0, Math.min(VIEW.width, Number(m.x) || 0));
    const y = Math.max(0, Math.min(VIEW.height, Number(m.y) || 0));
    switch (m.kind) {
      case 'click':
        trace.event('viewer.input', { kind: 'click', x, y });
        await page.mouse.click(x, y, { clickCount: Math.min(3, Number(m.count) || 1) });
        break;
      case 'move':
        await page.mouse.move(x, y);
        break;
      case 'wheel':
        await page.mouse.move(x, y);
        await page.mouse.wheel(Number(m.dx) || 0, Math.max(-2000, Math.min(2000, Number(m.dy) || 0)));
        break;
      case 'text':
        await page.keyboard.insertText(String(m.text).slice(0, 2000));
        break;
      case 'key': {
        const mods = [m.ctrl && 'Control', m.meta && 'Meta', m.alt && 'Alt', m.shift && 'Shift'].filter(Boolean);
        const key = String(m.key);
        if (!/^[\w\s.,:;'"!?@#$%^&*()\-+=\[\]{}<>/\\|`~]{1,20}$/.test(key)) return;
        await page.keyboard.press([...mods, key].join('+'));
        break;
      }
    }
  };

  try {
    sendJson({ type: 'phase', text: 'Starting a browser for you…' });
    const browser = await getBrowser();
    context = await browser.newContext({ viewport: VIEW, bypassCSP: true, deviceScaleFactor: 1 });
    await context.addInitScript({ content: 'window.__agentOverlayOptions = { panel: false, mic: false, sendReady: false };' });
    await context.addInitScript({ content: PAGE_SCRIPTS });
    await context.addInitScript({ content: OVERLAY });
    const page = await context.newPage();
    if (closed) return;

    // Live video of the page.
    const cdp = await context.newCDPSession(page);
    cdp.on('Page.screencastFrame', (f: any) => {
      cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
      // Drop frames rather than queue them if the viewer's connection is slow.
      if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 1_500_000) ws.send(Buffer.from(f.data, 'base64'), { binary: true });
    });
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 72, maxWidth: VIEW.width, maxHeight: VIEW.height, everyNthFrame: 1 });
    sendJson({ type: 'viewport', ...VIEW });

    const driver = new EspoDriver(page, trace);
    let outbox = Promise.resolve();
    const ui: Ui = {
      send(msg) {
        if (PAGE_MESSAGES.has(String(msg.type))) {
          outbox = outbox.then(() => page.evaluate((m) => (window as any).__agentOverlay?.receive(m), msg)).then(() => undefined, () => undefined);
        } else sendJson({ ...msg, type: msg.type });
      },
    };
    sendJson({ type: 'phase', text: 'Signing in to EspoCRM…' });
    // The public demo is occasionally very slow to answer; one retry turns most of those into a working session.
    try {
      await page.goto(config.espo.url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    } catch (e: any) {
      if (closed || !/Timeout/i.test(String(e?.message))) throw e;
      trace.event('info', { message: 'EspoCRM demo slow to respond; retrying once' });
      sendJson({ type: 'phase', text: 'The EspoCRM demo is slow right now, trying again…' });
      await page.goto(config.espo.url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    }
    await driver.ensureLoggedIn(() => sendJson({ type: 'phase', text: 'Automatic sign-in failed. Click into the CRM view and sign in, and I will start.' }));
    if (closed) return;
    session = new Session(driver, llm, ui, trace);
    sendJson({ type: 'phase', text: '' });
    session.onOverlayReady();
    for (const m of early.splice(0)) handleClientMessage(session, trace, m);
    void session.greet();
  } catch (e: any) {
    trace.event('error', { where: 'session-setup', message: e?.message });
    await cleanup(`Could not start the demo: ${String(e?.message || e).split('\n')[0]}`);
  }
});

export function listen(port = PORT): Promise<number> {
  return new Promise((resolve) => server.listen(port, () => resolve((server.address() as any).port)));
}
export function shutdown() {
  wss.close();
  server.close();
  return browserPromise?.then((b) => b.close()).catch(() => {});
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const problems = assertConfig().filter((p) => !/webspeech only works/.test(p));
  if (problems.length) {
    console.error('Configuration problems:\n - ' + problems.join('\n - '));
    process.exit(1);
  }
  const port = await listen();
  void getBrowser(); // warm up
  console.log(`Hosted demo on http://localhost:${port}/${ACCESS_KEY ? `?key=${ACCESS_KEY}` : ''}`);
  if (!ACCESS_KEY) console.warn('Warning: DEMO_ACCESS_KEY is not set, so anyone with the URL can use your API keys.');
}
