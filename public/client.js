// Hosted-demo viewer: connects the voice panel (overlay.js, docked right) to the server over a
// WebSocket, draws the live CRM frames, and forwards the viewer's own clicks/keys into the CRM.
(() => {
  const $ = (id) => document.getElementById(id);
  const canvas = $('screen'), g = canvas.getContext('2d');
  const cover = $('cover'), phase = $('phase'), startBtn = $('start'), live = $('live');
  const key = new URLSearchParams(location.search).get('key') || '';
  let ws = null;
  let view = { width: 1440, height: 900 };
  const overlay = window.__agentOverlay;

  const setLive = (on, text) => {
    live.classList.toggle('on', on);
    live.querySelector('span').textContent = text;
  };
  const showCover = (text, canRestart) => {
    cover.style.display = 'flex';
    phase.textContent = text || '';
    startBtn.disabled = !canRestart;
    startBtn.textContent = canRestart ? 'Start again' : 'Starting…';
  };

  // The overlay sends through this; we forward to the server.
  window.__agentBridge = (msg) => {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
  };

  startBtn.onclick = async () => {
    startBtn.disabled = true;
    startBtn.textContent = 'Starting…';
    await overlay.unlockAudio(); // needs this click so the agent's voice can play
    connect();
  };

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws?key=${encodeURIComponent(key)}`);
    ws.binaryType = 'blob';
    phase.textContent = 'Connecting…';
    let ended = false;
    ws.onmessage = async (ev) => {
      if (typeof ev.data !== 'string') return drawFrame(ev.data);
      const m = JSON.parse(ev.data);
      switch (m.type) {
        case 'phase':
          if (m.text) phase.textContent = m.text;
          else {
            cover.style.display = 'none';
            setLive(true, 'live');
            canvas.focus();
          }
          break;
        case 'viewport':
          view = { width: m.width, height: m.height };
          canvas.width = view.width;
          canvas.height = view.height;
          break;
        case 'ended':
          ended = true;
          setLive(false, 'ended');
          showCover(m.reason, true);
          overlay.receive({ type: 'config', autoMic: false });
          break;
        default:
          overlay.receive(m);
      }
    };
    ws.onclose = () => {
      setLive(false, 'offline');
      overlay.receive({ type: 'stop_audio' });
      if (!ended) showCover('Connection lost. Start again to get a fresh session.', true);
    };
  }

  let drawing = false, pending = null;
  async function drawFrame(blob) {
    if (drawing) return void (pending = blob);
    drawing = true;
    try {
      const bmp = await createImageBitmap(blob);
      if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
        canvas.width = bmp.width;
        canvas.height = bmp.height;
      }
      g.drawImage(bmp, 0, 0);
      bmp.close && bmp.close();
    } catch {}
    drawing = false;
    if (pending) {
      const b = pending;
      pending = null;
      drawFrame(b);
    }
  }

  // ---- viewer input -> CRM
  const input = (m) => window.__agentBridge({ type: 'input', ...m });
  const toPage = (e) => {
    const r = canvas.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * view.width, y: ((e.clientY - r.top) / r.height) * view.height };
  };
  canvas.addEventListener('click', (e) => {
    canvas.focus();
    input({ kind: 'click', ...toPage(e), count: e.detail || 1 });
  });
  let lastMove = 0;
  canvas.addEventListener('mousemove', (e) => {
    if (Date.now() - lastMove < 120) return;
    lastMove = Date.now();
    input({ kind: 'move', ...toPage(e) });
  });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    input({ kind: 'wheel', ...toPage(e), dx: e.deltaX, dy: e.deltaY });
  }, { passive: false });
  const SPECIAL = new Set(['Enter', 'Backspace', 'Tab', 'Escape', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);
  canvas.addEventListener('keydown', (e) => {
    const combo = e.ctrlKey || e.metaKey || e.altKey;
    if (SPECIAL.has(e.key) || (combo && e.key.length === 1)) {
      e.preventDefault();
      input({ kind: 'key', key: e.key, ctrl: e.ctrlKey, meta: e.metaKey, alt: e.altKey, shift: e.shiftKey });
    } else if (e.key.length === 1) {
      e.preventDefault();
      input({ kind: 'text', text: e.key });
    }
  });
  canvas.addEventListener('paste', (e) => {
    const t = e.clipboardData && e.clipboardData.getData('text');
    if (t) input({ kind: 'text', text: t });
  });
  if (!key) phase.textContent = '';
})();
