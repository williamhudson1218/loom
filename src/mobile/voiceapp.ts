// Conversation mode on the phone: the Talk overlay for one chat. Served right after the
// app script in /m/app.js and opened from the chat screen with window.LoomTalk.open({ key, name }).
// Same rules as webapp.ts: CSP script-src 'self', no inline handlers, text through
// textContent, plain ES2017 inside a template string (no backtick, no dollar-brace).
//
// The loop: Listening (the mic, a WebAudio RMS voice detector: ~0.9 s of quiet after speech
// ends the utterance; tapping the orb sends at once) -> Transcribing (16 kHz mono WAV, encoded
// here, to /m/api/voice/transcribe) -> Sending (the words, a moment to cancel) -> the ordinary
// /m/api/reply -> Working (polls /m/api/voice/turn) -> Summarizing (/m/api/voice/summary) ->
// Speaking (tap to skip) -> Listening. The mic is released while the agent works and while the
// summary plays, so iOS routes the voice to the speaker at full volume rather than the earpiece.
// One <audio> element, unlocked inside the Talk tap, plays every summary.
// Mute stops the mic until unmuted (the agent's turns and summaries go on). Push to talk (the
// default; a per-phone choice) replaces the voice detector: hold the orb to record, let go to send.
// The conversation can be detached (window.LoomTalk.minimize): the overlay hides behind a floating
// pill and the session keeps running and speaking this chat's turn while the rest of the app is used,
// with the mic let go so it can't hear you talk to another chat. Tapping the pill (or the chat's Talk
// button, which re-attaches rather than restarting) brings it back; the × on the pill ends it.
// Two per-phone choices sit under the orb. Mic stays on keeps the mic open for the whole
// conversation: iOS asks for it once and the first word of a hold is never lost, but other audio
// stays paused and the phone's own speaker plays the voice quieter. Voice picks who speaks.
// Music from other apps stops while the voice plays or the mic is open: Safari's audio session
// types ('transient', then 'ambient') were both tried on an iPhone Home Screen app and neither kept
// music playing, so the session is left alone. Only a native app can mix.

