// Voice-guide overlay injected into the EspoCRM page (top frame only).
// - Captures the microphone, runs a small energy-based VAD and sends finished utterances to Node.
// - Plays the agent's speech and stops it instantly when the user starts talking (barge-in).
// - Draws a "ghost cursor" and highlight ring so the user can see what the agent is about to touch.
// Talks to Node through window.__agentBridge (Playwright exposeBinding) and receives via window.__agentOverlay.receive.
(() => {
  if (window.top !== window || window.__agentOverlay) return;
  // Options (set before this script runs):
  //   window.__agentOverlayOptions = { panel: true, mic: true, dock: 'float' | 'right', sendReady: true }
  // Local mode: everything on (floating panel inside EspoCRM).
  // Hosted mode: the EspoCRM page (streamed to the viewer) gets { panel: false, mic: false } so it only
  // draws the cursor/highlight, and the viewer's web page gets { dock: 'right' } with mic + panel.
  const OPT = Object.assign({ panel: true, mic: true, dock: 'float', sendReady: true }, window.__agentOverlayOptions || {});

  const send = (msg) => {
    try {
      return window.__agentBridge && window.__agentBridge(msg);
    } catch (e) {
      console.warn('[voice-agent] bridge error', e);
    }
  };

  // ------------------------------------------------------------------ UI
  const host = document.createElement('div');
  host.id = 'voice-agent-overlay-host';
  host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483000;';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
  <style>
    :host { all: initial; }
    * { box-sizing: border-box; font-family: Inter, system-ui, -apple-system, "Segoe UI", sans-serif; }
    .panel { position: fixed; right: 16px; bottom: 16px; width: 360px; max-height: 470px; display: flex; flex-direction: column;
      background: #0f172a; color: #e2e8f0; border-radius: 14px; box-shadow: 0 12px 40px rgba(2,6,23,.35); pointer-events: auto;
      transition: opacity .2s; font-size: 13px; }
    .panel.passthrough { opacity: .35; pointer-events: none; }
    .panel.hidden { display: none; }
    .panel.dock-right { top: 0; right: 0; bottom: 0; width: 380px; max-height: none; border-radius: 0; box-shadow: none; border-left: 1px solid #1e293b; }
    .panel.dock-right .body { max-height: none; flex: 1; }
    .panel.min .body, .panel.min .controls { display: none; }
    header { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid #1e293b; cursor: default; }
    header .title { font-weight: 600; flex: 1; }
    .pill { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: #1e293b; color: #94a3b8; display: flex; align-items: center; gap: 6px; }
    .dot { width: 7px; height: 7px; border-radius: 50%; background: #64748b; }
    .pill[data-s="listening"] .dot { background: #22c55e; }
    .pill[data-s="hearing"] .dot { background: #22c55e; animation: pulse .6s infinite alternate; }
    .pill[data-s="thinking"] .dot { background: #eab308; animation: pulse .5s infinite alternate; }
    .pill[data-s="speaking"] .dot { background: #38bdf8; animation: pulse .4s infinite alternate; }
    .pill[data-s="acting"] .dot { background: #a78bfa; animation: pulse .4s infinite alternate; }
    .pill[data-s="muted"] .dot { background: #ef4444; }
    @keyframes pulse { from { transform: scale(.8); opacity: .6 } to { transform: scale(1.3); opacity: 1 } }
    .iconbtn { background: none; border: 0; color: #94a3b8; cursor: pointer; font-size: 14px; padding: 2px 4px; }
    .body { overflow-y: auto; padding: 10px 12px; display: flex; flex-direction: column; gap: 6px; min-height: 120px; max-height: 320px; }
    .msg { padding: 7px 10px; border-radius: 10px; line-height: 1.35; max-width: 92%; white-space: pre-wrap; word-wrap: break-word; }
    .msg.user { align-self: flex-end; background: #2563eb; color: white; }
    .msg.agent { align-self: flex-start; background: #1e293b; }
    .msg.agent.cut { opacity: .7; }
    .msg.agent.cut::after { content: " (interrupted)"; color: #f59e0b; font-size: 11px; }
    .msg.action { align-self: flex-start; background: transparent; color: #a5b4fc; font-size: 12px; padding: 0 4px; }
    .msg.action.bad { color: #fca5a5; }
    .msg.system { align-self: center; color: #94a3b8; font-size: 11px; text-align: center; }
    .caption { padding: 4px 12px; min-height: 22px; color: #86efac; font-size: 12px; font-style: italic; }
    .metrics { padding: 0 12px 4px; color: #475569; font-size: 10.5px; min-height: 14px; }
    .controls { display: flex; gap: 6px; padding: 10px 12px; border-top: 1px solid #1e293b; }
    .controls input { flex: 1; background: #1e293b; border: 1px solid #334155; color: #e2e8f0; border-radius: 8px; padding: 7px 9px; font-size: 13px; outline: none; }
    .controls button { background: #1e293b; color: #e2e8f0; border: 1px solid #334155; border-radius: 8px; padding: 6px 10px; cursor: pointer; font-size: 13px; }
    .controls button.mic.on { background: #166534; border-color: #22c55e; }
    .controls button.stop { color: #fca5a5; }
    .cursor { position: fixed; left: 0; top: 0; width: 26px; height: 26px; transition: transform .55s cubic-bezier(.22,.9,.3,1), opacity .3s; opacity: 0; z-index: 2; }
    .cursor.click { animation: click .35s; }
    @keyframes click { 50% { scale: .8 } }
    .ring { position: fixed; border: 2.5px solid #8b5cf6; border-radius: 8px; box-shadow: 0 0 0 4px rgba(139,92,246,.22); transition: all .45s cubic-bezier(.22,.9,.3,1); opacity: 0; }
    .ring.ok { border-color: #22c55e; box-shadow: 0 0 0 4px rgba(34,197,94,.25); }
    .ring.bad { border-color: #ef4444; box-shadow: 0 0 0 4px rgba(239,68,68,.25); }
    .ring .tag { position: absolute; left: -2px; top: -24px; background: #8b5cf6; color: white; font-size: 11px; padding: 2px 7px; border-radius: 6px; white-space: nowrap; }
    .ring.ok .tag { background: #16a34a; } .ring.bad .tag { background: #dc2626; }
  </style>
  <div class="ring"><span class="tag"></span></div>
  <svg class="cursor" viewBox="0 0 24 24"><path d="M3 2 L3 19 L8 14.5 L11.5 22 L14.5 20.6 L11 13.3 L17.5 13 Z" fill="#8b5cf6" stroke="white" stroke-width="1.5" stroke-linejoin="round"/></svg>
  <div class="panel">
    <header><span class="title">EspoCRM voice guide</span><span class="pill" data-s="idle"><span class="dot"></span><span class="st">starting…</span></span><button class="iconbtn min-btn" title="Minimise">–</button></header>
    <div class="body"></div>
    <div class="caption"></div>
    <div class="metrics"></div>
    <div class="controls">
      <button class="mic" title="Microphone on/off">🎙</button>
      <input placeholder="Talk, or type here…" />
      <button class="stop" title="Stop the agent">■</button>
    </div>
  </div>`;
  const $ = (s) => root.querySelector(s);
  const panel = $('.panel'), body = $('.body'), caption = $('.caption'), pill = $('.pill'), st = $('.st'), metrics = $('.metrics');
  const input = $('.controls input'), micBtn = $('.mic'), stopBtn = $('.stop');
  const cursorEl = $('.cursor'), ring = $('.ring'), ringTag = $('.ring .tag');

  if (!OPT.panel) panel.classList.add('hidden');
  if (OPT.dock === 'right') panel.classList.add('dock-right');
  const attach = () => {
    const parent = document.body || document.documentElement;
    if (parent && !host.isConnected) parent.appendChild(host);
  };
  attach();
  document.addEventListener('DOMContentLoaded', attach);
  setInterval(attach, 1000);

  const STATUS_TEXT = { idle: 'ready', listening: 'listening', hearing: 'hearing you…', thinking: 'thinking…', speaking: 'speaking', acting: 'working…', muted: 'mic off', error: 'error' };
  let agentState = 'idle';
  function renderStatus() {
    let s = agentState;
    if (!micOn && (s === 'idle' || s === 'listening')) s = 'muted';
    if (vad.speaking && s !== 'muted') s = 'hearing';
    pill.dataset.s = s;
    st.textContent = STATUS_TEXT[s] || s;
  }

  const items = new Map();
  function addMsg(role, text, id, extra) {
    let el = id && items.get(id);
    if (!el) {
      el = document.createElement('div');
      body.appendChild(el);
      if (id) items.set(id, el);
    }
    el.className = `msg ${role}${extra ? ' ' + extra : ''}`;
    el.textContent = text;
    body.scrollTop = body.scrollHeight;
  }

  $('.min-btn').onclick = () => panel.classList.toggle('min');
  input.addEventListener('keydown', (e) => {
    e.stopPropagation(); // keep EspoCRM shortcuts (Esc, Ctrl+Enter) away from our textbox
    if (e.key === 'Enter' && input.value.trim()) {
      stopAudio(true);
      send({ type: 'text', text: input.value.trim() });
      input.value = '';
    }
  });
  stopBtn.onclick = () => {
    stopAudio(true);
    send({ type: 'stop' });
  };
  micBtn.onclick = () => setMic(!micOn);

  // ------------------------------------------------------------------ pointer
  let cursorPos = { x: window.innerWidth - 200, y: window.innerHeight - 520 };
  function point(rect, label, tone) {
    if (!rect) return clearPoint();
    const pad = 4;
    ring.style.left = rect.x - pad + 'px';
    ring.style.top = rect.y - pad + 'px';
    ring.style.width = rect.width + pad * 2 + 'px';
    ring.style.height = rect.height + pad * 2 + 'px';
    ring.style.opacity = '1';
    ring.className = 'ring' + (tone ? ' ' + tone : '');
    ringTag.textContent = label || '';
    ringTag.style.display = label ? '' : 'none';
    ringTag.style.top = rect.y < 30 ? rect.height + pad * 2 + 4 + 'px' : '-24px';
    cursorPos = { x: rect.x + Math.min(rect.width / 2, 60), y: rect.y + rect.height * 0.6 };
    cursorEl.style.opacity = '1';
    cursorEl.style.transform = `translate(${cursorPos.x}px, ${cursorPos.y}px)`;
  }
  function clearPoint() {
    ring.style.opacity = '0';
  }
  function clickFx(tone) {
    cursorEl.classList.remove('click');
    void cursorEl.getBoundingClientRect();
    cursorEl.classList.add('click');
    if (tone) ring.className = 'ring ' + tone;
  }

  // ------------------------------------------------------------------ audio out
  let audioCtx = null;
  const ctx = () => (audioCtx ||= new AudioContext());
  let current = null; // { id, stop }
  function finish(id, interrupted) {
    if (!current || current.id !== id) return;
    current = null;
    vad.agentAudibleUntil = performance.now() + 300; // tail of the speaker echo
    send({ type: 'playback_done', id, interrupted, micPeak: +level.peak.toFixed(4), bargeThr: +level.thr.toFixed(4) });
    level.peak = level.thr = 0;
  }
  function stopAudio(interrupted) {
    if (!current) return;
    const c = current;
    try {
      c.stop();
    } catch {}
    finish(c.id, interrupted);
  }
  async function playAudio(id, b64) {
    stopAudio(true);
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const ac = ctx();
    if (ac.state === 'suspended') await ac.resume().catch(() => {});
    let buf;
    try {
      buf = await ac.decodeAudioData(bytes.buffer);
    } catch (e) {
      send({ type: 'playback_done', id, interrupted: false, error: String(e) });
      return;
    }
    const src = ac.createBufferSource();
    src.buffer = buf;
    src.connect(ac.destination);
    current = { id, stop: () => src.stop() };
    vad.agentAudibleUntil = performance.now() + buf.duration * 1000 + 300;
    src.onended = () => finish(id, false);
    src.start();
  }
  function speakBrowser(id, text) {
    stopAudio(true);
    const u = new SpeechSynthesisUtterance(text);
    u.rate = 1.08;
    const voices = speechSynthesis.getVoices();
    const v = voices.find((x) => /en[-_]US/i.test(x.lang) && /Google|Samantha|Natural/i.test(x.name)) || voices.find((x) => /^en/i.test(x.lang));
    if (v) u.voice = v;
    current = { id, stop: () => speechSynthesis.cancel() };
    vad.agentAudibleUntil = performance.now() + 60000;
    u.onend = () => finish(id, false);
    u.onerror = () => finish(id, false);
    speechSynthesis.speak(u);
  }

  // ------------------------------------------------------------------ audio in (VAD)
  let micOn = false;
  let sttMode = 'server';
  const vad = {
    speaking: false,
    noise: 0.004,
    run: 0,
    silence: 0,
    voiced: 0,
    frames: [],
    preroll: [],
    startedAt: 0,
    agentAudibleUntil: 0,
  };
  // bargeRatio raises the bar while the agent is talking so its own voice leaking into the mic doesn't
  // count as the user. 2.2 was too high for laptop mics and quiet voices: interruptions never registered.
  // maxNoise caps the learned background level, so loud rooms can't push the threshold out of reach.
  const P = { minThr: 0.012, ratio: 3.2, bargeRatio: 1.6, maxNoise: 0.012, startMs: 170, bargeStartMs: 250, endSilenceMs: 750, maxMs: 20000, prerollMs: 350, minVoicedMs: 220 };
  // Loudest frame heard while the agent was talking, reported to the server so a missed barge-in shows up in the trace.
  const level = { peak: 0, thr: 0 };
  let stream = null, proc = null, srcNode = null, sampleRate = 48000;

  async function startMic() {
    if (sttMode === 'webspeech') return startWebSpeech();
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    const ac = ctx();
    if (ac.state === 'suspended') await ac.resume().catch(() => {});
    sampleRate = ac.sampleRate;
    srcNode = ac.createMediaStreamSource(stream);
    proc = ac.createScriptProcessor(2048, 1, 1);
    srcNode.connect(proc);
    proc.connect(ac.destination); // outputs silence; required for onaudioprocess to fire
    proc.onaudioprocess = (e) => onFrame(new Float32Array(e.inputBuffer.getChannelData(0)));
  }
  function stopMic() {
    try {
      proc && proc.disconnect();
      srcNode && srcNode.disconnect();
      stream && stream.getTracks().forEach((t) => t.stop());
    } catch {}
    proc = srcNode = stream = null;
    if (rec) {
      rec.onend = null;
      try { rec.stop(); } catch {}
      rec = null;
    }
    if (vad.speaking) { vad.speaking = false; vad.frames = []; }
  }
  async function setMic(on) {
    micOn = on;
    micBtn.classList.toggle('on', on);
    if (on) {
      try {
        await startMic();
      } catch (e) {
        micOn = false;
        micBtn.classList.remove('on');
        addMsg('system', 'Microphone unavailable: ' + e.message + '. You can type instead.');
      }
    } else stopMic();
    renderStatus();
    send({ type: 'mic', enabled: micOn });
  }

  function onFrame(x) {
    if (!micOn) return;
    let sum = 0;
    for (let i = 0; i < x.length; i++) sum += x[i] * x[i];
    const rms = Math.sqrt(sum / x.length);
    const frameMs = (x.length / sampleRate) * 1000;
    const agentAudible = performance.now() < vad.agentAudibleUntil;
    const thr = Math.max(P.minThr, vad.noise * P.ratio) * (agentAudible ? P.bargeRatio : 1);

    if (agentAudible && rms > level.peak) {
      level.peak = rms;
      level.thr = thr;
    }

    if (!vad.speaking) {
      vad.preroll.push(x);
      while (vad.preroll.length * frameMs > P.prerollMs) vad.preroll.shift();
      // Learn the background level only when nobody should be talking. While the agent speaks, what the
      // mic hears is its echo or the user starting to interrupt; learning that as "noise" used to raise
      // the threshold until an interruption could never get through.
      if (rms < thr && !agentAudible && vad.run === 0) vad.noise = Math.min(P.maxNoise, vad.noise * 0.97 + rms * 0.03);
      vad.run = rms > thr ? vad.run + frameMs : Math.max(0, vad.run - frameMs * 0.5);
      if (vad.run >= (agentAudible ? P.bargeStartMs : P.startMs)) {
        vad.speaking = true;
        vad.frames = vad.preroll.slice();
        vad.preroll = [];
        vad.silence = 0;
        vad.voiced = vad.run;
        vad.startedAt = performance.now();
        if (current) stopAudio(true); // barge-in: stop talking immediately, don't wait for Node
        send({ type: 'speech_start' });
        caption.textContent = '…';
        renderStatus();
      }
      return;
    }
    vad.frames.push(x);
    if (rms < thr * 0.75) vad.silence += frameMs;
    else {
      vad.silence = 0;
      vad.voiced += frameMs;
    }
    const dur = performance.now() - vad.startedAt;
    if (vad.silence >= P.endSilenceMs || dur >= P.maxMs) endUtterance();
  }

  function endUtterance() {
    const frames = vad.frames;
    vad.speaking = false;
    vad.frames = [];
    vad.run = 0;
    renderStatus();
    if (vad.voiced < P.minVoicedMs) {
      caption.textContent = '';
      send({ type: 'utterance_discarded', reason: 'too short' });
      return;
    }
    caption.textContent = 'transcribing…';
    const wav = encodeWav(frames, sampleRate, 16000);
    send({ type: 'utterance', audio: wav, durationMs: Math.round(frames.length * (2048 / sampleRate) * 1000) });
  }

  function encodeWav(frames, inRate, outRate) {
    const total = frames.reduce((n, f) => n + f.length, 0);
    const flat = new Float32Array(total);
    let o = 0;
    for (const f of frames) { flat.set(f, o); o += f.length; }
    const ratio = inRate / outRate;
    const n = Math.floor(total / ratio);
    const pcm = new Int16Array(n);
    for (let i = 0; i < n; i++) {
      const pos = i * ratio, i0 = Math.floor(pos), i1 = Math.min(i0 + 1, total - 1), t = pos - i0;
      const s = Math.max(-1, Math.min(1, flat[i0] * (1 - t) + flat[i1] * t));
      pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    const buf = new ArrayBuffer(44 + pcm.length * 2);
    const v = new DataView(buf);
    const w = (off, str) => { for (let i = 0; i < str.length; i++) v.setUint8(off + i, str.charCodeAt(i)); };
    w(0, 'RIFF'); v.setUint32(4, 36 + pcm.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, outRate, true);
    v.setUint32(28, outRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, pcm.length * 2, true);
    new Int16Array(buf, 44).set(pcm);
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }

  // Zero-key fallback: Chrome's built-in speech recognition.
  let rec = null;
  function startWebSpeech() {
    const R = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!R) throw new Error('Web Speech API not available in this browser');
    rec = new R();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = 'en-US';
    let announced = false;
    rec.onresult = (e) => {
      let interim = '', final = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        if (e.results[i].isFinal) final += e.results[i][0].transcript;
        else interim += e.results[i][0].transcript;
      }
      if (interim.trim().length > 1 && !announced) {
        announced = true;
        if (current) stopAudio(true);
        send({ type: 'speech_start' });
      }
      caption.textContent = interim;
      if (final.trim()) {
        announced = false;
        caption.textContent = '';
        send({ type: 'utterance_text', text: final.trim() });
      }
    };
    rec.onerror = (e) => e.error !== 'no-speech' && addMsg('system', 'Speech recognition: ' + e.error);
    rec.onend = () => micOn && setTimeout(() => { try { rec && rec.start(); } catch {} }, 200);
    rec.start();
  }

  // ------------------------------------------------------------------ messages from Node
  function receive(m) {
    switch (m.type) {
      case 'config':
        if (!OPT.mic) break;
        sttMode = m.sttMode || 'server';
        if (m.autoMic && !micOn) setMic(true);
        if (m.autoMic === false && micOn) setMic(false);
        break;
      case 'status':
        agentState = m.state;
        renderStatus();
        break;
      case 'transcript':
        addMsg(m.role, m.text, m.id, m.extra);
        if (m.role === 'user') caption.textContent = '';
        break;
      case 'caption':
        caption.textContent = m.text || '';
        break;
      case 'play':
        if (m.audio) playAudio(m.id, m.audio);
        else speakBrowser(m.id, m.text);
        break;
      case 'stop_audio':
        stopAudio(true);
        break;
      case 'point':
        point(m.rect, m.label, m.tone);
        break;
      case 'click_fx':
        clickFx(m.tone);
        break;
      case 'clear_point':
        clearPoint();
        break;
      case 'metrics':
        metrics.textContent = m.text || '';
        break;
      case 'passthrough':
        panel.classList.toggle('passthrough', !!m.on);
        break;
      case 'reset':
        body.innerHTML = '';
        items.clear();
        break;
    }
  }

  /** Must be called from a user gesture in the hosted viewer, so audio can play. */
  async function unlockAudio() {
    const ac = ctx();
    if (ac.state === 'suspended') await ac.resume().catch(() => {});
    return ac.state;
  }
  window.__agentOverlay = { receive, point, clearPoint, unlockAudio, addMsg };
  renderStatus();
  if (OPT.sendReady) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => send({ type: 'ready' }));
    else send({ type: 'ready' });
  }
})();
