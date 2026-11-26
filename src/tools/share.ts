/**
 * Free public link from your own computer:
 *   npm run share
 * Starts the hosted demo and opens a Cloudflare Quick Tunnel to it (free, no account, HTTPS,
 * WebSockets). Prints the link to send, including the access key. Stop with Ctrl-C; the link dies
 * with it, and a new run gets a new link.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

process.env.DEMO_ACCESS_KEY ||= randomBytes(9).toString('base64url');
process.env.MAX_SESSIONS ||= '2'; // free model tiers allow ~10 requests a minute; two visitors at once is plenty

const { assertConfig, config } = await import('../config.js');
const problems = assertConfig().filter((p) => !/webspeech only works/.test(p));
if (problems.length) {
  console.error('Configuration problems:\n - ' + problems.join('\n - ') + '\nSee .env.example (the "Free setup" section).');
  process.exit(1);
}
const { listen, getBrowser, shutdown } = await import('../server.js');
const port = await listen(Number(process.env.PORT || 8000));
await getBrowser();
console.log(`Demo server on http://localhost:${port}/?key=${process.env.DEMO_ACCESS_KEY}`);
console.log(`Model: ${config.llm.provider} · speech-to-text: ${config.stt.provider} · voice: ${config.tts.provider}`);
console.log('Opening a Cloudflare Quick Tunnel…');

const tunnel = spawn('cloudflared', ['tunnel', '--no-autoupdate', '--url', `http://localhost:${port}`], { stdio: ['ignore', 'pipe', 'pipe'] });
let announced = false;
const scan = (chunk: Buffer) => {
  const m = chunk.toString().match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
  if (m && !announced) {
    announced = true;
    const link = `${m[0]}/?key=${process.env.DEMO_ACCESS_KEY}`;
    console.log('\n──────────────────────────────────────────────────────────────');
    console.log(' Public demo link (send this one, key included):');
    console.log(`   ${link}`);
    console.log(' It works while this window stays open and the computer stays awake.');
    console.log('──────────────────────────────────────────────────────────────\n');
  }
};
tunnel.stdout.on('data', scan);
tunnel.stderr.on('data', scan);
tunnel.on('error', (e: any) => {
  if (e.code === 'ENOENT') {
    console.error(`\ncloudflared is not installed. Install it (free), then run "npm run share" again:
  macOS:    brew install cloudflared
  Windows:  winget install --id Cloudflare.cloudflared
  Linux:    https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/
The demo is still running locally at http://localhost:${port}/?key=${process.env.DEMO_ACCESS_KEY}`);
  } else console.error('cloudflared failed:', e.message);
});
tunnel.on('exit', (code) => {
  if (announced) console.error(`Tunnel closed (exit ${code}). The public link no longer works; run "npm run share" again for a new one.`);
});
const stop = async () => {
  tunnel.kill();
  await shutdown();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