export const VOICE_JS = String.raw`
(function () {
'use strict';

var VAD = { silenceMs: 900, minSpeechMs: 250, maxMs: 60000, calibrateMs: 300, preRollMs: 300, floorK: 3, minThresh: 0.012 };
var T = null; // the open session
var AUD = null; // the one audio element, unlocked by the Talk tap

function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
function btn(cls, text, fn, label) { var b = el('button', cls, text); b.type = 'button'; if (label) b.setAttribute('aria-label', label); b.addEventListener('click', fn); return b; }
function flat(s) { return String(s || '').replace(/\s+/g, ' ').trim().toLowerCase(); }

function req(path, opt) {
  opt = opt || {};
  var init = { method: opt.method || 'GET', credentials: 'same-origin', cache: 'no-store', headers: {} };
  if (opt.json !== undefined) { init.method = 'POST'; init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(opt.json); }
  if (opt.raw) { init.method = 'POST'; init.headers['content-type'] = opt.type || 'application/octet-stream'; init.body = opt.raw; }
  return fetch(path, init).then(function (r) {
    return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, status: r.status, json: j || {} }; });
  }, function () { return { ok: false, status: 0, json: {} }; });
}
function why(r, fallback) { var j = (r && r.json) || {}; return j.detail || j.error || (r && r.status === 0 ? 'Can’t reach Loom' : fallback); }

// ---- WAV ---------------------------------------------------------------------------
function resample(chunks, rate, out) {
  var n = 0, i; for (i = 0; i < chunks.length; i++) n += chunks[i].length;
  var all = new Float32Array(n), o = 0;
  for (i = 0; i < chunks.length; i++) { all.set(chunks[i], o); o += chunks[i].length; }
  if (rate === out) return all;
  var k = rate / out, len = Math.floor(n / k), res = new Float32Array(len);
  for (i = 0; i < len; i++) {
    // A box average over each output sample's span: a cheap low-pass before dropping samples.
    var a = Math.floor(i * k), b = Math.min(n, Math.floor((i + 1) * k)), s = 0;
    for (var j = a; j < b; j++) s += all[j];
    res[i] = b > a ? s / (b - a) : all[a] || 0;
  }
  return res;
}
function wavBlob(samples, rate) {
  var buf = new ArrayBuffer(44 + samples.length * 2), v = new DataView(buf);
  function str(o, s) { for (var i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); }
  str(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, samples.length * 2, true);
  for (var i = 0; i < samples.length; i++) { var x = Math.max(-1, Math.min(1, samples[i])); v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true); }
  return new Blob([buf], { type: 'audio/wav' });
}

// ---- choices and the mic -------------------------------------------------------------
function pref(k) { try { return localStorage.getItem('loom.talk.' + k) || ''; } catch (e) { return ''; } }
function savePref(k, v) { try { localStorage.setItem('loom.talk.' + k, v); } catch (e) {} }
function voicePref() { return pref('voice'); }
function micLive(s) { return !!s && s.getTracks().some(function (k) { return k.readyState === 'live'; }); }
function getMic(have) {
  if (micLive(have)) return Promise.resolve(have);
  return navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
}
// Calls away when the app is backgrounded or the page goes, back when it is on screen again.
// Returns the function that stops watching.
function onLeave(away, back) {
  var vis = function () { if (document.hidden) away(); else if (back) back(); };
  document.addEventListener('visibilitychange', vis);
  window.addEventListener('pagehide', away);
  if (back) window.addEventListener('pageshow', back);
  return function () {
    document.removeEventListener('visibilitychange', vis);
    window.removeEventListener('pagehide', away);
    if (back) window.removeEventListener('pageshow', back);
  };
}

// ---- audio out -----------------------------------------------------------------------
function unlockAudio() {
  if (!AUD) { AUD = new Audio(); AUD.setAttribute('playsinline', ''); AUD.preload = 'auto'; }
  AUD.muted = false;
  try {
    var u = URL.createObjectURL(wavBlob(new Float32Array(800), 16000));
    AUD.src = u;
    var p = AUD.play();
    if (p && p.then) p.then(function () { URL.revokeObjectURL(u); }, function () { URL.revokeObjectURL(u); });
  } catch (e) { /* playback may still work later */ }
}

// A soft two-note chime when the agent's turn ends, so the ear knows the summary is coming.
function earcon(ctx) {
  if (!ctx) return;
  try {
    if (ctx.resume) ctx.resume();
    var t0 = ctx.currentTime + 0.02;
    [[660, 0], [880, 0.14]].forEach(function (n) {
      var o = ctx.createOscillator(), g = ctx.createGain();
      o.type = 'sine'; o.frequency.value = n[0];
      g.gain.setValueAtTime(0.0001, t0 + n[1]);
      g.gain.exponentialRampToValueAtTime(0.12, t0 + n[1] + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + n[1] + 0.22);
      o.connect(g); g.connect(ctx.destination);
      o.start(t0 + n[1]); o.stop(t0 + n[1] + 0.25);
    });
  } catch (e) { /* no chime, no harm */ }
}

// A short tick when the hold-to-talk button is pressed (up: a rising chirp) and released (a falling
// one), like keying a walkie-talkie, so the ear knows the mic opened and closed. iOS Safari has no
// vibration API, so this is a sound, not a haptic.
function click(ctx, up) {
  if (!ctx) return;
  try {
    if (ctx.resume) ctx.resume();
    var t0 = ctx.currentTime + 0.005;
    var o = ctx.createOscillator(), g = ctx.createGain();
    o.type = 'triangle';
    o.frequency.setValueAtTime(up ? 430 : 660, t0);
    o.frequency.exponentialRampToValueAtTime(up ? 680 : 400, t0 + 0.05);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(0.09, t0 + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.06);
    o.connect(g); g.connect(ctx.destination);
    o.start(t0); o.stop(t0 + 0.07);
  } catch (e) { /* no click, no harm */ }
}

// ---- the overlay -----------------------------------------------------------------------
var LABEL = { idle: 'Tap to talk', listening: 'Listening…', heard: 'Listening…', transcribing: 'Transcribing…', sending: 'Sending…', working: 'Agent working…',
  summarizing: 'Summarizing…', speaking: 'Speaking', setup: 'Voice isn’t set up', error: 'Something went wrong', muted: 'Muted', ptt: 'Hold to talk', holding: 'Listening…' };
var HINT = { idle: 'Tap the circle and speak', listening: 'Speak. Pause to send, or tap to send now.', heard: 'Pause to send, or tap to send now.', transcribing: '', sending: 'Tap to cancel',
  working: 'You’ll hear a summary when its turn ends', summarizing: '', speaking: 'Tap to skip', setup: 'Set up voice on your Mac: Settings › Devices › Conversation mode', error: '',
  muted: 'The mic is off. Tap the circle or Unmute to talk.', ptt: 'Hold the circle while you speak. Let go to send.', holding: 'Let go to send' };
// Push to talk is a lasting choice (this phone); mute lasts for one conversation.
function pttPref() { try { return localStorage.getItem('loom.talk.ptt') !== '0'; } catch (e) { return true; } }
function savePtt(on) { try { localStorage.setItem('loom.talk.ptt', on ? '1' : '0'); } catch (e) {} }

function open(opts) {
  if (T) close();
  stopReading();
  unlockAudio();
  var t = T = { key: opts.key, name: opts.name || 'session', state: '', alive: true, log: [], poll: 0, timers: [], mic: null, ctx: null, node: null, lock: null, sent: '', seenWorking: false, idleStreak: 0, sentAt: 0, said: 0, q: [], playing: false, drain: null, onClose: opts.onClose, muted: false, ptt: pttPref(), hold: pref('hold') === '1', voices: [], held: false, min: false };
  try { var AC = window.AudioContext || window.webkitAudioContext; t.ctx = new AC(); if (t.ctx.resume) t.ctx.resume(); } catch (e) { t.ctx = null; }
  t.ov = el('div', 'talk'); t.ov.setAttribute('role', 'dialog'); t.ov.setAttribute('aria-label', 'Conversation with ' + t.name);
  var top = el('div', 'talktop');
  // Minimize detaches: the overlay collapses to a floating pill and the conversation keeps running and
  // speaking this chat while the rest of the app is used. It's the way out that isn't End.
  top.appendChild(btn('talkmini', '▾ Minimize', function () { minimize(); }, 'Minimize — keep talking while you use the rest of the app'));
  top.appendChild(el('div', 'talkname', t.name));
  t.catchBtn = btn('talkchip', 'Catch me up', function () { if (t.state === 'listening' || t.state === 'idle' || t.state === 'error' || t.state === 'muted' || t.state === 'ptt') { stopMic(t); summarize(t); } });
  top.appendChild(t.catchBtn);
  top.appendChild(btn('talkend', 'End', close, 'End conversation'));
  t.orb = btn('talkorb', '', function () { orbTap(t); }, 'Talk');
  t.ring = el('span', 'talkring'); t.orb.appendChild(t.ring);
  t.orb.addEventListener('pointerdown', function (e) { if (!t.ptt) return; e.preventDefault(); try { t.orb.setPointerCapture(e.pointerId); } catch (x) {} pttStart(t); });
  ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(function (ev) { t.orb.addEventListener(ev, function () { if (t.ptt) pttEnd(t); }); });
  t.orb.addEventListener('contextmenu', function (e) { e.preventDefault(); });
  t.muteBtn = btn('talkchip talkmute', 'Mute', function () { setMuted(t, !t.muted); }, 'Mute the microphone');
  t.freeBtn = btn('talkseg', 'Hands-free', function () { setPtt(t, false); });
  t.pttBtn = btn('talkseg', 'Push to talk', function () { setPtt(t, true); });
  var seg = el('div', 'talksegs'); seg.appendChild(t.freeBtn); seg.appendChild(t.pttBtn);
  t.holdBtn = btn('talkchip', '', function () { setHold(t, !t.hold); }, 'Keep the microphone open');
  t.voiceBtn = btn('talkchip', '', function () { openVoiceSheet(t); }, 'Change the voice');
  var ctl = el('div', 'talkctl'); ctl.appendChild(t.muteBtn); ctl.appendChild(seg);
  var optRow = el('div', 'talkctl talkopts'); optRow.appendChild(t.voiceBtn); optRow.appendChild(t.holdBtn);
  t.label = el('div', 'talklabel'); t.status = el('div', 'talkstatus'); t.hint = el('div', 'talkhint'); t.live = el('div', 'talklive');
  t.stopBtn = btn('talkchip', 'Stop agent', function () { req('/m/api/interrupt', { json: { key: t.key } }); }, 'Interrupt the agent (sends Esc)');
  t.logEl = el('div', 'talklog');
  var mid = el('div', 'talkmid'); mid.appendChild(t.orb); mid.appendChild(t.label); mid.appendChild(t.status); mid.appendChild(t.hint); mid.appendChild(t.live); mid.appendChild(t.stopBtn);
  t.ov.appendChild(top); t.ov.appendChild(mid); t.ov.appendChild(ctl); t.ov.appendChild(optRow); t.ov.appendChild(t.logEl);
  paintCtl(t);
  document.body.appendChild(t.ov);
  // The detached pill: shown by minimize() when the conversation is moved out of the way so the rest
  // of the app can be used. It lives inside #app (so the keyboard-up rule can hide it) and keeps the
  // session visible — tap it to come back, the × to end. Never shown while the overlay is up.
  var host = document.getElementById('app') || document.body;
  t.pill = el('div', 'talkmin'); t.pill.setAttribute('role', 'button'); t.pill.setAttribute('tabindex', '0');
  t.pill.setAttribute('aria-label', 'Return to conversation with ' + t.name);
  t.pill.appendChild(el('span', 'talkmindot'));
  t.pill.appendChild(el('span', 'talkminname', t.name));
  t.pill.appendChild(btn('talkminend', '×', function (e) { e.stopPropagation(); close(); }, 'End conversation'));
  t.pill.addEventListener('click', function () { expand(); });
  host.appendChild(t.pill);
  wake(t);
  // Leaving the app always lets the mic go, Mic stays on or not: on iOS a mic Loom keeps open
  // stops dictation in every other app. Coming back picks up where it was parked.
  t.offLeave = onLeave(function () {
    t.away = true;
    if (micState(t)) { t.held = false; t.rec = null; listen(t); } else stopMic(t, true);
  }, function () {
    t.away = false; wake(t);
    if (t.parked && t.state === 'idle') listen(t);
  });
  set(t, 'transcribing'); t.label.textContent = 'Starting…';
  req('/m/api/voice/status').then(function (r) {
    if (!t.alive) return;
    if (!r.ok || !r.json.ready) { set(t, 'setup', r.json.hint); return; }
    t.voices = r.json.voices || []; paintCtl(t);
    return req('/m/api/voice/turn?key=' + encodeURIComponent(t.key)).then(function (x) {
      if (!t.alive) return;
      // Opening a chat must not replay the whole turn from the start: skip what was already said and
      // speak only what comes after. If the turn just ended (within 30s) catch up on the most recent
      // message; if it is older, stay quiet and only talk forward from here.
      var since = x.ok && x.json.since_user > 0 ? x.json.since_user : 0;
      t.said = since;
      if (x.ok && x.json.working) { t.seenWorking = true; t.sent = ''; working(t); if (x.json.live_status) t.status.textContent = x.json.live_status.text || ''; }
      else if (since > 0 && typeof x.json.idle_ms === 'number' && x.json.idle_ms <= 30000) summarize(t, since - 1);
      else listen(t);
    });
  });
}

function set(t, state, hint) {
  t.state = state;
  t.ov.setAttribute('data-state', state);
  t.label.textContent = LABEL[state] || '';
  if (state !== 'working') t.status.textContent = '';
  t.hint.textContent = hint != null ? hint : (HINT[state] || '');
  t.stopBtn.style.display = state === 'working' ? '' : 'none';
  t.catchBtn.style.display = state === 'listening' || state === 'idle' || state === 'muted' || state === 'ptt' ? '' : 'none';
  if (state !== 'heard' && state !== 'listening' && state !== 'holding') t.ring.style.transform = '';
  if (t.min && t.pill) t.pill.setAttribute('data-state', state);
}
function later(t, fn, ms) { var id = setTimeout(function () { if (t.alive) fn(); }, ms); t.timers.push(id); return id; }
function say(t, who, text) {
  t.log.push({ who: who, text: text });
  var row = el('div', 'talkmsg ' + who);
  row.appendChild(el('b', '', who === 'you' ? 'You' : t.name));
  row.appendChild(el('span', '', text));
  t.logEl.appendChild(row);
  t.logEl.scrollTop = t.logEl.scrollHeight;
}

function wake(t) {
  try { if (navigator.wakeLock && navigator.wakeLock.request) navigator.wakeLock.request('screen').then(function (l) { if (T === t) t.lock = l; else l.release(); }, function () {}); } catch (e) { /* unsupported */ }
}

function close() {
  var t = T; if (!t) return;
  T = null; t.alive = false;
  closeVoiceSheet(t);
  t.timers.forEach(clearTimeout); clearInterval(t.poll);
  stopMic(t, true);
  if (AUD) { try { AUD.pause(); } catch (e) {} }
  if (t.lock) { try { t.lock.release(); } catch (e) {} }
  if (t.ctx && t.ctx.close) { try { t.ctx.close(); } catch (e) {} }
  t.offLeave();
  t.ov.remove();
  if (t.pill) t.pill.remove();
  if (t.onClose) t.onClose(t.log);
}

// Detach the conversation: keep it running and speaking, hide the overlay, show the pill. The mic is
// let go — only the agent's side keeps going — so a conversation left open on one chat won't hear you
// talk while you read another. A turn already in flight (working/speaking) plays on; the poll loop
// keeps running because it only checks document.hidden, not the overlay.
function minimize() {
  var t = T; if (!t || t.min) return;
  t.min = true;
  closeVoiceSheet(t);
  t.ov.classList.add('talkhidden');
  t.pill.classList.add('on');
  t.pill.setAttribute('data-state', t.state);
  if (micState(t)) { t.held = false; t.rec = null; stopMic(t, true); set(t, 'idle'); }
}
// Come back to the full overlay. Picked up from a tap, so iOS will let the mic open again: resume
// listening if the conversation was parked, otherwise let whatever is playing finish.
function expand() {
  var t = T; if (!t) return;
  t.min = false;
  t.ov.classList.remove('talkhidden');
  t.pill.classList.remove('on');
  wake(t);
  if (t.state === 'idle' || t.state === 'error') listen(t);
}
function current() { return T ? { key: T.key, name: T.name, min: !!T.min } : null; }

function orbTap(t) {
  if (t.state === 'muted') return setMuted(t, false);
  // Push to talk: pointerdown/up drive the mic; a tap only cancels a pending send.
  if (t.ptt) { if (t.state === 'sending') { t.timers.forEach(clearTimeout); t.timers = []; say(t, 'you', '(cancelled) ' + t.pendingText); t.pendingText = ''; listen(t); } return; }
  if (t.state === 'heard') return finish(t);
  if (t.state === 'listening') return; // nothing said yet
  if (t.state === 'idle' || t.state === 'error') { if (t.ctx && t.ctx.resume) t.ctx.resume(); return listen(t); }
  if (t.state === 'sending') { t.timers.forEach(clearTimeout); t.timers = []; say(t, 'you', '(cancelled) ' + t.pendingText); t.pendingText = ''; return listen(t); }
  if (t.state === 'speaking') { AUD.onended = null; try { AUD.pause(); } catch (e) {} return listen(t); }
}

// ---- listening -------------------------------------------------------------------------
// Stops recording. The mic itself is let go too, unless Mic stays on is chosen (then it stays open for
// the conversation) and off is not asked for.
function stopMic(t, off) {
  if (t.node) { try { t.node.disconnect(); } catch (e) {} t.node.onaudioprocess = null; t.node = null; }
  if (t.src) { try { t.src.disconnect(); } catch (e) {} t.src = null; }
  if (!t.mic || (!off && t.hold && t.alive)) return;
  t.mic.getTracks().forEach(function (k) { k.stop(); }); t.mic = null;
}
// A mic that arrived after the moment passed.
function dropMic(t, stream) {
  if (!t.alive || (t.mic && t.mic !== stream)) { if (t.mic !== stream) stream.getTracks().forEach(function (k) { k.stop(); }); return; }
  t.mic = stream;
  stopMic(t, t.away || t.min);
}
// Two requests can be out at once (press, release, press): the first mic in is the one used, and
// a second one is dropped rather than replacing it, which would leave the first open for good.
function takeMic(t, stream) {
  if (t.mic !== stream && micLive(t.mic)) { dropMic(t, stream); return false; }
  t.mic = stream;
  return true;
}

// ---- mute and push to talk ---------------------------------------------------------------
function paintCtl(t) {
  t.muteBtn.textContent = t.muted ? 'Unmute' : 'Mute';
  t.muteBtn.setAttribute('aria-pressed', t.muted ? 'true' : 'false');
  t.muteBtn.style.display = t.ptt ? 'none' : '';
  t.holdBtn.textContent = t.hold ? 'Mic stays on: on' : 'Mic stays on: off';
  t.holdBtn.setAttribute('aria-pressed', t.hold ? 'true' : 'false');
  var v = voiceNow(t);
  t.voiceBtn.textContent = v ? 'Voice: ' + v.name : '';
  t.voiceBtn.style.display = t.voices.length > 1 ? '' : 'none';
  t.freeBtn.setAttribute('aria-pressed', t.ptt ? 'false' : 'true');
  t.pttBtn.setAttribute('aria-pressed', t.ptt ? 'true' : 'false');
  t.ov.setAttribute('data-ptt', t.ptt ? '1' : '0');
}
// The mic is only ever open in these states; anywhere else a change waits for the next turn.
function micState(t) { return t.state === 'listening' || t.state === 'heard' || t.state === 'muted' || t.state === 'ptt' || t.state === 'idle' || t.state === 'holding'; }
function setMuted(t, on) {
  t.muted = !!on; paintCtl(t);
  if (micState(t)) { t.rec = null; stopMic(t); listen(t); }
}
function setHold(t, on) {
  t.hold = !!on; savePref('hold', t.hold ? '1' : '0');
  paintCtl(t);
  t.hint.textContent = t.hold ? 'The mic stays open for this conversation, so iOS asks once. Other audio stays paused.' : 'The mic is let go after each use.';
  if (micState(t)) { t.held = false; t.rec = null; stopMic(t, true); listen(t); }
}
function voiceNow(t) {
  var id = voicePref();
  for (var i = 0; i < t.voices.length; i++) if (t.voices[i].id === id) return t.voices[i];
  return t.voices[0] || null;
}
// A few sample lines for previews. They rotate, so trying several voices in a row mixes up what
// they say, the way voice pickers usually do.
var SAMPLES = [
  'Hi there, this is how I sound.',
  'I can read your updates aloud while you step away from the keyboard.',
  'The quick brown fox jumps over the lazy dog.',
  'Tap a voice to hear it, then tap Done to keep it.'
];
var sampleIx = 0;
// Choose a voice and hear a sample, when nothing else is being said. savePref lands first so the
// pick sticks even if the sample can't play (mid-turn), and the next sample line is used each time.
function previewVoice(t, v) {
  savePref('voice', v.id);
  t.hint.textContent = v.name + ', ' + v.kind;
  if (t.playing || !(t.state === 'ptt' || t.state === 'idle' || t.state === 'muted' || t.state === 'error')) return;
  var line = SAMPLES[sampleIx % SAMPLES.length]; sampleIx++;
  sayPart(line, 0).then(function (j) {
    if (!j || !t.alive || voicePref() !== v.id || t.playing || !AUD) return;
    AUD.onended = null; AUD.onerror = null; AUD.muted = false;
    AUD.src = '/m/api/voice/audio?id=' + encodeURIComponent(j.audio);
    var p = AUD.play(); if (p && p.catch) p.catch(function () {});
  });
}
// "woman, American" -> "American · women"
function groupLabel(kind) {
  var parts = String(kind || '').split(',');
  var g = flat(parts[0]), a = (parts[1] || '').trim();
  var plural = g === 'woman' ? 'women' : g === 'man' ? 'men' : g;
  return (a ? a + ' · ' : '') + plural;
}
// The voice picker: a bottom sheet listing the voices grouped by accent and gender. Tapping a row
// sets it and plays a sample; the chosen one keeps a check. Tap Done or the backdrop to close.
function openVoiceSheet(t) {
  if (!t.voices.length || t.sheet) return;
  var ov = el('div', 'overlay talksheet');
  var sheet = el('div', 'sheet');
  sheet.appendChild(el('div', 'ttl', 'Voice'));
  var list = el('div', 'vlist'), rows = [], lastKind = '';
  function mark() {
    var id = voicePref() || (t.voices[0] && t.voices[0].id);
    for (var i = 0; i < rows.length; i++) rows[i].el.setAttribute('aria-pressed', rows[i].id === id ? 'true' : 'false');
  }
  t.voices.forEach(function (v) {
    if (v.kind !== lastKind) { list.appendChild(el('div', 'vgrp', groupLabel(v.kind))); lastKind = v.kind; }
    var row = btn('vrow', '', function () { previewVoice(t, v); mark(); paintCtl(t); });
    row.appendChild(el('span', 'vname', v.name));
    row.appendChild(el('span', 'vtick', '✓'));
    rows.push({ el: row, id: v.id });
    list.appendChild(row);
  });
  sheet.appendChild(list);
  sheet.appendChild(btn('talkchip vdone', 'Done', function () { closeVoiceSheet(t); }));
  ov.appendChild(sheet);
  ov.addEventListener('click', function (e) { if (e.target === ov) closeVoiceSheet(t); });
  t.sheet = ov; document.body.appendChild(ov); mark();
}
function closeVoiceSheet(t) {
  if (t.sheet) { try { t.sheet.remove(); } catch (e) {} t.sheet = null; }
}
function setPtt(t, on) {
  t.ptt = !!on; t.muted = false; savePtt(t.ptt); paintCtl(t);
  if (micState(t)) { t.held = false; t.rec = null; stopMic(t); listen(t); }
}
function pttStart(t) {
  if (!(t.state === 'ptt' || t.state === 'idle' || t.state === 'error' || t.state === 'speaking')) return;
  if (t.state === 'speaking') { AUD.onended = null; try { AUD.pause(); } catch (e) {} t.live.textContent = ''; }
  t.held = true;
  set(t, 'holding');
  if (!t.ctx || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { t.held = false; set(t, 'error', 'This browser can’t record audio.'); return; }
  if (t.ctx.resume) t.ctx.resume();
  click(t.ctx, true);
  getMic(t.mic).then(function (stream) {
    if (!t.alive || !t.held || t.state !== 'holding') return dropMic(t, stream);
    if (takeMic(t, stream)) capture(t, stream, true);
  }, function () {
    if (!t.alive) return;
    t.held = false;
    set(t, 'ptt', 'Allow the microphone for Loom in Settings, then hold the circle again.');
  });
}
function pttEnd(t) {
  if (!t.held) return;
  t.held = false;
  click(t.ctx, false);
  if (t.state !== 'holding') return;
  var rec = t.rec;
  if (rec && rec.ms() >= 400) return finish(t);
  t.rec = null; stopMic(t);
  set(t, 'ptt', 'Hold the circle the whole time you speak.');
}

function listen(t) {
  // Detached: never reach for the mic in the background — park quietly until the overlay is back.
  if (t.min) { stopMic(t, true); set(t, 'idle'); return; }
  t.parked = !!t.away;
  if (t.away) { stopMic(t, true); set(t, 'idle'); return; }
  if (t.muted && !t.ptt) { stopMic(t, true); set(t, 'muted'); return; }
  if (t.ptt) { stopMic(t); set(t, 'ptt'); return; }
  set(t, 'listening');
  if (!t.ctx || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { set(t, 'error', 'This browser can’t record audio.'); return; }
  if (t.ctx.resume) t.ctx.resume();
  getMic(t.mic).then(function (stream) {
    if (!t.alive || (t.state !== 'listening')) return dropMic(t, stream);
    if (takeMic(t, stream)) capture(t, stream);
  }, function () {
    if (!t.alive) return;
    // iOS asks again after the mic was released and no tap started this: one tap brings it back.
    set(t, 'idle', 'Tap the circle to talk. If it keeps failing, allow the microphone for Loom in Settings.');
  });
}

function capture(t, stream, ptt) {
  var ctx = t.ctx, rate = ctx.sampleRate, size = 4096, msPer = size / rate * 1000;
  var src = ctx.createMediaStreamSource(stream), node = ctx.createScriptProcessor(size, 1, 1), mute = ctx.createGain();
  mute.gain.value = 0; src.connect(node); node.connect(mute); mute.connect(ctx.destination);
  t.src = src; t.node = node;
  var pre = [], chunks = [], floor = 0, nCal = 0, speech = 0, quiet = 0, started = false, total = 0;
  var preMax = Math.ceil(VAD.preRollMs / msPer);
  if (ptt) started = true;
  t.rec = { rate: rate, chunks: chunks, started: function () { return started; }, ms: function () { return chunks.length * msPer; } };
  node.onaudioprocess = function (e) {
    if (t.node !== node) return;
    var d = new Float32Array(e.inputBuffer.getChannelData(0)), s = 0;
    for (var i = 0; i < d.length; i++) s += d[i] * d[i];
    var rms = Math.sqrt(s / d.length);
    total += msPer;
    // Push to talk: everything between press and release is the utterance, no voice detection.
    if (ptt) {
      chunks.push(d);
      t.ring.style.transform = 'scale(' + (1 + Math.min(0.5, rms * 6)).toFixed(3) + ')';
      if (chunks.length * msPer >= VAD.maxMs) { t.held = false; finish(t); }
      return;
    }
    if (total <= VAD.calibrateMs) { floor = (floor * nCal + rms) / (++nCal); pre.push(d); return; }
    var th = Math.max(VAD.minThresh, floor * VAD.floorK);
    t.ring.style.transform = 'scale(' + (1 + Math.min(0.5, rms * 6)).toFixed(3) + ')';
    if (!started) {
      pre.push(d); if (pre.length > preMax) pre.shift();
      if (rms > th) { speech += msPer; if (speech >= VAD.minSpeechMs) { started = true; for (var p = 0; p < pre.length; p++) chunks.push(pre[p]); pre = []; set(t, 'heard'); } }
      else { speech = 0; floor = floor * 0.95 + rms * 0.05; }
      return;
    }
    chunks.push(d);
    quiet = rms > th ? 0 : quiet + msPer;
    if (quiet >= VAD.silenceMs || chunks.length * msPer >= VAD.maxMs) finish(t);
  };
}

function finish(t) {
  var rec = t.rec; if (!rec || !rec.started()) return;
  t.rec = null; stopMic(t);
  set(t, 'transcribing');
  var wav = wavBlob(resample(rec.chunks, rec.rate, 16000), 16000);
  req('/m/api/voice/transcribe', { raw: wav, type: 'audio/wav' }).then(function (r) {
    if (!t.alive) return;
    var text = r.ok ? String(r.json.text || '').trim() : '';
    if (!r.ok) { t.live.textContent = why(r, 'Could not transcribe'); return later(t, function () { t.live.textContent = ''; listen(t); }, 1500); }
    if (!text) { t.live.textContent = 'Didn’t catch that.'; return later(t, function () { t.live.textContent = ''; listen(t); }, 900); }
    sending(t, text);
  });
}

// ---- sending and the agent's turn -------------------------------------------------------
function sending(t, text) {
  t.pendingText = text;
  set(t, 'sending');
  t.live.textContent = '“' + text + '”';
  later(t, function () {
    if (t.state !== 'sending') return;
    req('/m/api/reply', { json: { key: t.key, text: text, voice: true } }).then(function (r) {
      if (!t.alive) return;
      t.live.textContent = '';
      if (!r.ok) { set(t, 'error', r.status === 409 ? 'That session isn’t live anymore' : r.status === 403 ? 'That pane isn’t running Claude' : why(r, 'Could not send')); return; }
      say(t, 'you', text);
      t.sent = flat(text).slice(0, 40); t.said = 0; t.q = []; t.seenWorking = false; t.sentAt = Date.now();
      working(t);
    });
  }, t.ptt ? 250 : 600);
}

function working(t) {
  set(t, 'working');
  t.idleStreak = 0;
  clearInterval(t.poll);
  t.poll = setInterval(function () {
    if (!t.alive || t.state !== 'working' || document.hidden) return;
    req('/m/api/voice/turn?key=' + encodeURIComponent(t.key)).then(function (r) {
      if (!t.alive || t.state !== 'working') return;
      if (r.status === 404) { clearInterval(t.poll); set(t, 'error', 'That session has ended'); return; }
      if (!r.ok) return;
      var j = r.json;
      var mine = !t.sent || flat(j.last_user).indexOf(t.sent) === 0;
      t.status.textContent = j.live_status && j.live_status.text ? j.live_status.text : '';
      // What the agent says between its tool calls is spoken as it lands, not saved for the end.
      if (mine && j.say && j.say.length) {
        for (var k = 0; k < j.say.length; k++) if (j.say[k].i >= t.said) { t.said = j.say[k].i + 1; t.q.push(j.say[k].text); }
        pump(t);
      }
      if (j.working) { t.seenWorking = true; t.idleStreak = 0; return; }
      // Idle: the turn is over once our words are in the transcript (or the agent was seen working)
      // and it has said or done something since, or it is stopped at a prompt. Two idle reads in a row.
      var began = t.seenWorking || mine || Date.now() - t.sentAt > 20000;
      if (began && mine && (j.since_user > 0 || j.at_prompt)) t.idleStreak++;
      else t.idleStreak = 0;
      if (t.idleStreak >= 2) { clearInterval(t.poll); afterNotes(t, function () { earcon(t.ctx); summarize(t, t.said); }); }
    });
  }, 400);
}

// Progress notes: one at a time through the one audio element, each a few sentences' parts at most.
function pump(t) {
  if (t.playing || !t.q.length || !t.alive || !AUD) return;
  t.playing = true;
  var text = t.q.shift();
  say(t, 'agent', text);
  notePart(t, text, 0);
}
function noteDone(t) {
  t.playing = false;
  if (!t.alive) return;
  if (t.q.length) return pump(t);
  if (t.drain) { var f = t.drain; t.drain = null; f(); }
}
function notePart(t, text, i) { playParts(t, text, i, null, function () { noteDone(t); }); }
function sayPart(text, i) {
  return req('/m/api/voice/say', { json: { text: text, part: i, voice: voicePref() } }).then(function (x) { return x.ok && x.json.audio ? { audio: x.json.audio, parts: x.json.parts || 1 } : null; });
}
// Plays text from part i on: each part is a sentence or a few, and the next one is made while this
// one plays. got is part i when the caller already has it. done(ok, played) runs once, at the end
// or at the first failure; played is false when the phone refused to start the audio.
function playParts(t, text, i, got, done) {
  var go = function (j) {
    if (!t.alive) return;
    if (!j) return done(false, true);
    var next = i + 1 < j.parts ? sayPart(text, i + 1) : null;
    AUD.onended = function () {
      if (!next) return done(true, true);
      next.then(function (n) { if (t.alive && AUD.onended) playParts(t, text, i + 1, n, done); });
    };
    AUD.onerror = function () { done(false, true); };
    AUD.muted = false;
    AUD.src = '/m/api/voice/audio?id=' + encodeURIComponent(j.audio);
    var p = AUD.play();
    if (p && p.catch) p.catch(function () { done(false, false); });
  };
  if (got) go(got); else sayPart(text, i).then(go);
}
// Runs fn once the notes already queued have been heard.
function afterNotes(t, fn) {
  if (!t.playing && !t.q.length) return fn();
  t.drain = fn;
}

function summarize(t, spoken) {
  set(t, 'summarizing');
  req('/m/api/voice/summary', { json: { key: t.key, spoken: spoken || 0, voice: voicePref() } }).then(function (r) {
    if (!t.alive) return;
    if (!r.ok) { t.live.textContent = why(r, 'Could not summarize'); return later(t, function () { t.live.textContent = ''; listen(t); }, 1500); }
    var text = String(r.json.text || '');
    if (!text && !r.json.audio) return listen(t);
    if (text) say(t, 'agent', text);
    speak(t, r.json.audio, text, r.json.parts || 1);
  });
}

function speak(t, id, text, parts) {
  set(t, 'speaking');
  t.live.textContent = text || '';
  var done = function () { if (t.alive && t.state === 'speaking') { t.live.textContent = ''; listen(t); } };
  if (!id || !AUD) return later(t, done, 2500);
  playParts(t, text, 0, { audio: id, parts: parts || 1 }, function (ok, played) {
    if (ok) return done();
    if (played) return later(t, done, 2000);
    set(t, 'speaking', 'Couldn’t play the voice. Tap to continue.');
  });
}

// ---- dictation: the composer's mic -----------------------------------------------------
// Records until stop(), then transcribes: words into the reply box, no keyboard. opts.onLevel(rms)
// while recording; the promise resolves with the text ('' when nothing was heard), rejects with a reason.
function dictate(opts) {
  opts = opts || {};
  var AC = window.AudioContext || window.webkitAudioContext;
  if (!AC || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return { done: Promise.reject(new Error('This browser can’t record audio')), stop: function () {}, cancel: function () {} };
  var ctx = new AC(); if (ctx.resume) ctx.resume();
  var chunks = [], stream = null, src = null, node = null, ended = false, cancelled = false, resolve, reject;
  var done = new Promise(function (a, b) { resolve = a; reject = b; });
  // The clock backs up the sample count below: iOS can pause the audio callbacks and leave the mic open.
  var cap = setTimeout(function () { api.stop(); }, VAD.maxMs * 2 + 5000);
  var offLeave = onLeave(function () { api.stop(); });
  function release() {
    clearTimeout(cap); offLeave();
    if (node) { try { node.disconnect(); } catch (e) {} node.onaudioprocess = null; node = null; }
    if (src) { try { src.disconnect(); } catch (e) {} src = null; }
    if (stream) { stream.getTracks().forEach(function (k) { k.stop(); }); stream = null; }
    try { ctx.close(); } catch (e) {}
  }
  getMic(null).then(function (st) {
    if (ended) { st.getTracks().forEach(function (k) { k.stop(); }); return; }
    stream = st;
    var rate = ctx.sampleRate, size = 4096, msPer = size / rate * 1000, mute = ctx.createGain();
    src = ctx.createMediaStreamSource(st); node = ctx.createScriptProcessor(size, 1, 1);
    mute.gain.value = 0; src.connect(node); node.connect(mute); mute.connect(ctx.destination);
    node.onaudioprocess = function (e) {
      var d = new Float32Array(e.inputBuffer.getChannelData(0)), s = 0;
      for (var i = 0; i < d.length; i++) s += d[i] * d[i];
      chunks.push(d);
      if (opts.onLevel) opts.onLevel(Math.sqrt(s / d.length));
      if (chunks.length * msPer >= VAD.maxMs * 2) api.stop();
    };
  }, function () { ended = true; release(); reject(new Error('Allow the microphone for Loom in Settings')); });
  var api = {
    done: done,
    stop: function () {
      if (ended) return; ended = true;
      var rate = ctx.sampleRate; release();
      if (cancelled) return resolve('');
      if (chunks.length * 4096 / rate < 0.4) return resolve('');
      var wav = wavBlob(resample(chunks, rate, 16000), 16000);
      req('/m/api/voice/transcribe', { raw: wav, type: 'audio/wav' }).then(function (r) {
        if (!r.ok) return reject(new Error(why(r, 'Could not transcribe')));
        resolve(String(r.json.text || '').trim());
      });
    },
    cancel: function () { cancelled = true; api.stop(); }
  };
  return api;
}

// ---- read one message aloud ------------------------------------------------------------
// The chat screen calls read() when an agent message has been held, and unlock() from the
// touchend that follows: iOS only lets an audio element play once a gesture has touched it,
// and the audio itself arrives seconds later. If playback is refused anyway, the pill turns
// into the tap that starts it.
var R = null;
function stopReading() {
  if (!R) return;
  var r = R; R = null;
  if (AUD) { AUD.onended = null; AUD.onerror = null; try { AUD.pause(); } catch (e) {} }
  if (r.node) r.node.classList.remove('reading', 'wait');
  r.pill.remove();
}
function failReading(r, msg) {
  if (R !== r) return;
  r.label.textContent = msg;
  setTimeout(function () { if (R === r) stopReading(); }, 2500);
}
function playReading(r) {
  r.blocked = false;
  if (r.node) r.node.classList.remove('wait');
  r.label.textContent = 'Reading aloud';
  AUD.muted = false;
  var p = AUD.play();
  if (p && p.catch) p.catch(function () { if (R === r) { r.blocked = true; r.label.textContent = 'Tap here to play'; } });
}
function readAloud(text, node) {
  stopReading();
  if (T) return;
  var r = R = { node: node || null, text: String(text || ''), blocked: false, ready: false, got: PRE && PRE.text === String(text || '') ? PRE.got : {}, total: 0 };
  PRE = null;
  r.pill = el('div', 'readpill'); r.pill.setAttribute('role', 'status');
  r.label = el('span', '', 'Preparing the voice…');
  r.pill.appendChild(r.label);
  r.pill.appendChild(btn('readstop', 'Stop', function (e) { e.stopPropagation(); stopReading(); }, 'Stop reading'));
  r.pill.addEventListener('click', function () { if (R === r && r.ready && r.blocked) playReading(r); });
  document.body.appendChild(r.pill);
  if (r.node) r.node.classList.add('reading', 'wait');
  playPart(r, 0);
}
// The Mac speaks a message a few sentences at a time: each part is asked for once, and the one
// after it is made while this one plays, so the voice starts quickly and keeps going.
// The hold calls this as it begins, so the first part is already made (or nearly) when the hold completes.
var PRE = null;
function prepareRead(text) {
  text = String(text || '');
  if (T || (PRE && PRE.text === text)) return;
  PRE = { text: text, got: {} };
  getPart(PRE, 0);
}
// iOS lets an audio element play without a tap only after it has once been started inside one,
// and the end of a long hold does not count as a tap. So the first ordinary tap anywhere
// in the app starts the element on a moment of silence, muted so it never interrupts music that
// is playing; after that a read can begin on its own.
var primed = false;
function primeAudio(e) {
  if (primed || T) return;
  // Not on the tap that opens the keyboard: nothing else should start while iOS is moving the page for it.
  var tg = e && e.target && e.target.tagName; if (tg === 'TEXTAREA' || tg === 'INPUT' || tg === 'SELECT') return;
  primed = true;
  if (!AUD) { AUD = new Audio(); AUD.setAttribute('playsinline', ''); AUD.preload = 'auto'; }
  try {
    var u = URL.createObjectURL(wavBlob(new Float32Array(800), 16000));
    AUD.muted = true;
    AUD.src = u;
    var p = AUD.play(), done = function () { URL.revokeObjectURL(u); };
    if (p && p.then) p.then(done, function () { primed = false; done(); });
  } catch (e) { primed = false; }
}
if (document.addEventListener) document.addEventListener('click', primeAudio, true);
function getPart(r, i) {
  if (!r.got[i]) r.got[i] = req('/m/api/voice/say', { json: { text: r.text, part: i, voice: voicePref() } });
  return r.got[i];
}
function playPart(r, i) {
  getPart(r, i).then(function (x) {
    if (R !== r) return;
    if (!x.ok || !x.json.audio) return failReading(r, why(x, 'Couldn’t read it'));
    r.total = x.json.parts || 1;
    if (!AUD) unlockAudio();
    AUD.onended = function () { if (R !== r) return; if (i + 1 < r.total) playPart(r, i + 1); else stopReading(); };
    AUD.onerror = function () { failReading(r, 'Couldn’t play the voice'); };
    AUD.src = '/m/api/voice/audio?id=' + encodeURIComponent(x.json.audio);
    r.ready = true;
    playReading(r);
    if (i + 1 < r.total) getPart(r, i + 1);
  });
}
window.LoomTalk = { open: open, close: close, minimize: minimize, expand: expand, current: current, dictate: dictate, read: readAloud, stopReading: stopReading, unlock: unlockAudio, prepare: prepareRead, _wav: wavBlob, _resample: resample, _earcon: earcon };
})();
`;

