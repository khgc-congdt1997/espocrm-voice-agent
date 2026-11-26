import type { Session } from './session.js';
import type { Trace } from '../trace.js';

/** Messages from the voice panel (in-page overlay locally, or the hosted viewer over WebSocket). */
export function handleClientMessage(session: Session, trace: Trace, msg: any) {
  switch (msg?.type) {
    case 'ready':
      session.onOverlayReady();
      break;
    case 'speech_start':
      session.onSpeechStart();
      break;
    case 'utterance':
      if (typeof msg.audio === 'string' && msg.audio.length < 8_000_000) void session.onUtterance(msg.audio, Number(msg.durationMs) || 0);
      break;
    case 'utterance_text':
      session.onUserText(String(msg.text).slice(0, 1000), 'webspeech');
      break;
    case 'utterance_discarded':
      session.onNoise(String(msg.reason ?? 'discarded'));
      break;
    case 'text':
      session.onUserText(String(msg.text).slice(0, 1000), 'typed');
      break;
    case 'playback_done':
      if (msg.error) trace.event('error', { where: 'playback', message: msg.error });
      // Loudest mic level while the agent talked vs. the bar for interrupting: explains a missed barge-in.
      if (typeof msg.micPeak === 'number') trace.event('vad.level', { id: msg.id, micPeak: msg.micPeak, bargeThr: msg.bargeThr, interrupted: !!msg.interrupted });
      session.onPlaybackDone(String(msg.id), !!msg.interrupted);
      break;
    case 'stop':
      session.onStopButton();
      break;
    case 'mic':
      trace.event('info', { message: `microphone ${msg.enabled ? 'on' : 'off'}` });
      break;
  }
}

/** Messages that belong to the EspoCRM page itself (drawn over the CRM), not to the voice panel. */
export const PAGE_MESSAGES = new Set(['point', 'click_fx', 'clear_point', 'passthrough']);
