/* WhatsApp calls in the dashboard: when a customer calls the business on WhatsApp, every open dashboard rings; the first agent who
   answers talks to the customer through the browser (microphone + WebRTC). The server only passes the call's offer / answer to Meta. */
(function () {
  const { esc, api, toast } = window.UI;
  let base = null;
  const ringingCalls = new Map(); // call id → call (offer_sdp, name, phone, website…)
  const ignored = new Set();
  let active = null; // { id, call, pc, stream, audio, connectedAt, muted, timer }
  let box = null;

  // ---------------------------------------------------------------- ring tone (Web Audio, no sound file)
  let ctx = null; let ringTimer = null;
  const unlock = () => { try { ctx = ctx || new (window.AudioContext || window.webkitAudioContext)(); if (ctx.state === 'suspended') ctx.resume(); } catch {} };
  ['pointerdown', 'keydown'].forEach((ev) => document.addEventListener(ev, unlock, { capture: true, passive: true }));
  function ringOnce() {
    if (!ctx || localStorage.getItem('al_sound') === 'off') return;
    const t = ctx.currentTime; const g = ctx.createGain(); g.connect(ctx.destination);
    for (const [at, len] of [[0, 0.4], [0.6, 0.4]]) { // two bursts of a phone-like dual tone
      for (const f of [440, 480]) { const o = ctx.createOscillator(); o.frequency.value = f; o.connect(g); o.start(t + at); o.stop(t + at + len); }
    }
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.35, t + 0.03); g.gain.setValueAtTime(0.35, t + 1.0); g.gain.exponentialRampToValueAtTime(0.0001, t + 1.05);
  }
  const shouldRing = () => !active && [...ringingCalls.keys()].some((id) => !ignored.has(id));
  function ring() { if (ringTimer || !shouldRing()) return; ringOnce(); ringTimer = setInterval(() => { if (!shouldRing()) return stopRing(); ringOnce(); }, 3000); }
  function stopRing() { clearInterval(ringTimer); ringTimer = null; }

  // ---------------------------------------------------------------- panel
  const css = `.wacall{position:fixed;right:18px;bottom:18px;z-index:9999;display:flex;flex-direction:column;gap:10px;max-width:340px}
.wacall .c{background:var(--card,#fff);color:var(--text,#111);border-radius:14px;box-shadow:0 12px 40px #0004;padding:14px 16px;border:1px solid #25d36655}
.wacall .c.ring{animation:wacall-pulse 1.2s ease-in-out infinite}
.wacall h4{margin:0 0 2px;font-size:15px}.wacall .s{font-size:12px;opacity:.75}
.wacall .b{display:flex;gap:8px;margin-top:10px;flex-wrap:wrap}.wacall button{border:0;border-radius:999px;padding:8px 14px;font-weight:600;cursor:pointer}
.wacall .ok{background:#25d366;color:#fff}.wacall .no{background:#ef4444;color:#fff}.wacall .gh{background:#0001;color:inherit}
.wacall .t{font-variant-numeric:tabular-nums;font-size:20px;font-weight:700;margin-top:4px}
@keyframes wacall-pulse{0%,100%{box-shadow:0 12px 40px #0004}50%{box-shadow:0 0 0 6px #25d36644,0 12px 40px #0004}}`;
  function ensureBox() {
    if (box) return box;
    const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
    box = document.createElement('div'); box.className = 'wacall'; document.body.appendChild(box);
    return box;
  }
  const who = (c) => c.name || c.phone || 'A customer';
  const clock = (ms) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
  function render() {
    ensureBox();
    const parts = [];
    if (active) {
      const c = active.call; const talking = !!active.connectedAt;
      parts.push(`<div class="c"><h4>📞 ${esc(who(c))}</h4><div class="s">${esc([c.phone !== who(c) ? c.phone : '', c.website].filter(Boolean).join(' · '))}</div>
<div class="t" data-clock>${talking ? clock(Date.now() - active.connectedAt) : 'Connecting…'}</div>
<div class="b">${talking ? `<button class="gh" data-mute>${active.muted ? '🎙️ Unmute' : '🔇 Mute'}</button>` : ''}<button class="no" data-hang>Hang up</button>${c.conversation_id ? `<button class="gh" data-open="${esc(c.conversation_id)}">Open chat</button>` : ''}</div></div>`);
    }
    for (const c of ringingCalls.values()) {
      if (ignored.has(c.id) || active?.id === c.id) continue;
      parts.push(`<div class="c ring"><h4>📞 WhatsApp call: ${esc(who(c))}</h4><div class="s">${esc([c.phone !== who(c) ? c.phone : '', c.website, c.number ? `to ${c.number}` : ''].filter(Boolean).join(' · '))}</div>
<div class="b">${active ? '' : `<button class="ok" data-answer="${esc(c.id)}">Answer</button>`}<button class="gh" data-ignore="${esc(c.id)}">Ignore</button>${c.conversation_id ? `<button class="gh" data-open="${esc(c.conversation_id)}">Open chat</button>` : ''}</div></div>`);
    }
    box.innerHTML = parts.join('');
    box.querySelectorAll('[data-answer]').forEach((b) => b.onclick = () => answer(b.dataset.answer));
    box.querySelectorAll('[data-ignore]').forEach((b) => b.onclick = () => { ignored.add(b.dataset.ignore); render(); if (!shouldRing()) stopRing(); });
    box.querySelectorAll('[data-open]').forEach((b) => b.onclick = () => { location.hash = `#/inbox/${b.dataset.open}`; });
    const h = box.querySelector('[data-hang]'); if (h) h.onclick = () => hangup();
    const m = box.querySelector('[data-mute]'); if (m) m.onclick = () => { active.muted = !active.muted; active.stream.getAudioTracks().forEach((t) => { t.enabled = !active.muted; }); render(); };
    if (shouldRing()) ring(); else stopRing();
  }

  // ---------------------------------------------------------------- events from the server
  function onEvent(type, call) {
    if (type === 'ringing') {
      if (ringingCalls.has(call.id) || active?.id === call.id) return;
      ringingCalls.set(call.id, call); render();
      if ('Notification' in window && Notification.permission === 'granted' && !document.hasFocus()) {
        try { const n = new Notification('📞 WhatsApp call', { body: `${who(call)}${call.website ? ` · ${call.website}` : ''}`, icon: '/favicon.svg', requireInteraction: true, tag: `wacall-${call.id}` }); n.onclick = () => { window.focus(); n.close(); }; setTimeout(() => n.close(), 60000); } catch {}
      }
    } else if (type === 'answered') {
      const was = ringingCalls.get(call.id); ringingCalls.delete(call.id);
      if (active?.id !== call.id && was && !ignored.has(call.id)) toast(`📞 ${call.answered_name || 'A teammate'} answered the call from ${who(was)}`);
      render();
    } else if (type === 'ended') {
      const was = ringingCalls.get(call.id); ringingCalls.delete(call.id);
      if (active?.id === call.id) { cleanup(); toast(`📞 Call with ${who(call)} ended`); } else if (was && !ignored.has(call.id) && call.status === 'missed') toast(`📵 Missed WhatsApp call from ${who(was)}`);
      render();
    }
  }

  // ---------------------------------------------------------------- answer / hang up
  /** Waits until the browser has found its network addresses: Meta gets one complete answer (no trickle). */
  const gathered = (pc, ms) => new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    const done = () => { if (pc.iceGatheringState === 'complete') { pc.removeEventListener('icegatheringstatechange', done); resolve(); } };
    pc.addEventListener('icegatheringstatechange', done); setTimeout(resolve, ms);
  });
  async function answer(id) {
    const call = ringingCalls.get(id); if (!call || active) return;
    if (!call.offer_sdp) { toast('This call can no longer be answered here.', true); ringingCalls.delete(id); return render(); }
    if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) { toast('This browser cannot take calls. Use Chrome, Edge or Firefox on a computer.', true); return; }
    unlock(); stopRing();
    active = { id, call, pc: null, stream: null, audio: null, connectedAt: null, muted: false, timer: null };
    render();
    try {
      active.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] }); active.pc = pc;
      const audio = new Audio(); audio.autoplay = true; active.audio = audio;
      pc.ontrack = (e) => { audio.srcObject = e.streams[0] || new MediaStream([e.track]); audio.play().catch(() => {}); };
      // The microphone stays silent until Meta has accepted the call, so the customer never hears a clipped start.
      active.stream.getAudioTracks().forEach((t) => { t.enabled = false; pc.addTrack(t, active.stream); });
      pc.onconnectionstatechange = () => { if (active?.pc === pc && pc.connectionState === 'failed') { toast('The call connection was lost.', true); hangup(); } };
      await pc.setRemoteDescription({ type: 'offer', sdp: call.offer_sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      await gathered(pc, 3000);
      await api(`${base}/wa-calls/${encodeURIComponent(id)}/answer`, { method: 'POST', body: { sdp: pc.localDescription.sdp } });
      if (active?.id !== id) return; // hung up meanwhile
      active.stream.getAudioTracks().forEach((t) => { t.enabled = true; });
      active.connectedAt = Date.now(); ringingCalls.delete(id);
      active.timer = setInterval(() => { const el = box?.querySelector('[data-clock]'); if (el && active?.connectedAt) el.textContent = clock(Date.now() - active.connectedAt); }, 1000);
      render();
    } catch (e) {
      const mic = e.name === 'NotAllowedError' || e.name === 'NotFoundError';
      toast(mic ? 'Allow the microphone for this site (the 🔒 in the address bar), then answer again.' : e.message || String(e), true);
      if (e.status === 409 || e.status === 404) ringingCalls.delete(id);
      cleanup(); render();
    }
  }
  async function hangup() {
    if (!active) return;
    const id = active.id; cleanup(); render();
    try { await api(`${base}/wa-calls/${encodeURIComponent(id)}/hangup`, { method: 'POST' }); } catch (e) { toast(e.message || String(e), true); }
  }
  function cleanup() {
    if (!active) return;
    clearInterval(active.timer);
    try { active.pc?.close(); } catch {}
    active.stream?.getTracks().forEach((t) => t.stop());
    if (active.audio) { active.audio.srcObject = null; }
    active = null;
  }
  // Closing the tab during a call ends it at WhatsApp too (instead of leaving the customer in silence).
  window.addEventListener('beforeunload', (e) => { if (active) { e.preventDefault(); e.returnValue = ''; } });
  window.addEventListener('pagehide', () => { if (active && base) fetch(`${base}/wa-calls/${encodeURIComponent(active.id)}/hangup`, { method: 'POST', keepalive: true, credentials: 'same-origin' }).catch(() => {}); });

  window.WACall = {
    /** Called by the dashboard each time it connects to a workspace. */
    attach(socket, orgBase) {
      if (active && orgBase !== base) hangup();
      base = orgBase; ringingCalls.clear(); ignored.clear(); render();
      socket.on('wacall', ({ type, call } = {}) => call && onEvent(type, call));
      socket.on('connect', () => api(`${base}/wa-calls/ringing`).then((r) => (r.calls || []).forEach((c) => onEvent('ringing', c))).catch(() => {}));
    },
    inCall: () => !!active,
  };
})();