export const VOICE_CSS = String.raw`
.m-asst { -webkit-touch-callout:none; -webkit-user-select:none; user-select:none; }
.m-asst.reading { border-color:var(--accent, #7aa8ff); }
.readpill { position:fixed; z-index:55; left:50%; transform:translateX(-50%); top:calc(env(safe-area-inset-top) + 60px); max-width:calc(100vw - 32px); display:flex; align-items:center; gap:12px;
  padding:8px 8px 8px 16px; border-radius:999px; font:500 14px/1.2 inherit; background:var(--toast, #2b3040); color:#fff; box-shadow:0 6px 24px rgba(0,0,0,.3); }
.readpill span { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
/* The hold before a read: the held message fills with colour from the left over the hold's 1.2 s. */
.m-asst { position:relative; overflow:hidden; }
.m-asst::after { content:''; position:absolute; inset:0; pointer-events:none; background:var(--accent, #7aa8ff); opacity:.2; transform:scaleX(0); transform-origin:left center; will-change:transform; }
.m-asst.holding.fill::after { transform:scaleX(1); transition:transform 1200ms linear; }
/* The tint stays once the hold completes: breathing while the voice is fetched, steady and lighter while it reads. */
.m-asst.reading::after { transform:scaleX(1); opacity:.12; transition:opacity .3s; }
.m-asst.reading.wait::after { opacity:.2; animation:readwait 1s ease-in-out infinite alternate; }
@keyframes readwait { from { opacity:.2; } to { opacity:.1; } }
@media (prefers-reduced-motion: reduce) { .m-asst.reading.wait::after { animation:none; } }
.readstop { border:0; border-radius:999px; padding:8px 14px; font:600 13px/1 inherit; background:rgba(255,255,255,.16); color:#fff; }
.talk { position:fixed; inset:0; z-index:60; display:flex; flex-direction:column; background:var(--bg, #0d0f15); color:var(--text, #e8eaf0);
  padding:calc(env(safe-area-inset-top) + 10px) 16px calc(env(safe-area-inset-bottom) + 12px); }
.talk.talkhidden { display:none; }
/* The detached pill: a floating bar that keeps the conversation one tap away while the rest of the app
   is used. It sits just above the tab bar and steps aside for the keyboard. */
.talkmin { position:fixed; z-index:45; left:50%; transform:translateX(-50%); bottom:calc(var(--tabh, 80px) + 8px); display:none; align-items:center; gap:10px;
  max-width:calc(100vw - 32px); padding:8px 8px 8px 15px; border-radius:999px; font:600 14px/1.2 inherit; color:#fff;
  background:radial-gradient(circle at 20% 20%, #4b7bf0, #2a3a66 85%); box-shadow:0 8px 28px rgba(0,0,0,.42); }
.talkmin.on { display:flex; }
#app.kb .talkmin { display:none; }
.talkminname { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.talkmindot { flex:none; width:10px; height:10px; border-radius:50%; background:#fff; opacity:.8; }
.talkmin[data-state="working"] .talkmindot, .talkmin[data-state="summarizing"] .talkmindot, .talkmin[data-state="speaking"] .talkmindot { animation:talkminpulse 1s ease-in-out infinite; }
@keyframes talkminpulse { 0%,100% { opacity:.35; transform:scale(.8); } 50% { opacity:1; transform:scale(1.15); } }
@media (prefers-reduced-motion:reduce) { .talkmindot { animation:none !important; } }
.talkminend { flex:none; border:0; border-radius:50%; width:28px; height:28px; font:600 18px/1 inherit; background:rgba(255,255,255,.18); color:#fff; }
.talktop { display:flex; align-items:center; gap:8px; }
.talkname { flex:1; min-width:0; font-weight:600; font-size:16px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.talkend { border:0; border-radius:999px; padding:8px 16px; font:600 15px/1 inherit; background:#d9443a; color:#fff; }
.talkmini { flex:none; border:0; border-radius:999px; padding:8px 13px; font:600 14px/1 inherit; background:var(--surface2, rgba(255,255,255,.1)); color:var(--text, #e8eaf0); }
.talkchip { border:1px solid var(--border); background:transparent; color:inherit; border-radius:999px; padding:7px 12px; font:500 13px/1 inherit; }
.talkmid { flex:1; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:12px; text-align:center; min-height:0; }
.talkorb { position:relative; width:168px; height:168px; border-radius:50%; border:0; background:radial-gradient(circle at 35% 30%, #7aa8ff, #3b6fe0 70%); box-shadow:0 10px 40px rgba(59,111,224,.35); }
.talkring { position:absolute; inset:-10px; border-radius:50%; border:3px solid rgba(122,168,255,.55); transition:transform .08s linear; pointer-events:none; }
.talk[data-state="heard"] .talkorb { background:radial-gradient(circle at 35% 30%, #8ee6a1, #2ea043 70%); box-shadow:0 10px 40px rgba(46,160,67,.35); }
.talk[data-state="heard"] .talkring { border-color:rgba(142,230,161,.6); }
.talk[data-state="holding"] .talkorb { background:radial-gradient(circle at 35% 30%, #8ee6a1, #2ea043 70%); box-shadow:0 10px 40px rgba(46,160,67,.35); transform:scale(.96); }
.talk[data-state="holding"] .talkring { border-color:rgba(142,230,161,.6); }
.talk[data-state="muted"] .talkorb { background:radial-gradient(circle at 35% 30%, #8a93a6, #4b5263 70%); box-shadow:none; }
.talk[data-state="muted"] .talkring, .talk[data-state="ptt"] .talkring { display:none; }
.talk[data-ptt="1"] .talkorb { touch-action:none; -webkit-touch-callout:none; -webkit-user-select:none; user-select:none; }
.talkopts { padding-top:0 !important; }
.talkctl { flex:none; display:flex; flex-wrap:wrap; align-items:center; justify-content:center; gap:10px; padding:10px 0 12px; }
.talkmute[aria-pressed="true"] { background:#d9443a; border-color:#d9443a; color:#fff; }
.talksegs { display:flex; border:1px solid var(--border); border-radius:999px; padding:2px; }
.talkseg { border:0; background:transparent; color:var(--muted, #9aa3b5); border-radius:999px; padding:6px 12px; font:500 13px/1 inherit; }
.talkseg[aria-pressed="true"] { background:var(--border); color:var(--text, #e8eaf0); }
.talk[data-state="working"] .talkorb, .talk[data-state="transcribing"] .talkorb, .talk[data-state="summarizing"] .talkorb { background:radial-gradient(circle at 35% 30%, #f3d27a, #e8b04a 70%); box-shadow:0 10px 40px rgba(232,176,74,.3); animation:talkpulse 1.4s ease-in-out infinite; }
.talk[data-state="speaking"] .talkorb { background:radial-gradient(circle at 35% 30%, #c9a6ff, #8b5cf6 70%); box-shadow:0 10px 40px rgba(139,92,246,.35); animation:talkpulse 1s ease-in-out infinite; }
.talk[data-state="sending"] .talkorb { background:radial-gradient(circle at 35% 30%, #9fb4d8, #55698f 70%); }
.talk[data-state="setup"] .talkorb, .talk[data-state="error"] .talkorb, .talk[data-state="idle"] .talkorb { background:radial-gradient(circle at 35% 30%, #8a93a6, #4b5263 70%); box-shadow:none; }
.talk[data-state="working"] .talkring, .talk[data-state="speaking"] .talkring, .talk[data-state="setup"] .talkring, .talk[data-state="error"] .talkring { display:none; }
@keyframes talkpulse { 0%,100% { transform:scale(1); } 50% { transform:scale(1.05); } }
@media (prefers-reduced-motion:reduce) { .talkorb { animation:none !important; } .talkring { transition:none; } }
.talklabel { font-weight:600; font-size:20px; margin-top:8px; }
.talkstatus { color:var(--text2, #c5cbd8); font-family:var(--mono, ui-monospace, monospace); font-size:13px; max-width:340px; min-height:1.4em; margin-top:-6px; }
.talkhint { color:var(--muted, #9aa3b5); font-size:14px; max-width:320px; line-height:1.4; }
.talklive { font-size:16px; line-height:1.45; max-width:340px; min-height:1.45em; }
.talklog { flex:none; max-height:34vh; overflow-y:auto; border-top:1px solid var(--border); padding-top:8px; display:flex; flex-direction:column; gap:8px; -webkit-overflow-scrolling:touch; }
.talkmsg { font-size:14px; line-height:1.45; }
.talkmsg b { display:block; font-size:11.5px; text-transform:uppercase; letter-spacing:.04em; color:var(--muted, #9aa3b5); margin-bottom:1px; }
.talkmsg.you span { color:var(--text, #e8eaf0); }
.talkmsg.agent span { color:var(--text2, #c5cbd8); }
.talksheet { z-index:70; }
.vlist { display:flex; flex-direction:column; }
.vgrp { font-size:11.5px; text-transform:uppercase; letter-spacing:.04em; color:var(--muted, #9aa3b5); margin:12px 0 2px; }
.vgrp:first-child { margin-top:0; }
.vrow { display:flex; align-items:center; justify-content:space-between; gap:10px; width:100%; border:0; background:transparent; color:inherit; border-radius:10px; padding:12px; font:500 16px/1.2 inherit; text-align:left; }
.vrow[aria-pressed="true"] { background:var(--surface2, rgba(255,255,255,.06)); }
.vname { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.vtick { flex:none; color:var(--accent, #7aa8ff); font-weight:700; opacity:0; }
.vrow[aria-pressed="true"] .vtick { opacity:1; }
.vdone { align-self:flex-end; }
`;
