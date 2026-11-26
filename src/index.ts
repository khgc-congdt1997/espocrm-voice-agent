import { chromium, type BrowserContext, type Page } from 'playwright';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { config, assertConfig } from './config.js';
import { Trace } from './trace.js';
import { EspoDriver, PAGE_SCRIPTS } from './browser/espo.js';
import { Session, type Ui } from './agent/session.js';
import { createLlm, type Llm } from './llm/llm.js';
import { handleClientMessage } from './agent/bridge.js';

const here = dirname(fileURLToPath(import.meta.url));
const OVERLAY = readFileSync(join(here, 'overlay', 'overlay.js'), 'utf8');

export interface Running {
  context: BrowserContext;
  page: Page;
  session: Session;
  driver: EspoDriver;
  trace: Trace;
  close(): Promise<void>;
}

/** Launch the browser, sign in to EspoCRM, inject the voice overlay and start the session. */
export async function start(opts: { llm?: Llm; runId?: string; greet?: boolean } = {}): Promise<Running> {
  const trace = new Trace(opts.runId);
  const origin = new URL(config.espo.url).origin;
  const args = [
    '--use-fake-ui-for-media-stream', // auto-accept the microphone prompt (it is still the real microphone)
    '--autoplay-policy=no-user-gesture-required',
    `--window-size=${config.browser.windowWidth},${config.browser.windowHeight}`,
    ...config.browser.extraArgs,
  ];
  const launch = (channel?: string) => chromium.launch({ headless: config.browser.headless, channel, args, proxy: config.browser.proxy });
  let browser;
  try {
    browser = await launch(config.browser.channel || undefined);
  } catch (e: any) {
    if (!config.browser.channel) throw e;
    console.warn(`Could not launch "${config.browser.channel}" (${e.message.split('\n')[0]}); falling back to Playwright Chromium.`);
    browser = await launch(undefined);
  }
  const context = await browser.newContext({ viewport: config.browser.headless ? { width: 1440, height: 900 } : null, bypassCSP: true });
  await context.grantPermissions(['microphone'], { origin }).catch(() => {});
  await context.addInitScript({ content: PAGE_SCRIPTS });
  await context.addInitScript({ content: OVERLAY });

  const page = await context.newPage();
  const driver = new EspoDriver(page, trace);

  // Ordered, fire-and-forget delivery to the overlay.
  let outbox = Promise.resolve();
  const ui: Ui = {
    send(msg) {
      outbox = outbox
        .then(() => page.evaluate((m) => (window as any).__agentOverlay?.receive(m), msg))
        .then(() => undefined, () => undefined);
    },
  };
  driver.onObstructed = async (on) => {
    ui.send({ type: 'passthrough', on });
    await outbox;
  };

  const session = new Session(driver, opts.llm ?? createLlm(), ui, trace);
  let ready = false;
  await context.exposeBinding('__agentBridge', async (_src, msg: any) => {
    if (msg?.type === 'ready') ready = true;
    handleClientMessage(session, trace, msg);
  });

  trace.event('info', { message: `LLM ${config.llm.provider} · STT ${config.stt.provider} · TTS ${config.tts.provider} · ${config.espo.url}` });
  await page.goto(config.espo.url, { waitUntil: 'domcontentloaded' });
  await driver.ensureLoggedIn(() => ui.send({ type: 'transcript', role: 'system', text: 'Please log in to EspoCRM in this window; I will start once you are in.' }));
  for (let i = 0; i < 50 && !ready; i++) await page.waitForTimeout(100);
  if (opts.greet !== false) void session.greet();

  return {
    context,
    page,
    session,
    driver,
    trace,
    close: async () => {
      await browser.close().catch(() => {});
    },
  };
}

// CLI entry point
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const problems = assertConfig();
  if (problems.length) {
    console.error('Configuration problems:\n - ' + problems.join('\n - ') + '\nCopy .env.example to .env and fill it in.');
    process.exit(1);
  }
  const run = await start();
  console.log(`\nReady. Talk to the guide in the browser window (or type in its panel).\nTrace: ${run.trace.dir}/trace.jsonl\n`);
  run.page.on('close', async () => {
    await run.close();
    process.exit(0);
  });
  process.on('SIGINT', async () => {
    await run.close();
    process.exit(0);
  });
}
