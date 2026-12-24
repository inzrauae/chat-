/* Application 2 — Customer SaaS dashboard (single-page, hash routed). */
(function () {
  const { esc, ic, api, toast, fail, modal, formModal, table, money, num, date, dt, ago, tag, stat, meter, timeChart, hbars } = UI;
  const S = { me: null, orgs: [], org: null, ent: null, member: null, socket: null, view: null, convId: null, unreadConvs: new Set(), unreadEmails: new Set(), visitors: new Map(), typing: {} };
  const liveTab = () => (localStorage.getItem('al_v_per') || 'now') === 'now'; // Visitors page shows who is online now (live updates) or past visits
  const root = document.getElementById('root');
  const inInbox = () => S.view === 'inbox' || S.view === 'email'; // 📧 Email is the inbox filtered to email
  // Light / dark mode: the user's choice, else the operating system setting.
  document.documentElement.dataset.theme = localStorage.getItem('al_theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  // Avatar circle with initials, coloured consistently per name.
  const AV_COLORS = ['#6366f1', '#0ea5e9', '#14b8a6', '#f59e0b', '#ec4899', '#8b5cf6', '#22c55e', '#ef4444', '#06b6d4', '#a855f7'];
  // Chats from messaging apps show the website and the app together, e.g. "possystem.lk · WhatsApp".
  const CHANNEL = { whatsapp: ['wa', 'whatsapp', 'WhatsApp'], messenger: ['fb', 'messenger', 'Messenger'], instagram: ['ig', 'instagram', 'Instagram'] };
  const siteTag = (siteName, channel, extra = '') => { const ch = CHANNEL[channel];
    return ch ? `<span class="tag ${ch[0]}" title="${ch[2]} message to ${esc(siteName || 'your business')}">${ic(ch[1], 12)}${esc(siteName || '')}${siteName ? ' · ' : ''}${ch[2]}${extra}</span>`
      : siteName ? `<span class="tag" title="Chat came from this website">${ic('globe', 12)}${esc(siteName)}</span>` : ''; };
  const avatar = (name, { img, online, cls = '' } = {}) => {
    const n = String(name || '?'); let hsh = 0; for (const ch of n) hsh = (hsh * 31 + ch.charCodeAt(0)) >>> 0;
    const ini = n.trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';
    const dot = online === true ? '<i class="on"></i>' : online === false ? '<i class="off"></i>' : '';
    return `<span class="av ${cls}" style="background:${AV_COLORS[hsh % AV_COLORS.length]}">${img ? `<img alt="" src="${esc(img)}">` : esc(ini)}${dot}</span>`;
  };
  const O = (p = '') => `/api/orgs/${S.org.id}${p}`;
  // Short-lived cache for data that rarely changes (team list, canned replies), so opening chats needs one request.
  const cache = new Map();
  const cached = (k, load, ms = 60000) => { const h = cache.get(k); if (h && Date.now() - h.at < ms) return h.p; const p = load(); cache.set(k, { p, at: Date.now() }); p.catch(() => cache.delete(k)); return p; };
  const can = (role) => ({ agent: 1, manager: 2, admin: 3, owner: 4 }[S.member.role] >= { agent: 1, manager: 2, admin: 3, owner: 4 }[role]);
  const has = (f) => S.ent.features.includes(f);

  UI.onUpgrade = (e) => S.personal ? toast(e.message) : modal('Upgrade required', `<p>${esc(e.message)}</p><p class="muted">Upgrade your plan to unlock this instantly. Your data is always kept.</p><a class="btn" href="#/billing">View plans</a>`, (b, close) => b.querySelector('a').onclick = close);

  // ------------------------------------------------------------------ boot
  async function boot() {
    try {
      const last = localStorage.getItem('al_org');
      const early = last ? api(`/api/orgs/${last}`, { allow401: true }).catch(() => null) : null; // usually the workspace you open
      const [me, pub] = await Promise.all([api('/api/auth/me'), api('/api/public/config').catch(() => ({}))]);
      S.earlyOrg = early;
      S.me = me.user; S.orgs = me.organizations; S.personal = !!pub.personal_mode;
      if (!S.orgs.length) {
        if (S.me.platform_role && !S.personal) { location.href = '/admin'; return; }
        root.innerHTML = '<div class="boot">You do not belong to any workspace. <a href="#" id="mk">Create a workspace</a></div>';
        document.getElementById('mk').onclick = (e) => { e.preventDefault(); newWorkspace(); };
        return;
      }
      const want = S.orgs.find((o) => o.id === localStorage.getItem('al_org')) || S.orgs.find((o) => o.id === S.me.last_org_id) || S.orgs[0];
      await loadOrg(want.id);
      window.addEventListener('hashchange', route);
      route();
    } catch (e) { if (e.status !== 401) root.innerHTML = `<div class="boot">Failed to load: ${esc(e.message)}</div>`; }
  }

  async function loadOrg(id) { S.pushOn = undefined;
    const pre = S.earlyOrg && id === localStorage.getItem('al_org') ? await S.earlyOrg : null; S.earlyOrg = null;
    const d = pre?.organization?.id === id ? pre : await api(`/api/orgs/${id}`);
    cache.clear();
    S.org = d.organization; S.ent = d.entitlements; S.member = d.membership;
    localStorage.setItem('al_org', id);
    api(`/api/orgs/${id}/switch`, { method: 'POST' }).catch(() => {});
    connectSocket();
  }

  function connectSocket() {
    if (S.socket) S.socket.disconnect();
    if (!window.io) return;
    S.visitors.clear();
    const s = window.io('/agent', { auth: { org_id: S.org.id }, withCredentials: true, transports: ['websocket', 'polling'] });
    S.socket = s;
    window.WACall?.attach(s, O()); // customers' WhatsApp calls ring here (wacall.js)
    s.on('connect_error', (e) => { if (e.message === 'connection_quota_exceeded') toast('Too many dashboard connections for your plan. Close other tabs or upgrade.', true); });
    // Website chats → 💬 Inbox with sound. Emails → 📧 Email tab, quietly (no sound, no pop-up).
    s.on('message', ({ conversation, message }) => {
      const isEmail = conversation.channel === 'email';
      if (message.sender_type === 'visitor' && !isEmail) chime('in');
      if (inInbox()) inboxOnMessage(conversation, message);
      if (S.view === 'overview') { clearTimeout(S.ovT); S.ovT = setTimeout(() => views.overview().catch(() => {}), 800); }
      if (message.sender_type === 'visitor' && (!inInbox() || S.convId !== conversation.id)) {
        (isEmail ? S.unreadEmails : S.unreadConvs).add(conversation.id); navCounts();
        if (!isEmail) notify(`New ${CHANNEL[conversation.channel] ? `${CHANNEL[conversation.channel][2]} ` : ''}message${conversation.subject ? `: ${conversation.subject}` : ''}`, message.body);
      }
    });
    s.on('conversation:new', (c) => {
      if (c.channel !== 'email') { chime('in'); notify(`New ${CHANNEL[c.channel] ? `${CHANNEL[c.channel][2]} ` : ''}conversation`, c.subject || 'A visitor started a chat'); }
      if (inInbox()) refreshList();
    });
    s.on('conversation:updated', (c) => { if (inInbox()) { refreshList(); if (c.id === S.convId) openConversation(c.id, true); } });
    s.on('typing', (t) => { if (t.conversation_id === S.convId) { const el = document.getElementById('typing'); if (el) el.textContent = t.typing ? `Visitor is typing: ${t.preview || '…'}` : ''; } });
    s.on('visitor:online', (v) => {
      const isNew = !S.visitors.has(v.visitor_id);
      S.visitors.set(v.visitor_id, v); if (S.view === 'visitors' && liveTab()) views.visitors(); navCounts();
      // A customer who told us who they are earlier has come back: let the team know (once per visit).
      if (v.known && v.first !== false && isNew && localStorage.getItem('al_known_alert') !== 'off') {
        const who = v.name || 'A known customer';
        chime('alert'); toast(`⭐ ${who} is on your website now`); notify(`${who} is on your website`, v.title || v.url || '');
      }
    });
    s.on('visitor:offline', (v) => { S.visitors.delete(v.visitor_id); if (S.view === 'visitors' && liveTab()) views.visitors(); navCounts(); });
    s.on('visitor:page', (v) => { const x = S.visitors.get(v.visitor_id); if (x) Object.assign(x, v); if (S.view === 'visitors' && liveTab()) views.visitors(); });
    // Sales stage changed (by a teammate, or automatically): the pipeline board and the open chat's stage bar follow.
    s.on('pipeline:changed', (c) => {
      const cs = S.convStage;
      if (cs && (cs.contact_id === c.id || cs.id === c.conversation_id)) { Object.assign(cs, { contact_id: c.id, stage: c.stage, deal_value: c.deal_value }); drawStageBar(); }
      if (S.view === 'pipeline') { clearTimeout(S.pipeT); S.pipeT = setTimeout(() => { if (S.view === 'pipeline' && !document.querySelector('.modal')) views.pipeline().catch(() => {}); }, 700); }
    });
    // 🔔 notifications (chat assigned to you, offline messages, account alerts…) arrive live with a sound.
    s.on('notification', (n) => {
      if (n.org_id && n.org_id !== S.org.id) return;
      if (!n.quiet) chime('alert'); // email-related notifications are silent
      toast(`🔔 ${n.title}`);
      notify(n.title, n.body);
      loadBell();
    });
    s.on('website:installed', () => { chime('alert'); toast('🎉 Your chat widget is installed and connected!'); if (S.view === 'onboarding' || S.view === 'websites') route(); });
  }

  function notify(title, body) {
    if (document.hasFocus() && inInbox()) return;
    if ('Notification' in window && Notification.permission === 'granted' && has('push_notifications')) new Notification(title, { body: String(body || '').slice(0, 120), icon: '/favicon.svg' });
  }

  // ------------------------------------------------------------------ message sounds
  // Generated with Web Audio (no sound files). 'in' = two-note chime for a customer message, 'out' = soft pop when you send.
  // Browsers only allow sound after the first click/key press on the page, so the audio is unlocked then.
  let audioCtx = null; let lastChime = 0;
  const soundOn = () => localStorage.getItem('al_sound') !== 'off';
  const unlockAudio = () => { try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); if (audioCtx.state === 'suspended') audioCtx.resume(); } catch {} };
  ['pointerdown', 'keydown'].forEach((ev) => document.addEventListener(ev, unlockAudio, { capture: true, passive: true }));
  function chime(kind) {
    if (!soundOn() || !audioCtx) return;
    const t0 = Date.now(); if (kind === 'in' && t0 - lastChime < 1500) return; // new chat + its first message → one chime (the sound lasts about a second)
    if (kind === 'in') lastChime = t0;
    try {
      const t = audioCtx.currentTime;
      // Loud and clear: new chats and 🔔 notifications play twice, in a bright bell tone (main note + an octave above) through a limiter so it never crackles.
      // The "sent" pop stays soft.
      const out = audioCtx.createDynamicsCompressor(); out.threshold.value = -10; out.knee.value = 6; out.ratio.value = 12; out.attack.value = 0.002; out.release.value = 0.2;
      const master = audioCtx.createGain(); master.gain.value = kind === 'out' ? 0.5 : 1; out.connect(master); master.connect(audioCtx.destination);
      const ring = (notes, start) => notes.map(([f, at, len, vol]) => [f, start + at, len, vol]);
      const notes = kind === 'out' ? [[660, 0, 0.09, 0.25]]
        : kind === 'alert' ? [...ring([[784, 0, 0.16, 0.9], [988, 0.14, 0.16, 0.9], [1319, 0.28, 0.34, 0.9]], 0), ...ring([[784, 0, 0.16, 0.9], [988, 0.14, 0.16, 0.9], [1319, 0.28, 0.34, 0.9]], 0.75)]
          : [...ring([[880, 0, 0.18, 0.9], [1320, 0.13, 0.3, 0.9]], 0), ...ring([[880, 0, 0.18, 0.9], [1320, 0.13, 0.3, 0.9]], 0.6)];
      for (const [freq, at, len, vol] of notes) {
        for (const [mult, type, share] of kind === 'out' ? [[1, 'sine', 1]] : [[1, 'triangle', 1], [2, 'sine', 0.35]]) {
          const o = audioCtx.createOscillator(); const g = audioCtx.createGain();
          o.type = type; o.frequency.value = freq * mult;
          g.gain.setValueAtTime(0.0001, t + at);
          g.gain.exponentialRampToValueAtTime(vol * share, t + at + 0.01);
          g.gain.exponentialRampToValueAtTime(0.0001, t + at + len);
          o.connect(g); g.connect(out);
          o.start(t + at); o.stop(t + at + len + 0.03);
        }
      }
    } catch {}
  }

  // ------------------------------------------------------------------ shell
  const NAV = [
    ['Conversations', [['overview', 'home', 'Overview'], ['inbox', 'inbox', 'Inbox'], ['email', 'mail', 'Email'], ['visitors', 'eye', 'Visitors'], ['contacts', 'users', 'Contacts'], ['pipeline', 'kanban', 'Sales pipeline'], ['tasks', 'task', 'Follow-ups'], ['calls', 'phone', 'Need call'], ['analytics', 'chart', 'Analytics']]],
    ['Engage', [['campaigns', 'target', 'Campaigns'], ['wacampaigns', 'whatsapp', 'WhatsApp campaigns'], ['smscampaigns', 'phone', 'SMS campaigns'], ['emailcampaigns', 'mail', 'Email campaigns'], ['leadfinder', 'search', 'Lead finder'], ['emailverifier', 'check', 'Email verifier'], ['autopilot', 'rocket', 'Lead autopilot'], ['automations', 'flow', 'Automation'], ['canned', 'quote', 'Canned responses'], ['ai', 'bot', 'AI chatbot']]],
    ['Account', [['billing', 'card', 'Billing & plan'], ['support', 'help', 'Help & support'], ['affiliate', 'gift', 'Affiliate'], ['settings', 'settings', 'Settings']]],
  ];
  // Phone: the most used pages sit in a bottom tab bar; everything else is under "More" (the sidebar as a drawer).
  const TABS = [['overview', 'home', 'Home'], ['inbox', 'inbox', 'Chats'], ['email', 'mail', 'Email'], ['visitors', 'eye', 'Visitors']];
  // Personal mode hides everything about plans, payments, platform support and affiliates.
  const HIDDEN_PERSONAL = new Set(['billing', 'support', 'affiliate', 'clients']);
  const navVisible = (k) => (S.personal ? !HIDDEN_PERSONAL.has(k) : k !== 'clients' || S.org.is_agency);
  // Workspace pages live under ⚙️ Settings as tabs (the sidebar stays short).
  const SETTINGS_TABS = [['settings', 'settings', 'General'], ['websites', 'globe', 'Websites & widget'], ['businesses', 'building', 'Businesses'], ['team', 'users', 'Team & departments'],
    ['integrations', 'plug', 'Integrations'], ['developers', 'code', 'API & webhooks'], ['branding', 'palette', 'Branding'], ['clients', 'store', 'Agency clients']];
  const inSettings = () => SETTINGS_TABS.some(([k]) => k === S.view);
  const settingsTabs = () => (inSettings()
    ? `<nav class="stabs">${SETTINGS_TABS.filter(([k]) => navVisible(k) && views[k]).map(([k, i, l]) => `<a href="#/${k}" class="${S.view === k ? 'on' : ''}">${ic(i, 15)}${l}</a>`).join('')}</nav>` : '');
  // ---- desktop notifications on this device: shared by the top-bar button and Settings
  const pushReg = async () => ('serviceWorker' in navigator ? navigator.serviceWorker.getRegistration('/push-sw.js') : null);
  async function turnOnPush() {
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const installed = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
    if (ios && !installed) throw new Error('On iPhone/iPad: tap Share → "Add to Home Screen", open Applantics Chat from the home screen, then turn notifications on there.');
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) throw new Error('This browser does not support notifications. Use Chrome or Edge.');
    if (location.protocol !== 'https:' && location.hostname !== 'localhost') throw new Error('HTTPS is required');
    // The browser's permission question is only shown after this click, never by itself.
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') throw new Error(permission === 'denied' ? 'Notifications are blocked in this browser. Click the icon left of the web address → Notifications → Allow, then reload this page.' : 'Notifications were not allowed in the browser.');
    const registration = await navigator.serviceWorker.register('/push-sw.js');
    await navigator.serviceWorker.ready;
    const push = await api(O('/push/config')); if (!push.publicKey) throw new Error('Notifications are not set up on the server.');
    const converted = Uint8Array.from(atob(push.publicKey.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    let subscription = await registration.pushManager.getSubscription();
    if (!subscription) subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: converted });
    const json = subscription.toJSON();
    await api(O('/push/subscriptions'), { method: 'POST', body: { endpoint: json.endpoint, keys: json.keys } });
  }
  /** "Turn on notifications" in the top bar: only shown while this device does not get them. */
  async function drawPushButton(recheck) {
    const draw = () => { const b = document.getElementById('pushon'); if (b) b.hidden = S.pushOn !== false; };
    if (recheck) S.pushOn = undefined;
    draw(); if (S.pushOn !== undefined) return;
    S.pushOn = null; const org = S.org.id;
    try {
      const [cfg, { devices }, sub] = await Promise.all([api(O('/push/config')), api(O('/push/devices')), pushReg().then((r) => r?.pushManager.getSubscription()).catch(() => null)]);
      if (org !== S.org.id) return;
      const on = !!sub && 'Notification' in window && Notification.permission === 'granted' && devices.some((d) => d.endpoint_tail === sub.endpoint.slice(-24));
      S.pushOn = on || !cfg.enabled;
    } catch { S.pushOn = undefined; return; }
    draw();
  }
  function shell(content, { flush = false } = {}) {
    const ob = S.org.onboarding || {};
    const sub = S.ent.subscription;
    const banners = [];
    if (S.personal) { /* no billing, trial or verification banners for a private workspace */ }
    else if (!S.me.email_verified) banners.push(['warn', `Please verify your email address (${esc(S.me.email)}) to invite your team and purchase plans.`, '<button class="btn sm ghost" id="resend">Resend email</button>']);
    if (S.personal) { /* skip */ } else if (S.ent.restricted) banners.push(['bad', `Your workspace is <b>${esc((sub?.status || S.org.lifecycle_status).replace(/_/g, ' '))}</b>. Live chat is paused until billing is resolved.`, '<a class="btn sm" href="#/billing">Resolve now</a>']);
    else if (sub && ['past_due', 'grace'].includes(sub.status)) banners.push(['warn', 'Your last payment is overdue. Pay the open invoice to avoid suspension.', '<a class="btn sm" href="#/billing">Pay invoice</a>']);
    if (!S.personal && sub?.status === 'trialing') { const d = Math.max(0, Math.ceil((new Date(sub.trial_ends_at) - Date.now()) / 86400000)); banners.push(['info', `${esc(S.ent.plan.name)} trial — ${d} day${d === 1 ? '' : 's'} left.`, '<a class="btn sm" href="#/billing">Choose a plan</a>']); }
    if (S.org.scheduled_deletion_at) banners.push(['bad', `This workspace will be deleted on ${date(S.org.scheduled_deletion_at)}.`, '<a class="btn sm" href="#/settings">Manage</a>']);
    if (S.usageWarn && !S.personal) banners.push(['warn', esc(S.usageWarn.body), '<a class="btn sm" href="#/billing">Upgrade</a>']);
    root.innerHTML = `<div class="shell"><aside class="side" id="side"><div class="brand"><i>${ic('chat', 17)}</i>${esc(S.org.branding?.dashboard_title || 'Applantics LiveChat')}</div>
${(ob.step || 0) < 10 && can('admin') ? `<a href="#/onboarding" class="side-setup${S.view === 'onboarding' ? ' on' : ''}">${ic('rocket')}<span>Setup guide</span></a>` : ''}
${NAV.map(([h, items]) => `<h6>${h}</h6>${items.filter(([k]) => navVisible(k)).map(([k, i, l]) => `<a href="#/${k}" class="${S.view === k || (k === 'settings' && inSettings()) ? 'on' : ''}">${ic(i)}<span>${l}</span><span class="cnt" id="cnt-${k}" style="display:none"></span></a>`).join('')}`).join('')}
<div class="sidebar-bottom"><a class="workspace-promo" href="#/${S.personal ? 'integrations' : 'billing'}">${ic(S.personal ? 'plug' : 'star', 25)}<strong>${S.personal ? 'Bring it all together' : 'Upgrade to Pro'}</strong><p>${S.personal ? 'Connect your channels. Make every conversation count.' : 'Unlock advanced automation, AI and deeper analytics.'}</p><span>${S.personal ? 'Connect channels' : 'Explore plans'} ${ic('arrow', 15)}</span></a><a class="sidebar-profile" href="#/settings">${avatar(S.me.name, { img: S.me.avatar_url, online: S.member.availability === 'online' })}<span><strong>${esc(S.me.name)}</strong><small>${esc(S.me.email)}</small></span>${ic('chevron', 14)}</a></div>
</aside><div class="main"><div class="top"><button class="btn ghost icon-btn mobile-nav" id="menu" aria-label="Menu">${ic('menu', 18)}</button><span class="workspace-crumb">Workspace <span>/</span> <strong>${esc(NAV.flatMap(([, items]) => items).find(([key]) => key === S.view)?.[2] || 'Settings')}</strong></span>
<div class="dropdown"><button class="btn ghost" id="orgsw">${ic('building')}<span>${esc(S.org.name)}</span>${ic('chevron', 14)}</button><div class="menu" id="orgmenu" style="display:none">${S.orgs.map((o) => `<a href="#" data-org="${o.id}">${o.id === S.org.id ? '✓ ' : ''}${esc(o.name)} <span class="muted small">${esc(o.role)}${o.via_agency ? ' · client' : ''}</span></a>`).join('')}${S.personal ? '' : '<a href="#" id="neworg">＋ New workspace</a>'}</div></div>
${S.personal ? '' : `<span class="tag info">${esc(S.ent.plan?.name || 'Free')}</span>`}<div class="sp"></div>
<button class="btn pushon" id="pushon" title="Get a pop-up on this device for new messages, even with this tab closed" aria-label="Turn on notifications" hidden>${ic('bell', 16)}<span>Turn on notifications</span></button>
<button class="btn ghost icon-btn" id="theme" title="Switch light / dark mode" aria-label="Switch light or dark mode">${ic(document.documentElement.dataset.theme === 'dark' ? 'sun' : 'moon', 17)}</button>
<button class="btn ghost icon-btn" id="snd" title="Message sounds on / off" aria-label="Message sounds on or off">${ic(soundOn() ? 'volume' : 'mute', 17)}</button>
<label class="avail" title="Your availability"><i id="availdot"></i><select id="avail"><option value="online">Online</option><option value="away">Away</option><option value="offline">Offline</option></select></label>
<div class="dropdown"><button class="btn ghost icon-btn bell" id="bell" aria-label="Notifications">${ic('bell', 17)}<span id="bellc"></span></button><div class="menu" id="bellmenu" style="display:none"></div></div>
<div class="dropdown"><button class="btn ghost usr" id="usr">${avatar(S.me.name, { img: S.me.avatar_url, cls: 'xs' })}<span>${esc(S.me.name)}</span>${ic('chevron', 14)}</button><div class="menu" id="usrmenu" style="display:none">${(ob.step || 0) < 10 && can('admin') ? '<a href="#/onboarding">Setup guide</a>' : ''}<a href="#/settings">Account settings</a>${S.me.platform_role && !S.personal ? '<a href="/admin">Platform admin</a>' : ''}<a href="#" id="logout">Log out</a></div></div></div>
${banners.map(([k, t, a]) => `<div class="banner ${k}"><span>${t}</span>${a}</div>`).join('')}
${settingsTabs()}<div class="content ${flush ? 'flush' : ''}" id="content">${content}</div></div>
<div class="scrim" id="scrim"></div>
<nav class="tabbar" aria-label="Main">${TABS.filter(([k]) => navVisible(k)).map(([k, i, l]) => `<a href="#/${k}" class="${S.view === k ? 'on' : ''}">${ic(i, 21)}<span>${l}</span><b class="cnt" id="tcnt-${k}" style="display:none"></b></a>`).join('')}
<button type="button" id="more" class="${TABS.some(([k]) => k === S.view) ? '' : 'on'}">${ic('menu', 21)}<span>More</span></button></nav></div>`;
    const dd = (btn, menu) => { document.getElementById(btn).onclick = (e) => { e.stopPropagation(); const m = document.getElementById(menu); m.style.display = m.style.display === 'none' ? 'block' : 'none'; }; };
    dd('orgsw', 'orgmenu'); dd('usr', 'usrmenu'); dd('bell', 'bellmenu');
    document.getElementById('theme').onclick = (e) => {
      const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = t; localStorage.setItem('al_theme', t);
      e.currentTarget.innerHTML = ic(t === 'dark' ? 'sun' : 'moon', 17);
    };
    document.getElementById('snd').onclick = (e) => {
      const on = !soundOn(); localStorage.setItem('al_sound', on ? 'on' : 'off');
      e.currentTarget.innerHTML = ic(on ? 'volume' : 'mute', 17);
      if (on) chime('in');
    };
    document.addEventListener('click', () => ['orgmenu', 'usrmenu', 'bellmenu'].forEach((m) => { const el = document.getElementById(m); if (el) el.style.display = 'none'; }), { once: true });
    document.querySelectorAll('[data-org]').forEach((a) => a.onclick = async (e) => { e.preventDefault(); await loadOrg(a.dataset.org); location.hash = '#/inbox'; route(); });
    document.getElementById('pushon').onclick = async (e) => {
      const b = e.currentTarget; b.disabled = true;
      try {
        await turnOnPush();
        await api(O('/push/preferences'), { method: 'PATCH', body: { web_push: true } });
        const t = await api(O('/push/test'), { method: 'POST' });
        toast(t.sent ? 'Notifications are on. A test should pop up in a few seconds.' : 'Turned on, but the test could not be sent. See Settings → Desktop notifications.', !t.sent);
        if (S.view === 'settings') views.settings();
      } catch (x) { fail(x); } finally { b.disabled = false; drawPushButton(true); }
    };
    drawPushButton();
    const nw = document.getElementById('neworg'); if (nw) nw.onclick = (e) => { e.preventDefault(); newWorkspace(); };
    document.getElementById('logout').onclick = async (e) => { e.preventDefault(); await api('/api/auth/logout', { method: 'POST' }); localStorage.removeItem('al_org'); location.href = '/login'; };
    const drawer = (open) => { document.getElementById('side').classList.toggle('open', open); document.getElementById('scrim').classList.toggle('on', open); };
    document.getElementById('menu').onclick = () => drawer(!document.getElementById('side').classList.contains('open'));
    document.getElementById('more').onclick = () => drawer(true);
    document.getElementById('scrim').onclick = () => drawer(false);
    document.querySelectorAll('#side a').forEach((a) => a.addEventListener('click', () => drawer(false)));
    const av = document.getElementById('avail'); av.value = S.member.availability || 'online';
    const dot = () => { document.getElementById('availdot').dataset.s = av.value; }; dot();
    av.onchange = async () => { dot(); const t = await api(O('/team')); const me = t.members.find((m) => m.user_id === S.me.id); if (me) await api(O(`/team/${me.id}`), { method: 'PATCH', body: { availability: av.value } }).catch(fail); S.member.availability = av.value; };
    const rs = document.getElementById('resend'); if (rs) rs.onclick = async () => { await api('/api/auth/resend-verification', { method: 'POST' }); toast('Verification email sent.'); };
    loadBell(); navCounts(); refreshTasksDue();
  }
  function navCounts() {
    const set = (k, n) => { for (const id of [`cnt-${k}`, `tcnt-${k}`]) { const el = document.getElementById(id); if (el) { el.textContent = n; el.style.display = n ? '' : 'none'; } } };
    set('inbox', S.unreadConvs.size); set('email', S.unreadEmails.size); set('visitors', S.visitors.size); set('tasks', S.tasksDue || 0); set('calls', S.callsOpen || 0);
  }
  /** Follow-ups due today or overdue (mine): the number beside "Follow-ups". */
  async function refreshTasksDue() {
    try { S.tasksDue = (await api(O(`/tasks?end_of_today=${encodeURIComponent(new Date(new Date().setHours(23, 59, 59, 999)).toISOString())}`))).due; navCounts(); } catch { /* not important */ }
    try { S.callsOpen = (await api(O('/calls?days=1'))).open; navCounts(); } catch { /* not important */ }
  }
  async function loadBell() {
    try {
      const { notifications } = await api(O('/notifications'));
      const unread = notifications.filter((n) => !n.read_at);
      document.getElementById('bellc').textContent = unread.length ? ` ${unread.length}` : '';
      const warn = unread.find((n) => ['usage_limit_warning', 'usage_limit_reached', 'storage_limit_warning'].includes(n.type));
      if (warn && !S.usageWarn) { S.usageWarn = warn; route(); return; }
      document.getElementById('bellmenu').innerHTML = (notifications.slice(0, 15).map((n) => `<a href="${esc(n.action_url || '#')}"><b>${esc(n.title)}</b><br><span class="muted small">${esc(n.body || '')} · ${ago(n.created_at)}</span></a>`).join('') || '<a class="muted">No notifications</a>') + (unread.length ? '<a href="#" id="markread">Mark all as read</a>' : '');
      const mr = document.getElementById('markread'); if (mr) mr.onclick = async (e) => { e.preventDefault(); await api(O('/notifications/read'), { method: 'POST' }); S.usageWarn = null; route(); };
    } catch {}
  }
  function newWorkspace() {
    formModal('Create a new workspace', [{ name: 'name', label: 'Workspace / company name', required: true }], async (b) => {
      const r = await api('/api/orgs', { method: 'POST', body: b });
      S.orgs = (await api('/api/auth/me')).organizations; await loadOrg(r.organization.id); location.hash = '#/onboarding'; route();
    }, 'Create');
  }

  // ------------------------------------------------------------------ router
  function route() {
    const [view = 'overview', param] = location.hash.replace(/^#\/?/, '').split('?')[0].split('/');
    S.view = views[view] && !(S.personal && HIDDEN_PERSONAL.has(view)) ? view : 'overview';
    if (!inInbox()) S.convId = null;
    Promise.resolve(views[S.view](param)).catch(fail);
  }
  const views = {};

  // ------------------------------------------------------------------ onboarding (steps 2-9)
  views.onboarding = async () => {
    const ob = S.org.onboarding || {}; const done = new Set(ob.completed || []);
    const sites = (await api(O('/websites'))).websites; const site = sites[0];
    const steps = [['organization', 'Organisation'], ['website', 'Website'], ['widget', 'Widget'], ['installation', 'Install'], ['team', 'Team'], ...(S.personal ? [] : [['subscription', 'Plan']]), ['first_conversation', 'Test chat']];
    const current = steps.find(([k]) => !done.has(k))?.[0] || 'first_conversation';
    const q = new URLSearchParams(location.hash.split('?')[1] || '');
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const bodies = {
      organization: `<h3>Tell us about your organisation</h3><form id="f">${[{ name: 'name', label: 'Company name', value: S.org.name, required: true },
        { name: 'country', label: 'Country (2-letter code)', value: S.org.country || (navigator.language.split('-')[1] || ''), placeholder: 'LK' },
        { name: 'industry', label: 'Industry', type: 'select', value: S.org.industry, options: [['', 'Select…'], ...['E-commerce', 'SaaS', 'Education', 'Travel', 'Real estate', 'Healthcare', 'Finance', 'Agency', 'Other'].map((x) => [x, x])] },
        { name: 'company_size', label: 'Company size', type: 'select', value: S.org.company_size, options: [['', 'Select…'], ['1', 'Just me'], ['2-10', '2–10'], ['11-50', '11–50'], ['51-200', '51–200'], ['201+', '201+']] },
        { name: 'timezone', label: 'Time zone', value: S.org.timezone !== 'UTC' ? S.org.timezone : tz },
        { name: 'language', label: 'Preferred language', type: 'select', value: S.org.language, options: [['en', 'English'], ['si', 'සිංහල'], ['ta', 'தமிழ்'], ['es', 'Español'], ['fr', 'Français'], ['de', 'Deutsch'], ['ar', 'العربية']] }].map(UI.fieldHtml).join('')}<button class="btn">Continue</button></form>`,
      website: `<h3>Register your website</h3><form id="f">${[{ name: 'name', label: 'Website name', required: true, placeholder: 'My Store' }, { name: 'url', label: 'Website URL', type: 'url', placeholder: 'https://example.com' },
        { name: 'platform', label: 'Website platform', type: 'select', options: [['custom', 'Custom / HTML'], ['wordpress', 'WordPress'], ['woocommerce', 'WooCommerce'], ['shopify', 'Shopify'], ['wix', 'Wix'], ['squarespace', 'Squarespace'], ['webflow', 'Webflow'], ['gtm', 'Google Tag Manager'], ['other', 'Other']] },
        { name: 'category', label: 'Business category', placeholder: 'e.g. Fashion retail' }].map(UI.fieldHtml).join('')}<button class="btn">Continue</button></form>`,
      widget: site ? `<h3>Customise your widget</h3>${widgetForm(site)}` : '',
      installation: site ? `<h3>Install the widget on ${esc(site.name)}</h3><div id="inst"></div>` : '',
      team: `<h3>Invite your team</h3><p class="muted">Invite support agents and managers. You can skip this and do it later.</p><form id="f">${[{ name: 'email', label: 'Email', type: 'email', required: true }, { name: 'role', label: 'Role', type: 'select', options: [['agent', 'Agent'], ['manager', 'Manager'], ['admin', 'Admin']] }].map(UI.fieldHtml).join('')}<div class="row"><button class="btn">Send invitation</button><button type="button" class="btn ghost" id="skip">Skip for now</button></div></form>`,
      subscription: `<h3>Choose how to start</h3><p class="muted">Start a free ${S.org.trial_used ? '' : '14-day '}trial of a paid plan, stay on Free, or subscribe now.</p><div class="row">${S.org.trial_used ? '' : `<button class="btn" id="trial">Start free trial${q.get('plan') ? ` (${esc(q.get('plan'))})` : ' of Professional'}</button>`}<a class="btn ghost" href="#/billing">See all plans</a><button class="btn ghost" id="free">Continue on Free</button></div>`,
      first_conversation: site ? `<h3>Your first conversation</h3><p>Open the preview below and send a message as a visitor. It will appear in your <a href="#/inbox">Inbox</a> in real time — reply from there.</p><p><a class="btn" target="_blank" href="/demo-preview?key=${esc(site.widget_key)}">Open test page ↗</a> <a class="btn ghost" href="#/inbox" id="finish">Go to inbox</a></p>` : '<p>Add a website first.</p>',
    };
    shell(`<h1>Set up your live chat</h1><div class="steps">${steps.map(([k, l], i) => `<span class="${done.has(k) ? 'done' : k === current ? 'on' : ''}">${i + 2}. ${l}</span>`).join('')}</div><div class="card">${bodies[current] || ''}</div>`);
    const f = document.getElementById('f');
    const next = async (step, n) => { await api(O('/onboarding'), { method: 'POST', body: { step, next: n } }); await loadOrg(S.org.id); route(); };
    if (current === 'organization') f.onsubmit = async (e) => { e.preventDefault(); const b = Object.fromEntries(new FormData(f)); for (const k in b) if (!b[k]) delete b[k]; if (b.country) b.country = b.country.toUpperCase(); try { await api(O(), { method: 'PATCH', body: b }); await next('organization', 3); } catch (x) { fail(x); } };
    if (current === 'website') f.onsubmit = async (e) => { e.preventDefault(); const b = Object.fromEntries(new FormData(f)); if (!b.url) delete b.url; try { await api(O('/websites'), { method: 'POST', body: b }); await loadOrg(S.org.id); route(); } catch (x) { fail(x); } };
    if (current === 'widget') bindWidgetForm(site, async () => { await loadOrg(S.org.id); route(); });
    if (current === 'installation') renderInstall(site, document.getElementById('inst'), true);
    if (current === 'team') { f.onsubmit = async (e) => { e.preventDefault(); try { await api(O('/invitations'), { method: 'POST', body: Object.fromEntries(new FormData(f)) }); toast('Invitation sent'); await loadOrg(S.org.id); route(); } catch (x) { fail(x); } }; document.getElementById('skip').onclick = () => next('team', 8); }
    if (current === 'subscription') {
      const t = document.getElementById('trial'); if (t) t.onclick = async () => { try { await api(O('/billing/trial'), { method: 'POST', body: { plan_code: q.get('plan') || undefined } }); await loadOrg(S.org.id); route(); } catch (x) { fail(x); } };
      document.getElementById('free').onclick = () => next('subscription', 9);
    }
    if (current === 'first_conversation') { const fin = document.getElementById('finish'); if (fin) fin.onclick = () => api(O('/onboarding'), { method: 'POST', body: { step: 'first_conversation', next: 10 } }).then(() => loadOrg(S.org.id)); }
  };

  // ------------------------------------------------------------------ inbox
  let listFilter = 'open';
  // Inbox categories (tabs above the list). Facebook & Instagram only shows when there are such chats.
  const INBOX_CATS = [['all', '', 'All'], ['website', 'globe', 'Website'], ['whatsapp', 'whatsapp', 'WhatsApp'], ['email', 'mail', 'Email'], ['social', 'messenger', 'Facebook']];
  let listCat = INBOX_CATS.some(([v]) => v === localStorage.getItem('inboxCat')) ? localStorage.getItem('inboxCat') : 'all';
  // ------------------------------------------------------------------ overview (home)
  const dur = (s) => (s === null || s === undefined ? '—' : s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m`);
  let ovTimer = null;
  views.overview = async () => {
    const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
    const d = await api(O(`/overview?since=${encodeURIComponent(midnight.toISOString())}`));
    if (S.view !== 'overview') return;
    const st = d.stats; const h = new Date().getHours();
    const hello = h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
    // Team members in Sri Lanka (computer set to Sri Lanka time, or Sinhala language) are greeted with ආයුබෝවන්.
    const inLK = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone === 'Asia/Colombo' || (navigator.languages || []).some((l) => /^si\b/i.test(l)); } catch { return false; } })();
    const first = esc((S.me.name || '').split(' ')[0]);
    const kpi = (icon, label, value, sub, { href, alert, live } = {}) => `<${href ? `a href="${href}"` : 'div'} class="kpi${alert ? ' alert' : ''}${live ? ' live' : ''}"><div class="ki">${ic(icon, 18)}</div><div class="kl">${esc(label)}</div><div class="kv">${value}</div>${sub ? `<div class="ks">${sub}</div>` : ''}</${href ? 'a' : 'div'}>`;
    const waitCls = (since) => { const m = (Date.now() - new Date(since)) / 60000; return m >= 15 ? 'b' : m >= 5 ? 'w' : ''; };
    const days = d.trend.map((t, i) => ({ label: i === d.trend.length - 1 ? 'Today' : (dt => `${dt.toLocaleDateString([], { weekday: 'short' })} ${dt.getDate()}`)(new Date(t.from)), value: t.value }));
    const weekTotal = d.trend.reduce((a, t) => a + t.value, 0);

    // New chats per day: one bar per day with its number on top, today highlighted, and a plain-language summary above.
    const activityCard = (days, total, prev) => {
      const busiest = days.reduce((b, p) => (p.value > b.value ? p : b), days[0] || { value: 0 });
      const today = days[days.length - 1]?.value || 0;
      const change = prev ? Math.round(((total - prev) / prev) * 100) : null;
      const trend = prev === undefined || prev === null ? '' : !prev ? (total ? '<span class="chg up">New this week</span>' : '')
        : `<span class="chg ${change > 0 ? 'up' : change < 0 ? 'down' : ''}" title="${num(prev)} chats in the 7 days before">${change > 0 ? '▲' : change < 0 ? '▼' : '='} ${Math.abs(change)}% vs last week</span>`;
      return `<div class="card activity-card"><h3>New chats per day<a class="right small more" href="#/analytics">More reports ${ic('arrow', 14)}</a></h3>
<div class="act-sum"><span><b>${num(total)}</b> chats in the last 7 days</span>${trend}${busiest.value ? `<span>Busiest: <b>${esc(busiest.label === 'Today' ? 'today' : busiest.label)}</b> (${num(busiest.value)})</span>` : ''}<span>Today so far: <b>${num(today)}</b></span></div>
${timeChart(days, { kind: 'bar', color: 'var(--brand)', muted: 'color-mix(in srgb, var(--brand) 38%, var(--surface))', highlight: days.length - 1, values: true, labelHead: 'Day', valueHead: 'New chats', height: innerWidth > 1000 ? 150 : 210 })}</div>`;
    };
    const trafficCard = (src) => {
      const keys = Object.keys(SRC); const tot = (f) => keys.reduce((a, k) => a + (src[k]?.[f] || 0), 0);
      const visits = tot('visits'); const chats = tot('chats'); const pct = (n) => (visits ? Math.round((n / visits) * 100) : 0);
      const rows = keys.filter((k) => src[k]?.visits || src[k]?.chats).sort((a, b) => (src[b].visits - src[a].visits) || (src[b].chats - src[a].chats));
      return `<div class="card sources-card"><h3>Traffic sources<a class="right small more" href="#/visitors">Last 7 days ${ic('arrow', 14)}</a></h3>
<p class="muted chart-subtitle">${num(visits)} visit${visits === 1 ? '' : 's'} · ${num(chats)} chat${chats === 1 ? '' : 's'} from your websites</p>
${visits ? `<div class="src-bar" role="img" aria-label="Share of visits by source">${keys.filter((k) => src[k]?.visits).map((k) => `<span class="src-${k}" style="flex:${src[k].visits}" title="${esc(SRC[k])}: ${num(src[k].visits)} visits (${pct(src[k].visits)}%)"></span>`).join('')}</div>` : ''}
${rows.length ? `<table class="src-table"><thead><tr><th>Source</th><th>Visits</th><th>Share</th><th>Chats</th></tr></thead><tbody>${rows.map((k) => `<tr title="${esc(SRC_HELP[k])}"><td><i class="src-dot src-${k}"></i>${esc(SRC[k])}${k === 'ai' && src.ai.names ? `<small class="ai-names">${esc(Object.entries(src.ai.names).map(([n, c]) => `${n} ${num(c)}`).join(' · '))}</small>` : ''}</td><td>${num(src[k].visits)}</td><td>${pct(src[k].visits)}%</td><td>${num(src[k].chats)}</td></tr>`).join('')}</tbody></table>`
  : '<div class="empty">No visits recorded yet. Sources appear here as people visit your websites that have the chat widget.</div>'}</div>`;
    };
    shell(`<div class="overview-design"><div class="hello"><div><span class="eyebrow">YOUR WORKSPACE, AT A GLANCE</span>${inLK ? `<div class="ayubowan" lang="si"><span class="si">ආයුබෝවන්</span>${first ? `<span class="nm">${first}</span>` : ''}</div>` : ''}<h1>A little clarity. A lot of connection.</h1><p>${inLK ? '' : `${hello}, ${first}. `}Here's how your team is doing today.</p></div>
<div class="right row"><span class="muted small" id="ovUpd">Live · updated just now</span><a class="btn" href="#/inbox">${ic('inbox')}Open inbox</a></div></div>
<div class="kpis">
${kpi('chat', 'Conversations this week', num(weekTotal), `${num(st.open)} open · ${num(st.pending)} pending`, { href: '#/inbox' })}
${kpi('eye', 'Active visitors', num(st.visitors_online), 'Across all your websites', { href: '#/visitors', live: st.visitors_online > 0 })}
${kpi('timer', 'Avg. first reply today', dur(st.avg_first_response_secs), st.avg_first_response_secs === null ? 'No replies yet today' : 'From first message to first answer')}
${kpi('headset', 'Team availability', num(st.agents_online), `${num(st.unassigned)} chats waiting for an agent`, { href: '#/team', alert: st.unassigned > 0 })}
</div>
<div class="ov"><div>
<div class="card reply-card"><h3>Waiting for a reply <span class="tag ${d.waiting.length ? 'warn' : 'ok'}">${d.waiting.length}</span><a class="right small more" href="#/inbox">View all${ic('arrow', 14)}</a></h3>
${d.waiting.length ? `<div class="list">${d.waiting.map((w) => `<a href="#/inbox/${w.id}">${avatar(w.visitor_name || w.visitor_email || 'Visitor')}<div class="grow"><b>${esc(w.visitor_name || w.visitor_email || w.visitor_phone || 'Visitor')}</b><span>${esc(w.preview)}</span>
<span class="sub">${ic('globe', 13)}${esc(w.website_name || '')}<i class="sep"></i>${w.assignee_name ? `${ic('user', 13)}${esc(w.assignee_name)}` : w.tg_assignee ? `${ic('send', 13)}${esc(w.tg_assignee)} (Telegram)` : '<b class="unas">Unassigned</b>'}</span></div>
<span class="wait ${waitCls(w.since)}" title="Waiting since ${esc(new Date(w.since).toLocaleTimeString())}">${ic('clock', 12)}${ago(w.since)}</span></a>`).join('')}</div>`
    : `<div class="empty"><b>${ic('check', 28)}</b>All caught up. Every customer has an answer.</div>`}</div>
${activityCard(days, weekTotal, d.prev_week)}
</div><div>
${trafficCard(d.sources || {})}
<div class="card channels-card"><h3>Your websites<a class="right small more" href="#/websites">Manage${ic('arrow', 14)}</a></h3><p class="muted chart-subtitle">Live customer support across your websites</p>
${d.websites.length ? d.websites.map((w) => `<div class="site"><div class="fav${w.installed_at ? '' : ' warn'}">${ic(w.installed_at ? 'globe' : 'alert', 17)}</div><div class="grow" style="flex:1;min-width:0"><b style="display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(w.name)}</b>
<span class="small muted">${w.installed_at ? (w.visitors_online ? `<span style="color:var(--ok)">● ${w.visitors_online} online now</span>` : 'No visitors right now') : 'Widget not installed yet'}</span></div>
<div class="nums"><div><b>${num(w.open)}</b><span>open</span></div><div><b>${num(w.today)}</b><span>today</span></div></div></div>`).join('') : '<div class="empty">No websites yet. <a href="#/websites">Add your first website</a></div>'}</div>
<div class="card team-card"><h3>Team availability<a class="right small more" href="#/team">Manage${ic('arrow', 14)}</a></h3><p class="muted chart-subtitle">Your support team's current status</p><div class="list">
${d.team.map((t) => `<div>${avatar(t.name, { img: t.avatar_url, online: t.channel === 'dashboard' ? t.online : undefined, cls: 'sm' })}<div class="grow"><b>${esc(t.name)}</b><span>${t.channel === 'telegram' ? 'via Telegram' : `${esc(t.role)} · ${t.online ? 'online' : esc(t.availability || 'offline')}`}</span></div>
<span class="tag ${t.open_chats ? 'info' : ''}">${num(t.open_chats)} open</span></div>`).join('') || '<div class="empty">No team members yet.</div>'}</div></div>
</div></div></div>`);

    // Keep it live: refresh every 30 s while the page is visible, and on new chats/messages.
    clearInterval(ovTimer);
    const started = Date.now();
    ovTimer = setInterval(() => {
      if (S.view !== 'overview') return clearInterval(ovTimer);
      const el = document.getElementById('ovUpd'); if (el) el.textContent = `Live · updated ${ago(new Date(started))} ago`.replace('just now ago', 'just now');
      if (Date.now() - started > 30000 && document.visibilityState === 'visible') views.overview().catch(() => {});
    }, 10000);
  };

  // 💬 Inbox has category tabs (All / Website / WhatsApp / Email / Facebook); 📧 Email opens it on the Email tab.
  views.inbox = async (id) => {
    shell(`<div class="inbox ${id ? 'has-conv' : ''}" id="inbox"><div class="clist-wrap"><div class="clist-head">
<div class="search">${ic('search', 15)}<input id="q" placeholder="${S.view === 'email' ? 'Search emails by name, address or subject' : 'Search by name, email or phone'}"></div>
<div class="cats" id="cats"${S.view === 'email' ? ' style="display:none"' : ''}>${INBOX_CATS.map(([v, icon, l]) => `<button type="button" data-c="${v}" class="${v}"${v === 'social' ? ' hidden' : ''}>${icon ? ic(icon, 14) : ''}<span>${l}</span><i></i></button>`).join('')}</div>
<label class="mbox-pick" id="mboxes" hidden>${ic('mail', 15)}<select id="mbox-sel" aria-label="Mailbox"></select></label>
<div class="chips" id="flt">${[['open', 'Open'], ['mine', 'Mine'], ['unassigned', 'Unassigned'], ['pending', 'Pending'], ['closed', 'Resolved'], ['', 'All']].map(([v, l]) => `<button type="button" data-v="${v}">${l}</button>`).join('')}<button type="button" id="relf" class="rel-chip" hidden title="Emails whose subject or message has one of the website's keywords (Websites & widget → widget settings)">⭐ Related only</button></div></div>
<div class="clist" id="clist"></div></div>
<div class="chat" id="chat"><div class="chat-empty">${ic('chat', 34)}<b>Select a conversation</b><span>Choose a chat from the list to read and reply.</span></div></div><div class="panel-side" id="pside"></div></div>`, { flush: true });
    const chips = document.querySelectorAll('#flt button[data-v]');
    const markChips = () => chips.forEach((b) => b.classList.toggle('on', b.dataset.v === listFilter));
    chips.forEach((b) => { b.onclick = () => { listFilter = b.dataset.v; markChips(); refreshList(); }; });
    markChips();
    const cat = () => (S.view === 'email' ? 'email' : listCat);
    // ⭐ Related only (emails): kept between visits.
    const rel = document.getElementById('relf');
    const drawRel = () => { rel.hidden = cat() !== 'email'; rel.classList.toggle('on', localStorage.getItem('al_mail_related') === '1'); };
    rel.onclick = () => { localStorage.setItem('al_mail_related', localStorage.getItem('al_mail_related') === '1' ? '0' : '1'); drawRel(); refreshList(); };
    drawRel();
    const cats = document.querySelectorAll('#cats button');
    cats.forEach((b) => { b.classList.toggle('on', b.dataset.c === cat());
      b.onclick = () => { listCat = b.dataset.c; localStorage.setItem('inboxCat', listCat);
        if (S.view === 'email' && listCat !== 'email') { location.hash = '#/inbox'; return; }
        cats.forEach((x) => x.classList.toggle('on', x === b)); drawRel(); refreshList(); }; });
    let qt; document.getElementById('q').oninput = () => { clearTimeout(qt); qt = setTimeout(refreshList, 300); };
    await Promise.all([loadList(), id ? openConversation(id) : null]); // list and chat load together
  };
  views.email = (id) => views.inbox(id);
  // Several messages arriving together cause one list reload, not one per message.
  let listTimer = null;
  function refreshList() { clearTimeout(listTimer); return new Promise((ok) => { listTimer = setTimeout(() => loadList().then(ok, ok), 250); }); }
  async function loadList() {
    const el = document.getElementById('clist'); if (!el) return;
    const qs = new URLSearchParams();
    if (['open', 'pending', 'closed'].includes(listFilter)) qs.set('status', listFilter);
    if (listFilter === 'mine') { qs.set('assigned', 'me'); qs.set('status', 'open'); }
    if (listFilter === 'unassigned') { qs.set('assigned', 'unassigned'); qs.set('status', 'open'); }
    const category = S.view === 'email' ? 'email' : listCat; if (category !== 'all') qs.set('category', category); qs.set('with_counts', '1');
    const q =document.getElementById('q')?.value; if (q) qs.set('q', q);
    const relOnly = category === 'email' && localStorage.getItem('al_mail_related') === '1'; if (relOnly) qs.set('related', '1');
    const box = category === 'email' ? localStorage.getItem('al_mail_box') || '' : ''; if (box) qs.set('mailbox_id', box);
    const { conversations, counts, mailboxes } = await api(O(`/conversations?${qs}`));
    // Email: one tab per connected mailbox (All mailboxes · sales@… · info@…), with its open emails.
    const mb = document.getElementById('mboxes');
    if (mb) { const list = category === 'email' && mailboxes ? mailboxes : [];
      if (box && mailboxes && !list.some((m) => m.id === box)) { localStorage.removeItem('al_mail_box'); return loadList(); } // that mailbox was removed
      mb.hidden = list.length < 2;
      const sel = mb.querySelector('select');
      sel.innerHTML = [['', 'All mailboxes', list.reduce((n, m) => n + m.open, 0)], ...list.map((m) => [m.id, m.email, m.open])]
        .map(([v, l, n]) => `<option value="${esc(v)}"${v === box ? ' selected' : ''}>${esc(l)}${n ? ` (${num(n)})` : ''}</option>`).join('');
      sel.onchange = () => { if (sel.value) localStorage.setItem('al_mail_box', sel.value); else localStorage.removeItem('al_mail_box'); refreshList(); }; }
    if (counts) document.querySelectorAll('#cats button').forEach((b) => { const n = counts[b.dataset.c] || 0; b.querySelector('i').textContent = n || '';
      if (b.dataset.c === 'social') b.hidden = !n && category !== 'social'; });
    const statusTag = { open: ['info', 'Open'], pending: ['warn', 'Pending'], closed: ['ok', 'Resolved'] };
    el.innerHTML = conversations.map((c) => { const name = c.visitor_name || c.visitor_email || 'Visitor'; const [k, l] = statusTag[c.status] || ['', c.status];
      return `<a href="#/${S.view === 'email' ? 'email' : 'inbox'}/${c.id}" class="${c.id === S.convId ? 'on' : ''}${S.unreadConvs.has(c.id) || S.unreadEmails.has(c.id) ? ' unread' : ''}${c.related?.length ? ' related' : ''}"${c.related?.length ? ` title="Related: ${esc(c.related.join(', '))}"` : ''}>${avatar(name)}<div class="ct"><b><span>${esc(name)}</span><span class="muted small" style="font-weight:500">${ago(c.last_message_at)}</span></b>
<div class="p">${esc(c.subject || 'New conversation')}</div><div class="meta">${c.related?.length ? `<span class="tag rel">⭐ ${esc(c.related.slice(0, 3).join(', '))}</span>` : ''}${siteTag(c.website_name, c.channel)}${c.status !== 'open' ? `<span class="tag ${k}">${l}</span>` : ''}<span class="tag ${c.assignee_name || c.tg_assignee ? '' : 'warn'}">${c.assignee_name ? `${ic('user', 12)}${esc(c.assignee_name)}` : c.tg_assignee ? `${ic('send', 12)}${esc(c.tg_assignee)}` : 'Unassigned'}</span>${c.bot_active ? `<span class="tag">${ic('bot', 12)}AI</span>` : ''}${c.channel === 'offline_form' ? `<span class="tag">${ic('mail', 12)}Offline</span>` : ''}${c.channel === 'email' ? `<span class="tag info">${ic('mail', 12)}Email</span>` : ''}</div></div></a>`; }).join('')
      || (category === 'whatsapp' ? `<div class="empty"><b>${ic('whatsapp', 28)}</b>No WhatsApp chats here. Messages to your connected WhatsApp numbers appear instantly.</div>`
        : category === 'social' ? `<div class="empty"><b>${ic('messenger', 28)}</b>No Facebook or Instagram messages here.</div>`
        : category === 'all' ? `<div class="empty"><b>${ic('inbox', 28)}</b>No conversations here.</div>`
        : category === 'email' && relOnly ? `<div class="empty"><b>${ic('mail', 28)}</b>No related emails here. Related = the subject or message has one of the website's keywords (Websites & widget → widget settings).</div>`
        : category === 'email'
        ? `<div class="empty"><b>${ic('mail', 28)}</b>No emails yet. Customer emails to your connected mailboxes appear here within a minute.<br><a href="#/integrations">Manage mailboxes</a></div>`
        : `<div class="empty"><b>${ic('inbox', 28)}</b>No conversations here. New chats from your websites appear instantly.</div>`);
  }
  const setStage = (stage, extra = {}) => { const cs = S.convStage; return api(O(`/conversations/${cs.id}/stage`), { method: 'POST', body: { stage, ...extra } })
    .then((r) => { Object.assign(cs, { contact_id: r.contact_id, stage: r.stage, deal_value: r.deal_value }); drawStageBar(); toast(`Moved to ${stageName(r.stage)} in the Sales pipeline`); }).catch(fail); };
  // Typed in the reply box: /interested, /quote 120000, /won 95000 (or 95k), /lost, /new. Not sent to the customer.
  const STAGE_CMDS = { new: 'new', interested: 'interested', int: 'interested', quote: 'quotation', quotation: 'quotation', won: 'won', paid: 'won', lost: 'lost' };
  const stageCommand = (text) => {
    const m = String(text).trim().match(/^\/([a-z]+)(?:\s+(?:rs\.?\s*)?([\d.,]+)\s*([km])?)?\s*$/i);
    if (!m || !STAGE_CMDS[m[1].toLowerCase()]) return null;
    let amount = m[2] ? Number(m[2].replace(/,/g, '')) : null;
    if (amount !== null && m[3]) amount *= m[3].toLowerCase() === 'k' ? 1000 : 1000000;
    return { stage: STAGE_CMDS[m[1].toLowerCase()], amount: Number.isFinite(amount) ? Math.round(amount) : null };
  };
  // Sales stage of the chat's customer, right under the chat header: one click moves them in the Sales pipeline.
  function drawStageBar() {
    const el = document.getElementById('stagebar'); const cs = S.convStage; if (!el || !cs) return;
    el.innerHTML = `<span class="sb-l">${ic('kanban', 14)}<span>Sales</span></span>${STAGES.map(([k, l]) => `<button type="button" class="st-${k}${cs.stage === k ? ' on' : ''}" data-st="${k}">${l}${k === cs.stage && cs.deal_value && ['quotation', 'won'].includes(k) ? ` · ${rs(cs.deal_value)}` : ''}</button>`).join('')}`;
    el.querySelectorAll('button').forEach((b) => { b.onclick = () => {
      const stage = b.dataset.st; if (stage === cs.stage && !['quotation', 'won'].includes(stage)) return;
      const save = (extra = {}) => setStage(stage, extra);
      if (stage === 'quotation' || stage === 'won') formModal(stage === 'won' ? '🎉 Advance paid? Mark as Won' : 'Quotation sent', [{ name: 'deal_value', label: stage === 'won' ? 'Sale amount (Rs)' : 'Quotation amount (Rs)', type: 'number', min: 0, step: '1', value: cs.deal_value ?? '', nullable: true, help: 'Optional. Shows in the Sales pipeline and the sales-by-source report.' }],
        (x) => save(x.deal_value === null || x.deal_value === undefined ? {} : { deal_value: x.deal_value }), stage === 'won' ? 'Mark as Won' : 'Save');
      else save();
    }; });
  }
  /** 📹 New Google Meet, now or at a chosen time: link sent to the customer, and a Join button for the agent. */
  async function meetModal(id, who) {
    const g = await cached('meet', () => api(O('/google-meet')), 30000).catch(() => ({ connected: false }));
    if (!g.connected) return modal('Google Meet is not connected', `<p>${can('admin') ? 'Connect your Google account once, then you can send a meeting link from any chat.' : 'Ask an admin to connect Google Meet in Integrations.'}</p>${can('admin') ? '<a class="btn" href="#/integrations" id="mt-int">Open Integrations</a>' : ''}`, (body, close) => { const a = body.querySelector('#mt-int'); if (a) a.onclick = () => close(); });
    const hour = new Date(); hour.setHours(hour.getHours() + 1, 0, 0, 0);
    modal('Google Meet', `<form id="mt-f"><p>Send a meeting link to <b>${esc(who)}</b></p>
<div class="mt-when"><label class="inline"><input type="radio" name="when" value="now" checked> Start now</label><label class="inline"><input type="radio" name="when" value="later"> Schedule for later</label></div>
<div id="mt-later" hidden><label>Date and time<input type="datetime-local" name="at" value="${localInput(hour)}" min="${localInput(new Date())}"></label><p class="muted small">The customer gets the date, time and link now. You get a reminder 10 minutes before.</p></div>
<button class="btn" id="mt-go">${ic('video', 16)}<span>Create and send</span></button></form>`, (body) => {
      const f = body.querySelector('#mt-f'); const later = () => f.elements.when.value === 'later';
      f.querySelectorAll('[name=when]').forEach((r) => { r.onchange = () => { f.querySelector('#mt-later').hidden = !later(); f.elements.at.required = later(); f.querySelector('#mt-go span').textContent = later() ? 'Schedule and send' : 'Create and send'; }; });
      f.onsubmit = async (e) => {
        e.preventDefault(); const b = f.querySelector('#mt-go'); b.disabled = true;
        try {
          const at = later() ? new Date(f.elements.at.value) : null;
          const r = await api(O(`/conversations/${id}/meet`), { method: 'POST', body: at ? { starts_at: at.toISOString(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone } : {} }); chime('out');
          const p = document.createElement('div');
          const cal = at ? `https://calendar.google.com/calendar/render?${new URLSearchParams({ action: 'TEMPLATE', text: `Google Meet with ${who}`, dates: [at, new Date(+at + 30 * 60000)].map((d) => d.toISOString().replace(/[-:]|\.\d{3}/g, '')).join('/'), details: r.url, location: r.url })}` : '';
          p.innerHTML = `<p>${ic('check', 15)} ${at ? `Scheduled for <b>${esc(r.when)}</b>. The link was added` : 'Link added'} to the chat with <b>${esc(who)}</b>.</p><p class="small"><code style="user-select:all">${esc(r.url)}</code></p>
<div class="row">${at ? `<a class="btn" href="${esc(cal)}" target="_blank" rel="noopener">${ic('clock', 16)}Add to my Google Calendar</a>` : `<a class="btn" href="${esc(r.url)}" target="_blank" rel="noopener">${ic('video', 16)}Join meeting</a>`}</div>
<p class="muted small">${at ? 'You will get a reminder 10 minutes before. It is also in Follow-ups. To join, press Join meeting in this chat.' : ''} Join with the connected Google account, so you can let the customer in.</p>`;
          f.replaceWith(p); if (at) refreshTasksDue();
        } catch (x) { fail(x); b.disabled = false; }
      };
    });
  }
  /** 📄 Quotation / Invoice: opens the ERP form for this customer. The ERP sends the finished PDF back into this chat. */
  async function erpModal(id, who) {
    const g = await cached('erp', () => api(O('/erp')), 15000).catch(() => ({ connected: false }));
    if (!g.connected) return modal('Quotation / Invoice', `<p>Make quotations and invoices in your ERP and send them straight to the customer.</p><p>${can('admin') ? 'Connect the ERP once, then this button works in every chat.' : 'Ask an admin to connect the ERP in Integrations.'}</p>${can('admin') ? '<a class="btn" href="#/integrations" data-x>Connect the ERP</a>' : ''}`, (body, close) => { const a = body.querySelector('[data-x]'); if (a) a.onclick = close; });
    modal('Quotation / Invoice', `<form id="erp-f"><p>For <b>${esc(who)}</b></p>
<div class="mt-when">${[['quotation', 'Quotation'], ['invoice', 'Invoice'], ['custom_bill', 'Custom bill']].map(([v, l], n) => `<label class="inline"><input type="radio" name="kind" value="${v}"${n ? '' : ' checked'}> ${l}</label>`).join('')}</div>
<label>What does the customer need?<textarea name="note" rows="3" maxlength="2000" placeholder="Example: POS system with 1 printer, for a shop in Galle"></textarea></label>
<p class="muted small">The request goes to Chat requests in the ERP. When the document is sent there, the PDF arrives in this chat.</p>
<div class="row"><button class="btn" id="erp-req">Send request to ERP</button><button type="button" class="btn ghost" id="erp-now">Make it myself now</button></div></form>`, (body, close) => {
      const f = body.querySelector('#erp-f'); const kind = () => f.elements.kind.value;
      f.onsubmit = async (e) => {
        e.preventDefault(); const b = f.querySelector('#erp-req'); b.disabled = true;
        try { await api(O(`/conversations/${id}/erp-request`), { method: 'POST', body: { kind: kind(), note: f.elements.note.value } }); close(); toast('Request sent to the ERP'); }
        catch (x) { fail(x); b.disabled = false; }
      };
      f.querySelector('#erp-now').onclick = async () => {
        const w = window.open('', '_blank'); // opened now, so the browser doesn't block it as a pop-up
        try { const r = await api(O(`/conversations/${id}/erp-link`), { method: 'POST', body: { kind: kind() } }); if (w) { w.opener = null; w.location = r.url; } else location.href = r.url; close(); }
        catch (x) { w?.close(); fail(x); }
      };
    });
  }
  async function openConversation(id, keepScroll) {
    S.convId = id; S.unreadConvs.delete(id); S.unreadEmails.delete(id); navCounts();
    document.getElementById('inbox')?.classList.add('has-conv');
    const [d, team, canned] = await Promise.all([api(O(`/conversations/${id}`)), cached('team', () => api(O('/team')).then((r) => r.members), 20000),
      cached('canned', () => api(O('/canned-responses')).then((r) => r.items).catch(() => []))]);
    S.memberNames = Object.fromEntries(team.map((m) => [m.user_id, m.name]));
    const c = d.conversation; const v = d.visitor || {};
    document.querySelectorAll('#clist a').forEach((a) => a.classList.toggle('on', a.getAttribute('href') === `#/inbox/${id}`));
    document.getElementById('chat').innerHTML = `<div class="hd"><a href="#/inbox" class="btn ghost sm mobile-nav">←</a>${avatar(v.name || v.email || v.phone || 'Visitor', { cls: 'sm' })}<b>${esc(v.name || v.email || v.phone || 'Visitor')}</b>${tag(c.status)}${c.channel === 'email' ? `<span class="tag info" title="Replies are sent by email">${ic('mail', 12)}${esc(v.email || 'Email')}</span>` : ''}${siteTag(d.website?.name, c.channel, c.channel === 'whatsapp' && v.phone ? ` ${esc(v.phone)}` : '')}<span class="right"></span>
<select id="asg" style="width:auto"><option value="">Unassigned</option>${team.map((m) => `<option value="${m.user_id}" ${m.user_id === c.assigned_user_id ? 'selected' : ''}>${esc(m.name)}${m.online ? ' 🟢' : ''}</option>`).join('')}</select>
${has('chat_takeover') && can('manager') && c.assigned_user_id && c.assigned_user_id !== S.me.id ? '<button class="btn ghost sm" id="take">Take over</button>' : ''}
${c.status !== 'closed' ? '<button class="btn ghost sm" id="close">Close</button>' : '<button class="btn ghost sm" id="reopen">Reopen</button>'}</div>
<div class="stagebar" id="stagebar"></div><div class="msgs" id="msgs">${d.messages.map(msgHtml).join('')}</div><div class="typing" id="typing"></div>
<div class="composer"><textarea id="reply" rows="1" placeholder="${matchMedia('(max-width:900px)').matches ? 'Message' : 'Type a reply… (Enter to send, Shift+Enter for new line, / for canned responses)'}"></textarea><div class="row"><button type="button" class="btn ghost icon-btn sm" id="attach" title="Send a photo or file (or paste / drop it here)" aria-label="Send a photo or file">${ic('clip', 16)}</button><button type="button" class="btn ghost icon-btn sm" id="meet" title="Create a Google Meet and send the link" aria-label="Create a Google Meet and send the link">${ic('video', 17)}</button><button type="button" class="btn ghost icon-btn sm" id="erpdoc" title="Make a quotation or invoice and send it here" aria-label="Make a quotation or invoice and send it here">${ic('doc', 17)}</button><input type="file" id="afile" hidden multiple accept="image/*,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.zip,.mp3,.m4a,.ogg,.wav,.mp4,.mov"><label class="inline small" style="margin:0"><input type="checkbox" id="note"> Internal note</label><span class="muted small" id="cannedhint"></span><button class="btn right" id="send" aria-label="Send">${ic('send', 16)}<span>Send</span></button></div></div>`;
    const social = { whatsapp: 'WhatsApp', messenger: 'Facebook Messenger', instagram: 'Instagram' }[c.channel];
    const facts = social ? [['Name', v.name], ['Channel', social], ['WhatsApp', v.phone], ['Email', v.email]].filter(([k, val]) => val || k === 'Name')
      : [['Name', v.name], ['Email', v.email], ['WhatsApp', v.phone], ['Location', placeText(v)], ['Online', d.visitor_online ? '🟢 yes' : 'no'], ['Came from', v.source ? srcText(v) : null], ['Current page', v.current_url], ['Referrer', v.referrer], ['Page views', v.page_views], ['Visits', v.visits], ['Browser', (v.user_agent || '').slice(0, 60)]];
    document.getElementById('pside').innerHTML = `<h3>${social ? 'Customer' : 'Visitor'}</h3><div class="kv">${facts.map(([k, val]) => `<div><span>${k}</span><b>${esc(val ?? '—')}</b></div>`).join('')}</div>
<h3 style="margin-top:16px">Tags</h3><input id="tags" value="${esc((c.tags || []).join(', '))}" placeholder="billing, vip">${d.contact ? `<p><a href="#/contacts/${d.contact.id}">Open CRM contact →</a></p>` : ''}
<p><button class="btn ghost sm" id="addtask">${ic('task', 14)}Add follow-up</button></p>
${c.rating ? `<p>Rating: ${'★'.repeat(c.rating)}${'☆'.repeat(5 - c.rating)}</p>` : ''}${v.id && can('manager') ? `<p><button class="btn ghost sm" id="ban">${v.banned ? 'Unban' : 'Ban'} visitor</button></p>` : ''}`;
    S.convStage = { id, contact_id: d.contact?.id || null, stage: d.contact?.stage || 'new', deal_value: d.contact?.deal_value ?? null };
    drawStageBar();
    const msgs = document.getElementById('msgs'); msgs.scrollTop = msgs.scrollHeight;
    const reply = document.getElementById('reply'); if (!keepScroll) reply.focus();
    const send = async () => {
      const body = reply.value.trim(); if (!body) return;
      const cmd = stageCommand(body);
      if (cmd && !canned.some((x) => `/${x.shortcut}` === body)) { reply.value = ''; document.getElementById('cannedhint').innerHTML = ''; return setStage(cmd.stage, cmd.amount !== null ? { deal_value: cmd.amount } : {}); }
      reply.value = ''; reply.style.height = '';
      try { await api(O(`/conversations/${id}/messages`), { method: 'POST', body: { body, is_internal_note: document.getElementById('note').checked } }); chime('out'); } catch (x) { reply.value = body; fail(x); }
    };
    document.getElementById('send').onclick = send;
    document.getElementById('erpdoc').onclick = () => erpModal(id, v.name || v.phone || v.email || 'this customer');
    document.getElementById('meet').onclick = () => meetModal(id, v.name || v.phone || v.email || 'this customer');
    // Photos and files: paperclip, paste (Ctrl+V a screenshot) or drag onto the chat. Each is uploaded, then sent with any typed text.
    const sendFiles = async (list) => {
      const fl = [...list].slice(0, 10); if (!fl.length) return;
      const big = fl.find((f) => f.size > 10 * 1024 * 1024); if (big) return toast(`${big.name} is over 10 MB`);
      const btn = document.getElementById('attach'); btn.disabled = true; toast(`Sending ${fl.length === 1 ? fl[0].name : `${fl.length} files`}…`);
      try {
        const ids = [];
        for (const f of fl) {
          const r = await fetch(O('/files'), { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(f.name || 'photo.png') }, body: f });
          const j = await r.json(); if (!r.ok) throw new Error(j.error?.message || 'Upload failed');
          ids.push({ id: j.file.id });
        }
        const body = reply.value.trim(); reply.value = '';
        await api(O(`/conversations/${id}/messages`), { method: 'POST', body: { body, attachments: ids, is_internal_note: document.getElementById('note').checked } }); chime('out');
      } catch (x) { fail(x); } finally { btn.disabled = false; }
    };
    const af = document.getElementById('afile');
    document.getElementById('attach').onclick = () => af.click();
    af.onchange = () => { const l = [...af.files]; af.value = ''; sendFiles(l); };
    reply.addEventListener('paste', (e) => { if (e.clipboardData?.files?.length) { e.preventDefault(); sendFiles(e.clipboardData.files); } });
    const thread = document.getElementById('msgs').parentElement;
    thread.addEventListener('dragover', (e) => { if (e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); thread.classList.add('dropping'); } });
    thread.addEventListener('dragleave', (e) => { if (!thread.contains(e.relatedTarget)) thread.classList.remove('dropping'); });
    thread.addEventListener('drop', (e) => { if (e.dataTransfer?.files?.length) { e.preventDefault(); thread.classList.remove('dropping'); sendFiles(e.dataTransfer.files); } });
    let tt;
    reply.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } };
    const grow = () => { if (matchMedia('(max-width:900px)').matches) { reply.style.height = 'auto'; reply.style.height = `${Math.min(reply.scrollHeight, 130)}px`; } };
    reply.addEventListener('input', grow);
    reply.oninput = () => {
      const m = reply.value.match(/^\/(\S*)$/);
      const hint = document.getElementById('cannedhint');
      const sm = reply.value.match(/^\/([a-z]*)(\s.*)?$/i);
      const cmds = sm ? ['interested', 'quote', 'won', 'lost'].filter((k) => k.startsWith(sm[1].toLowerCase()) || sm[1].toLowerCase().startsWith(k)) : [];
      if (m || cmds.length) { const hit = m ? canned.filter((x) => x.shortcut.startsWith(m[1])).slice(0, 3) : []; hint.innerHTML = (cmds.length ? `<span class="cmd-hint">${ic('kanban', 12)}${cmds.map((k) => `<b>/${k}${k === 'quote' || k === 'won' ? ' 120000' : ''}</b>`).join(' ')} <span>moves the customer in the Sales pipeline (Enter)</span></span> ` : '') + hit.map((x) => `<a href="#" data-c="${esc(x.id)}">/${esc(x.shortcut)}</a>`).join(' '); hint.querySelectorAll('a').forEach((a) => a.onclick = (e) => { e.preventDefault(); reply.value = canned.find((x) => x.id === a.dataset.c).body; hint.innerHTML = ''; reply.focus(); }); }
      else hint.innerHTML = '';
      S.socket?.emit('typing', { conversation_id: id, typing: true }); clearTimeout(tt); tt = setTimeout(() => S.socket?.emit('typing', { conversation_id: id, typing: false }), 1500);
    };
    const patch = (b) => api(O(`/conversations/${id}`), { method: 'PATCH', body: b }).catch(fail);
    document.getElementById('asg').onchange = (e) => patch({ assigned_user_id: e.target.value || null });
    const cl = document.getElementById('close'); if (cl) cl.onclick = () => patch({ status: 'closed' });
    const ro = document.getElementById('reopen'); if (ro) ro.onclick = () => patch({ status: 'open' });
    const tk = document.getElementById('take'); if (tk) tk.onclick = () => api(O(`/conversations/${id}/takeover`), { method: 'POST' }).catch(fail);
    document.getElementById('tags').onchange = (e) => patch({ tags: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) });
    document.getElementById('addtask').onclick = () => taskModal({ conversation_id: c.id, contact_id: c.contact_id || null, title: `Follow up with ${v.name || v.phone || 'this customer'}` });
    const bn = document.getElementById('ban'); if (bn) bn.onclick = async () => { await api(O(`/visitors/${v.id}/ban`), { method: 'POST', body: { banned: !v.banned } }); toast('Updated'); };
  }
  function msgHtml(m) {
    const cls = m.is_internal_note ? 'note' : m.sender_type;
    const who = m.sender_type === 'agent' ? (m.sender_id ? (S.memberNames?.[m.sender_id] || '') : (m.sender_name ? `${m.sender_name} · via Telegram` : '')) : '';
    const wa = String(m.body || '').match(/https:\/\/wa\.me\/\S+/g) || [];
    const text = wa.length ? String(m.body).replace(/https:\/\/wa\.me\/\S+/g, '').trim() : m.body;
    const waBtns = wa.map((u) => `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;margin-top:8px;padding:6px 12px;border-radius:8px;background:#25D366;color:#fff;font-weight:600;text-decoration:none">💬 WhatsApp</a>`).join(' ');
    const meetUrl = (String(m.body || '').match(/https:\/\/meet\.google\.com\/[a-z0-9-]+/i) || [])[0];
    const files = (m.attachments || []).map((a) => /^image\/(jpeg|png|gif|webp)$/.test(a.type || '')
      ? `<a class="att-img" href="${esc(a.url)}" target="_blank" rel="noopener"><img src="${esc(a.url)}" alt="${esc(a.name)}" loading="lazy"></a>`
      : `<a class="att-file" href="${esc(a.url)}" target="_blank" rel="noopener" download>${ic('clip', 15)}<span><b>${esc(a.name)}</b><small>${a.size >= 1048576 ? `${(a.size / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round((a.size || 0) / 1024))} KB`}</small></span></a>`).join('');
    const body = esc(text).replace(/(^|[\s(])\*(\S(?:[^*\n]*?\S)?)\*(?=$|[\s.,!?:;)])/gm, '$1<b>$2</b>'); // *bold* as in WhatsApp
    return `<div class="m ${cls}">${body}${files ? `<div class="atts">${files}</div>` : ''}${waBtns ? `<div>${waBtns}</div>` : ''}${meetUrl ? `<div><a class="meet-join" href="${esc(meetUrl)}" target="_blank" rel="noopener noreferrer">${ic('video', 15)}Join meeting</a></div>` : ''}<small>${m.sender_type === 'bot' ? '🤖 ' : ''}${who ? `${esc(who)} · ` : ''}${m.is_internal_note ? 'Internal note · ' : ''}${new Date(m.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</small></div>`;
  }
  function inboxOnMessage(conv, msg) {
    if (conv.id === S.convId) {
      const el = document.getElementById('msgs');
      if (el && !el.querySelector(`[data-id="${msg.id}"]`)) { el.insertAdjacentHTML('beforeend', msgHtml(msg).replace('<div ', `<div data-id="${msg.id}" `)); el.scrollTop = el.scrollHeight; }
      document.getElementById('typing').textContent = '';
    }
    refreshList();
  }

  // ------------------------------------------------------------------ website filter (shared by Visitors and Contacts)
  const siteFilter = () => localStorage.getItem('al_v_site') || '';
  const siteSelect = (sitesList, site) => (sitesList.length > 1 ? `<select id="vsite" style="width:auto" aria-label="Website">${[['', 'All websites'], ...sitesList.map((w) => [w.id, w.name])].map(([v, l]) => `<option value="${esc(v)}" ${v === site ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>` : '');
  const bindSiteSelect = (again) => { const vs = document.getElementById('vsite'); if (vs) vs.onchange = () => { localStorage.setItem('al_v_site', vs.value); again(); }; };

  // ------------------------------------------------------------------ visitors
  // Traffic sources (fixed order and color per source; see src/lib/traffic.js and the --src-* colors in app.css).
  const SRC = { organic: 'Organic search', ai: 'AI assistants', meta_ads: 'Facebook / Instagram ads', google_ads: 'Google Ads', social: 'Social media', other_ads: 'Other ads', email: 'Email', referral: 'Other websites', direct: 'Direct', lead_finder: 'Lead finder' };
  const SRC_HELP = { organic: 'Found you on Google or another search engine', ai: 'Clicked a link in an answer from ChatGPT, Gemini, Perplexity, Copilot, Claude or another AI assistant', meta_ads: 'Clicked a paid Facebook or Instagram ad', google_ads: 'Clicked a Google ad', social: 'Clicked a link on Facebook, Instagram, WhatsApp, YouTube, TikTok…', other_ads: 'Clicked an ad on Bing, TikTok, LinkedIn or another network', email: 'Clicked a link in an email', referral: 'Clicked a link on another website', direct: 'Typed your address, used a bookmark, or the source is hidden' };
  const srcKey = (k) => (SRC[k] ? k : 'direct');
  // Visitor location: flag + city, region, country (from the server's IP location database).
  const countryName = (cc) => { try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(cc); } catch { return cc; } };
  const placeText = (v) => (v.country && v.country !== '--' ? [v.city, v.region && v.region !== v.city ? v.region : null, countryName(v.country)].filter(Boolean).join(', ') : null);
  const placeTag = (v) => (v.country && v.country !== '--' ? `<span class="place" title="${esc(placeText(v))}"><span class="cc" title="${esc(countryName(v.country))}">${esc(v.country)}</span><span><b>${esc(v.city || countryName(v.country))}</b>${v.city ? `<small>${esc(v.region && v.region !== v.city ? `${v.region.replace(/ Province$/, '')}, ` : '')}${esc(countryName(v.country))}</small>` : ''}</span></span>` : '<span class="muted small">Unknown</span>');
  const srcText = (v) => [SRC[srcKey(v.source)], v.source_detail && !/^(google ads|facebook)$/i.test(v.source_detail) ? v.source_detail : null, v.utm_campaign ? `campaign “${v.utm_campaign}”` : null].filter(Boolean).join(' · ');
  const srcTag = (v) => { const k = srcKey(v.source); const sub = [v.source_detail && v.source_detail.toLowerCase() !== SRC[k].toLowerCase() ? v.source_detail : null, v.utm_campaign].filter(Boolean).join(' · ');
    return `<span class="src" title="${esc(SRC_HELP[k])}"><i class="src-dot src-${k}"></i><span><b>${esc(SRC[k])}</b>${sub ? `<small>${esc(sub)}</small>` : ''}</span></span>`; };
  // Exactly where a visit came from: the referring page (google.lk, l.facebook.com, chatgpt.com, a blog post…) and the page they landed on.
  const urlParts = (u) => { try { const x = new URL(u); return { host: x.hostname.replace(/^www\./, ''), path: x.pathname, q: x.search, app: x.protocol === 'android-app:' }; } catch { return null; } };
  const APPS = { 'com.google.android.gm': 'Gmail app', 'com.google.android.googlequicksearchbox': 'Google app', 'com.openai.chatgpt': 'ChatGPT app', 'com.google.android.apps.bard': 'Gemini app',
    'com.facebook.katana': 'Facebook app', 'com.facebook.orca': 'Messenger app', 'com.instagram.android': 'Instagram app', 'com.whatsapp': 'WhatsApp app', 'org.telegram.messenger': 'Telegram app', 'com.linkedin.android': 'LinkedIn app' };
  const refShort = (u) => { const r = urlParts(u); if (!r || !r.host) return null; if (r.app) return APPS[r.host] || `${r.host} (app)`; const p = r.path && r.path !== '/' ? r.path.replace(/\/$/, '') : ''; return r.host + (p.length > 40 ? `${p.slice(0, 38)}…` : p); };
  const pagePath = (u) => { const r = urlParts(u); if (!r) return u || ''; const keep = new URLSearchParams(r.q); [...keep.keys()].forEach((k) => { if (!/^utm_|^campaign$/.test(k) || /^utm_(term|matchtype)$/.test(k)) keep.delete(k); }); const q = keep.toString(); return `${r.path || '/'}${q ? `?${q}` : ''}`; };
  const fromTag = (v) => { const k = srcKey(v.source); const ref = refShort(v.referrer);
    const own = ref && v.landing_url && urlParts(v.referrer)?.host === urlParts(v.landing_url)?.host; // came from another page of the same site: the source was kept from earlier
    const exact = own ? null : ref;
    const SOC = { facebook: 'Facebook', instagram: 'Instagram', whatsapp: 'WhatsApp', youtube: 'YouTube', tiktok: 'TikTok', linkedin: 'LinkedIn', x: 'X (Twitter)', pinterest: 'Pinterest', reddit: 'Reddit', telegram: 'Telegram', snapchat: 'Snapchat', threads: 'Threads', viber: 'Viber', line: 'LINE' };
    const sd = k === 'social' && SOC[v.source_detail] ? (exact ? SOC[v.source_detail] : `${SOC[v.source_detail]} (opened in the app)`) : v.source_detail;
    const det = sd && !/^google ads$/i.test(sd) && sd.toLowerCase() !== SRC[k].toLowerCase() && !(exact || '').toLowerCase().includes(sd.toLowerCase()) ? sd : null;
    const aiName = k === 'ai' ? v.source_detail || 'AI assistant' : null; // ChatGPT, Gemini…: the headline, so it is clear which AI sent them
    const kw = v.utm_term ? `${k === 'google_ads' || k === 'other_ads' ? 'Keyword' : 'Term'} “${v.utm_term}”` : '';
    const lines = aiName ? [['AI assistant', exact].filter(Boolean).join(' · '), v.utm_campaign ? `Campaign “${v.utm_campaign}”` : ''].filter(Boolean)
      : [[det, exact].filter(Boolean).join(' · ') || (k === 'direct' ? 'No referring site' : ''), v.utm_campaign ? `Campaign “${v.utm_campaign}”` : '', kw].filter(Boolean);
    return `<span class="src" title="${esc([SRC_HELP[k], v.referrer && !own ? `Came from: ${v.referrer}` : null].filter(Boolean).join('\n'))}"><i class="src-dot src-${k}"></i><span><b>${esc(aiName || SRC[k])}</b>${lines.map((l) => `<small>${esc(l)}</small>`).join('')}</span></span>`; };
  const landTag = (v) => (v.landing_url ? `<a class="vpage" href="${esc(v.landing_url)}" target="_blank" rel="noopener noreferrer" title="${esc(v.landing_url)}">${esc(pagePath(v.landing_url))}</a>` : '<span class="muted small">—</span>');
  const device = (ua) => { if (!ua) return ''; const kind = /iPad|Tablet/i.test(ua) ? 'Tablet' : /Mobi|Android|iPhone/i.test(ua) ? 'Mobile' : 'Computer';
    const os = /Windows/.test(ua) ? 'Windows' : /iPhone|iPad|iOS/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android' : /Mac OS X|Macintosh/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
    const br = /FBAN|FBAV|FB_IAB/.test(ua) ? 'Facebook app' : /Instagram/.test(ua) ? 'Instagram app' : /Edg\//.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Firefox|FxiOS/.test(ua) ? 'Firefox' : /Chrome|CriOS/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : '';
    return [kind, os, br].filter(Boolean).join(' · '); };
  // Location with the device under it (one column instead of two, so the visitors table fits the screen).
  const placeDev = (v) => `<div class="vstack">${placeTag(v)}${v.user_agent ? `<small class="muted">${esc(device(v.user_agent))}</small>` : ''}</div>`;
  // Period tabs: live now, or the visits of today / this week / this month (from local midnight, Monday, the 1st).
  const V_PERIODS = [['now', 'Online now'], ['today', 'Today'], ['week', 'This week'], ['month', 'This month']];
  const periodStart = (p) => { const d = new Date(); d.setHours(0, 0, 0, 0); if (p === 'week') d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); if (p === 'month') d.setDate(1); return d; };
  const vTabs = (per) => `<div class="chips vper" role="tablist" aria-label="Period">${V_PERIODS.map(([k, l]) => `<button role="tab" data-per="${k}" class="${per === k ? 'on' : ''}" aria-selected="${per === k}">${l}</button>`).join('')}</div>`;
  const bindTabs = () => document.querySelectorAll('[data-per]').forEach((b) => b.onclick = () => { localStorage.setItem('al_v_per', b.dataset.per); S.vSrc = null; S.vAi = null; S.vRef = null; views.visitors(); });
  // Which AI assistant sent the visitors: ChatGPT 62 · Gemini 4. Click one to list only its visitors.
  const aiRow = (counts, pick) => { const names = Object.entries(counts || {}).sort((a, b) => b[1] - a[1]); if (!names.length) return '';
    const all = names.reduce((t, [, n]) => t + n, 0);
    return `<div class="ai-row" aria-label="Visitors by AI assistant"><span class="ai-lbl"><i class="src-dot src-ai"></i>Which AI</span>${names.map(([n, c]) => `<button class="src-chip ${pick === n ? 'on' : ''}" data-ai="${esc(n)}" title="Clicked a link in a ${esc(n)} answer">${esc(n)} <b>${num(c)}</b><span class="muted">${Math.round((c / all) * 100)}%</span></button>`).join('')}${pick ? '<button class="src-chip" data-ai="">Show all</button>' : ''}</div>`; };
  // Which other website sent the visitors: blog.example.com 12 · partner.lk 3. Click one to list only its visitors.
  const refName = (v) => v.source_detail || 'Unknown website';
  const refRow = (counts, pick) => { const names = Object.entries(counts || {}).sort((a, b) => b[1] - a[1]); if (!names.length) return '';
    const all = names.reduce((t, [, n]) => t + n, 0);
    return `<div class="ai-row" aria-label="Visitors by referring website"><span class="ai-lbl"><i class="src-dot src-referral"></i>Which website</span>${names.map(([n, c]) => `<button class="src-chip ${pick === n ? 'on' : ''}" data-ref="${esc(n)}" title="Clicked a link on ${esc(n)}">${esc(n)} <b>${num(c)}</b><span class="muted">${Math.round((c / all) * 100)}%</span></button>`).join('')}${pick ? '<button class="src-chip" data-ref="">Show all</button>' : ''}</div>`; };
  const bindRef = (pick, again) => document.querySelectorAll('[data-ref]').forEach((b) => b.onclick = () => { S.vRef = b.dataset.ref && b.dataset.ref !== pick ? b.dataset.ref : null; if (S.vRef) { S.vSrc = null; S.vAi = null; } again(); });
  const bindAi = (pick, again) => document.querySelectorAll('[data-ai]').forEach((b) => b.onclick = () => { S.vAi = b.dataset.ai && b.dataset.ai !== pick ? b.dataset.ai : null; if (S.vAi) { S.vSrc = null; S.vRef = null; } again(); });

  async function visitorHistory(per) {
    const site = localStorage.getItem('al_v_site') || '';
    const from = periodStart(per);
    const [d, sitesList] = await Promise.all([api(O(`/visitors/history?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 60000).toISOString())}${site ? `&website_id=${site}` : ''}`)), api(O('/websites')).then((r) => r.websites)]);
    if (S.view !== 'visitors' || (localStorage.getItem('al_v_per') || 'now') !== per) return;
    const sites = Object.fromEntries(sitesList.map((w) => [w.id, w.name]));
    const pick = S.vSrc && d.sources[S.vSrc] ? S.vSrc : null;
    const aiPick = S.vAi && d.ai?.[S.vAi] ? S.vAi : null;
    const refPick = S.vRef && d.referral?.[S.vRef] ? S.vRef : null;
    const list = refPick ? d.visits.filter((v) => v.source === 'referral' && refName(v) === refPick) : aiPick ? d.visits.filter((v) => v.source === 'ai' && (v.source_detail || 'Other AI') === aiPick) : pick ? d.visits.filter((v) => srcKey(v.source) === pick) : d.visits;
    const total = d.total || 0;
    const chips = Object.keys(SRC).filter((k) => d.sources[k]).map((k) => `<button class="src-chip ${pick === k ? 'on' : ''}" data-src="${k}" title="${esc(SRC_HELP[k])}"><i class="src-dot src-${k}"></i>${esc(SRC[k])} <b>${num(d.sources[k])}</b><span class="muted">${Math.round((d.sources[k] / total) * 100)}%</span></button>`).join('');
    const when = (v) => { const t = new Date(v.at); const time = t.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      return per === 'today' ? time : `<span class="nowrap">${t.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}</span><br><span class="muted small">${time}</span>`; };
    const who = (v) => `<div class="vname">${avatar(v.name || v.email || v.phone || 'Visitor', { online: v.online, cls: 'sm' })}<div class="who"><b>${esc(v.name || v.email || v.phone || `Visitor ${String(v.visitor_id || v.id).slice(0, 6)}`)}</b><span>${v.known ? esc([v.phone, v.email && v.email !== v.name ? v.email : null].filter(Boolean).join(' · ') || 'Known customer') : v.visits > 1 ? `Returning · ${num(v.visits)} visits` : 'New visitor'}${v.online ? ' · <b class="ok-txt">online now</b>' : ''}</span></div></div>`;
    const chatCell = (v) => [v.conversation_id ? `<a class="btn ghost sm" href="#/inbox/${v.conversation_id}">${ic('chat', 14)}Chat</a>` : '', v.whatsapp_url ? `<a class="btn sm wa" href="${esc(v.whatsapp_url)}" target="_blank" rel="noopener" title="Message ${esc(v.phone)} on WhatsApp">${ic('whatsapp', 14)}</a>` : '', v.contact_id ? `<a class="btn ghost sm" href="#/contacts/${v.contact_id}" title="Open CRM contact">${ic('user', 14)}</a>` : ''].join(' ');
    const label = V_PERIODS.find(([k]) => k === per)[1].toLowerCase();
    shell(`<div class="row"><h1>Visitors</h1><span class="right muted">${num(total)} visit${total === 1 ? '' : 's'} · ${num(d.visitors)} visitor${d.visitors === 1 ? '' : 's'} ${esc(label)}</span></div>
<div class="row vfilter" style="margin-bottom:12px">${vTabs(per)}${siteSelect(sitesList, site)}</div>
${chips ? `<div class="src-chips" aria-label="Visits by source">${chips}${pick ? '<button class="src-chip" data-src="">Show all</button>' : ''}</div>` : ''}
${aiRow(d.ai, aiPick)}
${refRow(d.referral, refPick)}
<div class="vtable">${table([['When', when], ['Visitor', who], ['Came from', fromTag], ['Landed on', (v) => `<div class="vstack">${landTag(v)}${sitesList.length > 1 && !site && sites[v.website_id] ? `<small class="muted">${esc(sites[v.website_id])}</small>` : ''}</div>`], ['Location', placeDev], ['', chatCell]], list,
      { empty: `No visits ${label} yet.` })}</div>
${d.total > d.visits.length ? `<p class="muted small">Showing the latest ${num(d.visits.length)} of ${num(d.total)} visits. The source counts above include all of them.</p>` : ''}
<p class="muted small"><b>Came from</b> shows the exact website or app that sent the visitor. <b>Direct</b> means they typed your address, used a bookmark, or the app hid where they came from. Google's AI answers count as Organic search, because Google sends those visitors from google.com.</p>`);
    bindTabs();
    bindSiteSelect(() => views.visitors());
    document.querySelectorAll('[data-src]').forEach((b) => b.onclick = () => { S.vSrc = b.dataset.src && b.dataset.src !== pick ? b.dataset.src : null; S.vAi = null; S.vRef = null; visitorHistory(per); });
    bindAi(aiPick, () => visitorHistory(per)); bindRef(refPick, () => visitorHistory(per));
  }

  views.visitors = async () => {
    const per = localStorage.getItem('al_v_per') || 'now';
    if (per !== 'now') return visitorHistory(per);
    const d = await api(O('/visitors'));
    if (S.view !== 'visitors' || (localStorage.getItem('al_v_per') || 'now') !== 'now') return; // left the page while loading
    const sitesList = (await api(O('/websites'))).websites;
    const sites = Object.fromEntries(sitesList.map((w) => [w.id, w.name]));
    d.visitors.forEach((v) => { if (!S.visitors.has(v.id)) S.visitors.set(v.id, { visitor_id: v.id }); });
    const site = sites[siteFilter()] ? siteFilter() : '';
    if (site) d.visitors = d.visitors.filter((v) => v.website_id === site); // one website: everything below counts only its visitors
    const onlyKnown = localStorage.getItem('al_v_known') === '1';
    const alertsOn = localStorage.getItem('al_known_alert') !== 'off';
    const aiNow = {}; d.visitors.filter((v) => v.source === 'ai').forEach((v) => { const n = v.source_detail || 'Other AI'; aiNow[n] = (aiNow[n] || 0) + 1; });
    const aiPick = S.vAi && aiNow[S.vAi] ? S.vAi : null;
    const refNow = {}; d.visitors.filter((v) => v.source === 'referral').forEach((v) => { const n = refName(v); refNow[n] = (refNow[n] || 0) + 1; });
    const refPick = S.vRef && refNow[S.vRef] ? S.vRef : null;
    const list = (onlyKnown ? d.visitors.filter((v) => v.known) : d.visitors).filter((v) => !aiPick || (v.source === 'ai' && (v.source_detail || 'Other AI') === aiPick))
      .filter((v) => !refPick || (v.source === 'referral' && refName(v) === refPick));
    const known = d.visitors.filter((v) => v.known).length;
    const srcSummary = (vs) => { if (!vs.length) return ''; const c = {}; vs.forEach((v) => { const k = srcKey(v.source); c[k] = (c[k] || 0) + 1; });
      return `<div class="src-chips" aria-label="Visitors online by source">${Object.keys(SRC).filter((k) => c[k]).map((k) => `<span class="src-chip" title="${esc(SRC_HELP[k])}"><i class="src-dot src-${k}"></i>${esc(SRC[k])} <b>${num(c[k])}</b></span>`).join('')}</div>`; };
    const who = (v) => `<div class="vname">${avatar(v.name || v.email || v.phone || 'Visitor', { online: true, cls: 'sm' })}<div class="who"><b>${esc(v.name || v.email || v.phone || `Visitor ${v.id.slice(0, 6)}`)}</b>${v.known ? `<span>${[v.phone, v.email && v.email !== v.name ? v.email : null].filter(Boolean).map(esc).join(' · ') || 'Known customer'}</span>` : `<span>${v.visits > 1 ? `Returning · visit ${num(v.visits)}` : 'New visitor'}</span>`}</div></div>`;
    const badges = (v) => [v.known ? `<span class="tag known">${ic('star', 12)}Known</span>` : '', v.chats ? `<span class="tag" title="Last chat ${esc(dt(v.last_chat_at))}">${ic('history', 12)}${num(v.chats)} chat${v.chats === 1 ? '' : 's'}</span>` : ''].join(' ');
    const acts = (v) => `<div class="vacts">${v.open_conversation_id ? `<a class="btn ghost sm" href="#/inbox/${v.open_conversation_id}">${ic('chat', 14)}Open chat</a>` : `<button class="btn sm" data-inv="${v.id}">${ic('chat', 14)}Invite to chat</button>`}${v.whatsapp_url ? `<a class="btn sm wa" href="${esc(v.whatsapp_url)}" target="_blank" rel="noopener" title="Message ${esc(v.phone)} on WhatsApp">${ic('whatsapp', 14)}</a>` : ''}${v.email ? `<a class="btn ghost sm" href="mailto:${esc(v.email)}" title="Email ${esc(v.email)}">${ic('mail', 14)}</a>` : ''}${v.contact_id ? `<a class="btn ghost sm" href="#/contacts/${v.contact_id}" title="Open CRM contact">${ic('user', 14)}</a>` : ''}</div>`;
    shell(`<div class="row"><h1>Live visitors</h1><span class="right muted">${d.visitors.length} online${known ? ` · ${known} known` : ''}${d.limit !== null ? ` · plan tracks up to ${num(d.limit)} concurrently` : ''}</span></div>
<div class="row vfilter" style="margin-bottom:12px">${vTabs('now')}${siteSelect(sitesList, site)}<label class="inline small" style="margin:0"><input type="checkbox" id="vk" ${onlyKnown ? 'checked' : ''}> Known customers only</label><label class="inline small" style="margin:0"><input type="checkbox" id="va" ${alertsOn ? 'checked' : ''}> Sound when a known customer arrives</label></div>
${srcSummary(d.visitors)}
${aiRow(aiNow, aiPick)}
${refRow(refNow, refPick)}
<div class="vtable">${table([['Visitor', (v) => `${who(v)}${badges(v).trim() ? `<div class="vbadges">${badges(v)}</div>` : ''}`], ['Came from', fromTag],
      ['Now on', (v) => `<div class="vstack"><span class="vpage" title="${esc(v.current_url)}">${esc(v.current_title || (v.current_url || '').replace(/^https?:\/\/(www\.)?/, '').replace(/[?#].*$/, '') || '')}</span><small class="muted">${[v.landing_url ? `Landed on ${landTag(v)}` : '', v.page_views ? `${num(v.page_views)} page${v.page_views === 1 ? '' : 's'}` : '', v.online_since ? `online ${ago(new Date(v.online_since).toISOString())}` : '', site ? '' : esc(sites[v.website_id] || '')].filter(Boolean).join(' · ')}</small></div>`],
      ['Location', placeDev], ['', acts]], list,
      { empty: onlyKnown && d.visitors.length ? 'None of the visitors online right now are known customers. Visitors become known when they share their name, email or WhatsApp number in the chat.' : 'No visitors are on your websites right now. This list updates in real time.' })}</div>
<p class="muted small">Location is approximate, from the visitor's internet address (<a href="https://db-ip.com" target="_blank" rel="noopener">IP Geolocation by DB-IP</a>).</p>
<p class="muted small">Visitors become <b>known</b> when they share their name, email or WhatsApp number in the chat. Anonymous visitors can only be reached with <b>Invite to chat</b> while they are on your website.</p>`);
    bindTabs(); bindAi(aiPick, () => views.visitors()); bindRef(refPick, () => views.visitors()); bindSiteSelect(() => views.visitors());
    document.getElementById('vk').onchange = (e) => { localStorage.setItem('al_v_known', e.target.checked ? '1' : '0'); views.visitors(); };
    document.getElementById('va').onchange = (e) => { localStorage.setItem('al_known_alert', e.target.checked ? 'on' : 'off'); toast(e.target.checked ? 'You will hear a sound when a known customer arrives' : 'Known-customer sound off'); };
    document.querySelectorAll('[data-inv]').forEach((b) => b.onclick = () => formModal('Send a proactive invitation', [{ name: 'message', label: 'Message', type: 'textarea', value: 'Hi! 👋 Can we help you with anything?' }], (x) => api(O(`/visitors/${b.dataset.inv}/invite`), { method: 'POST', body: x }).then(() => toast('Invitation sent')), 'Send'));
  };

  // ------------------------------------------------------------------ sales pipeline + follow-ups
  const STAGES = [['new', 'New lead'], ['interested', 'Interested'], ['quotation', 'Quotation sent'], ['won', 'Won'], ['lost', 'Lost']];
  const stageName = (k) => (STAGES.find(([s]) => s === k) || STAGES[0])[1];
  const rs = (n) => (n || n === 0 ? `Rs ${Number(n).toLocaleString('en-LK', { maximumFractionDigits: 0 })}` : '');
  const localInput = (d) => { const x = new Date(d); x.setMinutes(x.getMinutes() - x.getTimezoneOffset()); return x.toISOString().slice(0, 16); };
  const tomorrow10 = () => { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(10, 0, 0, 0); return d; };
  const dueText = (iso) => { const d = new Date(iso); const t = new Date(); const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime(); const diff = Math.round((day(d) - day(t)) / 86400000);
    const tm = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); return diff === 0 ? `Today ${tm}` : diff === 1 ? `Tomorrow ${tm}` : diff === -1 ? `Yesterday ${tm}` : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${tm}`; };
  const dueCls = (t) => (t.done ? 'done' : new Date(t.due_at) < new Date() ? 'late' : new Date(t.due_at).toDateString() === new Date().toDateString() ? 'today' : '');

  /** Add (or edit) a follow-up reminder. */
  async function taskModal(pre = {}, after) {
    const team = (await api(O('/team')).catch(() => ({ members: [] }))).members || [];
    const fields = [{ name: 'title', label: 'What to do', value: pre.title || '', required: true, placeholder: 'Call about the quotation' },
      { name: 'due', label: 'When', type: 'datetime-local', value: localInput(pre.due_at || tomorrow10()), required: true },
      ...(team.length > 1 ? [{ name: 'assigned_user_id', label: 'Who', type: 'select', value: pre.assigned_user_id || S.me.id, options: team.filter((m) => m.status !== 'invited').map((m) => [m.user_id, m.user_id === S.me.id ? `${m.name} (me)` : m.name]) }] : [])];
    formModal(pre.id ? 'Edit follow-up' : 'Add a follow-up reminder', fields, async (x) => {
      const body = { title: x.title, due_at: new Date(x.due).toISOString(), ...(x.assigned_user_id ? { assigned_user_id: x.assigned_user_id } : {}) };
      if (pre.id) await api(O(`/tasks/${pre.id}`), { method: 'PATCH', body });
      else await api(O('/tasks'), { method: 'POST', body: { ...body, contact_id: pre.contact_id || null, conversation_id: pre.conversation_id || null } });
      toast(pre.id ? 'Follow-up updated' : `Reminder set for ${dueText(body.due_at)}`); refreshTasksDue(); after?.();
    }, pre.id ? 'Save' : 'Add reminder');
  }
  const taskRow = (t, opts = {}) => `<div class="task ${dueCls(t)}" data-t="${t.id}"><button class="tk" data-done="${t.id}" title="${t.done ? 'Mark as not done' : 'Mark as done'}" aria-label="${t.done ? 'Mark as not done' : 'Mark as done'}">${t.done ? ic('check', 14) : ''}</button>
<div class="grow"><b>${esc(t.title)}</b><span>${ic('clock', 12)}${esc(dueText(t.due_at))}${!opts.noContact && t.contact_id ? ` · <a href="#/contacts/${t.contact_id}">${esc(t.contact_name || t.contact_phone || 'Contact')}</a>` : ''}${t.assigned_name && t.assigned_user_id !== S.me.id ? ` · ${esc(t.assigned_name)}` : ''}</span></div>
<button class="btn ghost sm icon-btn" data-edit="${t.id}" title="Change" aria-label="Change">${ic('settings', 14)}</button></div>`;
  function bindTasks(root, list, reload) {
    root.querySelectorAll('[data-done]').forEach((b) => b.onclick = async () => { const t = list.find((x) => x.id === b.dataset.done); await api(O(`/tasks/${t.id}`), { method: 'PATCH', body: { done: !t.done } }).catch(fail); if (!t.done) toast('Done ✓'); refreshTasksDue(); reload(); });
    root.querySelectorAll('[data-edit]').forEach((b) => b.onclick = () => { const t = list.find((x) => x.id === b.dataset.edit);
      modal('Follow-up', `<p><b>${esc(t.title)}</b><br><span class="muted">${esc(dueText(t.due_at))}</span></p><div class="row"><button class="btn" id="te">Change</button><button class="btn ghost" id="tp">Postpone 1 day</button><button class="btn danger" id="td">Delete</button></div>`, (body, close) => {
        body.querySelector('#te').onclick = () => { close(); taskModal(t, reload); };
        body.querySelector('#tp').onclick = async () => { await api(O(`/tasks/${t.id}`), { method: 'PATCH', body: { due_at: new Date(Date.parse(t.due_at) + 86400000).toISOString() } }).catch(fail); close(); refreshTasksDue(); reload(); };
        body.querySelector('#td').onclick = async () => { await api(O(`/tasks/${t.id}`), { method: 'DELETE' }).catch(fail); close(); refreshTasksDue(); reload(); };
      }); });
  }

  views.tasks = async () => {
    const scope = localStorage.getItem('al_task_scope') === 'all' ? 'all' : 'mine';
    const [{ tasks }, { tasks: done }] = await Promise.all([api(O(`/tasks?scope=${scope}`)), api(O(`/tasks?scope=${scope}&status=done`))]);
    if (S.view !== 'tasks') return;
    const now = new Date(); const endToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
    const groups = [['Overdue', tasks.filter((t) => new Date(t.due_at) < now)], ['Today', tasks.filter((t) => new Date(t.due_at) >= now && new Date(t.due_at) <= endToday)], ['Coming up', tasks.filter((t) => new Date(t.due_at) > endToday)]];
    shell(`<div class="row"><h1>Follow-ups</h1><span class="right"></span><select id="tscope" style="width:auto"><option value="mine">My follow-ups</option><option value="all" ${scope === 'all' ? 'selected' : ''}>Everyone's</option></select><button class="btn" id="tadd">${ic('plus', 16)}Add follow-up</button></div>
<p class="muted">Reminders to call or message a customer. When one is due you get a 🔔 notification and an email. Add one from any chat or contact.</p>
${groups.filter(([, l]) => l.length).map(([h, l]) => `<div class="card tasks-card"><h3>${h} <span class="tag ${h === 'Overdue' ? 'warn' : ''}">${l.length}</span></h3>${l.map((t) => taskRow(t)).join('')}</div>`).join('') || `<div class="card"><div class="empty"><b>${ic('check', 28)}</b>No follow-ups waiting. Add one from a chat or a contact so nobody is forgotten.</div></div>`}
${done.length ? `<details class="card tasks-card"><summary><b>Done</b> <span class="muted small">(last ${done.length})</span></summary>${done.map((t) => taskRow(t)).join('')}</details>` : ''}`);
    document.getElementById('tscope').onchange = (e) => { localStorage.setItem('al_task_scope', e.target.value); views.tasks(); };
    document.getElementById('tadd').onclick = () => taskModal({}, () => views.tasks());
    bindTasks(document.getElementById('content'), [...tasks, ...done], () => views.tasks());
  };

  /** "Need call": customers who answered the WhatsApp call offer with a time that suits them, by day. */
  views.calls = async () => {
    const days = Number(localStorage.getItem('al_calls_days')) || 14;
    const d = await api(O(`/calls?days=${days}`));
    if (S.view !== 'calls') return;
    S.callsOpen = d.open; navCounts();
    const dayKey = (iso) => { const x = new Date(iso); return `${x.getFullYear()}-${x.getMonth()}-${x.getDate()}`; };
    const today = dayKey(new Date().toISOString()); const yday = dayKey(new Date(Date.now() - 86400000).toISOString());
    const groups = [];
    for (const c of d.calls) { const k = dayKey(c.created_at); let g = groups.find((x) => x.k === k); if (!g) groups.push(g = { k, label: k === today ? 'Today' : k === yday ? 'Yesterday' : new Date(c.created_at).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'short' }), list: [] }); g.list.push(c); }
    const row = (c) => `<div class="task-row ${c.done ? 'done' : ''}" style="display:flex;gap:12px;align-items:center;flex-wrap:wrap;padding:10px 0;border-bottom:1px solid var(--line,#eee)">
<input type="checkbox" data-call="${esc(c.id)}" ${c.done ? 'checked' : ''} title="Called">
<div class="grow" style="flex:1;min-width:220px"><b>${esc(c.free_time)}</b><br><span class="muted small">${esc(new Date(c.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))} · <span class="tag">${esc(c.website || 'WhatsApp')}</span> · ${esc(c.name || 'Customer')}</span></div>
${c.phone ? `<a class="btn sm" href="tel:${esc(c.phone)}">${ic('phone', 14)}${esc(c.phone)}</a>` : ''}
${c.conversation_id ? `<a class="btn ghost sm" href="#/inbox/${esc(c.conversation_id)}">${ic('chat', 14)}Chat</a>` : ''}</div>`;
    shell(`<div class="row"><h1>Need call</h1><span class="right"></span><select id="cdays" style="width:auto">${[[1, 'Today'], [7, 'Last 7 days'], [14, 'Last 14 days'], [30, 'Last 30 days'], [90, 'Last 90 days']].map(([v, l]) => `<option value="${v}" ${v === days ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
<p class="muted">Customers who answered the WhatsApp call offer with a time that suits them. Tick a call when it is done. Switch the call offer on per website in the widget settings.</p>
${groups.map((g) => `<div class="card tasks-card"><h3>${esc(g.label)} <span class="tag ${g.list.some((c) => !c.done) ? 'warn' : ''}">${g.list.filter((c) => !c.done).length} to call</span></h3>${g.list.map(row).join('')}</div>`).join('') || `<div class="card"><div class="empty"><b>${ic('phone', 28)}</b>No call requests yet. They appear here when a customer answers the call offer on WhatsApp.</div></div>`}`);
    document.getElementById('cdays').onchange = (e) => { localStorage.setItem('al_calls_days', e.target.value); views.calls(); };
    document.querySelectorAll('[data-call]').forEach((cb) => { cb.onchange = async () => { try { await api(O(`/tasks/${cb.dataset.call}`), { method: 'PATCH', body: { done: cb.checked } }); views.calls(); } catch (x) { fail(x); } }; });
  };

  /** Customer list for a Facebook / Instagram Custom Audience: leads who did not buy yet (to retarget), or won customers (to exclude them). */
  async function facebookAudience() {
    const sites = await api(O('/websites')).then((r) => r.websites).catch(() => []);
    const site0 = sites.some((w) => w.id === localStorage.getItem('al_fba_site')) ? localStorage.getItem('al_fba_site') : '';
    modal('Export for Facebook ads', `<p class="muted small">Download your leads as a customer list for Facebook and Instagram ads. Facebook matches them by phone number and email, so you can show ads to people who chatted but did not buy yet.</p>
<div class="fba-pick">${STAGES.map(([k, l]) => `<label class="inline"><input type="checkbox" value="${k}" ${k !== 'won' ? 'checked' : ''}> ${esc(l)}</label>`).join('')}</div>
${sites.length > 1 ? `<label>Website<select id="fba-site">${[['', 'All websites'], ...sites.map((w) => [w.id, w.name])].map(([v, l]) => `<option value="${esc(v)}" ${v === site0 ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select><span class="muted small">People who came from this website, or chatted on it. Make one list per website and use it with that website's ads.</span></label>` : ''}
<label>Leads added in<select id="fba-days"><option value="0">All time</option><option value="30">The last 30 days</option><option value="90">The last 90 days</option><option value="180">The last 6 months</option><option value="365">The last 12 months</option></select></label>
<p class="small" id="fba-n"></p>
<div class="row"><a class="btn" id="fba-go" href="#" download>${ic('arrow', 16)}Download list</a></div>
<details class="small fba-help"><summary>How to use it in Facebook Ads Manager</summary><ol>
<li>Open <b>Ads Manager → Audiences → Create audience → Custom audience</b>, choose <b>Customer list</b>.</li>
<li>Upload this file. Facebook reads the columns by itself (email, phone, first name, last name, country). The list is matched privately; Facebook does not see it as plain text.</li>
<li>Name it with the website, e.g. <i>possystem.lk – leads not converted</i>, and choose it under <b>Audience</b> in your ad set.</li>
<li>Also download <b>Won</b> on its own and add it under <b>Exclude</b>, so customers who already bought do not see the ad.</li>
</ol><p class="muted">Facebook needs at least about 100 matched people before it shows ads to a list. Website visitors who never shared a phone or email are reached with your Meta Pixel instead: <b>Custom audience → Website</b>, include visitors whose <b>URL contains</b> the website (e.g. possystem.lk), and exclude people who triggered <b>Lead</b> on it. The chat also adds a <b>website</b> value to every Lead and Contact event, so one Pixel on several websites still tells them apart.</p></details>`, (body) => {
      const go = body.querySelector('#fba-go'); const n = body.querySelector('#fba-n');
      let seq = 0;
      const upd = () => { const st = [...body.querySelectorAll('.fba-pick input:checked')].map((i) => i.value); const days = body.querySelector('#fba-days').value; const site = body.querySelector('#fba-site')?.value || '';
        localStorage.setItem('al_fba_site', site);
        const qs = `stages=${st.join(',')}&days=${days}${site ? `&website_id=${encodeURIComponent(site)}` : ''}`;
        go.href = O(`/facebook-audience.csv?${qs}`); go.classList.toggle('disabled', !st.length); go.style.pointerEvents = st.length ? '' : 'none';
        if (!st.length) { n.textContent = 'Choose at least one stage.'; return; }
        const my = ++seq; n.textContent = 'Counting…';
        api(O(`/facebook-audience.csv?${qs}&count=1`)).then((r) => { if (my === seq) n.innerHTML = `<b>${num(r.size)}</b> ${r.size === 1 ? 'person' : 'people'} with a phone number or email will be in the file.`; }).catch(() => { if (my === seq) n.textContent = ''; }); };
      body.querySelectorAll('input,select').forEach((i) => { i.onchange = upd; }); upd();
      go.onclick = () => setTimeout(() => toast('List downloaded. Upload it in Facebook Ads Manager as a Customer list.'), 300);
    });
  }
  views.pipeline = async () => {
    const days = Number(localStorage.getItem('al_pipe_days') || 30); const q = S.pipeQ || '';
    const [d, { rules }, waNums] = await Promise.all([api(O(`/pipeline?days=${days}${q ? `&q=${encodeURIComponent(q)}` : ''}`)), api(O('/sales-automation')).catch(() => ({ rules: null })),
      can('admin') ? api(O('/whatsapp')).then((r) => r.items.filter((n) => n.is_active !== false)).catch(() => []) : []]);
    if (S.view !== 'pipeline') return;
    const rep = d.report; const keys = [...Object.keys(SRC), 'none'].filter((k) => rep[k]);
    const name = (k) => (k === 'none' ? 'WhatsApp, email or added by hand' : SRC[k]);
    const tot = keys.reduce((a, k) => ({ leads: a.leads + rep[k].leads, won: a.won + rep[k].won, value: a.value + rep[k].won_value }), { leads: 0, won: 0, value: 0 });
    const LS = { hot: '🔥', warm: '🌤', cold: '❄️' };
    const scoreTag = (x) => (x ? `<span class="lscore ls-${x.label}" title="${esc(`Lead score ${x.score}/100: ${x.reasons.join(', ')}`)}">${LS[x.label]} ${x.score}</span>` : '');
    const sortBy = localStorage.getItem('al_pipe_sort') || 'latest';
    if (sortBy === 'score') for (const s of Object.values(d.stages)) s.contacts.sort((a, b) => (b.lead_score?.score ?? -1) - (a.lead_score?.score ?? -1));
    const card = (c) => `<div class="pcard" draggable="true" data-c="${c.id}"><div class="pn-row"><a href="#/contacts/${c.id}" class="pn">${esc(c.name || c.phone || c.email || 'Customer')}</a>${scoreTag(c.lead_score)}</div>
${c.name && c.phone ? `<span class="pp">${esc(c.phone)}</span>` : ''}
<div class="pmeta">${c.source ? `<span class="src-mini" title="${esc(SRC_HELP[srcKey(c.source)])}"><i class="src-dot src-${srcKey(c.source)}"></i>${esc(SRC[srcKey(c.source)])}${c.utm_campaign ? ` · ${esc(c.utm_campaign)}` : ''}${c.utm_term ? ` · “${esc(c.utm_term)}”` : ''}</span>` : ''}${c.deal_value ? `<b class="pv">${rs(c.deal_value)}</b>` : ''}</div>
${c.next_task ? `<div class="pt ${dueCls(c.next_task)}">${ic('clock', 12)}${esc(dueText(c.next_task.due_at))} · ${esc(c.next_task.title)}</div>` : ''}
<select class="pmove" aria-label="Move to stage">${STAGES.map(([k, l]) => `<option value="${k}">${l}</option>`).join('')}</select></div>`;
    shell(`<div class="row"><h1>Sales pipeline</h1><span class="right"></span>${can('manager') ? `<button class="btn ghost" id="fbaud" title="Download a customer list to show Facebook / Instagram ads to leads who did not buy yet">${ic('users', 16)}Export for Facebook ads</button>` : ''}<select id="psort" style="width:auto" title="Order of the cards in each column"><option value="latest" ${sortBy === 'latest' ? 'selected' : ''}>Latest first</option><option value="score" ${sortBy === 'score' ? 'selected' : ''}>🔥 Hottest first</option></select><input id="pq" type="search" placeholder="Search name or phone" value="${esc(q)}" style="width:220px"></div>
<div class="card pipe-report"><h3>Which sources bring sales<select id="pdays" class="right" style="width:auto">${[[30, 'Last 30 days'], [90, 'Last 90 days'], [365, 'Last 12 months'], [0, 'All time']].map(([v, l]) => `<option value="${v}" ${v === d.days ? 'selected' : ''}>${l}</option>`).join('')}</select></h3>
<p class="muted chart-subtitle">New leads in this period, by where they first came from: how many became sales, and the sales value</p>
${keys.length ? `<table class="src-table"><thead><tr><th>Source</th><th>Leads</th><th>Won</th><th>Lost</th><th>Win rate</th><th>Sales value</th></tr></thead><tbody>
${keys.sort((a, b) => rep[b].won_value - rep[a].won_value || rep[b].won - rep[a].won || rep[b].leads - rep[a].leads).map((k) => `<tr><td>${k === 'none' ? '<i class="src-dot" style="--c:var(--line-2)"></i>' : `<i class="src-dot src-${k}"></i>`}${esc(name(k))}</td><td>${num(rep[k].leads)}</td><td>${num(rep[k].won)}</td><td>${num(rep[k].lost)}</td><td>${rep[k].won + rep[k].lost ? `${Math.round((rep[k].won / (rep[k].won + rep[k].lost)) * 100)}%` : '—'}</td><td>${rep[k].won_value ? rs(rep[k].won_value) : '—'}</td></tr>`).join('')}
<tr class="tot"><td>Total</td><td>${num(tot.leads)}</td><td>${num(tot.won)}</td><td></td><td></td><td>${tot.value ? rs(tot.value) : '—'}</td></tr></tbody></table>`
  : '<div class="empty">No leads in this period yet. A lead is created when a customer shares their name, phone or email in a chat.</div>'}
<p class="muted small" style="margin:10px 0 0">Win rate = won ÷ (won + lost). Move a customer to <b>Won</b> and enter the sale value to see which ads really pay off.</p></div>
${d.keywords?.length ? `<div class="card pipe-report"><h3>Which ad keywords bring sales</h3><p class="muted chart-subtitle">New leads in this period by the keyword of the ad they clicked (Google Ads <code>{keyword}</code>)</p>
<table class="src-table"><thead><tr><th>Keyword</th><th>Leads</th><th>Won</th><th>Lost</th><th>Win rate</th><th>Sales value</th></tr></thead><tbody>
${d.keywords.map((r) => `<tr><td><i class="src-dot src-${srcKey(r.source)}"></i>${esc(r.keyword)}</td><td>${num(r.leads)}</td><td>${num(r.won)}</td><td>${num(r.lost)}</td><td>${r.won + r.lost ? `${Math.round((r.won / (r.won + r.lost)) * 100)}%` : '—'}</td><td>${r.won_value ? rs(r.won_value) : '—'}</td></tr>`).join('')}</tbody></table></div>` : ''}
${rules ? `<details class="card auto-card" id="auto" ${localStorage.getItem('al_auto_open') === '0' ? '' : 'open'}><summary><h3>${ic('bolt', 16)}Automatic moves<span class="muted small">${[rules.interest_words, rules.quote_files, rules.slip_alert, rules.hot_alerts, rules.lost_days > 0].filter(Boolean).length} of 5 on</span></h3></summary>
<p class="muted chart-subtitle">In every chat (WhatsApp, website, email) you can also mark the customer yourself with the <b>Sales</b> buttons under the chat name.</p>
<div class="auto-rules">
<label class="auto-rule st-interested"><input type="checkbox" data-r="interest_words" ${rules.interest_words ? 'checked' : ''}><span><b>New lead → Interested</b>when the customer asks about price or details (“price?”, “how much”, “මිල කීයද”, “gana kiyada”)</span></label>
<label class="auto-rule st-quotation"><input type="checkbox" data-r="quote_files" ${rules.quote_files ? 'checked' : ''}><span><b>→ Quotation sent</b>when you send a file with “quotation” in its name (e.g. Quotation-POS.pdf)</span></label>
<label class="auto-rule st-won"><input type="checkbox" data-r="slip_alert" ${rules.slip_alert ? 'checked' : ''}><span><b>Payment alert</b>after a quotation, if the customer sends a photo/PDF or says “paid”, you get a 🔔 to check the advance and mark <b>Won</b></span></label>
<label class="auto-rule st-interested"><input type="checkbox" data-r="hot_alerts" ${rules.hot_alerts ? 'checked' : ''}><span><b>🔥 Hot lead alert</b>when a lead comes back to your website, or a visitor opens the pricing / contact page on their 3rd visit: you get a 🔔 and a Telegram message so you can say hello while they are there</span></label>
<label class="auto-rule st-lost"><input type="checkbox" data-r="lost" ${rules.lost_days > 0 ? 'checked' : ''}><span><b>→ Lost</b>when an Interested or Quotation-sent customer doesn’t reply for <select id="lostDays">${[3, 5, 7, 10, 14, 30].map((n) => `<option value="${n}" ${n === (rules.lost_days || 7) ? 'selected' : ''}>${n} days</option>`).join('')}</select>. If they reply later, they move back to Interested.</span></label>
</div>
<div class="wa-alert"><div><b>${ic('whatsapp', 15)} Lead alerts on my WhatsApp</b><span class="muted small">New interested lead, “may have paid”, customer came back, leads moved to Lost: sent to your own phone from your business number.</span></div>
${waNums.length ? `<div class="wa-alert-row"><label>Your WhatsApp number<input id="waPhone" placeholder="+94 77 123 4567" value="${esc(rules.wa_phone || '')}"></label>
<label>Send from<select id="waFrom">${waNums.map((n) => `<option value="${esc(n.id)}" ${n.id === rules.wa_integration_id ? 'selected' : ''}>${esc(n.display_phone || n.verified_name || 'WhatsApp')}${n.website_name ? ` · ${esc(n.website_name)}` : ''}</option>`).join('')}</select></label>
<button type="button" class="btn sm" id="waSave">Save</button><button type="button" class="btn ghost sm" id="waTest" ${rules.wa_phone ? '' : 'disabled'}>Send a test</button></div>
<p class="small ${rules.wa_last_error ? 'wa-err' : 'muted'}" id="waState">${rules.wa_last_error ? `⚠️ ${esc(rules.wa_last_error)}` : rules.wa_last_sent_at ? `✅ Last alert sent ${ago(rules.wa_last_sent_at)} ago` : rules.wa_phone ? 'Saved. Press “Send a test”.' : ''}</p>
<p class="muted small">WhatsApp allows free text only within 24 hours after your phone last messaged the business number. ${rules.wa_template ? `Outside that, the approved template <b>${esc(rules.wa_template)}</b> is used (Meta charges a small fee per message). <a href="#/wacampaigns">Check its approval status</a>.` : `To always receive alerts, <a href="#" id="waTpl">create the alert template</a> (one click; Meta approves it in minutes to a day; small fee per message).`}</p>`
  : '<p class="muted small">Connect a WhatsApp number in <a href="#/integrations">Integrations</a> first.</p>'}</div>
${can('admin') ? '' : '<p class="muted small">Only admins can change these.</p>'}</details>` : ''}
<div class="board">${STAGES.map(([k, l]) => `<section class="col st-${k}" data-stage="${k}"><header><b>${l}</b><span>${num(d.stages[k].total)}${d.stages[k].value ? ` · ${rs(d.stages[k].value)}` : ''}</span></header>
<div class="cards">${d.stages[k].contacts.map(card).join('') || '<p class="muted small none">Drag customers here</p>'}${d.stages[k].total > d.stages[k].contacts.length ? `<p class="muted small none">+ ${num(d.stages[k].total - d.stages[k].contacts.length)} more (search to find them)</p>` : ''}</div></section>`).join('')}</div>`);
    const fb = document.getElementById('fbaud'); if (fb) fb.onclick = () => facebookAudience().catch(fail);
    document.getElementById('pdays').onchange = (e) => { localStorage.setItem('al_pipe_days', e.target.value); views.pipeline(); };
    const auto = document.getElementById('auto');
    if (auto) {
      auto.ontoggle = () => localStorage.setItem('al_auto_open', auto.open ? '1' : '0');
      const inputs = auto.querySelectorAll('input[data-r], #lostDays');
      if (!can('admin')) inputs.forEach((x) => { x.disabled = true; });
      const saveRules = () => {
        const b = {}; auto.querySelectorAll('input[data-r]').forEach((x) => { if (x.dataset.r !== 'lost') b[x.dataset.r] = x.checked; });
        b.lost_days = auto.querySelector('[data-r=lost]').checked ? Number(document.getElementById('lostDays').value) : 0;
        api(O('/sales-automation'), { method: 'PUT', body: b }).then(({ rules: r }) => {
          auto.querySelector('summary .muted').textContent = `${[r.interest_words, r.quote_files, r.slip_alert, r.hot_alerts, r.lost_days > 0].filter(Boolean).length} of 5 on`; toast('Saved');
        }).catch(fail);
      };
      inputs.forEach((x) => { x.onchange = saveRules; });
      const st = document.getElementById('waState');
      const waSave = document.getElementById('waSave');
      if (waSave) waSave.onclick = () => api(O('/sales-automation'), { method: 'PUT', body: { wa_phone: document.getElementById('waPhone').value.trim(), wa_integration_id: document.getElementById('waFrom').value } })
        .then(({ rules: r }) => { document.getElementById('waPhone').value = r.wa_phone; document.getElementById('waTest').disabled = !r.wa_phone; st.className = 'small muted'; st.textContent = 'Saved. Press “Send a test”.'; toast('Saved'); }).catch(fail);
      const waTest = document.getElementById('waTest');
      if (waTest) waTest.onclick = () => { waTest.disabled = true; api(O('/sales-automation/wa-test'), { method: 'POST' })
        .then(() => { st.className = 'small muted'; st.textContent = '✅ Test sent. Check WhatsApp on your phone.'; })
        .catch((x) => { st.className = 'small wa-err'; st.textContent = `⚠️ ${x.message}`; }).finally(() => { waTest.disabled = false; }); };
      const waTpl = document.getElementById('waTpl');
      if (waTpl) waTpl.onclick = (e) => { e.preventDefault(); api(O('/sales-automation/wa-template'), { method: 'POST' }).then(() => { toast('Template sent to Meta for approval'); views.pipeline(); }).catch(fail); };
    }
    document.getElementById('psort').onchange = (e) => { localStorage.setItem('al_pipe_sort', e.target.value); views.pipeline(); };
    let qt; document.getElementById('pq').oninput = (e) => { clearTimeout(qt); qt = setTimeout(() => { S.pipeQ = e.target.value.trim(); views.pipeline(); }, 400); };
    const all = Object.values(d.stages).flatMap((s) => s.contacts);
    const move = async (id, stage) => {
      const c = all.find((x) => x.id === id); const from = Object.keys(d.stages).find((k) => d.stages[k].contacts.some((x) => x.id === id));
      if (!c || from === stage) return;
      const save = (extra = {}) => api(O(`/contacts/${id}`), { method: 'PATCH', body: { stage, ...extra } }).then(() => { toast(`${c.name || c.phone || 'Customer'} → ${stageName(stage)}`); views.pipeline(); }).catch(fail);
      if (stage === 'won' || stage === 'quotation') formModal(stage === 'won' ? '🎉 Sale won! How much was it?' : 'Quotation value', [{ name: 'deal_value', label: 'Amount (Rs)', type: 'number', min: 0, step: '1', value: c.deal_value ?? '', nullable: true, help: 'Optional. Used for the sales-by-source report.' }], (x) => save(x.deal_value === null || x.deal_value === undefined ? {} : { deal_value: x.deal_value }), 'Save');
      else save();
    };
    const board = document.querySelector('.board');
    board.querySelectorAll('.pcard').forEach((el) => {
      const st = el.closest('.col').dataset.stage; el.querySelector('.pmove').value = st;
      el.querySelector('.pmove').onchange = (e) => move(el.dataset.c, e.target.value);
      el.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/plain', el.dataset.c); el.classList.add('dragging'); });
      el.addEventListener('dragend', () => el.classList.remove('dragging'));
    });
    board.querySelectorAll('.col').forEach((col) => {
      col.addEventListener('dragover', (e) => { e.preventDefault(); col.classList.add('over'); });
      col.addEventListener('dragleave', (e) => { if (!col.contains(e.relatedTarget)) col.classList.remove('over'); });
      col.addEventListener('drop', (e) => { e.preventDefault(); col.classList.remove('over'); const id = e.dataTransfer.getData('text/plain'); if (id) move(id, col.dataset.stage); });
    });
  };

  // ------------------------------------------------------------------ contacts (CRM)
  views.contacts = async (id) => {
    if (id) {
      const d = await api(O(`/contacts/${id}`)); const c = d.contact;
      shell(`<a href="#/contacts">← Contacts</a><h1>${esc(c.name || c.email || 'Contact')}</h1>
<div class="card lead-bar"><label>Sales stage<select id="cstage">${STAGES.map(([k, l]) => `<option value="${k}" ${k === c.stage ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
<label>Deal value (Rs)<input id="cvalue" type="number" min="0" step="1" value="${c.deal_value ?? ''}" placeholder="0"></label>
<div class="lead-src"><span class="muted small">First came from</span>${c.source ? srcTag(c) : '<span class="muted">Not from the website</span>'}</div>
<button class="btn" id="ctask">${ic('task', 15)}Add follow-up</button></div>
<div class="card tasks-card" id="ctasks"><h3>Follow-ups</h3>${d.tasks.map((t) => taskRow(t, { noContact: true })).join('') || '<p class="muted">No follow-ups yet.</p>'}</div>
<div class="grid g2"><div class="card"><form id="f">${[{ name: 'name', label: 'Name', value: c.name }, { name: 'email', label: 'Email', type: 'email', value: c.email }, { name: 'phone', label: 'Phone', value: c.phone },
        { name: 'tags', label: 'Tags (comma separated)', value: c.tags.join(', ') }, { name: 'notes', label: 'Notes', type: 'textarea', value: c.notes }].map(UI.fieldHtml).join('')}<button class="btn">Save</button> <button type="button" class="btn danger" id="del">Delete</button></form></div>
<div class="card"><h3>Conversations</h3>${d.conversations.map((x) => `<p><a href="#/inbox/${x.id}">${esc(x.subject || 'Conversation')}</a> ${tag(x.status)} <span class="muted small">${date(x.created_at)}</span></p>`).join('') || '<p class="muted">None</p>'}<h3>Attributes</h3><pre class="code">${esc(JSON.stringify(c.attributes, null, 2))}</pre></div></div>`);
      document.getElementById('f').onsubmit = async (e) => { e.preventDefault(); const b = Object.fromEntries(new FormData(e.target)); b.tags = b.tags.split(',').map((s) => s.trim()).filter(Boolean); for (const k of ['email', 'name', 'phone', 'notes']) if (!b[k]) b[k] = null; await api(O(`/contacts/${id}`), { method: 'PATCH', body: b }).then(() => toast('Saved')).catch(fail); };
      const patchC = (b, msg) => api(O(`/contacts/${id}`), { method: 'PATCH', body: b }).then(() => toast(msg)).catch(fail);
      document.getElementById('cstage').onchange = (e) => patchC({ stage: e.target.value }, `Moved to ${stageName(e.target.value)}`);
      document.getElementById('cvalue').onchange = (e) => patchC({ deal_value: e.target.value === '' ? null : Number(e.target.value) }, 'Deal value saved');
      document.getElementById('ctask').onclick = () => taskModal({ contact_id: id, title: `Follow up with ${c.name || c.phone || 'customer'}` }, () => views.contacts(id));
      bindTasks(document.getElementById('ctasks'), d.tasks, () => views.contacts(id));
      document.getElementById('del').onclick = async () => { if (confirm('Delete this contact?')) { await api(O(`/contacts/${id}`), { method: 'DELETE' }).catch(fail); location.hash = '#/contacts'; } };
      return;
    }
    const sitesList = (await api(O('/websites'))).websites;
    const sites = Object.fromEntries(sitesList.map((w) => [w.id, w.name]));
    const site = sites[siteFilter()] ? siteFilter() : '';
    const { contacts } = await api(O(`/contacts?limit=500${site ? `&website_id=${encodeURIComponent(site)}` : ''}`));
    if (S.view !== 'contacts' || location.hash.split('/')[2]) return; // left the page while loading
    shell(`<div class="row"><h1>Contacts</h1><span class="right muted">${num(contacts.length)} contact${contacts.length === 1 ? '' : 's'}</span>${siteSelect(sitesList, site)} <button class="btn ghost" id="imp">${ic('users', 16)}Import numbers</button> <button class="btn" id="add">Add contact</button></div>${table([['Name', 'name'], ['Stage', (c) => `<span class="stage-tag st-${c.stage}">${esc(stageName(c.stage))}</span>`], ['Came from', (c) => (c.source ? srcTag(c) : '<span class="muted small">—</span>')], ['Email', 'email'], ['Phone', (c) => `${esc(c.phone || '')}${c.wa_opt_out ? ' <span class="tag warn" title="Replied STOP: left out of WhatsApp campaigns">unsubscribed</span>' : ''}`], ...(site || sitesList.length < 2 ? [] : [['Website', (c) => esc(sites[c.website_id] || '')]]), ['Tags', (c) => c.tags.map((t) => tag(t)).join(' ')], ['Created', (c) => date(c.created_at)]], contacts, { onClick: (c) => location.hash = `#/contacts/${c.id}`, empty: 'Contacts are created automatically when visitors share their email.' })}`);
    document.getElementById('imp').onclick = () => importContactsModal(() => views.contacts());
    bindSiteSelect(() => views.contacts());
    document.getElementById('add').onclick = () => formModal('Add contact', [{ name: 'name', label: 'Name' }, { name: 'email', label: 'Email', type: 'email' }, { name: 'phone', label: 'Phone' }], (b) => api(O('/contacts'), { method: 'POST', body: b }).then(() => views.contacts()));
  };

  // ------------------------------------------------------------------ analytics
  views.analytics = async () => {
    const q = new URLSearchParams(location.hash.split('?')[1] || '');
    const days = q.get('days') || '30';
    const d = await api(O(`/analytics?days=${days}`));
    const fmtS = (s) => (s === null ? '—' : s < 60 ? `${s}s` : `${Math.round(s / 60)}m`);
    const byDay = []; for (let i = d.days - 1; i >= 0; i--) { const k = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10); byDay.push({ label: k.slice(5), value: d.conversations_by_day.find((x) => x.day === k)?.count || 0 }); }
    shell(`<div class="row"><h1>Analytics</h1><div class="right row">${['7', '30', '90', '365'].map((x) => `<a class="btn ${x === days ? '' : 'ghost'} sm" href="#/analytics?days=${x}">${x === '365' ? '1 year' : `${x} days`}</a>`).join('')}</div></div>
${d.limited ? '<div class="banner info" style="border-radius:10px;margin-bottom:12px">Your plan includes a 7-day summary. Upgrade for full reports. <a class="btn sm" href="#/billing">Upgrade</a></div>' : ''}
<div class="grid g4">${stat('Conversations', num(d.conversations))}${stat('Avg first response', fmtS(d.avg_first_response_seconds))}${stat('Satisfaction', d.satisfaction ? `${d.satisfaction} / 5` : '—')}${stat('Missed (offline)', num(d.missed))}</div>
<div class="card" style="margin-top:16px"><h3>Conversations per day</h3>${timeChart(byDay, { labelHead: 'Day', valueHead: 'Conversations' })}</div>
<div class="grid g2">${d.team ? `<div class="card"><h3>Team performance</h3>${table([['Agent', 'name'], ['Chats', 'conversations'], ['Closed', 'closed'], ['First response', (r) => fmtS(r.avg_first_response_seconds)], ['CSAT', (r) => r.satisfaction ?? '—']], d.team)}</div>` : '<div class="card"><h3>Team performance</h3><p class="muted">Available on Professional and above.</p></div>'}
${d.topics ? `<div class="card"><h3>Chat topics</h3>${hbars(d.topics.map((t) => ({ label: t.topic, value: t.count })), { labelHead: 'Topic', valueHead: 'Conversations' })}</div>` : '<div class="card"><h3>Chat topic insights</h3><p class="muted">Available on Professional and above.</p></div>'}</div>
${d.conversion_radar ? `<div class="card"><h3>Conversion radar — engaged visitors who have not chatted</h3>${table([['Visitor', (v) => esc(v.name || v.email || v.id.slice(0, 8))], ['Page', 'current_url'], ['Page views', 'page_views'], ['Visits', 'visits'], ['Last seen', (v) => ago(v.last_seen_at)]], d.conversion_radar, { empty: 'No high-intent visitors right now.' })}</div>` : ''}`);
  };

  // ------------------------------------------------------------------ websites & widget
  function widgetForm(w) {
    const c = w.widget_config;
    return `<form id="wf">${[{ name: 'title', label: 'Widget title', value: c.title }, { name: 'color_mode', label: 'Widget colours', type: 'select', value: c.color_mode || 'auto', options: [['auto', 'Match my website automatically (uses the colour below if none is found)'], ['custom', 'Always use the colour below']] }, { name: 'brand_color', label: 'Brand colour', type: 'color', value: c.brand_color }, { name: 'welcome_message', label: 'Welcome message', type: 'textarea', value: c.welcome_message, rows: 2 },
      { name: 'offline_message', label: 'Offline message', type: 'textarea', value: c.offline_message, rows: 2 }, { name: 'position', label: 'Widget position', type: 'select', value: c.position, options: [['right', 'Bottom right'], ['left', 'Bottom left']] },
      { name: 'agent_name', label: 'Agent / team display name', value: c.agent_name }, { name: 'agent_avatar_url', label: 'Agent photo URL', value: c.agent_avatar_url }, { name: 'logo_url', label: 'Business logo URL', value: c.logo_url },
      { name: 'launcher_text', label: 'Greeting next to the chat button', value: c.launcher_text, placeholder: 'Hi! How can we help? 👋' }, { name: 'online_text', label: 'Online line under the greeting (empty = hide)', value: c.online_text ?? "We're online 24/7" }, { name: 'online_badge', label: 'Badge on the chat button (empty = hide)', value: c.online_badge ?? '24/7' }, { name: 'show_teaser', label: 'Show the greeting card next to the chat button', type: 'checkbox', value: c.show_teaser !== false }, { name: 'require_email_offline', label: 'Ask for email when offline', type: 'checkbox', value: c.require_email_offline }, { name: 'mobile_enabled', label: 'Show on mobile', type: 'checkbox', value: c.mobile_enabled }, { name: 'prechat_form', label: 'Ask new visitors for their name and WhatsApp/mobile number before chatting (email optional)', type: 'checkbox', value: c.prechat_form !== false },
      { name: 'whatsapp_fallback', label: 'Send an automatic welcome with our WhatsApp number after the first message', type: 'checkbox', value: c.whatsapp_fallback !== false },
      { name: 'whatsapp_number', label: 'WhatsApp hotline number', value: c.whatsapp_number || '', placeholder: '0772718001' },
      { name: 'whatsapp_message', label: 'Welcome message ({name} = visitor name, {website} = website name)', type: 'textarea', rows: 2, value: c.whatsapp_message || '' },
      { name: 'auto_reply_on', label: 'Automatic reply when a customer asks for prices or details (website chat and this website\'s WhatsApp number, once a day per customer)', type: 'checkbox', value: !!c.auto_reply_on },
      { name: 'auto_reply_words', label: 'Words that trigger it (comma separated; empty = price, package, details, how much, mila, ganan, මිල…)', value: c.auto_reply_words || '', placeholder: 'price, package, details, how much, sender id, mila, ganan, මිල' },
      { name: 'auto_reply_message', label: 'Automatic reply ({name} = customer name, {website} = website name; a line with only --- splits it into separate messages)', type: 'textarea', rows: 8, value: c.auto_reply_message || '', placeholder: 'Hi {name}! 👋 Thanks for asking about {website}…' },
      { name: 'wa_language_buttons', label: 'WhatsApp: a new customer\'s first message gets language buttons (සිංහල / English / தமிழ்), then the reply in that language', type: 'checkbox', value: !!c.wa_language_buttons },
      { name: 'auto_reply_message_si', label: 'Automatic reply in Sinhala (empty = the English one)', type: 'textarea', rows: 8, value: c.auto_reply_message_si || '' },
      { name: 'auto_reply_message_ta', label: 'Automatic reply in Tamil (empty = the English one)', type: 'textarea', rows: 8, value: c.auto_reply_message_ta || '' },
      { name: 'followup_on', label: 'WhatsApp follow-up: when a customer goes quiet after getting the details, send one short message in their language (free: only inside WhatsApp\'s 24-hour window, not at night)', type: 'checkbox', value: !!c.followup_on },
      { name: 'followup_hours', label: 'Hours to wait after the details', type: 'number', min: 1, max: 20, step: '1', value: c.followup_hours || 4 },
      { name: 'followup_message', label: 'Follow-up in English', type: 'textarea', rows: 2, value: c.followup_message || '' },
      { name: 'followup_message_si', label: 'Follow-up in Sinhala (empty = the English one)', type: 'textarea', rows: 2, value: c.followup_message_si || '' },
      { name: 'followup_message_ta', label: 'Follow-up in Tamil (empty = the English one)', type: 'textarea', rows: 2, value: c.followup_message_ta || '' },
      { name: 'followup2_minutes', label: 'Follow-up 2: minutes after the first follow-up (empty messages = off)', type: 'number', min: 5, max: 1200, step: '1', value: c.followup2_minutes || 120 },
      { name: 'followup2_message', label: 'Follow-up 2 in English (--- on its own line = separate messages)', type: 'textarea', rows: 2, value: c.followup2_message || '' },
      { name: 'followup2_message_si', label: 'Follow-up 2 in Sinhala (--- on its own line = separate messages)', type: 'textarea', rows: 2, value: c.followup2_message_si || '' },
      { name: 'followup2_message_ta', label: 'Follow-up 2 in Tamil (--- on its own line = separate messages)', type: 'textarea', rows: 2, value: c.followup2_message_ta || '' },
      { name: 'followup3_minutes', label: 'Follow-up 3: minutes after follow-up 2 (empty messages = off)', type: 'number', min: 5, max: 1200, step: '1', value: c.followup3_minutes || 60 },
      { name: 'followup3_message', label: 'Follow-up 3 in English (--- on its own line = separate messages)', type: 'textarea', rows: 2, value: c.followup3_message || '' },
      { name: 'followup3_message_si', label: 'Follow-up 3 in Sinhala (--- on its own line = separate messages)', type: 'textarea', rows: 2, value: c.followup3_message_si || '' },
      { name: 'followup3_message_ta', label: 'Follow-up 3 in Tamil (--- on its own line = separate messages)', type: 'textarea', rows: 2, value: c.followup3_message_ta || '' },
      { name: 'followup4_minutes', label: 'Follow-up 4: minutes after follow-up 3 (empty messages = off)', type: 'number', min: 5, max: 1200, step: '1', value: c.followup4_minutes || 60 },
      { name: 'followup4_message', label: 'Follow-up 4 in English (--- on its own line = separate messages)', type: 'textarea', rows: 2, value: c.followup4_message || '' },
      { name: 'followup4_message_si', label: 'Follow-up 4 in Sinhala (--- on its own line = separate messages)', type: 'textarea', rows: 2, value: c.followup4_message_si || '' },
      { name: 'followup4_message_ta', label: 'Follow-up 4 in Tamil (--- on its own line = separate messages)', type: 'textarea', rows: 2, value: c.followup4_message_ta || '' },
      { name: 'followup_calls', label: 'An answer to a follow-up goes to Need call (e.g. when a follow-up asks for a meeting time)', type: 'checkbox', value: !!c.followup_calls },
      { name: 'calloffer_on', label: 'WhatsApp call offer: after the automatic details reply, ask the customer for a time to call (their answer goes to Need call)', type: 'checkbox', value: !!c.calloffer_on },
      { name: 'calloffer_minutes', label: 'Minutes to wait after the automatic reply (60 = 1 hour)', type: 'number', min: 5, max: 1200, step: '1', value: c.calloffer_minutes || (c.calloffer_hours || 1) * 60 },
      { name: 'calloffer_message', label: 'Call offer in English', type: 'textarea', rows: 2, value: c.calloffer_message || '' },
      { name: 'calloffer_message_si', label: 'Call offer in Sinhala (empty = the English one)', type: 'textarea', rows: 2, value: c.calloffer_message_si || '' },
      { name: 'calloffer_message_ta', label: 'Call offer in Tamil (empty = the English one)', type: 'textarea', rows: 2, value: c.calloffer_message_ta || '' },
      { name: 'wa_form_on', label: 'WhatsApp form: the last part of the automatic reply gets a button that opens a form (business name, business type, free time for a demo); answers show in the chat, a demo time goes to Need call', type: 'checkbox', value: !!c.wa_form_on },
      { name: 'followup_call_form', label: 'Add a box for a call time to the first follow-up (the answer goes to Need call)', type: 'checkbox', value: !!c.followup_call_form },
      { name: 'followup2_call_form', label: 'Add a box for a call time to follow-up 2 (the answer goes to Need call)', type: 'checkbox', value: !!c.followup2_call_form },
      { name: 'followup3_call_form', label: 'Add a box for a call time to follow-up 3 (the answer goes to Need call)', type: 'checkbox', value: !!c.followup3_call_form },
      { name: 'followup4_call_form', label: 'Add a box for a call time to follow-up 4 (the answer goes to Need call)', type: 'checkbox', value: !!c.followup4_call_form },
      { name: 'wa_form_kind', label: 'Which form the automatic reply gets', type: 'select', value: c.wa_form_kind || 'lead', options: [['lead', 'Details form (business name, business type)'], ['call', 'A box for a time to call (goes to Need call)']] },
      { name: 'form_after_message', label: 'After the form: message in English (e.g. the website link; empty = none)', type: 'textarea', rows: 2, value: c.form_after_message || '' },
      { name: 'form_after_message_si', label: 'After the form: message in Sinhala', type: 'textarea', rows: 2, value: c.form_after_message_si || '' },
      { name: 'form_after_message_ta', label: 'After the form: message in Tamil', type: 'textarea', rows: 2, value: c.form_after_message_ta || '' },
      { name: 'form_call_message', label: 'After the form: message with a button for a call time, in English (answer goes to Need call; empty = none)', type: 'textarea', rows: 2, value: c.form_call_message || '' },
      { name: 'form_call_message_si', label: 'Call time message in Sinhala', type: 'textarea', rows: 2, value: c.form_call_message_si || '' },
      { name: 'form_call_message_ta', label: 'Call time message in Tamil', type: 'textarea', rows: 2, value: c.form_call_message_ta || '' },
      { name: 'email_keywords', label: 'Email: words that mark an incoming email as related (⭐ in the Email inbox; empty = the automatic reply words above)', type: 'textarea', rows: 3, value: c.email_keywords || '', placeholder: 'price, quotation, pos, billing, demo, sms, sender id, මිල, விலை' }].map(UI.fieldHtml).join('')}
<button class="btn">Save widget</button></form>`;
  }
  function bindWidgetForm(w, after) {
    const f = document.getElementById('wf');
    f.onsubmit = async (e) => {
      e.preventDefault();
      const b = UI.readForm(f, [{ name: 'title' }, { name: 'color_mode' }, { name: 'brand_color' }, { name: 'welcome_message', allowEmpty: true }, { name: 'offline_message', allowEmpty: true }, { name: 'position' }, { name: 'agent_name' }, { name: 'agent_avatar_url', allowEmpty: true }, { name: 'logo_url', allowEmpty: true }, { name: 'launcher_text', allowEmpty: true }, { name: 'online_text', allowEmpty: true }, { name: 'online_badge', allowEmpty: true }, { name: 'show_teaser', type: 'checkbox' }, { name: 'require_email_offline', type: 'checkbox' }, { name: 'mobile_enabled', type: 'checkbox' }, { name: 'prechat_form', type: 'checkbox' }, { name: 'whatsapp_fallback', type: 'checkbox' }, { name: 'whatsapp_number', allowEmpty: true }, { name: 'whatsapp_message', allowEmpty: true }, { name: 'auto_reply_on', type: 'checkbox' }, { name: 'auto_reply_words', allowEmpty: true }, { name: 'auto_reply_message', allowEmpty: true }, { name: 'wa_language_buttons', type: 'checkbox' }, { name: 'auto_reply_message_si', allowEmpty: true }, { name: 'auto_reply_message_ta', allowEmpty: true }, { name: 'followup_on', type: 'checkbox' }, { name: 'followup_hours', type: 'number' }, { name: 'followup_message', allowEmpty: true }, { name: 'followup_message_si', allowEmpty: true }, { name: 'followup_message_ta', allowEmpty: true }, { name: 'followup2_minutes', type: 'number' }, { name: 'followup2_message', allowEmpty: true }, { name: 'followup2_message_si', allowEmpty: true }, { name: 'followup2_message_ta', allowEmpty: true }, { name: 'followup3_minutes', type: 'number' }, { name: 'followup3_message', allowEmpty: true }, { name: 'followup3_message_si', allowEmpty: true }, { name: 'followup3_message_ta', allowEmpty: true }, { name: 'followup4_minutes', type: 'number' }, { name: 'followup4_message', allowEmpty: true }, { name: 'followup4_message_si', allowEmpty: true }, { name: 'followup4_message_ta', allowEmpty: true }, { name: 'followup_calls', type: 'checkbox' }, { name: 'calloffer_on', type: 'checkbox' }, { name: 'calloffer_minutes', type: 'number' }, { name: 'calloffer_message', allowEmpty: true }, { name: 'calloffer_message_si', allowEmpty: true }, { name: 'calloffer_message_ta', allowEmpty: true }, { name: 'wa_form_on', type: 'checkbox' }, { name: 'followup_call_form', type: 'checkbox' }, { name: 'followup2_call_form', type: 'checkbox' }, { name: 'followup3_call_form', type: 'checkbox' }, { name: 'followup4_call_form', type: 'checkbox' }, { name: 'wa_form_kind' }, { name: 'form_after_message', allowEmpty: true }, { name: 'form_after_message_si', allowEmpty: true }, { name: 'form_after_message_ta', allowEmpty: true }, { name: 'form_call_message', allowEmpty: true }, { name: 'form_call_message_si', allowEmpty: true }, { name: 'form_call_message_ta', allowEmpty: true }, { name: 'email_keywords', allowEmpty: true }]);
      try { await api(O(`/websites/${w.id}/widget`), { method: 'PUT', body: b }); toast('Widget saved'); after?.(); } catch (x) { fail(x); }
    };
  }
  async function renderInstall(w, el, onboarding) {
    const d = await api(O(`/websites/${w.id}/install`));
    el.innerHTML = `<pre class="code" id="snip">${esc(d.snippet)}</pre><button class="btn sm" id="copy">Copy snippet</button>
<div class="grid g2" style="margin-top:14px">${Object.entries(d.methods).map(([, m]) => `<div class="card"><h3>${esc(m.title)}</h3><ol>${m.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>${m.plugin_snippet ? `<details><summary>Plugin code</summary><pre class="code">${esc(m.plugin_snippet)}</pre></details>` : ''}</div>`).join('')}</div>
<div class="row"><button class="btn" id="verify">Verify installation</button><button class="btn ghost" id="dev">Email instructions to my developer</button>${onboarding ? '<button class="btn ghost" id="later">I will install later</button>' : ''}</div><p id="vres"></p>`;
    document.getElementById('copy').onclick = () => navigator.clipboard.writeText(d.snippet).then(() => toast('Copied'));
    document.getElementById('verify').onclick = async () => {
      const r = await api(O(`/websites/${w.id}/verify`), { method: 'POST' });
      document.getElementById('vres').innerHTML = `<span class="tag ${r.installed ? 'ok' : 'warn'}">${r.installed ? 'Installed ✓' : 'Not detected yet'}</span> ${esc(r.message)}`;
      if (r.installed && onboarding) { await loadOrg(S.org.id); route(); }
    };
    document.getElementById('dev').onclick = () => formModal('Send instructions to your developer', [{ name: 'email', label: 'Developer email', type: 'email', required: true }, { name: 'note', label: 'Note', type: 'textarea' }], (b) => api(O(`/websites/${w.id}/send-instructions`), { method: 'POST', body: b }).then(() => toast('Sent')), 'Send');
    const later = document.getElementById('later'); if (later) later.onclick = async () => { await api(O('/onboarding'), { method: 'POST', body: { step: 'installation', next: 7 } }); await loadOrg(S.org.id); route(); };
  }
  views.websites = async (id) => {
    if (id) {
      const { website: w } = await api(O(`/websites/${id}`));
      const [{ businesses }, { departments }] = await Promise.all([api(O('/businesses')), api(O('/departments'))]);
      shell(`<a href="#/websites">← Websites</a><div class="row"><h1>${esc(w.name)}</h1>${w.installed ? tag('installed', 'ok') : tag('not installed', 'warn')}</div>
<div class="grid g2"><div><div class="card"><h3>Website</h3><form id="sf">${[{ name: 'name', label: 'Name', value: w.name, required: true }, { name: 'url', label: 'URL', value: w.url || '' },
        { name: 'business_id', label: 'Business', type: 'select', value: w.business_id, options: businesses.map((b) => [b.id, b.name]) },
        { name: 'department_id', label: 'Route chats to department', type: 'select', value: w.department_id || '', options: [['', 'Whole team (shared inbox)'], ...departments.map((x) => [x.id, x.name])] },
        { name: 'allowed_origins', label: 'Allowed domains (comma separated, empty = any)', value: w.allowed_origins.join(', ') }].map(UI.fieldHtml).join('')}<button class="btn">Save</button> <button type="button" class="btn ghost" id="rot">Rotate widget key</button> <button type="button" class="btn danger" id="del">Delete</button></form></div>
<div class="card"><h3>Widget appearance</h3>${widgetForm(w)}</div></div><div class="card"><h3>Installation</h3><div id="inst"></div></div></div>`);
      bindWidgetForm(w);
      renderInstall(w, document.getElementById('inst'));
      document.getElementById('sf').onsubmit = async (e) => { e.preventDefault(); const b = Object.fromEntries(new FormData(e.target)); b.allowed_origins = b.allowed_origins.split(',').map((s) => s.trim()).filter(Boolean); b.department_id = b.department_id || null; if (!b.url) delete b.url; await api(O(`/websites/${id}`), { method: 'PATCH', body: b }).then(() => toast('Saved')).catch(fail); };
      document.getElementById('rot').onclick = async () => { if (confirm('The old snippet will stop working. Continue?')) { await api(O(`/websites/${id}/rotate-key`), { method: 'POST' }); views.websites(id); } };
      document.getElementById('del').onclick = async () => { if (confirm('Delete this website and all its conversations?')) { await api(O(`/websites/${id}`), { method: 'DELETE' }).catch(fail); location.hash = '#/websites'; } };
      return;
    }
    const { websites } = await api(O('/websites'));
    shell(`<div class="row"><h1>Websites</h1>${can('admin') ? '<button class="btn right" id="add">Add website</button>' : ''}</div>
${table([['Name', 'name'], ['URL', 'url'], ['Platform', 'platform'], ['Status', (w) => (w.installed ? tag('installed', 'ok') : tag('not installed', 'warn'))], ['Last seen', (w) => (w.last_seen_at ? ago(w.last_seen_at) : '—')]], websites, { onClick: (w) => location.hash = `#/websites/${w.id}` })}
<p class="muted small">Plan limit: ${S.ent.limits.max_websites ?? 'unlimited'} website(s).</p>`);
    const add = document.getElementById('add');
    if (add) add.onclick = async () => {
      const { businesses } = await api(O('/businesses'));
      formModal('Add website', [{ name: 'name', label: 'Website name', required: true }, { name: 'url', label: 'URL', type: 'url' }, { name: 'business_id', label: 'Business', type: 'select', options: businesses.map((b) => [b.id, b.name]) },
        { name: 'platform', label: 'Platform', type: 'select', options: [['custom', 'Custom'], ['wordpress', 'WordPress'], ['woocommerce', 'WooCommerce'], ['shopify', 'Shopify'], ['gtm', 'Google Tag Manager'], ['other', 'Other']] }],
      async (b) => { const r = await api(O('/websites'), { method: 'POST', body: b }); location.hash = `#/websites/${r.website.id}`; });
    };
  };

  // ------------------------------------------------------------------ businesses
  views.businesses = async () => {
    const { businesses } = await api(O('/businesses'));
    const { websites } = await api(O('/websites'));
    shell(`<div class="row"><h1>Businesses</h1>${can('admin') ? '<button class="btn right" id="add">Add business</button>' : ''}</div><p class="muted">Each business has its own websites and widget branding. Your team answers all of them from one shared inbox.</p>
${table([['Name', 'name'], ['Category', 'category'], ['Websites', (b) => websites.filter((w) => w.business_id === b.id).length], ['', (b) => (can('admin') ? `<button class="btn ghost sm" data-e="${b.id}">Edit</button> <button class="btn ghost sm" data-d="${b.id}">Delete</button>` : '')]], businesses)}
<p class="muted small">Plan limit: ${S.ent.limits.max_businesses ?? 'unlimited'} business(es).</p>`);
    const fields = (b = {}) => [{ name: 'name', label: 'Name', value: b.name, required: true }, { name: 'category', label: 'Category', value: b.category }];
    const add = document.getElementById('add'); if (add) add.onclick = () => formModal('Add business', fields(), (b) => api(O('/businesses'), { method: 'POST', body: b }).then(() => views.businesses()));
    document.querySelectorAll('[data-e]').forEach((x) => x.onclick = () => formModal('Edit business', fields(businesses.find((b) => b.id === x.dataset.e)), (b) => api(O(`/businesses/${x.dataset.e}`), { method: 'PATCH', body: b }).then(() => views.businesses())));
    document.querySelectorAll('[data-d]').forEach((x) => x.onclick = () => confirm('Delete this business and its websites?') && api(O(`/businesses/${x.dataset.d}`), { method: 'DELETE' }).then(() => views.businesses()).catch(fail));
  };

  // ------------------------------------------------------------------ team
  views.team = async () => {
    const [t, { departments }] = await Promise.all([api(O('/team')), api(O('/departments'))]);
    const depName = (id) => departments.find((d) => d.id === id)?.name || '—';
    shell(`<div class="row"><h1>Team</h1>${can('admin') ? '<button class="btn right" id="inv">Invite member</button>' : ''}</div>
${table([['Name', (m) => `${m.online ? '🟢' : '⚪'} ${esc(m.name)}`], ['Email', 'email'], ['Role', (m) => tag(m.role)], ['Department', (m) => esc(depName(m.department_id))], ['Status', (m) => esc(m.availability)], ['', (m) => (can('admin') && m.role !== 'owner' ? `<button class="btn ghost sm" data-e="${m.id}">Edit</button> <button class="btn ghost sm" data-r="${m.id}">Remove</button>` : '')]], t.members)}
${t.invitations.length ? `<h3>Pending invitations</h3>${table([['Email', 'email'], ['Role', 'role'], ['Expires', (i) => date(i.expires_at)], ['', (i) => `<button class="btn ghost sm" data-x="${i.id}">Revoke</button>`]], t.invitations)}` : ''}
<div class="row" style="margin-top:20px"><h1>Departments</h1>${can('admin') ? '<button class="btn right ghost" id="dep">Add department</button>' : ''}</div>
${table([['Name', 'name'], ['Description', 'description'], ['Members', (d) => t.members.filter((m) => m.department_id === d.id).length], ['', (d) => (can('admin') ? `<button class="btn ghost sm" data-dd="${d.id}">Delete</button>` : '')]], departments, { empty: 'No departments. All agents share one inbox.' })}
<p class="muted small">Seats used: ${t.members.length + t.invitations.length} / ${S.ent.limits.max_agents ?? 'unlimited'}. Need more? Buy additional agents in Billing.</p>`);
    const depOpts = [['', '— none —'], ...departments.map((d) => [d.id, d.name])];
    const inv = document.getElementById('inv'); if (inv) inv.onclick = () => formModal('Invite a team member', [{ name: 'email', label: 'Email', type: 'email', required: true }, { name: 'role', label: 'Role', type: 'select', options: [['agent', 'Agent — answers chats'], ['manager', 'Manager — supervises & reports'], ['admin', 'Admin — full access']] }, { name: 'department_id', label: 'Department', type: 'select', options: depOpts, nullable: true }],
      (b) => api(O('/invitations'), { method: 'POST', body: b }).then(() => { toast('Invitation sent'); views.team(); }), 'Send invitation');
    const dep = document.getElementById('dep'); if (dep) dep.onclick = () => formModal('Add department', [{ name: 'name', label: 'Name', required: true }, { name: 'description', label: 'Description' }], (b) => api(O('/departments'), { method: 'POST', body: b }).then(() => views.team()));
    document.querySelectorAll('[data-e]').forEach((x) => x.onclick = () => { const m = t.members.find((y) => y.id === x.dataset.e); formModal(`Edit ${m.name}`, [{ name: 'role', label: 'Role', type: 'select', value: m.role, options: [['agent', 'Agent'], ['manager', 'Manager'], ['admin', 'Admin']] }, { name: 'department_id', label: 'Department', type: 'select', value: m.department_id || '', options: depOpts, nullable: true }, { name: 'max_concurrent_chats', label: 'Max concurrent chats', type: 'number', value: m.max_concurrent_chats }], (b) => api(O(`/team/${m.id}`), { method: 'PATCH', body: b }).then(() => views.team())); });
    document.querySelectorAll('[data-r]').forEach((x) => x.onclick = () => confirm('Remove this member?') && api(O(`/team/${x.dataset.r}`), { method: 'DELETE' }).then(() => views.team()).catch(fail));
    document.querySelectorAll('[data-x]').forEach((x) => x.onclick = () => api(O(`/invitations/${x.dataset.x}`), { method: 'DELETE' }).then(() => views.team()));
    document.querySelectorAll('[data-dd]').forEach((x) => x.onclick = () => api(O(`/departments/${x.dataset.dd}`), { method: 'DELETE' }).then(() => views.team()));
  };

  // ------------------------------------------------------------------ generic collection views
  async function collectionView({ title, path, intro, feature, columns, fields, toBody = (b) => b, reload }) {
    if (feature && !has(feature)) { shell(`<h1>${esc(title)}</h1><div class="card"><p>${esc(intro)}</p><p>This feature is not included in your <b>${esc(S.ent.plan.name)}</b> plan.</p><a class="btn" href="#/billing">Upgrade</a></div>`); return; }
    const { items } = await api(O(`/${path}`));
    shell(`<div class="row"><h1>${esc(title)}</h1><button class="btn right" id="add">Add</button></div><p class="muted">${esc(intro)}</p>${table([...columns, ['', (r) => `<button class="btn ghost sm" data-e="${r.id}">Edit</button> <button class="btn ghost sm" data-d="${r.id}">Delete</button>`]], items)}`);
    const go = reload || (() => collectionView({ title, path, intro, feature, columns, fields, toBody }));
    document.getElementById('add').onclick = async () => formModal(`Add — ${title}`, await fields(), (b) => api(O(`/${path}`), { method: 'POST', body: toBody(b) }).then(go));
    document.querySelectorAll('[data-e]').forEach((x) => x.onclick = async () => formModal(`Edit — ${title}`, await fields(items.find((i) => i.id === x.dataset.e)), (b) => api(O(`/${path}/${x.dataset.e}`), { method: 'PATCH', body: toBody(b) }).then(go)));
    document.querySelectorAll('[data-d]').forEach((x) => x.onclick = () => confirm('Delete?') && api(O(`/${path}/${x.dataset.d}`), { method: 'DELETE' }).then(go).catch(fail));
  }
  const siteOpts = async () => [['', 'All websites'], ...(await api(O('/websites'))).websites.map((w) => [w.id, w.name])];
  /** A campaign audience in words, e.g. "possystem.lk · New lead, Interested · Google Ads · 2 left out". */
  const audText = (a = {}, siteNames = {}) => {
    const stageL = Object.fromEntries(STAGES);
    const parts = [[...(a.website_ids || []), ...(a.website_id ? [a.website_id] : [])].map((id) => siteNames[id] || 'a website').join(', '),
      (a.stages || []).map((s) => stageL[s] || s).join(', '), (a.sources || []).map((s) => SRC[s] || s).join(', '),
      (a.pages || []).length ? `visited ${a.pages.map((pg) => pg.replace(/^[^/]+/, '') || '/').join(', ')}` : '', (a.words || []).length ? `asked about ${a.words.join(', ')}` : '',
      (a.tags || []).length ? `tagged ${a.tags.join(', ')}` : '', (a.exclude || []).length ? `${a.exclude.length} left out` : ''].filter(Boolean);
    return parts.length ? parts.join(' · ') : 'All contacts with WhatsApp';
  };

  // ------------------------------------------------------------------ WhatsApp marketing campaigns
  const CSTATUS = { draft: ['', 'Draft'], scheduled: ['info', 'Scheduled'], sending: ['info', 'Sending'], paused: ['warn', 'Paused'], done: ['ok', 'Completed'], cancelled: ['', 'Cancelled'] };
  const RSTATUS = { queued: ['', 'Waiting'], sent: ['info', 'Sent'], delivered: ['ok', 'Delivered'], read: ['ok', 'Read'], failed: ['bad', 'Failed'] };
  const ctag = (st, map = CSTATUS) => { const [k, l] = map[st] || ['', st]; return `<span class="tag ${k}">${st === 'sending' ? '<i class="pulse-dot"></i>' : ''}${l}</span>`; };
  const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : '—');
  const fillPreview = (body, vars) => esc(body || '').replace(/\{\{\s*(\d+)\s*\}\}/g, (_, i) => `<mark>${esc(vars?.[Number(i) - 1] || `{{${i}}}`)}</mark>`).replace(/\n/g, '<br>');
  const numLabel = (n) => `${n.display_phone || 'WhatsApp'}${n.website_name ? ` · ${n.website_name}` : ''}`;

  views.wacampaigns = async (param) => {
    if (param === 'templates') return waTemplates();
    if (param) return waCampaign(param);
    const [d, siteNames] = await Promise.all([api(O('/wa-campaigns')), siteOpts().then((o) => Object.fromEntries(o)).catch(() => ({}))]);
    if (S.view !== 'wacampaigns') return;
    const head = `<div class="row"><h1>${ic('whatsapp', 22)} WhatsApp campaigns</h1><span class="right"></span>${d.numbers.length ? `<a class="btn ghost" href="#/wacampaigns/templates">${ic('quote', 16)}Templates</a> <button class="btn ghost" id="wc-imp">${ic('users', 16)}Import contacts</button> <button class="btn" id="wc-new">${ic('plus', 16)}New campaign</button>` : ''}</div>`;
    if (!d.available) return shell(`${head}<div class="card"><p>WhatsApp campaigns are included in the Business plan. <a href="#/billing">Upgrade →</a></p></div>`);
    if (!d.numbers.length) return shell(`${head}<div class="card"><h3>Connect a WhatsApp number first</h3><p class="muted">Campaigns are sent from your own WhatsApp Business number through Meta's WhatsApp Cloud API.</p><a class="btn" href="#/integrations">Connect WhatsApp</a></div>`);
    const totals = d.items.reduce((a, c) => { for (const k of ['sent', 'delivered', 'read', 'replied']) a[k] += c[`${k}_count`]; return a; }, { sent: 0, delivered: 0, read: 0, replied: 0 });
    shell(`${head}
<div class="grid g4 wa-stats" style="margin-bottom:14px">${stat('Messages sent', num(totals.sent))}${stat('Delivered', num(totals.delivered), pct(totals.delivered, totals.sent))}${stat('Read', num(totals.read), pct(totals.read, totals.delivered))}${stat('Replied', num(totals.replied), pct(totals.replied, totals.delivered))}</div>
${table([['Campaign', (c) => `<b>${esc(c.name)}</b><div class="muted small">${esc(c.template_name)} · ${esc(audText(c.audience, siteNames))}</div>`], ['Status', (c) => `${ctag(c.status)}${c.last_error ? ` <span class="tag bad" title="${esc(c.last_error)}">${ic('alert', 12)}</span>` : ''}`],
      ['Progress', (c) => c.total_count ? `${meterHtml(c.sent_count + c.failed_count, c.total_count)}` : c.status === 'scheduled' ? `<span class="small">${esc(dt(c.scheduled_at))}</span>` : '—'],
      ['Delivered', (c) => `${num(c.delivered_count)} <span class="muted small">${pct(c.delivered_count, c.sent_count)}</span>`], ['Read', (c) => `${num(c.read_count)} <span class="muted small">${pct(c.read_count, c.delivered_count)}</span>`],
      ['Replied', (c) => `${num(c.replied_count)}`], ['Failed', (c) => (c.failed_count ? `<span class="err">${num(c.failed_count)}</span>` : '0')], ['Created', (c) => date(c.created_at)]], d.items,
      { onClick: (c) => location.hash = `#/wacampaigns/${c.id}`, empty: 'No campaigns yet. Create a template, import your customers\' numbers, then start a campaign.' })}
<div class="card wa-nums" id="wa-nums" style="margin-top:14px"><h3>${ic('users', 16)}WhatsApp numbers by service and pipeline stage</h3><p class="muted small">Loading numbers…</p></div>
<div class="card small muted" style="margin-top:14px"><b>Before you send:</b> only message customers who agreed to hear from you on WhatsApp. Meta charges a fee for each delivered marketing message (see Meta's WhatsApp pricing for Sri Lanka), and limits how many new customers a number can message per day. Customers can reply <b>STOP</b> to unsubscribe; they are then left out of future campaigns automatically.</div>`);
    document.getElementById('wc-new').onclick = () => newCampaignModal(d.numbers);
    document.getElementById('wc-imp').onclick = () => importContactsModal();
    waNumbers(d.numbers);
  };
  const meterHtml = (done, total) => { const p = total ? Math.min(100, Math.round((done / total) * 100)) : 0; return `<div class="meter" style="min-width:90px"><i style="width:${p}%"></i></div><span class="muted small">${num(done)} / ${num(total)}</span>`; };

  /** Every WhatsApp number, as a service × pipeline stage table. Pick a box → the numbers → campaign, move stage or copy. */
  const numPick = { site: null, stage: null }; // null = all
  async function waNumbers(numbers) {
    const el = document.getElementById('wa-nums'); if (!el) return;
    let people; try { people = (await api(O('/wa-campaigns/audience'), { method: 'POST', body: {} })).people; } catch (e) { el.querySelector('p').textContent = e.message; return; }
    if (!el.isConnected) return;
    const sites = [...new Map(people.map((p) => [p.website_id || '', p.website || 'No service'])).entries()].sort((a, b) => !a[0] - !b[0] || a[1].localeCompare(b[1]));
    const hits = (site, stage) => people.filter((p) => (site === null || (p.website_id || '') === site) && (stage === null || p.stage === stage));
    const unticked = new Set();
    const cell = (site, stage) => { const n = hits(site, stage).length; const on = numPick.site === site && numPick.stage === stage;
      return `<td><button type="button" class="${on ? 'on' : ''}" data-site="${site === null ? '*' : esc(site)}" data-stage="${stage || '*'}" aria-pressed="${on}" ${n ? '' : 'disabled'}>${num(n)}</button></td>`; };
    const draw = () => {
      if (!hits(numPick.site, numPick.stage).length) { numPick.site = null; numPick.stage = null; }
      const list = hits(numPick.site, numPick.stage);
      const title = `${numPick.site === null ? 'All services' : sites.find(([k]) => k === numPick.site)?.[1]} · ${numPick.stage ? stageName(numPick.stage) : 'All stages'}`;
      el.innerHTML = `<h3>${ic('users', 16)}WhatsApp numbers by service and pipeline stage</h3>
<p class="muted small">Press a number in the table to see those customers. Customers who replied STOP are left out.</p>
${people.length ? `<div class="wn-scroll"><table class="wn-grid"><thead><tr><th>Service</th>${STAGES.map(([k, l]) => `<th><span class="stage-tag st-${k}">${l}</span></th>`).join('')}<th>All</th></tr></thead><tbody>
${sites.map(([k, l]) => `<tr><th>${esc(l)}</th>${STAGES.map(([s]) => cell(k, s)).join('')}${cell(k, null)}</tr>`).join('')}<tr class="tot"><th>All services</th>${STAGES.map(([s]) => cell(null, s)).join('')}${cell(null, null)}</tr></tbody></table></div>
<div class="wn-bar"><b>${esc(title)}</b><span class="muted small" id="wn-c"></span><span class="right"></span><button type="button" class="btn ghost sm" id="wn-tick">Tick / untick all</button>
<select id="wn-move" aria-label="Move ticked customers to a stage"><option value="">Move ticked to…</option>${STAGES.map(([k, l]) => `<option value="${k}">${l}</option>`).join('')}</select>
<button type="button" class="btn ghost sm" id="wn-copy">Copy numbers</button><button type="button" class="btn sm" id="wn-go">${ic('send', 14)}Create campaign</button></div>
<div class="aud-list"><table class="aud-table"><thead><tr><th></th><th>Name</th><th>WhatsApp</th><th>Service</th><th>Stage</th></tr></thead><tbody>${list.map((p) => `<tr><td><input type="checkbox" data-id="${esc(p.id)}" ${unticked.has(p.id) ? '' : 'checked'} aria-label="Choose ${esc(p.name || p.phone)}"></td><td><a href="#/contacts/${esc(p.id)}">${esc(p.name || '—')}</a></td><td>${esc(p.phone)}</td><td>${esc(p.website || '—')}</td><td><span class="stage-tag st-${esc(p.stage)}">${esc(stageName(p.stage))}</span></td></tr>`).join('')}</tbody></table></div>
<p class="muted small" style="margin:10px 0 0">Old customers still in New lead? <button type="button" class="btn ghost sm" id="wn-sort">Sort old chats automatically</button> Moves customers who already asked about price to Interested, or to Quotation sent if a quotation file was sent.</p>` : '<div class="empty">No WhatsApp numbers yet. They are added when customers chat, or use Import contacts.</div>'}`;
      if (!people.length) return;
      const ticked = () => list.filter((p) => !unticked.has(p.id));
      const count = () => { const n = ticked().length; el.querySelector('#wn-c').textContent = `${num(n)} of ${num(list.length)} ticked`; ['#wn-move', '#wn-copy', '#wn-go'].forEach((s) => { el.querySelector(s).disabled = !n; }); };
      count();
      el.querySelectorAll('.wn-grid button').forEach((b) => { b.onclick = () => { numPick.site = b.dataset.site === '*' ? null : b.dataset.site; numPick.stage = b.dataset.stage === '*' ? null : b.dataset.stage; unticked.clear(); draw(); }; });
      el.querySelectorAll('input[data-id]').forEach((i) => { i.onchange = () => { if (i.checked) unticked.delete(i.dataset.id); else unticked.add(i.dataset.id); count(); }; });
      el.querySelector('#wn-tick').onclick = () => { const all = !ticked().length; list.forEach((p) => (all ? unticked.delete(p.id) : unticked.add(p.id))); el.querySelectorAll('input[data-id]').forEach((i) => { i.checked = all; }); count(); };
      el.querySelector('#wn-move').onchange = (e) => { const stage = e.target.value; const ids = ticked().map((p) => p.id);
        if (!stage || !confirm(`Move ${ids.length} customer${ids.length === 1 ? '' : 's'} to ${stageName(stage)}?`)) { e.target.value = ''; return; }
        api(O('/contacts/bulk-stage'), { method: 'POST', body: { ids, stage } }).then((r) => { toast(`${num(r.moved)} moved to ${stageName(stage)}`); waNumbers(numbers); }).catch(fail); };
      el.querySelector('#wn-copy').onclick = () => navigator.clipboard.writeText(ticked().map((p) => p.phone).join('\n')).then(() => toast(`${num(ticked().length)} numbers copied`)).catch(() => toast('Could not copy', true));
      el.querySelector('#wn-go').onclick = () => { const ids = new Set(ticked().map((p) => p.id)); newCampaignModal(numbers, { site: numPick.site, stage: numPick.stage, exclude: people.filter((p) => !ids.has(p.id)).map((p) => p.id) }); };
      el.querySelector('#wn-sort').onclick = (e) => { e.target.disabled = true; api(O('/sales-automation/sort-old'), { method: 'POST' }).then((r) => { toast(r.interested + r.quotation ? `${r.interested} moved to Interested, ${r.quotation} to Quotation sent` : 'No more customers to move'); waNumbers(numbers); }).catch((x) => { e.target.disabled = false; fail(x); }); };
    };
    draw();
  }

  async function importContactsModal(after) {
    formModal('Import WhatsApp contacts', [
      { name: 'text', label: 'One customer per line: number, name', type: 'textarea', rows: 9, required: true, placeholder: '0771234567, Kasun Silva\n+94 70 123 4567, Nimali' },
      { name: 'tags', label: 'Tag these contacts (comma separated)', value: 'whatsapp', help: 'Use a tag to choose them as a campaign audience, e.g. "pos customers".' },
      { name: 'website_id', label: 'Website', type: 'select', options: await siteOpts(), nullable: true },
    ], async (b) => {
      const r = await api(O('/contacts/import'), { method: 'POST', body: { text: b.text, tags: String(b.tags || '').split(',').map((x) => x.trim()).filter(Boolean), website_id: b.website_id || null } });
      toast(`✅ ${r.created} added, ${r.updated} updated${r.invalid.length ? `, ${r.invalid.length} skipped (not a phone number)` : ''}`);
      after ? after() : route();
    }, 'Import');
  }

  async function newCampaignModal(numbers, preset = {}) {
    const sites = await siteOpts();
    modal('New WhatsApp campaign', `<form id="ncf">
<label>Campaign name<input name="name" required placeholder="New year offer"></label>
<label>Send from<select name="integration_id">${numbers.map((n) => `<option value="${n.id}">${esc(numLabel(n))}</option>`).join('')}</select></label>
<label>Message template<select name="tpl" required><option value="">Loading templates…</option></select><span class="muted small" style="font-weight:400">Only templates Meta has approved can be sent. <a href="#/wacampaigns/templates">Manage templates</a></span></label>
<div id="nc-prev" class="wa-prev" hidden></div><div id="nc-vars"></div>
<fieldset class="aud"><legend>Who gets it</legend><p class="muted small">Numbers come from your contacts automatically (website chats, WhatsApp chats and imports). Pick filters, nothing picked = everyone.</p>
<div class="aud-row"><span>Website</span><div class="aud-chips" data-k="website_ids">${sites.filter(([v]) => v).map(([v, l]) => `<button type="button" data-v="${esc(v)}">${esc(l)}</button>`).join('')}</div></div>
<div class="aud-row"><span>Lead stage</span><div class="aud-chips" data-k="stages">${STAGES.map(([v, l]) => `<button type="button" data-v="${v}">${esc(l)}</button>`).join('')}</div></div>
<div class="aud-row"><span>Came from</span><div class="aud-chips" data-k="sources">${Object.entries(SRC).map(([v, l]) => `<button type="button" data-v="${v}"><i class="src-dot src-${v}"></i>${esc(l)}</button>`).join('')}</div></div>
<div class="aud-row"><span>Pages they visited</span><div class="aud-chips" data-k="pages" id="nc-pages"><span class="muted small">Loading…</span></div></div>
<label>Asked about <span class="muted small" style="font-weight:400">(optional, comma separated: words in their messages or in the pages they opened)</span><input name="words" placeholder="restaurant, pharmacy, salon"></label>
<label>Tags <span class="muted small" style="font-weight:400">(optional, comma separated)</span><input name="tags" placeholder="pos customers, vip"></label>
<p class="small" id="nc-count">Counting contacts…</p>
<details id="nc-list" hidden><summary>See the numbers and untick anyone you don't want to message</summary><div class="aud-tools"><button type="button" class="btn ghost sm" data-tick="all">Tick all</button><button type="button" class="btn ghost sm" data-tick="none">Untick all</button></div><div class="aud-list"></div></details></fieldset>
<label>When<select name="send"><option value="now">Send now</option><option value="schedule">Schedule for later</option><option value="draft">Save as draft</option></select></label>
<label id="nc-when" hidden>Date and time<input name="scheduled_at" type="datetime-local"></label>
<label class="inline"><input type="checkbox" name="consent"> These customers agreed to receive WhatsApp messages from us</label>
<p class="muted small">Meta charges for each delivered marketing message. Customers who reply STOP are unsubscribed automatically.</p>
<div class="row"><button class="btn">${ic('send', 16)}Create campaign</button></div></form>`, (body, close) => {
      const f = body.querySelector('#ncf'); let tpls = [];
      const cur = () => tpls.find((t) => `${t.name}|${t.language}` === f.tpl.value);
      const vals = () => [...body.querySelectorAll('#nc-vars input[data-v]')].map((i) => i.value);
      const preview = () => { const t = cur(); const el = body.querySelector('#nc-prev'); el.hidden = !t; if (t) el.innerHTML = `${t.header?.text ? `<b>${esc(t.header.text)}</b><br>` : ''}${fillPreview(t.body, vals())}${t.footer ? `<div class="muted small">${esc(t.footer)}</div>` : ''}${t.buttons.map((b) => `<div class="wa-btn">${esc(b.text)}</div>`).join('')}`; };
      const drawVars = () => { const t = cur(); const box = body.querySelector('#nc-vars');
        box.innerHTML = t ? [...Array(t.params)].map((_, i) => `<label>Value for {{${i + 1}}}<input data-v value="${i === 0 ? '{name}' : ''}" required placeholder="${i === 0 ? '{name}' : 'e.g. 20%'}"><span class="muted small" style="font-weight:400">${i === 0 ? 'Use {name} for each customer\'s first name.' : 'Same for everyone, or {name}.'}</span></label>`).join('')
          + (t.header && ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(t.header.format) ? `<label>${t.header.format === 'IMAGE' ? 'Image' : t.header.format === 'VIDEO' ? 'Video' : 'Document'} link (public https URL)<input name="header_image_url" required placeholder="https://possystem.lk/offer.jpg"></label>` : '') : '';
        box.querySelectorAll('input').forEach((i) => i.oninput = preview); preview(); };
      const loadTpls = async () => {
        f.tpl.innerHTML = '<option value="">Loading templates…</option>';
        try {
          tpls = (await api(O(`/wa-templates?integration_id=${f.integration_id.value}`))).items.filter((t) => t.status === 'APPROVED');
          f.tpl.innerHTML = tpls.length ? tpls.map((t) => `<option value="${esc(`${t.name}|${t.language}`)}">${esc(t.name)} (${esc(t.language)}, ${esc(String(t.category).toLowerCase())})</option>`).join('') : '<option value="">No approved templates yet: create one under Templates</option>';
        } catch (e) { f.tpl.innerHTML = `<option value="">${esc(e.message)}</option>`; }
        drawVars();
      };
      // Audience: filter chips (none picked = all), then a list of the matching numbers that can be unticked one by one.
      const picked = (k) => [...body.querySelectorAll(`.aud-chips[data-k="${k}"] button.on`)].map((b) => b.dataset.v);
      const words = () => f.words.value.split(',').map((x) => x.trim()).filter((x) => x.length >= 2);
      const filters = () => ({ website_ids: picked('website_ids'), stages: picked('stages'), sources: picked('sources'), pages: picked('pages'), words: words(), tags: f.tags.value.split(',').map((x) => x.trim()).filter(Boolean) });
      const excluded = new Set(preset.exclude || []); let people = [];
      // Pages they visited: one button per page the contacts opened (most visited first), drawn from everyone with the tags.
      const pageLabel = (pg) => { const t = String(pg.title || '').split(/\s+[|–—-]\s+/)[0].trim(); const path = pg.page.replace(/^[^/]+/, '') || '/';
        return t && t.length <= 60 ? t : path.length > 50 ? `…${path.slice(-48)}` : path; };
      const drawPages = (pages) => { const box = body.querySelector('#nc-pages'); const on = new Set(picked('pages'));
        box.innerHTML = pages.length ? pages.map((pg) => `<button type="button" data-v="${esc(pg.page)}" title="${esc(pg.page)}${pg.title ? ` · ${esc(pg.title)}` : ''}" class="${on.has(pg.page) ? 'on' : ''}">${esc(pageLabel(pg))}</button>`).join('')
          : '<span class="muted small">None of these contacts has opened a page on your websites yet (only customers who chatted on a website have page visits).</span>';
        box.querySelectorAll('button').forEach((b) => b.onclick = () => { b.classList.toggle('on'); b.setAttribute('aria-pressed', b.classList.contains('on')); count(); }); };
      for (const [k, v] of [['website_ids', preset.site], ['stages', preset.stage]]) if (v) body.querySelectorAll(`.aud-chips[data-k="${k}"] button`).forEach((b) => { if (b.dataset.v === v) { b.classList.add('on'); b.setAttribute('aria-pressed', 'true'); } });
      const STAGE_L = Object.fromEntries(STAGES);
      const showCount = () => {
        const el = body.querySelector('#nc-count'); const n = people.filter((p) => !excluded.has(p.id)).length;
        const off = people.length - n; el.innerHTML = people.length ? `<b>${num(n)}</b> of ${num(people.length)} contact${people.length === 1 ? '' : 's'} will receive this${off ? ` <span class="muted">(${num(off)} unticked)</span>` : ''}` : '<span class="err">No contacts match these filters. Change the filters or import numbers.</span>';
      };
      const drawList = () => {
        const box = body.querySelector('#nc-list'); box.hidden = !people.length;
        box.querySelector('.aud-list').innerHTML = `<table class="aud-table"><thead><tr><th></th><th>Name</th><th>WhatsApp</th><th>Website</th><th>Stage</th><th>Came from</th></tr></thead><tbody>${people.map((p) => `<tr><td><input type="checkbox" data-id="${esc(p.id)}"${excluded.has(p.id) ? '' : ' checked'} aria-label="Send to ${esc(p.name || p.phone)}"></td><td>${esc(p.name || '—')}</td><td>${esc(p.phone)}</td><td>${esc(p.website || '—')}</td><td>${esc(STAGE_L[p.stage] || p.stage)}</td><td><i class="src-dot src-${esc(p.source)}"></i>${esc(SRC[p.source] || p.source)}</td></tr>`).join('')}</tbody></table>`;
        box.querySelectorAll('input[data-id]').forEach((i) => i.onchange = () => { if (i.checked) excluded.delete(i.dataset.id); else excluded.add(i.dataset.id); showCount(); });
        showCount();
      };
      body.querySelectorAll('[data-tick]').forEach((b) => b.onclick = () => { if (b.dataset.tick === 'all') excluded.clear(); else people.forEach((p) => excluded.add(p.id)); drawList(); });
      // How many numbers each button would give, with the other filters as picked ("Interested 42"). Counted from everyone with the tags.
      const FIELD = { website_ids: 'website_id', stages: 'stage', sources: 'source' };
      let pool = []; let poolTags = null;
      const drawChipCounts = () => {
        const sel = Object.fromEntries(Object.keys(FIELD).map((k) => [k, picked(k)]));
        const fits = (p, skip) => Object.entries(FIELD).every(([k, fld]) => k === skip || !sel[k].length || sel[k].includes(p[fld] || ''));
        body.querySelectorAll('.aud-chips[data-k] button').forEach((b) => {
          const k = b.closest('.aud-chips').dataset.k; if (!FIELD[k] && k !== 'pages') return;
          const n = k === 'pages' ? pool.filter((p) => (p.pages || []).includes(b.dataset.v) && fits(p)).length : pool.filter((p) => (p[FIELD[k]] || '') === b.dataset.v && fits(p, k)).length;
          let c = b.querySelector('.cnt'); if (!c) { c = document.createElement('b'); c.className = 'cnt'; b.append(c); }
          c.textContent = num(n); b.classList.toggle('zero', !n && !b.classList.contains('on'));
        });
      };
      let ct; const count = () => { drawChipCounts(); clearTimeout(ct); ct = setTimeout(async () => {
        const tags = filters().tags; const key = tags.join(',');
        const [r, all] = await Promise.all([api(O('/wa-campaigns/audience'), { method: 'POST', body: filters() }).catch(() => null),
          key === poolTags ? null : api(O('/wa-campaigns/audience'), { method: 'POST', body: { tags } }).catch(() => null)]);
        if (!r || !body.querySelector('#nc-count')) return;
        if (all) { pool = all.people || []; poolTags = key; drawPages(all.pages || []); }
        people = r.people || []; drawList(); drawChipCounts();
      }, 300); };
      body.querySelectorAll('.aud-chips button').forEach((b) => b.onclick = () => { b.classList.toggle('on'); b.setAttribute('aria-pressed', b.classList.contains('on')); count(); });
      f.integration_id.onchange = loadTpls; f.tpl.onchange = drawVars; f.tags.oninput = count; f.words.oninput = count;
      f.send.onchange = () => { body.querySelector('#nc-when').hidden = f.send.value !== 'schedule'; };
      loadTpls(); count();
      f.onsubmit = async (e) => {
        e.preventDefault(); const t = cur(); if (!t) return toast('Choose an approved template');
        const btn = f.querySelector('button'); btn.disabled = true;
        try {
          const c = await api(O('/wa-campaigns'), { method: 'POST', body: { name: f.elements.name.value, integration_id: f.integration_id.value, template_name: t.name, template_language: t.language, variables: vals(),
            header_image_url: f.header_image_url?.value || null, ...filters(), exclude: [...excluded].filter((id) => people.some((p) => p.id === id)),
            send: f.send.value, scheduled_at: f.send.value === 'schedule' && f.scheduled_at.value ? new Date(f.scheduled_at.value).toISOString() : null, consent: f.consent.checked } });
          close(); toast(c.status === 'sending' ? `📣 Sending to ${num(c.total_count)} customers` : c.status === 'scheduled' ? 'Campaign scheduled' : 'Draft saved');
          location.hash = `#/wacampaigns/${c.id}`;
        } catch (x) { fail(x); } finally { btn.disabled = false; }
      };
    });
  }

  async function waCampaign(id) {
    const [{ campaign: c, recipients }, siteNames] = await Promise.all([api(O(`/wa-campaigns/${id}`)), siteOpts().then((o) => Object.fromEntries(o)).catch(() => ({}))]);
    if (S.view !== 'wacampaigns') return;
    const acts = [['draft', 'start', 'Start sending', 'btn'], ['scheduled', 'start', 'Send now', 'btn'], ['sending', 'pause', 'Pause', 'btn ghost'], ['paused', 'resume', 'Resume', 'btn'],
      ['draft|scheduled|sending|paused', 'cancel', 'Cancel', 'btn ghost']].filter(([st]) => st.split('|').includes(c.status)).map(([, a, l, k]) => `<button class="${k} sm" data-act="${a}">${l}</button>`).join(' ');
    const sent = c.sent_count;
    shell(`<a href="#/wacampaigns">← WhatsApp campaigns</a>
<div class="row"><h1>${esc(c.name)}</h1>${ctag(c.status)}<span class="right"></span>${acts} ${['draft', 'done', 'cancelled'].includes(c.status) ? '<button class="btn ghost sm" data-act="delete">Delete</button>' : ''}</div>
${c.last_error ? `<div class="card" style="border-color:var(--bad)"><p class="err" style="margin:0">${ic('alert', 14)} ${esc(c.last_error)}</p></div>` : ''}
<div class="grid g4 wa-stats" style="margin:12px 0">${stat('Sent', `${num(sent)}<span class="muted small" style="font-weight:500"> / ${num(c.total_count)}</span>`, c.failed_count ? `${num(c.failed_count)} failed` : '')}${stat('Delivered', num(c.delivered_count), pct(c.delivered_count, sent))}${stat('Read', num(c.read_count), pct(c.read_count, c.delivered_count))}${stat('Replied', num(c.replied_count), `${pct(c.replied_count, c.delivered_count)} · replies arrive in the Inbox`)}</div>
<div class="grid g2"><div class="card"><h3>Message</h3><div class="wa-prev">${fillPreview(c.template_body, c.variables)}</div>${c.header_image_url ? `<p class="small">Header: <a href="${esc(c.header_image_url)}" target="_blank" rel="noopener">${esc(c.header_image_url)}</a></p>` : ''}</div>
<div class="card"><h3>Details</h3><div class="kv">${[['Template', `${c.template_name} (${c.template_language})`], ['Audience', audText(c.audience, siteNames)], ['Scheduled', c.scheduled_at ? dt(c.scheduled_at) : null], ['Started', c.started_at ? dt(c.started_at) : null], ['Finished', c.finished_at ? dt(c.finished_at) : null]].filter(([, v]) => v).map(([k, v]) => `<div><span>${k}</span><b>${esc(v)}</b></div>`).join('')}</div></div></div>
<h3 style="margin-top:18px">Recipients</h3>
${table([['Customer', (r) => `<b>${esc(r.name || '—')}</b><div class="muted small">+${esc(r.phone)}</div>`], ['Status', (r) => `${ctag(r.status, RSTATUS)}${r.replied_at ? ` <span class="tag wa">${ic('chat', 12)}Replied</span>` : ''}`], ['Sent', (r) => (r.sent_at ? ago(r.sent_at) : '—')], ['Note', (r) => (r.error ? `<span class="err small">${esc(r.error)}</span>` : '')]], recipients,
      { empty: c.status === 'draft' || c.status === 'scheduled' ? 'Recipients are chosen when the campaign starts.' : 'No recipients.' })}`);
    document.querySelectorAll('[data-act]').forEach((b) => b.onclick = async () => {
      const a = b.dataset.act;
      if (a === 'delete') { if (!confirm('Delete this campaign and its results?')) return; await api(O(`/wa-campaigns/${id}`), { method: 'DELETE' }).catch(fail); location.hash = '#/wacampaigns'; return; }
      if (a === 'cancel' && !confirm('Cancel this campaign? Messages not sent yet will not be sent.')) return;
      if (a === 'start' && !confirm('Start sending now? Meta charges for each delivered marketing message.')) return;
      await api(O(`/wa-campaigns/${id}/${a}`), { method: 'POST' }).then(() => waCampaign(id)).catch(fail);
    });
    if (['sending', 'scheduled'].includes(c.status)) setTimeout(() => { if (location.hash === `#/wacampaigns/${id}`) waCampaign(id).catch(() => {}); }, 5000);
  }

  async function waTemplates() {
    const d = await api(O('/wa-campaigns'));
    if (S.view !== 'wacampaigns') return;
    const numbers = d.numbers; const pick = localStorage.getItem('al_wa_tplnum');
    const n = numbers.find((x) => x.id === pick) || numbers[0];
    if (!n) return shell('<a href="#/wacampaigns">← WhatsApp campaigns</a><h1>Templates</h1><div class="card">Connect a WhatsApp number first. <a href="#/integrations">Integrations →</a></div>');
    let items = []; let err = '';
    try { items = (await api(O(`/wa-templates?integration_id=${n.id}`))).items; } catch (e) { err = e.message; }
    const st = (t) => ({ APPROVED: tag('approved', 'ok'), PENDING: tag('in review', 'warn'), REJECTED: `<span class="tag bad" title="${esc(t.rejected_reason || '')}">rejected</span>`, PAUSED: tag('paused', 'warn'), DISABLED: tag('disabled', 'bad') }[t.status] || tag(String(t.status).toLowerCase()));
    shell(`<a href="#/wacampaigns">← WhatsApp campaigns</a>
<div class="row"><h1>Message templates</h1><span class="right"></span>${numbers.length > 1 ? `<select id="tn" style="width:auto">${numbers.map((x) => `<option value="${x.id}" ${x.id === n.id ? 'selected' : ''}>${esc(numLabel(x))}</option>`).join('')}</select>` : ''} <button class="btn" id="tc">${ic('plus', 16)}Create template</button></div>
<p class="muted">WhatsApp only lets businesses start a conversation with an approved template. New templates are reviewed by Meta, usually within minutes (sometimes up to a day). Refresh this page to see the result.</p>
${err ? `<div class="card"><p class="err">${esc(err)}</p></div>` : table([['Name', (t) => `<b>${esc(t.name)}</b><div class="muted small">${esc(t.language)} · ${esc(String(t.category).toLowerCase())}</div>`], ['Status', (t) => `${st(t)}${t.rejected_reason && t.rejected_reason !== 'NONE' ? `<div class="err small">${esc(t.rejected_reason)}</div>` : ''}`], ['Message', (t) => `<span class="small">${esc(t.body.slice(0, 160))}${t.body.length > 160 ? '…' : ''}</span>`]], items, { empty: 'No templates yet. Click Create template.' })}`);
    const tn = document.getElementById('tn'); if (tn) tn.onchange = () => { localStorage.setItem('al_wa_tplnum', tn.value); waTemplates(); };
    document.getElementById('tc').onclick = () => formModal('Create a WhatsApp template', [
      { name: 'name', label: 'Template name', required: true, placeholder: 'new_year_offer', help: 'Lowercase letters, numbers and underscores.' },
      { name: 'category', label: 'Type', type: 'select', value: 'MARKETING', options: [['MARKETING', 'Marketing (offers, news, promotions)'], ['UTILITY', 'Utility (order updates, reminders)']] },
      { name: 'language', label: 'Language', type: 'select', value: 'en', options: [['en', 'English'], ['en_US', 'English (US)'], ['si', 'Sinhala'], ['ta', 'Tamil']] },
      { name: 'header_text', label: 'Title (optional, bold first line)', placeholder: '🎉 New year offer' },
      { name: 'body', label: 'Message', type: 'textarea', rows: 5, required: true, value: 'Hi {{1}}! 🎉 Get {{2}} off POS System this week only. Reply to this message to order.', help: 'Use {{1}}, {{2}}… for values that change. In a campaign, {{1}} is usually the customer\'s name.' },
      { name: 'examples', label: 'Example values for {{1}}, {{2}}… separated by |', value: 'Kasun | 20%', help: 'Meta needs examples to review the template.' },
      { name: 'footer', label: 'Footer (optional)', value: 'Reply STOP to unsubscribe' },
      { name: 'button_text', label: 'Website button text (optional)', placeholder: 'View offer' },
      { name: 'button_url', label: 'Website button link (optional)', placeholder: 'https://possystem.lk/offer' },
    ], async (b) => {
      await api(O('/wa-templates'), { method: 'POST', body: { ...b, integration_id: n.id, examples: String(b.examples || '').split('|').map((x) => x.trim()).filter(Boolean) } });
      toast('✅ Template sent to Meta for review'); waTemplates();
    }, 'Submit to Meta');
  }
  views.campaigns = () => collectionView({
    title: 'Proactive campaigns', path: 'campaigns', feature: 'campaigns', intro: 'Start conversations automatically based on visitor behaviour.',
    columns: [['Name', 'name'], ['Trigger', (c) => `${esc(c.trigger?.type)} ${esc(c.trigger?.value ?? '')}`], ['Shown', 'shown_count'], ['Engaged', 'engaged_count'], ['Active', (c) => (c.is_active ? tag('active') : tag('paused'))]],
    fields: async (c = {}) => [{ name: 'name', label: 'Name', value: c.name, required: true }, { name: 'website_id', label: 'Website', type: 'select', value: c.website_id || '', options: await siteOpts(), nullable: true }, { name: 'message', label: 'Message', type: 'textarea', value: c.message, required: true },
      { name: 'trigger_type', label: 'Trigger', type: 'select', value: c.trigger?.type, options: [['time_on_page', 'Time on page (seconds)'], ['url_match', 'URL contains'], ['page_views', 'Page views at least'], ['returning_visitor', 'Returning visitor'], ['exit_intent', 'Exit intent']] }, { name: 'trigger_value', label: 'Trigger value', value: c.trigger?.value ?? '30' }, { name: 'is_active', label: 'Active', type: 'checkbox', value: c.is_active ?? true }],
    toBody: ({ trigger_type, trigger_value, ...b }) => ({ ...b, trigger: { type: trigger_type, value: /^\d+$/.test(trigger_value || '') ? Number(trigger_value) : trigger_value } }),
  });
  // ------------------------------------------------------------------ SMS and email campaigns
  /**
   * Who gets it: Website / Lead stage / Came from buttons (with how many each gives), tags, and the list of people to untick.
   * `path` is the audience endpoint; `key` is 'phone' or 'email'. Returns { filters(), people(), onChange(fn) }.
   */
  async function audiencePicker(box, path, key, { contact_ids: only, label } = {}) {
    const sites = only ? [] : (await siteOpts()).filter(([v]) => v);
    box.innerHTML = `<fieldset class="aud"><legend>Who gets it</legend>${only ? `<p class="small">${ic('search', 14)} <b>${esc(label || 'Chosen businesses')}</b>: only these get it. Untick anyone below to leave them out.</p><input data-tags type="hidden" value="">` : `<p class="muted small">Pick filters, nothing picked = everyone with ${key === 'phone' ? 'a phone number' : 'an email address'}.</p>
${key === 'email' ? '<label class="inline"><input type="checkbox" data-proven> <span><b>Only verified emails from previous campaigns</b><br><span class="muted small" style="font-weight:400">Addresses from your earlier campaigns and Lead autopilot that were verified or delivered. Any that bounced, marked you as spam or unsubscribed are left out.</span></span></label>' : ''}
${sites.length > 1 ? `<div class="aud-row"><span>Website</span><div class="aud-chips" data-k="website_ids">${sites.map(([v, l]) => `<button type="button" data-v="${esc(v)}">${esc(l)}</button>`).join('')}</div></div>` : ''}
<div class="aud-row"><span>Lead stage</span><div class="aud-chips" data-k="stages">${STAGES.map(([v, l]) => `<button type="button" data-v="${v}">${esc(l)}</button>`).join('')}</div></div>
<div class="aud-row"><span>Came from</span><div class="aud-chips" data-k="sources">${Object.entries(SRC).map(([v, l]) => `<button type="button" data-v="${v}"><i class="src-dot src-${v}"></i>${esc(l)}</button>`).join('')}</div></div>
<label>Tags <span class="muted small" style="font-weight:400">(optional, comma separated)</span><input data-tags placeholder="pos customers, vip"></label>`}
<p class="small" data-count>Counting contacts…</p>
<details data-list hidden><summary>See the ${key === 'phone' ? 'numbers' : 'addresses'} and untick anyone you don't want to message</summary><div class="aud-tools"><button type="button" class="btn ghost sm" data-tick="all">Tick all</button><button type="button" class="btn ghost sm" data-tick="none">Untick all</button></div><div class="aud-list"></div></details></fieldset>`;
    const FIELD = { website_ids: 'website_id', stages: 'stage', sources: 'source' };
    const picked = (k) => [...box.querySelectorAll(`.aud-chips[data-k="${k}"] button.on`)].map((b) => b.dataset.v);
    const tags = () => box.querySelector('[data-tags]').value.split(',').map((x) => x.trim()).filter(Boolean);
    const proven = () => !!box.querySelector('[data-proven]')?.checked;
    const excluded = new Set(); let pool = []; let poolTags = null; let people = []; const listeners = [];
    const fits = (p, skip) => Object.entries(FIELD).every(([k, f]) => k === skip || !picked(k).length || picked(k).includes(p[f] || ''));
    const chosen = () => people.filter((p) => !excluded.has(p.id));
    const draw = () => {
      box.querySelectorAll('.aud-chips[data-k] button').forEach((b) => {
        const k = b.closest('.aud-chips').dataset.k; const n = pool.filter((p) => (p[FIELD[k]] || '') === b.dataset.v && fits(p, k)).length;
        let c = b.querySelector('.cnt'); if (!c) { c = document.createElement('b'); c.className = 'cnt'; b.append(c); }
        c.textContent = num(n); b.classList.toggle('zero', !n && !b.classList.contains('on'));
      });
      const n = chosen().length; const off = people.length - n;
      box.querySelector('[data-count]').innerHTML = people.length ? `<b>${num(n)}</b> of ${num(people.length)} contact${people.length === 1 ? '' : 's'} will receive this${off ? ` <span class="muted">(${num(off)} unticked)</span>` : ''}` : '<span class="err">No contacts match these filters.</span>';
      const list = box.querySelector('[data-list]'); list.hidden = !people.length;
      list.querySelector('.aud-list').innerHTML = `<table class="aud-table"><thead><tr><th></th><th>Name</th><th>${key === 'phone' ? 'Phone' : 'Email'}</th><th>Website</th><th>Stage</th></tr></thead><tbody>${people.map((p) => `<tr><td><input type="checkbox" data-id="${esc(p.id)}"${excluded.has(p.id) ? '' : ' checked'}></td><td>${esc(p.name || '—')}</td><td>${esc(p[key])}</td><td>${esc(p.website || '—')}</td><td><span class="stage-tag st-${esc(p.stage)}">${esc(stageName(p.stage))}</span></td></tr>`).join('')}</tbody></table>`;
      list.querySelectorAll('input[data-id]').forEach((i) => i.onchange = () => { if (i.checked) excluded.delete(i.dataset.id); else excluded.add(i.dataset.id); draw(); listeners.forEach((f) => f()); });
    };
    let t; const load = () => { clearTimeout(t); t = setTimeout(async () => {
      const ids = { ...(only ? { contact_ids: only } : {}), ...(proven() ? { proven: true } : {}) }; const poolKey = `${proven()}|${tags().join(',')}`;
      const f = { website_ids: picked('website_ids'), stages: picked('stages'), sources: picked('sources'), tags: tags(), ...ids };
      const [r, all] = await Promise.all([api(O(path), { method: 'POST', body: f }).catch(() => null), poolKey === poolTags ? null : api(O(path), { method: 'POST', body: { tags: tags(), ...ids } }).catch(() => null)]);
      if (!r || !box.isConnected) return;
      if (all) { pool = all.people || []; poolTags = poolKey; }
      people = r.people || []; draw(); listeners.forEach((fn) => fn());
    }, 300); };
    box.querySelectorAll('.aud-chips button').forEach((b) => b.onclick = () => { b.classList.toggle('on'); b.setAttribute('aria-pressed', b.classList.contains('on')); load(); });
    box.querySelector('[data-tags]').oninput = load;
    const pv = box.querySelector('[data-proven]'); if (pv) pv.onchange = () => { load(); listeners.forEach((f) => f()); };
    box.querySelectorAll('[data-tick]').forEach((b) => b.onclick = () => { if (b.dataset.tick === 'all') excluded.clear(); else people.forEach((p) => excluded.add(p.id)); draw(); listeners.forEach((f) => f()); });
    load();
    return { filters: () => ({ website_ids: picked('website_ids'), stages: picked('stages'), sources: picked('sources'), tags: tags(), exclude: [...excluded], ...(only ? { contact_ids: only } : {}), ...(proven() ? { proven: true } : {}) }), proven, count: () => chosen().length, onChange: (fn) => listeners.push(fn) };
  }
  const audWords = (a = {}, siteNames = {}) => [a.proven ? 'Verified emails from previous campaigns' : '', (a.contact_ids || []).length ? `${num(a.contact_ids.length)} chosen contacts (Lead finder)` : '', (a.website_ids || []).map((id) => siteNames[id] || 'website').join(', '), (a.stages || []).map(stageName).join(', '), (a.sources || []).map((s) => SRC[s] || s).join(', '),
    (a.tags || []).length ? `tags: ${a.tags.join(', ')}` : '', (a.exclude || []).length ? `${num(a.exclude.length)} left out` : ''].filter(Boolean).join(' · ') || 'Everyone';

  views.smscampaigns = async () => {
    const [d, siteNames] = await Promise.all([api(O('/sms')), siteOpts().then((o) => Object.fromEntries(o)).catch(() => ({}))]);
    if (S.view !== 'smscampaigns') return;
    const a = d.account; const head = `<div class="row"><h1>${ic('phone', 22)} SMS campaigns</h1><span class="right"></span>${a.connected ? '<button class="btn ghost" id="sms-off">Disconnect e-SMS.lk</button>' : ''}</div>`;
    if (!a.connected) {
      shell(`${head}<div class="card" style="max-width:640px"><h3>Connect your e-SMS.lk account</h3><p class="muted">SMS campaigns are sent through your own <a href="https://e-sms.lk" target="_blank" rel="noopener">e-SMS.lk</a> account, from your approved sender names, using your SMS credits.</p>
<ol class="small"><li>Log in to <a href="https://e-sms.lk/login" target="_blank" rel="noopener">e-sms.lk</a>.</li><li>Open <b>API / Developers</b> and create an <b>API token</b>.</li><li>Paste the token here.</li></ol>
<form id="sms-con"><label>e-SMS.lk API token<input name="token" required autocomplete="off" placeholder="1|xxxxxxxxxxxxxxxx"></label><button class="btn">${ic('plug', 16)}Connect</button></form></div>`);
      document.getElementById('sms-con').onsubmit = (e) => { e.preventDefault(); const b = e.target.querySelector('button'); b.disabled = true;
        api(O('/sms/account'), { method: 'PUT', body: { token: e.target.token.value.trim() } }).then(() => { toast('e-SMS.lk connected'); views.smscampaigns(); }).catch((x) => { b.disabled = false; fail(x); }); };
      return;
    }
    const senders = (a.senders || []).filter((s) => s.active);
    const sent = d.items.filter((c) => c.status === 'sent');
    shell(`${head}
${a.error ? `<div class="card"><p class="err">${esc(a.error)}</p></div>` : ''}
<div class="grid g4 wa-stats" style="margin-bottom:14px">${stat('SMS credits left', a.balance === undefined ? '—' : num(a.balance), a.rate ? `Rs ${a.rate} per SMS` : '')}${stat('Account', esc(a.account_name || 'e-SMS.lk'), esc(a.account_email || ''))}${stat('Campaigns sent', num(sent.length))}${stat('SMS sent', num(sent.reduce((t, c) => t + (c.total_count || 0), 0)), `${num(sent.reduce((t, c) => t + (c.units || 0), 0))} credits`)}</div>
<div class="card" id="sms-new"><h3>${ic('send', 16)}New SMS campaign</h3>
${senders.length ? `<form id="smsf"><div class="grid g2"><label>Campaign name<input name="name" placeholder="Year-end offer"></label>
<label>Sender name<select name="sender_id">${senders.map((s) => `<option>${esc(s.sender_id)}</option>`).join('')}</select></label></div>
<label>Message<textarea name="message" rows="5" maxlength="1600" required placeholder="Year-end offer! 20% off all SMS packages until 31 Dec. Register: https://e-sms.lk/register"></textarea><span class="muted small" id="sms-len" style="font-weight:400">The same message goes to everyone.</span></label>
<div id="sms-aud"></div>
<p class="small" id="sms-cost"></p>
<label class="inline"><input type="checkbox" name="consent" required> These customers agreed to receive SMS from us</label>
<div class="row"><button class="btn">${ic('send', 16)}Send SMS campaign</button></div></form>` : `<p class="muted">Your e-SMS.lk account has no approved sender name yet. Request one in your <a href="https://e-sms.lk" target="_blank" rel="noopener">e-SMS.lk dashboard</a> (Sender IDs); it shows here once approved.</p>${(a.senders || []).length ? `<p class="small">Waiting: ${a.senders.map((s) => `${esc(s.sender_id)} (${esc(s.status)})`).join(', ')}</p>` : ''}`}</div>
<div class="card"><h3>Sent campaigns</h3>${table([['Campaign', (c) => `<b>${esc(c.name)}</b><div class="muted small">${esc(c.sender_id)} · ${esc(audWords(c.audience, siteNames))}</div><div class="small">${esc(c.message.slice(0, 120))}${c.message.length > 120 ? '…' : ''}</div>`],
      ['Status', (c) => (c.status === 'sent' ? '<span class="tag ok">Sent</span>' : `<span class="tag bad" title="${esc(c.error || '')}">Failed</span><div class="muted small">${esc(c.error || '')}</div>`)],
      ['Numbers', (c) => num(c.total_count)], ['Credits', (c) => (c.units === null || c.units === undefined ? '—' : num(c.units))], ['Cost', (c) => (c.cost === null ? '—' : `Rs ${Number(c.cost).toLocaleString('en-LK', { maximumFractionDigits: 2 })}`)], ['Sent', (c) => dt(c.created_at)]],
      d.items, { empty: 'No SMS campaigns yet.' })}<p class="muted small">Delivery reports for each number are in your e-SMS.lk dashboard.</p></div>`);
    document.getElementById('sms-off')?.addEventListener('click', () => { if (confirm('Disconnect e-SMS.lk? You can connect again with a new token.')) api(O('/sms/account'), { method: 'DELETE' }).then(() => views.smscampaigns()).catch(fail); });
    const f = document.getElementById('smsf'); if (!f) return;
    const aud = await audiencePicker(document.getElementById('sms-aud'), '/sms/audience', 'phone');
    let et; const estimate = () => { clearTimeout(et); et = setTimeout(async () => {
      const el = document.getElementById('sms-cost'); if (!el) return;
      const msg = f.message.value.trim(); const n = aud.count();
      if (!msg || !n) { el.textContent = ''; document.getElementById('sms-len').textContent = 'The same message goes to everyone.'; return; }
      const r = await api(O('/sms/estimate'), { method: 'POST', body: { message: msg, ...aud.filters() } }).catch((x) => ({ error: x.message }));
      if (!document.getElementById('sms-cost')) return;
      if (r.error) { el.innerHTML = `<span class="err">${esc(r.error)}</span>`; return; }
      document.getElementById('sms-len').textContent = `${num(r.length ?? msg.length)} characters · ${num(r.segments)} SMS part${r.segments === 1 ? '' : 's'} per number${r.encoding === 'unicode' ? ' (Sinhala / Tamil / emoji: 70 characters per part)' : ''}`;
      const low = a.balance !== undefined && r.units > a.balance;
      el.innerHTML = `<b>${num(r.recipients)}</b> numbers × ${num(r.segments)} = <b>${num(r.units)} credits</b> (about Rs ${Number(r.cost || 0).toLocaleString('en-LK', { maximumFractionDigits: 2 })})${low ? ` <span class="err">· only ${num(a.balance)} credits left: top up at e-sms.lk</span>` : ''}`;
    }, 500); };
    f.message.oninput = estimate; aud.onChange(estimate);
    f.onsubmit = async (e) => {
      e.preventDefault(); const n = aud.count();
      if (!n) return toast('No contacts selected');
      if (!confirm(`Send this SMS to ${num(n)} number${n === 1 ? '' : 's'} now? Credits are charged by e-SMS.lk.`)) return;
      const b = f.querySelector('button.btn'); b.disabled = true;
      try { const c = await api(O('/sms/campaigns'), { method: 'POST', body: { name: f.name.value.trim() || undefined, sender_id: f.sender_id.value, message: f.message.value.trim(), ...aud.filters() } }); toast(`Sent to ${num(c.total_count)} numbers`); views.smscampaigns(); }
      catch (x) { b.disabled = false; fail(x); views.smscampaigns(); }
    };
  };

  // Lead finder: Sri Lankan businesses to offer IT solutions to, with the contact email each publishes.
  let lfTimer = null;
  const lfState = { search_id: '', status: 'new', has_email: localStorage.getItem('al_lf_email') !== '0', q: '' };
  // Email verification results (Email verifier, Lead finder, Lead autopilot).
  const AP_VER = { valid: 'ok', invalid: 'bad', risky: 'warn', unknown: 'info' };
  const verTag = (v) => (v ? ` <span class="tag ${AP_VER[v.status] || ''}" title="${esc(v.reason || '')}">${v.status === 'valid' ? ic('check', 12) : ''}${esc(v.label)}</span>` : '');
  const evState = { open: '', filter: '' }; let evTimer = null;
  // A CSV cell; text a spreadsheet would run as a formula (=, +, -, @) is kept as text.
  const csvCell = (v) => { let x = String(v ?? ''); if (/^[=+\-@\t\r]/.test(x)) x = `'${x}`; return `"${x.replace(/"/g, '""')}"`; };

  // Email verifier: check addresses before emailing them. Lead autopilot emails verified addresses only.
  views.emailverifier = async () => {
    const items = (await api(O('/email-verifier'))).items; if (S.view !== 'emailverifier') return;
    const done = (l) => l.total - l.counts.pending;
    const waiting = items.find((l) => l.waiting)?.waiting;
    shell(`<div class="row"><h1>${ic('check', 22)} Email verifier</h1></div>
<p class="muted" style="margin-top:-6px">Checks that email addresses really exist before you email them, so fewer emails bounce and your sending stays healthy. Each address is checked for: correct form; placeholders and website code (you@example.com); mistyped domains (gmial.com); throw-away mail services; a mail server for the domain; and, finally, the mail server is asked whether the mailbox exists (nothing is sent). <b>Lead autopilot emails verified addresses only</b>, and uses these results.</p>
<div class="grid g4 wa-stats" style="margin-bottom:14px">${stat('Verified', num(items.reduce((t, l) => t + l.counts.valid, 0)), 'mailbox exists')}${stat('Does not exist', num(items.reduce((t, l) => t + l.counts.invalid, 0)), 'would bounce')}${stat('Cannot be confirmed', num(items.reduce((t, l) => t + l.counts.risky, 0)), 'accepts any address, or full')}${stat('Being checked', num(items.reduce((t, l) => t + l.counts.pending, 0)), `${num(items.reduce((t, l) => t + l.counts.unknown, 0))} not verified yet`)}</div>
${waiting ? `<div class="card"><p class="err" style="margin:0">${ic('alert', 14)} ${esc(waiting)}</p></div>` : ''}
<div class="card"><h3>${ic('search', 16)}Check one address</h3><form id="ev-one" class="row"><input name="email" type="email" required placeholder="name@business.lk" style="flex:1"><button class="btn">Check</button></form><div id="ev-one-r" style="margin-top:8px"></div></div>
<div class="card"><h3>${ic('plus', 16)}Check a list</h3><form id="ev-new">
<label>Addresses <span class="muted small">(one per line, or paste any text or a spreadsheet column: every address in it is picked out)</span><textarea name="text" rows="6" placeholder="info@shop.lk&#10;sales@hotel.lk"></textarea></label>
<div class="row" style="flex-wrap:wrap;gap:8px"><label class="inline small">Or a file (.csv, .txt) <input type="file" id="ev-file" accept=".csv,.txt,.tsv,text/plain,text/csv"></label><span class="muted small" id="ev-count"></span></div>
<div class="row" style="flex-wrap:wrap;gap:8px"><input name="name" maxlength="200" placeholder="List name (optional)" style="flex:1;min-width:180px"><button class="btn">${ic('check', 16)}Check list</button></div></form>
<div class="row" style="gap:8px;margin-top:10px;flex-wrap:wrap"><span class="muted small">Or check:</span><button class="btn ghost sm" data-src="lead_finder">${ic('search', 14)}All Lead finder emails</button><button class="btn ghost sm" data-src="contacts">${ic('users', 14)}All contacts</button></div></div>
<div class="card"><h3>Lists</h3>${items.length ? table([
      ['List', (l) => `<b>${esc(l.name)}</b><div class="muted small">${dt(l.created_at)} · ${num(l.total)} addresses</div>`],
      ['Progress', (l) => (l.status === 'running' ? `<i class="pulse-dot"></i> ${num(done(l))} / ${num(l.total)} <div class="meter" style="width:120px"><i style="width:${l.total ? Math.round((done(l) / l.total) * 100) : 0}%"></i></div>` : '<span class="tag ok">Done</span>')],
      ['Verified', (l) => `<b>${num(l.counts.valid)}</b>`], ['Does not exist', (l) => num(l.counts.invalid)], ['Cannot be confirmed', (l) => num(l.counts.risky)], ['Not verified yet', (l) => num(l.counts.unknown)],
      ['', (l) => `<span class="row" style="gap:6px;flex-wrap:nowrap"><button class="btn ghost sm" data-ev-show="${l.id}">${evState.open === l.id ? 'Hide' : 'Show'}</button><button class="btn ghost sm" data-ev-csv="${l.id}" title="Download the results">${ic('download', 14)}CSV</button>${l.counts.unknown ? `<button class="btn ghost sm" data-ev="recheck" data-id="${l.id}" title="Ask again about the addresses not verified yet">Check again</button>` : ''}<button class="btn ghost sm" data-ev="delete" data-id="${l.id}" title="Delete">${ic('trash', 14)}</button></span>`]],
      items) : '<p class="muted">No lists yet. Paste addresses above, or check your Lead finder emails.</p>'}
${evState.open && items.some((l) => l.id === evState.open) ? `<div style="margin-top:12px"><div class="chips" id="ev-filter">${[['', 'All'], ['valid', 'Verified'], ['invalid', 'Does not exist'], ['risky', 'Cannot be confirmed'], ['unknown', 'Not verified yet'], ['pending', 'Being checked']].map(([v, l]) => `<button type="button" data-f="${v}" class="${evState.filter === v ? 'on' : ''}">${l}</button>`).join('')}</div><div id="ev-list" style="margin-top:10px"><p class="muted">Loading…</p></div></div>` : ''}</div>`);
    const reload = () => views.emailverifier();
    const one = document.getElementById('ev-one');
    one.onsubmit = async (e) => { e.preventDefault(); const b = one.querySelector('button'); const out = document.getElementById('ev-one-r'); b.disabled = true; out.innerHTML = '<span class="muted small">Asking the mail server…</span>';
      try { const r = await api(O('/email-verifier/check'), { method: 'POST', body: { email: one.email.value.trim() } }); out.innerHTML = `<b>${esc(r.email)}</b>${verTag(r)} <span class="muted small">${esc(r.reason || '')}</span>`; }
      catch (x) { out.innerHTML = ''; fail(x); } finally { b.disabled = false; } };
    const f = document.getElementById('ev-new');
    const pick = (t) => [...new Set((String(t).match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,24}/gi) || []).map((x) => x.toLowerCase()))];
    const showCount = () => { const n = pick(f.text.value).length; document.getElementById('ev-count').textContent = n ? `${num(n)} addresses found` : ''; };
    f.text.oninput = showCount;
    document.getElementById('ev-file').onchange = async (e) => { const file = e.target.files[0]; if (!file) return; if (file.size > 20e6) return toast('The file is too large (20 MB at most)');
      const list = pick(await file.text()); f.text.value = list.join('\n'); if (!f.name.value) f.name.value = file.name.replace(/\.[^.]+$/, '').slice(0, 200); showCount(); };
    f.onsubmit = async (e) => { e.preventDefault(); const list = pick(f.text.value); if (!list.length) return toast('Paste or choose some email addresses');
      const b = f.querySelector('button'); b.disabled = true;
      try { const r = await api(O('/email-verifier'), { method: 'POST', body: { text: list.join('\n'), name: f.name.value.trim() || undefined } }); evState.open = r.id; evState.filter = ''; toast(`Checking ${num(r.total)} addresses: results appear as they come in`); reload(); }
      catch (x) { b.disabled = false; fail(x); } };
    document.querySelectorAll('[data-src]').forEach((b) => { b.onclick = async () => { b.disabled = true;
      try { const r = await api(O('/email-verifier'), { method: 'POST', body: { source: b.dataset.src } }); evState.open = r.id; evState.filter = ''; toast(`Checking ${num(r.total)} addresses${r.capped ? ` (the first ${num(r.total)}: run it again later for the other ${num(r.capped)})` : ''}`); reload(); } catch (x) { b.disabled = false; fail(x); } }; });
    document.querySelectorAll('[data-ev]').forEach((b) => { b.onclick = async () => {
      if (b.dataset.ev === 'delete' && !confirm('Delete this list? The results stay known to Lead autopilot.')) return;
      b.disabled = true;
      try { await api(O(`/email-verifier/${b.dataset.id}/${b.dataset.ev}`), { method: 'POST' }); if (b.dataset.ev === 'delete' && evState.open === b.dataset.id) evState.open = ''; reload(); } catch (x) { b.disabled = false; fail(x); } }; });
    document.querySelectorAll('[data-ev-show]').forEach((b) => { b.onclick = () => { evState.open = evState.open === b.dataset.evShow ? '' : b.dataset.evShow; evState.filter = ''; reload(); }; });
    document.querySelectorAll('[data-ev-csv]').forEach((b) => { b.onclick = async () => {
      try { const r = await api(O(`/email-verifier/${b.dataset.evCsv}?all=1`)); const q = csvCell;
        const csv = [['Email', 'Result', 'Why', 'Checked'].map(q).join(','), ...r.items.map((i) => [i.email, i.label, i.reason, i.checked_at].map(q).join(','))].join('\r\n');
        const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([`\ufeff${csv}`], { type: 'text/csv' })); a.download = `${r.name.replace(/[^\w.-]+/g, '-').slice(0, 60) || 'emails'}-verified.csv`; a.click(); } catch (x) { fail(x); } }; });
    const loadList = async () => {
      const el = document.getElementById('ev-list'); if (!el) return;
      const r = await api(O(`/email-verifier/${evState.open}${evState.filter ? `?filter=${evState.filter}` : ''}`)); if (S.view !== 'emailverifier') return;
      el.innerHTML = table([['Email', (i) => esc(i.email)], ['Result', (i) => (i.status ? verTag(i) : '<span class="tag"><i class="pulse-dot"></i>Checking…</span>')], ['Why', (i) => `<span class="muted small">${esc(i.reason || '')}</span>`], ['Checked', (i) => (i.checked_at ? `<span class="small">${dt(i.checked_at)}</span>` : '')]],
        r.items, { empty: 'Nothing here.' }) + (r.items.length >= 2000 ? '<p class="muted small">The first 2,000 are shown: download the CSV for all.</p>' : '');
    };
    document.querySelectorAll('#ev-filter [data-f]').forEach((b) => { b.onclick = () => { evState.filter = b.dataset.f; document.querySelectorAll('#ev-filter [data-f]').forEach((x) => x.classList.toggle('on', x === b)); loadList().catch(fail); }; });
    loadList().catch(fail);
    clearInterval(evTimer);
    if (items.some((l) => l.status === 'running')) evTimer = setInterval(() => { if (S.view !== 'emailverifier') return clearInterval(evTimer); const typing = document.getElementById('ev-new')?.text.value.trim() || document.querySelector('#ev-one input')?.value.trim() || ['TEXTAREA', 'INPUT', 'SELECT'].includes(document.activeElement?.tagName);
      if (!typing && !document.querySelector('.modal')) reload(); }, 10000);
  };

  views.leadfinder = async () => {
    const [d, sites] = await Promise.all([api(O('/lead-finder')), siteOpts().catch(() => [])]);
    if (S.view !== 'leadfinder') return;
    const running = d.searches.filter((s) => s.status === 'running').length;
    const SRCN = d.sources || { osm: 'OpenStreetMap', google: 'Google' };
    const ov = d.overture || {};
    const STN = { running: ['info', 'Running'], paused: ['', 'Paused'], done: ['ok', 'Done'], failed: ['bad', 'Stopped'] };
    shell(`<div class="row"><h1>${ic('search', 22)} Lead finder</h1><span class="right"></span>${running ? `<span class="tag ${d.busy ? 'warn' : 'info'}">${d.busy ? 'Waiting: server busy' : '<i class="pulse-dot"></i>Working in the background'}</span>` : ''}</div>
<p class="muted" style="margin-top:-6px">Finds Sri Lankan businesses by type and district (free: Overture Maps, Rainbow Pages and OpenStreetMap), then reads each business's own website for the contact email it publishes. It works a little at a time, only while the server is not busy. Add the ones you want to <b>Contacts</b>, then reach them with email, SMS or WhatsApp campaigns.</p>
<div class="grid g4 wa-stats" style="margin-bottom:14px">${stat('Businesses found', num(d.totals.leads))}${stat('With an email', num(d.totals.with_email))}${stat('Added to contacts', num(d.totals.added))}${stat('Searches running', num(running))}</div>
<div class="card"><h3>${ic('plus', 16)}New search</h3><form id="lf-new"><div class="grid g4">
<label>Business type<select name="category">${d.categories.map((c) => `<option value="${c.key}">${esc(c.label)}</option>`).join('')}</select></label>
<label>District<select name="area">${d.areas.map((a) => `<option value="${a.key}">${esc(a.label)}</option>`).join('')}</select></label>
<label>Search in<select name="source"><option value="all">All free sources (recommended)</option><option value="overture">Overture Maps (free)</option><option value="rainbow">Rainbow Pages (free, many with an email)</option><option value="osm">OpenStreetMap (free)</option><option value="google" ${d.google ? '' : 'disabled'}>Google business profiles${d.google ? '' : ' (add API key below)'}</option></select></label>
<label>Words <span class="muted small">(optional)</span><input name="keyword" maxlength="120" placeholder="e.g. garment factory"></label></div>
<div class="row"><button class="btn">${ic('search', 16)}Start search</button><span class="muted small">All free sources searches Overture Maps, Rainbow Pages and OpenStreetMap together; the same business is kept once. Words narrow the search (Overture Maps, Rainbow Pages, Google); with "Your own words" they are the search.</span></div></form>
<p class="small" style="margin:10px 0 0">${ov.ready ? `Overture Maps: <b>${num(ov.count)}</b> Sri Lankan businesses ready (release ${esc(ov.release)}, refreshed monthly)${ov.syncing ? ' · <span class="muted">updating…</span>' : ''}` : ov.syncing ? '<i class="pulse-dot"></i> Getting the Overture Maps businesses ready (first time only, a few minutes)…' : ov.error ? `<span class="err">Overture Maps: ${esc(ov.error)}</span>` : '<span class="muted">Overture Maps is downloaded the first time you search it.</span>'}</p>
${d.google ? `<p class="small" style="margin:10px 0 0">Google this month: <b>${num(d.google_usage.used)}</b> of <b>${num(d.google_usage.limit)}</b> free requests used${d.google_usage.used >= d.google_usage.limit ? ' · <span class="err">limit reached: Google searches wait until the 1st of next month, so nothing is charged</span>' : ` · about ${num(Math.floor((d.google_usage.limit - d.google_usage.used) / 3))} more searches free`}</p>` : ''}
<details style="margin-top:10px"><summary class="small">${d.google ? '✅ Google Places API key added' : 'Add a Google Places API key (optional)'}</summary>
<p class="small muted">In <a href="https://console.cloud.google.com/apis/library/places.googleapis.com" target="_blank" rel="noopener">Google Cloud</a>: turn on <b>Places API (New)</b>, create an API key (restrict it to that API) and paste it here. Google gives 1,000 free requests a month. To keep it free, this page stops Google searches at ${num(d.google_usage.limit)} requests a month (each search makes up to 3 requests, 60 businesses) and carries on next month. For extra safety, also set a daily quota of 30 in Google Cloud → Places API (New) → Quotas.</p>
<form id="lf-key" class="row"><input name="key" type="password" autocomplete="off" placeholder="${d.google ? 'Paste a new key to replace it' : 'AIza…'}" style="flex:1"><button class="btn">${d.google ? 'Replace' : 'Save key'}</button>${d.google ? '<button type="button" class="btn ghost" id="lf-key-off">Remove</button>' : ''}</form></details></div>
<div class="card"><h3>Searches</h3>${d.searches.length ? table([
      ['Search', (s) => `<b>${esc(s.category_label)}</b>${s.keyword ? ` · “${esc(s.keyword)}”` : ''}${s.autopilot_id ? ' <a class="tag info" href="#/autopilot" title="Started by Lead autopilot">Autopilot</a>' : ''}<div class="muted small">${esc(s.area_label)} · ${SRCN[s.source]}</div>`],
      ['Status', (s) => `<span class="tag ${STN[s.status]?.[0] || ''}">${s.status === 'running' ? '<i class="pulse-dot"></i>' : ''}${STN[s.status]?.[1] || s.status}</span>${s.last_error ? `<div class="muted small err">${esc(s.last_error)}</div>` : ''}`],
      ['Found', (s) => num(s.found)], ['Websites read', (s) => (s.found ? `${num(s.read)} / ${num(s.found)}` : '—')], ['With email', (s) => num(s.with_email)],
      ['', (s) => `<span class="row" style="gap:6px;flex-wrap:nowrap"><button class="btn ghost sm" data-show="${s.id}">Show</button>${s.status === 'running' ? `<button class="btn ghost sm" data-act="pause" data-id="${s.id}">Pause</button>` : s.status !== 'done' ? `<button class="btn ghost sm" data-act="resume" data-id="${s.id}">Resume</button>` : ''}<button class="btn ghost sm" data-act="delete" data-id="${s.id}" title="Delete the search and its leads not added to contacts">${ic('trash', 14)}</button></span>`]],
      d.searches) : '<p class="muted">No searches yet. Pick a business type and a district above.</p>'}</div>
<div class="card" id="lf-leads"><h3>Businesses</h3><div class="row" style="flex-wrap:wrap;gap:8px">
<select id="lf-s" style="width:auto;max-width:280px"><option value="">All searches</option>${d.searches.map((s) => `<option value="${s.id}" ${s.id === lfState.search_id ? 'selected' : ''}>${esc(s.category_label)} · ${esc(s.area_label)}</option>`).join('')}</select>
<select id="lf-st" style="width:auto">${[['new', 'New'], ['added', 'Added to contacts'], ['ignored', 'Ignored'], ['', 'All']].map(([v, l]) => `<option value="${v}" ${v === lfState.status ? 'selected' : ''}>${l}</option>`).join('')}</select>
<label class="inline small"><input type="checkbox" id="lf-em" ${lfState.has_email ? 'checked' : ''}> With email only</label>
<input id="lf-q" placeholder="Search name, email, town" value="${esc(lfState.q)}" style="flex:1;min-width:160px">
<span class="right"></span><button class="btn ghost sm" id="lf-csv">${ic('download', 14)}CSV</button></div>
<div class="row" style="gap:8px;margin:10px 0"><label class="inline small"><input type="checkbox" id="lf-all"> Tick all</label><span class="muted small" id="lf-n"></span><span class="right"></span>
<select id="lf-site" style="width:auto;max-width:220px" title="Website the new contacts belong to">${sites.map(([v, l]) => `<option value="${v}">${v ? esc(l) : 'No website'}</option>`).join('')}</select>
<button class="btn sm" id="lf-mail">${ic('mail', 14)}Email campaign</button><button class="btn ghost sm" id="lf-add">${ic('users', 14)}Add to contacts</button><button class="btn ghost sm" id="lf-ver" title="Check that each email address really exists">${ic('check', 14)}Verify emails</button><button class="btn ghost sm" id="lf-ign">Ignore</button></div>
<div id="lf-list"><p class="muted">Loading…</p></div></div>`);
    let rows = [];
    const picked = () => [...document.querySelectorAll('#lf-list input[data-id]:checked')].map((c) => c.dataset.id);
    const count = () => { const n = picked().length; document.getElementById('lf-n').textContent = n ? `${num(n)} ticked` : `${num(rows.length)} shown`; };
    const load = async () => {
      const qs = new URLSearchParams({ ...(lfState.search_id ? { search_id: lfState.search_id } : {}), ...(lfState.status ? { status: lfState.status } : {}), ...(lfState.has_email ? { has_email: '1' } : {}), ...(lfState.q ? { q: lfState.q } : {}) });
      const r = await api(O(`/lead-finder/leads?${qs}`)); if (S.view !== 'leadfinder') return;
      rows = r.items;
      document.getElementById('lf-list').innerHTML = table([
        ['', (l) => `<input type="checkbox" data-id="${l.id}" ${l.status === 'added' ? 'disabled' : ''}>`],
        ['Business', (l) => `<b>${esc(l.name)}</b><div class="muted small">${esc([l.kind, l.city || l.address].filter(Boolean).join(' · '))}</div>`],
        ['Email', (l) => (l.emails.length ? l.emails.map((e) => `<div><a href="mailto:${esc(e.email)}">${esc(e.email)}</a>${verTag(e.verify)} <a class="muted small" href="${esc(e.found_on)}" target="_blank" rel="noopener" title="Where this email was found">source ↗</a></div>`).join('') : `<span class="muted small">${l.crawled_at ? (l.crawl_error ? esc(l.crawl_error) : 'None published') : l.website ? 'Reading website…' : 'No website'}</span>`)],
        ['Phone', (l) => esc(l.phone || '—')],
        ['Website', (l) => [l.website ? `<a href="${esc(l.website)}" target="_blank" rel="noopener">${esc(l.host || l.website)}</a>` : '',
          ...(l.socials || []).filter((u) => /^https?:\/\//i.test(u)).slice(0, 2).map((u) => `<a class="small" href="${esc(u)}" target="_blank" rel="noopener">${esc(/facebook|fb\./i.test(u) ? 'Facebook' : /instagram/i.test(u) ? 'Instagram' : (() => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return 'link'; } })())} ↗</a>`)].filter(Boolean).join('<br>') || '—'],
        ['Status', (l) => (l.status === 'added' ? `<a class="tag ok" href="#/contacts/${l.contact_id}">In contacts</a>` : l.status === 'ignored' ? '<span class="tag">Ignored</span>' : `<span class="tag info">New</span><div class="muted small">${SRCN[l.source]}</div>`)]],
      rows, { empty: lfState.has_email ? 'No businesses with an email here yet. Websites are read in the background; untick "With email only" to see all.' : 'No businesses here yet.' });
      document.querySelectorAll('#lf-list input[data-id]').forEach((c) => { c.onchange = count; });
      document.getElementById('lf-all').checked = false; count();
    };
    const f = document.getElementById('lf-new');
    f.category.onchange = () => { if (f.category.value === 'custom' && f.source.value === 'osm') f.source.value = 'all'; };
    f.onsubmit = async (e) => {
      e.preventDefault(); const b = f.querySelector('button'); b.disabled = true;
      try { await api(O('/lead-finder/searches'), { method: 'POST', body: { category: f.category.value, area: f.area.value, source: f.source.value, keyword: f.keyword.value.trim() || undefined } }); toast('Search started: results appear here as they are found'); views.leadfinder(); }
      catch (x) { b.disabled = false; fail(x); }
    };
    const kf = document.getElementById('lf-key');
    kf.onsubmit = async (e) => { e.preventDefault(); const b = kf.querySelector('button'); b.disabled = true;
      try { await api(O('/lead-finder/google'), { method: 'PUT', body: { key: kf.key.value.trim() } }); toast('Google key saved'); views.leadfinder(); } catch (x) { b.disabled = false; fail(x); } };
    document.getElementById('lf-key-off')?.addEventListener('click', () => { if (confirm('Remove the Google Places API key?')) api(O('/lead-finder/google'), { method: 'PUT', body: { key: '' } }).then(() => views.leadfinder()).catch(fail); });
    document.querySelectorAll('[data-act]').forEach((b) => { b.onclick = async () => {
      if (b.dataset.act === 'delete' && !confirm('Delete this search? Its businesses that are not in your contacts are removed too.')) return;
      try { await api(O(`/lead-finder/searches/${b.dataset.id}/${b.dataset.act}`), { method: 'POST' }); if (lfState.search_id === b.dataset.id && b.dataset.act === 'delete') lfState.search_id = ''; views.leadfinder(); } catch (x) { fail(x); }
    }; });
    document.querySelectorAll('[data-show]').forEach((b) => { b.onclick = () => { lfState.search_id = b.dataset.show; document.getElementById('lf-s').value = b.dataset.show; load(); document.getElementById('lf-leads').scrollIntoView({ behavior: 'smooth' }); }; });
    document.getElementById('lf-s').onchange = (e) => { lfState.search_id = e.target.value; load(); };
    document.getElementById('lf-st').onchange = (e) => { lfState.status = e.target.value; load(); };
    document.getElementById('lf-em').onchange = (e) => { lfState.has_email = e.target.checked; localStorage.setItem('al_lf_email', e.target.checked ? '1' : '0'); load(); };
    let qt; document.getElementById('lf-q').oninput = (e) => { clearTimeout(qt); qt = setTimeout(() => { lfState.q = e.target.value.trim(); load(); }, 350); };
    document.getElementById('lf-all').onchange = (e) => { document.querySelectorAll('#lf-list input[data-id]:not(:disabled)').forEach((c) => { c.checked = e.target.checked; }); count(); };
    document.getElementById('lf-add').onclick = async () => {
      const ids = picked(); if (!ids.length) return toast('Tick the businesses to add');
      try { const r = await api(O('/lead-finder/leads/add'), { method: 'POST', body: { ids, website_id: document.getElementById('lf-site').value || null } });
        toast(`${num(r.added)} added to contacts${r.linked ? ` · ${num(r.linked)} were already there` : ''}`); views.leadfinder(); } catch (x) { fail(x); }
    };
    document.getElementById('lf-mail').onclick = async (e) => {
      let ids = picked();
      if (!ids.length) {
        ids = rows.filter((l) => l.status !== 'ignored' && (l.emails || []).length).map((l) => l.id);
        if (!ids.length) return toast('No business shown here has an email address yet');
        if (!confirm(`Nothing is ticked. Email all ${num(ids.length)} businesses shown that have an email address?`)) return;
      }
      e.target.disabled = true;
      try {
        const [r, ec] = await Promise.all([api(O('/lead-finder/leads/email'), { method: 'POST', body: { ids, website_id: document.getElementById('lf-site').value || null } }), api(O('/email-campaigns'))]);
        if (!ec.mailboxes.length) { toast('Connect a mailbox first (Integrations → Email inboxes)'); e.target.disabled = false; return; }
        if (!r.contact_ids.length) { toast('None of these businesses could be added'); e.target.disabled = false; return; }
        const s = d.searches.find((x) => x.id === lfState.search_id);
        S.emailPreset = { contact_ids: r.contact_ids, label: `${num(r.contact_ids.length)} businesses from Lead finder${s ? ` (${s.category_label} · ${s.area_label})` : ''}`, name: s ? `${s.category_label} · ${s.area_label}` : 'Lead finder businesses' };
        if (r.without_email) toast(`${num(r.without_email)} ticked business${r.without_email === 1 ? ' has' : 'es have'} no email address and ${r.without_email === 1 ? 'was' : 'were'} left out`);
        location.hash = '#/emailcampaigns';
      } catch (x) { e.target.disabled = false; fail(x); }
    };
    document.getElementById('lf-ver').onclick = async (e) => {
      let ids = picked();
      if (!ids.length) ids = rows.filter((l) => l.status !== 'ignored' && (l.emails || []).length).map((l) => l.id);
      if (!ids.length) return toast('No business shown here has an email address yet');
      e.target.disabled = true;
      try { const r = await api(O('/email-verifier'), { method: 'POST', body: { source: 'lead_finder', ids } }); evState.open = r.id; evState.filter = ''; toast(`Checking ${num(r.total)} email addresses`); location.hash = '#/emailverifier'; }
      catch (x) { e.target.disabled = false; fail(x); }
    };
    document.getElementById('lf-ign').onclick = async () => { const ids = picked(); if (!ids.length) return toast('Tick the businesses to ignore');
      try { await api(O('/lead-finder/leads/ignore'), { method: 'POST', body: { ids } }); load(); } catch (x) { fail(x); } };
    document.getElementById('lf-csv').onclick = () => {
      const q = csvCell;
      const csv = [['Business', 'Type', 'Email', 'Email verified', 'Phone', 'Website', 'Town', 'Address', 'Email found on', 'Status'].map(q).join(','),
        ...rows.map((l) => [l.name, l.kind, l.emails.map((e) => e.email).join('; '), l.emails.map((e) => e.verify?.label || 'Not checked').join('; '), l.phone, l.website, l.city, l.address, l.emails[0]?.found_on, l.status].map(q).join(','))].join('\r\n');
      const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([`\ufeff${csv}`], { type: 'text/csv' })); a.download = 'leads.csv'; a.click();
    };
    await load();
    clearInterval(lfTimer);
    if (running) lfTimer = setInterval(() => { if (S.view !== 'leadfinder') return clearInterval(lfTimer); if (!picked().length && document.activeElement?.id !== 'lf-q') views.leadfinder(); }, 30000);
  };

  // Lead autopilot: keeps finding new businesses and emails each one that publishes an address, through Amazon SES.
  let apTimer = null;
  const apState = { open: '', filter: '' };
  const AP_OUT = { queued: ['ok', 'Emailed'], skipped_unsubscribed: ['', 'Skipped: unsubscribed or bounced'], skipped_emailed: ['', 'Skipped: already emailed'], skipped_customer: ['', 'Skipped: already a contact'], skipped_bad_email: ['', 'Skipped: email not usable'], skipped_invalid_email: ['', 'Skipped: email does not exist'], skipped_unverified: ['', 'Skipped: email could not be verified'] };

  views.autopilot = async () => {
    const [d, sites] = await Promise.all([api(O('/lead-autopilot')), siteOpts().catch(() => [])]);
    if (S.view !== 'autopilot') return;
    const T = d.totals; const sesOk = d.ses.configured && d.ses.active;
    const boxName = (id) => { const m = d.mailboxes.find((x) => x.id === id); return m ? m.email : 'removed mailbox'; };
    const designName = (k) => (EMAIL_DESIGNS.find(([v]) => v === k) || [, 'Plain message'])[1];
    const label = (list, keys) => keys.map((k) => list.find((x) => x.key === k)?.label || k);
    const short = (arr, n = 3) => (arr.length > n ? `${arr.slice(0, n).join(', ')} +${arr.length - n} more` : arr.join(', '));
    const sesCard = !d.ses.configured
      ? `<div class="card" style="border-color:var(--warn,#d97706)"><h3>${ic('alert', 16)}Connect Amazon SES first</h3><p class="muted">Lead autopilot emails businesses that never wrote to you, so it only sends through Amazon SES, where bounces and complaints are handled (those addresses are never emailed again). Until SES is connected, businesses are found and queued but nothing is sent.</p><a class="btn" href="#/integrations">${ic('plug', 16)}Integrations → Amazon SES</a></div>`
      : !d.ses.active ? `<div class="card"><p class="err" style="margin:0">${ic('alert', 14)} Amazon SES is paused or not used for campaigns, so autopilot emails wait. Turn it on under <a href="#/integrations">Integrations → Amazon SES</a>.</p></div>`
        : `<p class="small" style="margin:-4px 0 12px">${ic('check', 14)} Sending through <b>Amazon SES</b> (${esc(d.ses.region)}) · ${num(d.ses.bounced)} bounced · ${num(d.ses.complaints)} complaints${d.ses.feedback ? '' : ' · <span class="err">bounce and complaint feedback (SNS) is not connected yet</span>'}${d.ses.last_error ? ` · <span class="err">${esc(d.ses.last_error)}</span>` : ''}</p>`;
    const card = (a) => {
      const s = a.stats; const r = s.round; const camp = s.campaign || {};
      const errs = [a.last_error, camp.last_error, s.current?.last_error].filter(Boolean);
      return `<div class="card ap-card"><div class="row" style="flex-wrap:wrap;gap:8px"><h3 style="margin:0">${ic('rocket', 16)}${esc(a.name)}</h3>
${a.status === 'running' ? `<span class="tag info"><i class="pulse-dot"></i>Running</span>` : '<span class="tag">Paused</span>'}${camp.status === 'paused' && a.status === 'running' ? '<span class="tag bad">Sending paused</span>' : ''}<span class="right"></span>
<span class="row" style="gap:6px;flex-wrap:wrap">${a.status === 'running' ? `<button class="btn ghost sm" data-ap="pause" data-id="${a.id}">Pause</button><button class="btn ghost sm" data-ap="run" data-id="${a.id}" title="Do the next step now instead of waiting a minute">Run now</button>` : `<button class="btn sm" data-ap="resume" data-id="${a.id}">Resume</button>`}
<button class="btn ghost sm" data-ap-edit="${a.id}">Edit</button><button class="btn ghost sm" data-ap-show="${a.id}">${apState.open === a.id ? 'Hide businesses' : 'Businesses'}</button><button class="btn ghost sm" data-ap="delete" data-id="${a.id}" title="Delete">${ic('trash', 14)}</button></span></div>
<p class="muted small" style="margin:6px 0 10px">From <b>${esc(boxName(a.mailbox_id))}</b> · ${esc(designName(a.design))} · “${esc(a.subject)}”<br>${esc(short(label(d.categories, a.categories)))} in ${esc(short(label(d.areas, a.areas)))} · ${esc(d.sources[a.source] || a.source)}${a.keyword ? ` · “${esc(a.keyword)}”` : ''} · up to ${num(a.per_day)} new businesses a day, ${num(a.per_hour)}/hour</p>
${errs.map((e) => `<p class="small err" style="margin:0 0 8px">${esc(e)}</p>`).join('')}
<div class="grid g4 wa-stats" style="margin-bottom:10px">${stat('Businesses found', num(s.found), `${num(s.with_email)} with an email`)}${stat('Emailed', num(s.sent), `${num(s.sent_24h)} in the last 24 h`)}${stat('Waiting to send', num(s.queued), s.failed ? `${num(s.failed)} failed` : 'none failed')}${stat('Replies', num(s.replies), `${pct(s.replies, s.sent)} · ${num(s.unsubscribed)} unsubscribed`)}</div>
${a.use_manual !== false || a.web_leads ? `<p class="muted small" style="margin:-4px 0 8px">${[a.use_manual !== false ? `Also emails the businesses you find in Lead finder yourself${s.from_lead_finder ? ` (${num(s.from_lead_finder)} so far)` : ''}` : '', a.web_leads ? `${a.web_leads_all ? 'leads and customers' : 'new leads'} from ${a.web_leads === '*' ? 'all your websites' : 'your website'}${s.from_websites ? ` (${num(s.from_websites)} so far)` : ''}` : ''].filter(Boolean).join(' · ')}.</p>` : ''}
${s.sent ? trackStats(s, s.sent) : ''}
<div class="small"><b>Round ${num(r.number)}</b>: ${num(Math.max(0, r.done_pairs))} of ${num(r.total_pairs)} searches done <div class="meter" style="display:inline-block;width:140px;vertical-align:middle;margin:0 6px"><i style="width:${r.total_pairs ? Math.round((Math.max(0, r.done_pairs) / r.total_pairs) * 100) : 0}%"></i></div>
${s.current ? `· now: <b>${esc(s.current.label)}</b> (${num(s.current.found)} found, ${num(s.current.read)} websites read, ${num(s.current.with_email)} with email)${s.current.status === 'paused' ? ' <span class="tag">search paused</span>' : ''}` : r.done_at ? `· round finished; the next round (new businesses only) starts ${dt(r.next_round_at)}` : r.next_search ? `· next: ${esc(r.next_search)}` : ''}</div>
${Object.keys(s.skipped).length ? `<p class="muted small" style="margin:6px 0 0">Not emailed: ${Object.entries(s.skipped).map(([k, n]) => `${num(n)} ${esc((AP_OUT[k] || ['', k])[1].replace('Skipped: ', ''))}`).join(' · ')}</p>` : ''}
${apState.open === a.id ? `<div id="ap-act" style="margin-top:12px"><div class="chips" id="ap-filter">${[['', 'All'], ['emailed', 'Emailed'], ['skipped', 'Skipped'], ['no_email', 'No email found'], ['reading', 'Reading website']].map(([v, l]) => `<button type="button" data-f="${v}" class="${apState.filter === v ? 'on' : ''}">${l}</button>`).join('')}</div><div id="ap-list" style="margin-top:10px"><p class="muted">Loading…</p></div></div>` : ''}</div>`;
    };
    shell(`<div class="row"><h1>${ic('rocket', 22)} Lead autopilot</h1><span class="right"></span>${d.mailboxes.length ? `<button class="btn" id="ap-new">${ic('plus', 16)}New autopilot</button>` : ''}</div>
<p class="muted" style="margin-top:-6px">Runs by itself: searches for new businesses by type and district (Lead finder), reads their websites for the email address they publish, verifies that the mailbox really exists (only verified addresses are emailed), adds them to Contacts and emails each one your designed email through Amazon SES, at a safe pace, from your own address (replies come to the Inbox). When the list is done it starts again later and emails only businesses it has not found before.</p>
${sesCard}
<div class="grid g4 wa-stats" style="margin-bottom:14px">${stat('Businesses found', num(T.found), `${num(T.with_email)} with an email`)}${stat('Emails sent', num(T.sent), `${num(T.sent_24h)} in the last 24 h`)}${stat('Waiting to send', num(T.queued), T.failed ? `${num(T.failed)} failed` : '')}${stat('Replies', num(T.replies), `${pct(T.replies, T.sent)} of emailed · ${num(T.unsubscribed)} unsubscribed`)}</div>
${T.sent ? trackStats(T, T.sent) : ''}
${!d.mailboxes.length ? `<div class="card"><h3>Connect a mailbox first</h3><p class="muted">Autopilot emails are sent from one of your own addresses (for example contact@possystem.lk). Connect it under Integrations → Email inboxes.</p><a class="btn" href="#/integrations">${ic('plug', 16)}Go to Integrations</a></div>` : ''}
${d.daily.some((x) => x.sent) ? `<div class="card"><h3>Emails sent per day</h3>${timeChart(d.daily.map((x) => ({ label: x.day.slice(5), value: x.sent })), { kind: 'bar', color: 'var(--brand)', values: true, labelHead: 'Day', valueHead: 'Emails sent', height: 150 })}</div>` : ''}
${d.autopilots.map(card).join('') || (d.mailboxes.length ? `<div class="card"><h3>No autopilot yet</h3><p class="muted">Make one per product: pick the business types and districts to look for, the mailbox to send from and the designed email. It then works by itself.</p><button class="btn" id="ap-new2">${ic('plus', 16)}New autopilot</button></div>` : '')}`);
    const reload = () => views.autopilot();
    const openNew = () => autopilotModal(d, sites, null, reload);
    document.getElementById('ap-new')?.addEventListener('click', openNew);
    document.getElementById('ap-new2')?.addEventListener('click', openNew);
    document.querySelectorAll('[data-ap]').forEach((b) => { b.onclick = async () => {
      if (b.dataset.ap === 'delete' && !confirm('Delete this autopilot? Its search stops and emails not sent yet are dropped. Businesses it found stay in Lead finder and Contacts, and the ones it emailed are never emailed again.')) return;
      b.disabled = true;
      try { await api(O(`/lead-autopilot/${b.dataset.id}/${b.dataset.ap}`), { method: 'POST' }); if (b.dataset.ap === 'run') toast('Working on the next step: the numbers update in a minute'); if (b.dataset.ap === 'delete' && apState.open === b.dataset.id) apState.open = ''; reload(); } catch (x) { b.disabled = false; fail(x); }
    }; });
    document.querySelectorAll('[data-ap-edit]').forEach((b) => { b.onclick = () => autopilotModal(d, sites, d.autopilots.find((a) => a.id === b.dataset.apEdit), reload); });
    document.querySelectorAll('[data-ap-show]').forEach((b) => { b.onclick = () => { apState.open = apState.open === b.dataset.apShow ? '' : b.dataset.apShow; apState.filter = ''; reload(); }; });
    const loadAct = async () => {
      const el = document.getElementById('ap-list'); if (!el) return;
      const r = await api(O(`/lead-autopilot/${apState.open}/activity${apState.filter ? `?filter=${apState.filter}` : ''}`)); if (S.view !== 'autopilot') return;
      el.innerHTML = table([
        ['Business', (l) => `${l.contact_id ? `<a href="#/contacts/${l.contact_id}"><b>${esc(l.name)}</b></a>` : `<b>${esc(l.name)}</b>`}<div class="muted small">${esc([l.kind, l.city].filter(Boolean).join(' · ') || l.search)}</div>`],
        ['Email', (l) => (l.email ? `${esc(l.email)}${verTag(l.verify)}${l.found_on ? ` <a class="muted small" href="${esc(l.found_on)}" target="_blank" rel="noopener" title="Where this email was found">source ↗</a>` : ''}` : `<span class="muted small">${l.reading ? 'Reading website…' : esc(l.crawl_error || 'None published')}</span>`)],
        ['What happened', (l) => { const o = AP_OUT[l.outreach]; const sd = l.send;
          if (!o) return `<span class="muted small">${l.reading ? 'Waiting for the website' : l.email ? (l.verify?.status === 'unknown' ? 'Checking the email: asked again later' : l.verify ? 'Waiting (daily limit)' : 'Waiting: the email is checked first') : 'No email: not emailed'}</span>`;
          if (l.outreach !== 'queued') return `<span class="tag">${esc(o[1])}</span>`;
          return `${sd?.status === 'sent' ? `<span class="tag ok">Sent</span> <span class="muted small">${dt(sd.sent_at)}</span>${mailTrack(sd)}` : sd?.status === 'failed' ? `<span class="tag bad">Failed</span><div class="muted small">${esc(sd.error || '')}</div>` : '<span class="tag info">Waiting to send</span>'}${l.replied ? ' <span class="tag ok">Replied</span>' : ''}`; }],
        ['Found', (l) => `<span class="small">${dt(l.created_at)}</span><div class="muted small">${esc(l.search)}</div>`]],
      r.items, { empty: 'Nothing here yet.' });
    };
    document.querySelectorAll('#ap-filter [data-f]').forEach((b) => { b.onclick = () => { apState.filter = b.dataset.f; document.querySelectorAll('#ap-filter [data-f]').forEach((x) => x.classList.toggle('on', x === b)); loadAct(); }; });
    loadAct().catch(fail);
    clearInterval(apTimer);
    if (d.autopilots.some((a) => a.status === 'running')) apTimer = setInterval(() => { if (S.view !== 'autopilot') return clearInterval(apTimer); if (!document.querySelector('.modal')) views.autopilot(); }, 30000);
  };
  /** New / edit autopilot: what to look for, who it is from, the email, and the pace. */
  function autopilotModal(d, sites, a, done) {
    const pick = (k, list, on) => `<div class="aud-chips" data-k="${k}">${list.map((x) => `<button type="button" data-v="${x.key}" class="${on.includes(x.key) ? 'on' : ''}">${esc(x.label)}</button>`).join('')}</div>`;
    const v = a || { categories: [], areas: [], source: 'all', per_day: 100, per_hour: 50, repeat_days: 30, mailbox_id: d.mailboxes[0]?.id };
    modal(a ? 'Edit autopilot' : 'New lead autopilot', `<form id="apf">
<div class="grid g2"><label>Name<input name="name" maxlength="200" value="${esc(v.name || '')}" placeholder="POS to shops in Western Province"></label>
<label>Send from<select name="mailbox_id">${d.mailboxes.map((m) => `<option value="${m.id}" ${m.id === v.mailbox_id ? 'selected' : ''}>${esc(m.display_name ? `${m.display_name} <${m.email}>` : m.email)}</option>`).join('')}</select></label></div>
<fieldset class="aud"><legend>Businesses to find</legend>
<p class="muted small" style="margin:0 0 6px">Click the business types and districts to choose them (chosen ones turn green).</p>
<div class="aud-row"><span>Business types</span>${pick('categories', d.categories, v.categories)}</div>
<div class="aud-row"><span>Districts</span>${pick('areas', d.areas, v.areas)}</div>
<div class="grid g2"><label>Search in<select name="source">${Object.entries(d.sources).map(([k, l]) => `<option value="${k}" ${k === v.source ? 'selected' : ''} ${k === 'google' && !d.google ? 'disabled' : ''}>${esc(l)}${k === 'all' ? ' (recommended)' : ''}${k === 'google' && !d.google ? ' (add the key in Lead finder)' : ''}</option>`).join('')}</select></label>
<label>Words <span class="muted small">(optional)</span><input name="keyword" maxlength="120" value="${esc(v.keyword || '')}" placeholder="e.g. garment factory"></label></div>
<p class="muted small" data-pairs style="margin:0"></p></fieldset>
<label>Design<select name="design">${EMAIL_DESIGNS.map(([k, l]) => `<option value="${k}" ${k === (v.design || '') ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
<label>Subject<input name="subject" required maxlength="300" value="${esc(v.subject || '')}" placeholder="A better till for {business}"></label>
<div id="ap-prev" class="mail-prev" hidden></div>
<label>Message<textarea name="body" rows="7" required placeholder="Dear {business} team,&#10;&#10;…">${esc(v.body || '')}</textarea><span class="muted small" style="font-weight:400">{business} = the business name, {name} = its first word. An unsubscribe link is added at the bottom.</span></label>
<div class="row" style="gap:8px;align-items:flex-end"><label style="flex:1;margin:0">Send a test to<input name="test_to" type="email" placeholder="you@example.com"></label><button type="button" class="btn ghost" id="ap-test">Send test</button></div>
<div class="grid g4" style="margin-top:12px"><label>New businesses a day<input name="per_day" type="number" min="10" max="5000" value="${v.per_day}"></label>
<label>Emails per hour<input name="per_hour" type="number" min="10" max="1000" value="${v.per_hour}"></label>
<label>Search again after (days)<input name="repeat_days" type="number" min="7" max="180" value="${v.repeat_days}"></label>
<label>New contacts' website<select name="website_id">${sites.map(([k, l]) => `<option value="${k}" ${k === (v.website_id || '') ? 'selected' : ''}>${k ? esc(l) : 'No website'}</option>`).join('')}</select></label></div>
<label class="inline"><input type="checkbox" name="use_manual" ${v.use_manual === false ? '' : 'checked'}> Also email the businesses I find in Lead finder myself (same business types, any district)</label>
<label>Also email new leads from my websites<select name="web_leads"><option value="">No</option><option value="*" ${v.web_leads === '*' ? 'selected' : ''}>Yes: from all my websites</option>${sites.filter(([k]) => k).map(([k, l]) => `<option value="${k}" ${k === v.web_leads ? 'selected' : ''}>Yes: from ${esc(l)}</option>`).join('')}</select><span class="muted small" style="font-weight:400">People who leave their email in your website chat get this email an hour later, once. Unsubscribed people and anyone already emailed are always left out.</span></label>
<label class="inline"><input type="checkbox" name="web_leads_all" ${v.web_leads_all ? 'checked' : ''}> Also the website leads and customers already in Contacts (otherwise only new leads, and not customers)</label>
<p class="muted small">Keep the daily number inside your Amazon SES sending quota (SES → Account dashboard). Never emailed: unsubscribed or bounced addresses, addresses any autopilot already emailed, and your existing contacts. Every address is verified first (its mail server must confirm the mailbox exists); only verified addresses are emailed.</p>
${a ? '' : '<label class="inline"><input type="checkbox" name="start" checked> Start now</label>'}
<div class="row"><button class="btn">${a ? 'Save' : 'Create autopilot'}</button></div></form>`, (body, close) => {
      const f = body.querySelector('#apf');
      const chosen = (k) => [...f.querySelectorAll(`.aud-chips[data-k="${k}"] button.on`)].map((b) => b.dataset.v);
      const pairs = () => { const c = chosen('categories').length; const ar = chosen('areas'); const n = c * (ar.includes('LK') ? 1 : ar.length); f.querySelector('[data-pairs]').textContent = n ? `${n} search${n === 1 ? '' : 'es'} per round, one at a time.${ar.includes('LK') && ar.length > 1 ? ' All Sri Lanka covers every district, so the districts are left out.' : ''}` : 'Pick at least one business type and one district.'; };
      f.querySelectorAll('.aud-chips button').forEach((b) => { b.onclick = () => { b.classList.toggle('on'); pairs(); }; });
      pairs();
      const prev = body.querySelector('#ap-prev');
      const drawPrev = () => { const html = isHtmlMail(f.body.value); prev.hidden = !html; f.body.rows = html ? 3 : 7; if (html) mailPreview(prev, f.body.value.replace(/\{name\}/g, 'Ruwan').replace(/\{business\}/g, 'Ruwan Stores')); };
      f.body.addEventListener('input', drawPrev); drawPrev();
      f.design.onchange = async () => {
        const dz = EMAIL_DESIGNS.find(([k]) => k === f.design.value); if (!dz || !dz[0]) return;
        if (f.body.value.trim() && !confirm('Replace the message with this design?')) return;
        try { f.body.value = await (await fetch(`/email/designs/${dz[0]}.html?v=2`)).text(); } catch { return toast('Could not load the design'); }
        if (!f.subject.value.trim() || EMAIL_DESIGNS.some(([, , subj]) => subj === f.subject.value)) f.subject.value = dz[2];
        const mbx = d.mailboxes.find((m) => m.email.endsWith(`@${dz[3]}`) && /^(contact|info|sales|support)@/.test(m.email)) || d.mailboxes.find((m) => m.email.endsWith(`@${dz[3]}`));
        if (mbx) f.mailbox_id.value = mbx.id;
        if (!f.name.value.trim()) f.name.value = `${dz[1].split(':')[0]} autopilot`;
        drawPrev();
      };
      body.querySelector('#ap-test').onclick = async (e) => {
        if (!f.subject.value.trim() || !f.body.value.trim()) return toast('Write the subject and message first');
        e.target.disabled = true;
        try { await api(O('/email-campaigns/test'), { method: 'POST', body: { mailbox_id: f.mailbox_id.value, subject: f.subject.value.trim(), body: f.body.value.trim(), to: f.test_to.value.trim(), test_name: 'Ruwan Stores' } }); toast('Test email sent'); }
        catch (x) { fail(x); } finally { e.target.disabled = false; }
      };
      f.onsubmit = async (e) => {
        e.preventDefault();
        // Business types and districts are buttons: say so plainly when none is chosen, and show where.
        for (const [k, what] of [['categories', 'at least one business type (e.g. Restaurants)'], ['areas', 'at least one district (or All Sri Lanka)']]) {
          if (chosen(k).length) continue;
          const box = f.querySelector(`.aud-chips[data-k="${k}"]`); box.scrollIntoView({ block: 'center', behavior: 'smooth' });
          box.style.outline = '2px solid var(--bad)'; box.style.borderRadius = '8px'; setTimeout(() => { box.style.outline = ''; }, 2500);
          return toast(`Click ${what} so it turns green`);
        }
        const b = f.querySelector('button:not([type])') || f.querySelector('.row:last-child .btn'); b.disabled = true;
        const payload = { name: f.name.value.trim() || undefined, mailbox_id: f.mailbox_id.value, categories: chosen('categories'), areas: chosen('areas'), source: f.source.value, keyword: f.keyword.value.trim() || null,
          design: f.design.value || null, subject: f.subject.value.trim(), body: f.body.value.trim(), per_day: Number(f.per_day.value) || 100, per_hour: Number(f.per_hour.value) || 50,
          repeat_days: Number(f.repeat_days.value) || 30, website_id: f.website_id.value || null, use_manual: f.use_manual.checked, web_leads: f.web_leads.value || null, web_leads_all: !!f.web_leads.value && f.web_leads_all.checked, ...(a ? {} : { start: f.start.checked }) };
        try { await api(O(a ? `/lead-autopilot/${a.id}` : '/lead-autopilot'), { method: a ? 'PUT' : 'POST', body: payload }); toast(a ? 'Saved' : 'Autopilot created: it starts within a minute'); close(); done(); }
        catch (x) { b.disabled = false; fail(x); }
      };
    });
  }

  views.emailcampaigns = async (param) => {
    if (param) return emailCampaign(param);
    const [d, siteNames] = await Promise.all([api(O('/email-campaigns')), siteOpts().then((o) => Object.fromEntries(o)).catch(() => ({}))]);
    if (S.view !== 'emailcampaigns') return;
    const head = `<div class="row"><h1>${ic('mail', 22)} Email campaigns</h1><span class="right"></span>${d.mailboxes.length ? `<button class="btn" id="ec-new">${ic('plus', 16)}New email campaign</button>` : ''}</div>`;
    if (!d.mailboxes.length) return shell(`${head}<div class="card"><h3>Connect a mailbox first</h3><p class="muted">Email campaigns are sent from your own email addresses (for example contact@possystem.lk). Connect one under Integrations → Email inboxes.</p><a class="btn" href="#/integrations">${ic('plug', 16)}Go to Integrations</a></div>`);
    const tot = d.items.reduce((t, c) => ({ sent: t.sent + c.sent_count, failed: t.failed + c.failed_count, total: t.total + c.total_count }), { sent: 0, failed: 0, total: 0 });
    shell(`${head}
<div class="grid g4 wa-stats" style="margin-bottom:14px">${stat('Campaigns', num(d.items.length))}${stat('Emails sent', num(tot.sent))}${stat('Failed', num(tot.failed), pct(tot.failed, tot.sent + tot.failed))}${stat('Waiting to send', num(Math.max(0, tot.total - tot.sent - tot.failed)))}</div>
${table([['Campaign', (c) => `<a href="#/emailcampaigns/${c.id}"><b>${esc(c.name)}</b></a><div class="muted small">${esc(c.subject)} · ${esc(audWords(c.audience, siteNames))}</div>`],
      ['Status', (c) => `${ctag(c.status)}${c.last_error ? `<div class="muted small err">${esc(c.last_error)}</div>` : ''}`], ['Progress', (c) => (c.total_count ? meterHtml(c.sent_count + c.failed_count, c.total_count) : '—')],
      ['Pace', (c) => `${num(c.per_hour)}/hour`], ['Created', (c) => dt(c.created_at)],
      ['', (c) => [c.status === 'sending' ? `<button class="btn ghost sm" data-act="pause" data-id="${c.id}">Pause</button>` : '', c.status === 'paused' ? `<button class="btn ghost sm" data-act="resume" data-id="${c.id}">Resume</button>` : '',
        c.status === 'draft' ? `<button class="btn sm" data-act="start" data-id="${c.id}">Start</button>` : '', ['sending', 'paused', 'draft'].includes(c.status) ? `<button class="btn ghost sm" data-act="cancel" data-id="${c.id}">Cancel</button>` : '',
        c.status !== 'sending' ? `<button class="btn ghost sm" data-del="${c.id}">Delete</button>` : ''].join(' ')]], d.items, { empty: 'No email campaigns yet.' })}
<p class="muted small">Emails go out in the background at each campaign's pace, so your mail server does not block your address. Every email has an unsubscribe link; people who unsubscribe are never emailed again.</p>`);
    document.getElementById('ec-new').onclick = () => emailCampaignModal(d.mailboxes);
    if (S.emailPreset) { const p = S.emailPreset; S.emailPreset = null; emailCampaignModal(d.mailboxes, p); }
    document.querySelectorAll('[data-act]').forEach((b) => b.onclick = () => api(O(`/email-campaigns/${b.dataset.id}/${b.dataset.act}`), { method: 'POST' }).then(() => views.emailcampaigns()).catch(fail));
    document.querySelectorAll('[data-del]').forEach((b) => b.onclick = () => { if (confirm('Delete this campaign and its report?')) api(O(`/email-campaigns/${b.dataset.del}`), { method: 'DELETE' }).then(() => views.emailcampaigns()).catch(fail); });
  };
  // Ready-made designed emails (public/email/designs): [file, name, subject, sender domain].
  const EMAIL_DESIGNS = [['', 'Plain message (write your own)'],
    ['possystem', 'POSSystem.lk: POS packages and Christmas offer', '{name}, run your whole shop from one smart screen 🎄', 'possystem.lk'],
    ['esms', 'e-SMS.lk: bulk SMS from Rs 0.49', 'Reach every customer\'s phone in seconds, from Rs 0.49 per SMS', 'e-sms.lk'],
    ['attendancesystem', 'AttendanceSystem.lk: attendance and payroll', '{name}, payroll day done in one click (EPF, ETF & APIT included)', 'attendancesystem.lk']];
  /** Shows a designed email inside a box, its styles kept apart from the dashboard's (scripts and event handlers removed). */
  function mailPreview(el, html) {
    const root = el.shadowRoot || el.attachShadow({ mode: 'open' });
    const doc = new DOMParser().parseFromString(String(html), 'text/html');
    doc.querySelectorAll('script,iframe,object,embed,form,link,meta,base').forEach((x) => x.remove());
    doc.querySelectorAll('*').forEach((x) => [...x.attributes].forEach((a) => { if (/^on/i.test(a.name) || /^\s*javascript:/i.test(a.value)) x.removeAttribute(a.name); }));
    doc.querySelectorAll('a').forEach((a) => { a.target = '_blank'; a.rel = 'noopener noreferrer'; });
    root.innerHTML = `<div style="${(doc.body.getAttribute('style') || '').replace(/"/g, '')}">${doc.body.innerHTML}</div>`;
  }
  const isHtmlMail = (b) => /^\s*(<!doctype html|<html[\s>]|<table[\s>])/i.test(String(b || ''));
  const CONSENT_BIZ = 'I am emailing these businesses at the address they publish on their own website, about something relevant to their business';
  const CONSENT_CUST = 'These customers agreed to receive emails from us';
  function emailCampaignModal(mailboxes, preset = null) {
    modal(preset ? 'Email campaign to Lead finder businesses' : 'New email campaign', `<form id="ecf">
<div class="grid g2"><label>Campaign name<input name="name" placeholder="Year-end offer"></label>
<label>Send from<select name="mailbox_id">${mailboxes.map((m) => `<option value="${m.id}">${esc(m.display_name ? `${m.display_name} <${m.email}>` : m.email)}</option>`).join('')}</select></label></div>
<label>Design<select name="design">${EMAIL_DESIGNS.map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join('')}</select><span class="muted small" style="font-weight:400">A ready-made designed email fills the message below, and the matching mailbox is picked. You can still edit the subject and the HTML.</span></label>
<label>Subject<input name="subject" required maxlength="300" placeholder="Hi {name}, our year-end offer is here 🎉"></label>
<div id="ec-prev" class="mail-prev" hidden></div>
<label>Message<textarea name="body" rows="9" required placeholder="${preset ? 'Dear {business} team,' : 'Hi {name},'}&#10;&#10;…&#10;&#10;Thank you!"></textarea><span class="muted small" style="font-weight:400">{name} = the customer's first name, {business} = the full business name. A blank line starts a new paragraph, *text* is bold, links work. An unsubscribe link is added at the bottom.</span></label>
<div class="row" style="gap:8px;align-items:flex-end"><label style="flex:1;margin:0">Send a test to<input name="test_to" type="email" placeholder="you@example.com"></label><button type="button" class="btn ghost" id="ec-test">Send test</button></div>
<div id="ec-aud" style="margin-top:12px"></div>
<label>Sending pace<select name="per_hour">${[[50, '50 per hour (safest)'], [100, '100 per hour (recommended)'], [200, '200 per hour'], [300, '300 per hour'], [500, '500 per hour (only if your mail server allows it)']].map(([v, l]) => `<option value="${v}" ${v === 100 ? 'selected' : ''}>${l}</option>`).join('')}</select><span class="muted small" style="font-weight:400">Most hosting mail servers block more than a few hundred emails an hour.</span></label>
<label class="inline"><input type="checkbox" name="consent" required> <span data-consent>${preset ? CONSENT_BIZ : CONSENT_CUST}</span></label>
<div class="row"><button class="btn" name="go" value="start">${ic('send', 16)}Start sending</button> <button class="btn ghost" name="go" value="draft">Save as draft</button></div></form>`, async (body, close) => {
      const f = body.querySelector('#ecf');
      if (preset) { f.name.value = preset.name || ''; f.subject.placeholder = 'A better way to run {business}'; }
      const aud = await audiencePicker(body.querySelector('#ec-aud'), '/email-campaigns/audience', 'email', preset || {});
      // Earlier campaigns include Lead finder businesses, who did not sign up: the statement to tick says so, and is ticked afresh.
      if (!preset) aud.onChange(() => { const s = f.querySelector('[data-consent]'); const w = aud.proven() ? `Everyone here either agreed to receive emails from us, or is a business I am emailing at the address it publishes, about something relevant to it` : CONSENT_CUST; if (s.textContent !== w) { s.textContent = w; f.consent.checked = false; } });
      sesHint(f);
      const msg = () => ({ mailbox_id: f.mailbox_id.value, subject: f.subject.value.trim(), body: f.body.value.trim() });
      // Designed email: preview it (with a sample name) whenever the message is an HTML page.
      const prev = body.querySelector('#ec-prev');
      const drawPrev = () => { const html = isHtmlMail(f.body.value); prev.hidden = !html; f.body.rows = html ? 4 : 9; if (html) mailPreview(prev, f.body.value.replace(/\{name\}/g, 'Ruwan').replace(/\{business\}/g, 'Ruwan Stores')); };
      f.body.addEventListener('input', drawPrev);
      f.design.onchange = async () => {
        const d = EMAIL_DESIGNS.find(([v]) => v === f.design.value); if (!d || !d[0]) return;
        if (f.body.value.trim() && !confirm('Replace the message with this design?')) { f.design.value = ''; return; }
        try { f.body.value = await (await fetch(`/email/designs/${d[0]}.html?v=2`)).text(); } catch { return toast('Could not load the design'); }
        if (!f.subject.value.trim() || EMAIL_DESIGNS.some(([, , subj]) => subj === f.subject.value)) f.subject.value = d[2];
        const mb = mailboxes.find((m) => m.email.endsWith(`@${d[3]}`) && /^(contact|info|sales|support)@/.test(m.email)) || mailboxes.find((m) => m.email.endsWith(`@${d[3]}`));
        if (mb) f.mailbox_id.value = mb.id;
        drawPrev();
      };
      body.querySelector('#ec-test').onclick = async (e) => {
        if (!f.subject.value.trim() || !f.body.value.trim()) return toast('Write the subject and message first');
        e.target.disabled = true;
        try { await api(O('/email-campaigns/test'), { method: 'POST', body: { ...msg(), to: f.test_to.value.trim(), test_name: S.user?.name || '' } }); toast(`Test sent to ${f.test_to.value.trim()}`); } catch (x) { fail(x); }
        e.target.disabled = false;
      };
      let go = 'start'; f.querySelectorAll('button[name="go"]').forEach((b) => b.onclick = () => { go = b.value; });
      f.onsubmit = async (e) => {
        e.preventDefault(); const n = aud.count();
        if (!n) return toast('No contacts selected');
        if (go === 'start' && !confirm(`Start emailing ${num(n)} contact${n === 1 ? '' : 's'}? At ${f.per_hour.value} per hour this takes about ${Math.max(1, Math.ceil(n / Number(f.per_hour.value)))} hour${Math.ceil(n / Number(f.per_hour.value)) === 1 ? '' : 's'}.`)) return;
        try { await api(O('/email-campaigns'), { method: 'POST', body: { name: f.name.value.trim() || undefined, ...msg(), per_hour: Number(f.per_hour.value), start: go === 'start', ...aud.filters() } }); close(); toast(go === 'start' ? 'Campaign started' : 'Draft saved'); views.emailcampaigns(); } catch (x) { fail(x); }
      };
    });
  }
  /** What happened to one campaign email after it was sent: delivered / bounced (Amazon SES), opened, clicked. */
  const mailTrack = (r) => {
    if (!r || r.status !== 'sent') return '';
    const t = [];
    if (r.bounced_at) t.push(`<span class="tag bad" title="${esc(r.bounce_reason || '')}">${r.bounce_type === 'temporary' ? 'Soft bounce' : 'Bounced'}</span>`);
    else if (r.delivered_at) t.push(`<span class="tag ok" title="Amazon SES: delivered ${esc(dt(r.delivered_at))}">Delivered</span>`);
    else if (r.via_ses) t.push('<span class="tag" title="Amazon SES has not reported the delivery yet">Not delivered yet</span>');
    if (r.complained_at) t.push('<span class="tag bad">Marked as spam</span>');
    if (r.opened_at) t.push(`<span class="tag info" title="First opened ${esc(dt(r.opened_at))}">Opened${r.open_count > 1 ? ` ×${num(r.open_count)}` : ''}</span>`);
    if (r.clicked_at) t.push(`<span class="tag ok" title="${esc(r.last_click_url || '')}">Visited website${r.click_count > 1 ? ` ×${num(r.click_count)}` : ''}</span>`);
    return t.length ? ` ${t.join(' ')}${r.bounced_at && r.bounce_reason ? `<div class="muted small">${esc(r.bounce_reason.slice(0, 160))}</div>` : ''}` : '';
  };
  const trackStats = (t, sent) => `<div class="grid g4 wa-stats" style="margin-bottom:10px">${stat('Delivered', num(t.delivered), `${pct(t.delivered, sent)} of sent · reported by Amazon SES`)}${stat('Opened', num(t.opened), `${pct(t.opened, sent)} · approximate`)}${stat('Visited website', num(t.clicked), `${pct(t.clicked, sent)} clicked a link`)}${stat('Bounced', num(t.bounced), `${num(t.complained || 0)} marked as spam`)}</div>`;
  async function emailCampaign(id) {
    const c = await api(O(`/email-campaigns/${id}`));
    if (S.view !== 'emailcampaigns') return;
    const RS = { queued: ['', 'Waiting'], sent: ['ok', 'Sent'], failed: ['bad', 'Failed'] };
    shell(`<a href="#/emailcampaigns">← Email campaigns</a><div class="row"><h1>${esc(c.name)}</h1><span class="right"></span>${ctag(c.status)}</div>
${c.last_error ? `<div class="card"><p class="err">${esc(c.last_error)}</p></div>` : ''}
<div class="grid g4 wa-stats" style="margin-bottom:10px">${stat('Recipients', num(c.total_count))}${stat('Sent', num(c.sent_count), pct(c.sent_count, c.total_count))}${stat('Failed', num(c.failed_count))}${stat('Pace', `${num(c.per_hour)}/hour`)}</div>
${c.sent_count ? trackStats(c.tracking || {}, c.sent_count) : ''}
<div class="card"><h3>${esc(c.subject)}</h3>${isHtmlMail(c.body) ? '<div class="mail-prev" id="ec-show"></div>' : `<div class="small" style="white-space:pre-wrap">${esc(c.body)}</div>`}</div>
<div class="card"><h3>Recipients</h3>${table([['Email', 'email'], ['Name', (r) => esc(r.name || '')], ['Status', (r) => `${ctag(r.status, RS)}${mailTrack(r)}${r.error ? `<div class="muted small">${esc(r.error)}</div>` : ''}`], ['Sent', (r) => (r.sent_at ? dt(r.sent_at) : '—')]], c.recipients, { empty: 'Recipients are added when the campaign starts.' })}</div>`);
    const shown = document.getElementById('ec-show'); if (shown) mailPreview(shown, c.body);
  }

  views.automations = () => collectionView({
    title: 'Automation rules', path: 'automations', feature: 'automation', intro: 'When an event happens and all conditions match, run the actions. Rules with more than 2 conditions/actions need Advanced automation.',
    columns: [['Name', 'name'], ['Event', 'event'], ['Conditions', (a) => (a.conditions || []).length], ['Actions', (a) => (a.actions || []).map((x) => x.type).join(', ')], ['Runs', 'run_count'], ['Active', (a) => (a.is_active ? tag('active') : tag('paused'))]],
    fields: async (a = {}) => [{ name: 'name', label: 'Name', value: a.name, required: true }, { name: 'event', label: 'Event', type: 'select', value: a.event, options: [['conversation.created', 'Conversation started'], ['message.received', 'Message received']] },
      { name: 'website_id', label: 'Website', type: 'select', value: a.website_id || '', options: await siteOpts(), nullable: true },
      { name: 'conditions', label: 'Conditions (JSON)', type: 'json', value: a.conditions || [{ field: 'message.body', op: 'contains', value: 'price' }], help: 'Fields: message.body, visitor.current_url, visitor.country, website.id. Ops: contains, not_contains, equals, starts_with' },
      { name: 'actions', label: 'Actions (JSON)', type: 'json', value: a.actions || [{ type: 'add_tag', value: 'sales' }], help: 'Types: assign_department, assign_user, send_message, add_tag, close, enable_bot, webhook' }, { name: 'is_active', label: 'Active', type: 'checkbox', value: a.is_active ?? true }],
  });
  views.canned = () => collectionView({
    title: 'Canned responses', path: 'canned-responses', intro: 'Type / followed by the shortcut in the inbox to insert a saved reply.',
    columns: [['Shortcut', (c) => `/${esc(c.shortcut)}`], ['Response', (c) => esc(c.body.slice(0, 100))]],
    fields: async (c = {}) => [{ name: 'shortcut', label: 'Shortcut', value: c.shortcut, required: true }, { name: 'body', label: 'Response', type: 'textarea', value: c.body, required: true }],
  });
  views.ai = () => collectionView({
    title: 'AI chatbot knowledge base', path: 'knowledge', feature: 'ai_chatbot', intro: 'The AI assistant answers visitors from these articles when no agent is available, and hands over to your team when it is unsure. Each workspace has its own private knowledge base.',
    columns: [['Title', 'title'], ['Content', (k) => esc(k.body.slice(0, 120))]],
    fields: async (k = {}) => [{ name: 'title', label: 'Title / question', value: k.title, required: true }, { name: 'body', label: 'Answer / content', type: 'textarea', rows: 8, value: k.body, required: true }, { name: 'website_id', label: 'Website', type: 'select', value: k.website_id || '', options: await siteOpts(), nullable: true }],
  });
  views.integrations = async () => {
    await integrationsList();
    const content = document.querySelector('.content'); if (!content) return;
    const tgData = await api(O('/telegram')).catch(() => null); if (!tgData) return;
    const sites = await siteOpts();
    if (S.view !== 'integrations' || !content.isConnected) return; // left this page while it was loading
    const siteName = (id) => (sites.find(([v]) => v === (id || '')) || [null, 'All websites'])[1];
    const card = document.createElement('div'); card.className = 'card';
    card.innerHTML = `<div class="row"><h3><span class="hi tg">${ic('send', 16)}</span>Telegram</h3><button class="btn sm right" id="tg-add">Connect a Telegram bot</button></div>
<p class="muted">Get every website visitor message in Telegram, and answer by replying to it — the reply appears in the visitor's chat window.</p>
${tgData.items.length ? tgData.items.map((i) => `<div class="card" style="margin:10px 0"><div class="row"><b>@${esc(i.bot_username)}</b> ${i.connected ? tag(`linked to ${i.chat_title}`, 'ok') : tag('waiting for /connect', 'warn')} ${i.is_active ? '' : tag('paused')}<span class="muted small">· ${esc(siteName(i.website_id))}</span>
<span class="right"></span>${i.connected ? `<label class="inline small" title="Yesterday's visits, chats, leads and sales, every morning at 8:00"><input type="checkbox" data-tgr="${i.id}" ${i.daily_report ? 'checked' : ''}> 📊 Morning report</label> <button class="btn ghost sm" data-tgt="${i.id}">Send test</button>` : ''} <button class="btn ghost sm" data-tgp="${i.id}" data-a="${i.is_active ? 0 : 1}">${i.is_active ? 'Pause' : 'Resume'}</button> <button class="btn ghost sm" data-tgd="${i.id}">Disconnect</button></div>
${i.privacy_warning ? `<p class="err">⚠️ Telegram "Group Privacy" is on for @${esc(i.bot_username)}, so typed messages in the group don't reach it (only Replies do). Fix: @BotFather → /mybots → @${esc(i.bot_username)} → Bot Settings → Group Privacy → Turn off. Then remove and re-add the bot to the group (or make it an admin) and send this again:</p><pre class="code">${esc(i.connect_command)}</pre>` : ''}${i.connected ? '' : `<p>Last step: add <b>@${esc(i.bot_username)}</b> to your team's Telegram group (or open a private chat with it) and send this message:</p><pre class="code">${esc(i.connect_command)}</pre><p class="muted small">This page updates once the chat is linked.</p>`}</div>`).join('')
  : `<ol class="small"><li>In Telegram, open <b>@BotFather</b>, send <code>/newbot</code>, choose a name, and copy the <b>bot token</b> it gives you.</li><li>Click <b>Connect a Telegram bot</b> and paste the token.</li><li>Add the bot to your team's Telegram group and send the <code>/connect</code> command shown here.</li></ol>`}
${tgData.mode === 'polling' ? '<p class="muted small">Running in local mode: messages are fetched every few seconds. On a public https server, Telegram delivers them instantly by webhook.</p>' : ''}`;
    content.insertBefore(card, content.children[2] || null);
    document.getElementById('tg-add').onclick = () => formModal('Connect a Telegram bot', [{ name: 'bot_token', label: 'Bot token from @BotFather', required: true, help: 'Looks like 123456789:AAH…  Keep it secret.' }, { name: 'website_id', label: 'Forward messages from', type: 'select', options: sites, nullable: true }],
      (b) => api(O('/telegram'), { method: 'POST', body: b }).then(() => views.integrations()), 'Connect');
    card.querySelectorAll('[data-tgt]').forEach((x) => x.onclick = () => api(O(`/telegram/${x.dataset.tgt}/test`), { method: 'POST' }).then(() => toast('Test message sent to Telegram')).catch(fail));
    card.querySelectorAll('[data-tgr]').forEach((x) => x.onchange = () => api(O(`/telegram/${x.dataset.tgr}`), { method: 'PATCH', body: { daily_report: x.checked } }).then(() => toast(x.checked ? 'Morning report on: every day at 8:00' : 'Morning report off')).catch(fail));
    card.querySelectorAll('[data-tgp]').forEach((x) => x.onclick = () => api(O(`/telegram/${x.dataset.tgp}`), { method: 'PATCH', body: { is_active: x.dataset.a === '1' } }).then(() => views.integrations()).catch(fail));
    card.querySelectorAll('[data-tgd]').forEach((x) => x.onclick = () => confirm('Disconnect this Telegram bot?') && api(O(`/telegram/${x.dataset.tgd}`), { method: 'DELETE' }).then(() => views.integrations()).catch(fail));
    if (tgData.items.some((i) => !i.connected)) setTimeout(() => { if (location.hash.startsWith('#/integrations') && document.body.contains(card)) views.integrations(); }, 5000);
    await meetCard(content, card);
    await erpCard(content, card);
    await emailCard(content, card);
    await sesCard(content, card);
    await mailboxCard(content, card);
    const waCard = await whatsappCard(content, card);
    await metaCard(content, waCard || card);
    await adsCard(content);
  };

  /** Won sales back to the ads: a conversions file for Google Ads, and Meta Pixels (Conversions API). */
  async function adsCard(content) {
    if (!can('admin')) return;
    const d = await api(O('/ad-conversions')).catch(() => null); if (!d) return;
    const sites = await siteOpts();
    if (S.view !== 'integrations' || !content.isConnected) return;
    const g = d.google; const siteSel = sites.length > 2;
    const feed = (id) => `${g.feed_url}${id ? `?website_id=${encodeURIComponent(id)}` : ''}`;
    const META = { sent: ['sent', 'ok'], error: ['error', 'bad'], waiting: ['sending…', 'info'], no_pixel: ['no Pixel for this website', 'warn'], too_old: ['older than 7 days', ''] };
    const card = document.createElement('div'); card.className = 'card'; card.id = 'adscard';
    card.innerHTML = `<div class="row"><h3><span class="hi">${ic('target', 16)}</span>Sales to Google Ads &amp; Meta</h3><span class="right"></span></div>
<p class="muted">When a customer is moved to <b>Won</b>, the sale and its value go back to the ad that brought them. Google Ads and Facebook then learn which clicks become customers and show your ads to more people like them.</p>
<div class="card" style="margin:10px 0"><div class="row"><b>Google Ads</b> ${g.ready ? tag('on', 'ok') : ''}<span class="right"></span>${g.ready ? '<button class="btn ghost sm" id="gads-edit">Settings</button> <button class="btn ghost sm" id="gads-new">New link</button> <button class="btn ghost sm" id="gads-del">Turn off</button>' : '<button class="btn sm" id="gads-on">Turn on</button>'}</div>
${g.ready ? `<p class="small"><b>${num(g.in_file)}</b> sale${g.in_file === 1 ? '' : 's'} from Google ad clicks in the last 90 days are in the file. Conversion name: <b>${esc(g.conversion_name)}</b> · currency ${esc(g.currency)}</p>
${siteSel ? `<label class="small">Link for<select id="gads-site" style="width:auto;margin-left:6px">${sites.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('')}</select></label>` : ''}
<pre class="code" id="gads-url" style="margin:6px 0;user-select:all;white-space:pre-wrap;word-break:break-all">${esc(feed(''))}</pre><button class="btn ghost sm" id="gads-copy">Copy link</button>
<details class="small" style="margin-top:8px"><summary>How to set it up in Google Ads</summary><ol>
<li>In Google Ads open <b>Goals → Conversions → Summary → + New conversion action → Import → CRMs, files, or other data sources → Track conversions from clicks</b>. Name it exactly <b>${esc(g.conversion_name)}</b>, set the value to "Use different values", and save.</li>
<li>Open <b>Goals → Conversions → Uploads → Schedules → + (New schedule)</b>. Source: <b>HTTPS</b>. Paste the link above (leave user name and password empty), and choose <b>every day</b>.</li>
<li>Press <b>Preview</b> to check, then save. Google downloads the file every day and skips sales it already has.</li>
${siteSel ? '<li>If each website has its own Google Ads account, choose the website above and use its own link in that account.</li>' : ''}</ol>
<p class="muted">Only visitors who came from a Google ad click (gclid) can be matched. Keep <b>auto-tagging</b> on in Google Ads (Admin → Account settings).</p></details>
<details class="small" style="margin-top:6px"><summary>See which keyword each ad visitor searched</summary><p>In Google Ads open <b>Admin → Account settings → Tracking → Final URL suffix</b>, paste this and save:</p>
<pre class="code" style="margin:4px 0;user-select:all">utm_term={keyword}&amp;utm_matchtype={matchtype}</pre><p class="muted">From then on the Visitors page shows the keyword under <b>Came from</b>, leads keep it, and <b>Sales pipeline</b> shows which keywords bring sales. It is the keyword in your ad group that matched the search, not the exact words typed.</p></details>`
  : '<p class="small muted">Turn on to get a private link with your Won sales that Google Ads downloads every day.</p>'}</div>
<div class="card" style="margin:10px 0"><div class="row"><b>Meta (Facebook / Instagram) Pixel</b><span class="right"></span><button class="btn sm" id="px-add">Add a Pixel</button></div>
${d.pixels.length ? d.pixels.map((p) => `<div class="row" style="margin:8px 0"><span>${esc(p.pixel_name || 'Pixel')} <span class="muted small">${esc(p.pixel_id)}</span></span> ${p.last_error ? '<span class="tag bad">error</span>' : tag('connected', 'ok')}<span class="muted small">· 🌐 ${esc(p.website_name || 'All websites')} · ${num(p.sent)} sale${p.sent === 1 ? '' : 's'} sent</span>
<span class="right"></span><button class="btn ghost sm" data-pxt="${p.id}">Send test</button> <button class="btn ghost sm" data-pxe="${p.id}">Edit</button> <button class="btn ghost sm" data-pxd="${p.id}">Remove</button></div>${p.last_error ? `<p class="err small">${esc(p.last_error)}</p>` : ''}`).join('')
  : `<ol class="small"><li>Open <b>Meta Events Manager</b>, choose your Pixel (dataset) and copy its <b>ID</b>.</li><li>Go to <b>Settings → Conversions API → Set up manually → Generate access token</b> and copy the token.</li><li>Press <b>Add a Pixel</b> and paste them. Use one Pixel per website, or one for all websites.</li></ol>`}
<p class="small muted">Each Won sale is sent once as a <b>Purchase</b> with its value, matched by the customer's email, phone and Facebook click. Meta accepts sales up to 7 days old. A website visitor who shares their phone or email in the chat is also sent as a <b>Lead</b> from the server, so leads hidden by ad blockers and iPhones still count (Meta merges it with the browser Pixel's Lead).</p></div>
${d.recent.length ? `<h4 style="margin:12px 0 4px">Latest sales</h4>${table([['Customer', (c) => `<a href="#/contacts/${c.id}">${esc(c.name)}</a>`], ['Won', (c) => dt(c.won_at)], ['Value', (c) => rs(c.deal_value) || '—'], ['Website', (c) => esc(c.website_name || '—')],
      ['Google Ads', (c) => (c.google === 'in_file' ? tag('in the file', 'ok') : '<span class="muted small">not from a Google ad</span>')],
      ['Meta', (c) => `${tag(...META[c.meta])}${c.meta_error ? `<div class="err small">${esc(c.meta_error)}</div>` : ''}`]], d.recent)}` : '<p class="small muted">No Won sales in the last 90 days yet.</p>'}`;
    content.appendChild(card);
    const q = (s) => card.querySelector(s);
    const gform = () => formModal('Google Ads conversions', [{ name: 'conversion_name', label: 'Conversion name', value: g.conversion_name, required: true, help: 'Must match the conversion action name in Google Ads exactly.' },
      { name: 'currency', label: 'Currency', value: g.currency, required: true, help: 'For example LKR or USD. Used for Google and Meta.' }],
    (b) => api(O('/ad-conversions/google'), { method: 'PUT', body: b }).then(() => { toast('Saved'); views.integrations(); }), 'Save');
    if (q('#gads-on')) q('#gads-on').onclick = gform;
    if (q('#gads-edit')) q('#gads-edit').onclick = gform;
    if (q('#gads-new')) q('#gads-new').onclick = () => confirm('Make a new link? The old link stops working, so paste the new one in Google Ads.') && api(O('/ad-conversions/google'), { method: 'PUT', body: { new_link: true } }).then(() => { toast('New link made'); views.integrations(); }).catch(fail);
    if (q('#gads-del')) q('#gads-del').onclick = () => confirm('Turn off the Google Ads file? Google Ads can no longer download your sales.') && api(O('/ad-conversions/google'), { method: 'DELETE' }).then(() => views.integrations()).catch(fail);
    if (q('#gads-site')) q('#gads-site').onchange = (e) => { q('#gads-url').textContent = feed(e.target.value); };
    if (q('#gads-copy')) q('#gads-copy').onclick = () => navigator.clipboard.writeText(q('#gads-url').textContent).then(() => toast('Link copied')).catch(() => toast('Select the link and copy it'));
    const pfields = (p = {}) => [
      { name: 'website_id', label: 'Website', type: 'select', value: p.website_id || '', options: sites, help: 'Sales from this website go to this Pixel. "All websites" is used for websites without their own Pixel.' },
      { name: 'pixel_id', label: 'Pixel ID', value: p.pixel_id || '', required: true, placeholder: '878368788428143', help: 'Events Manager → your Pixel (dataset) → its ID.' },
      { name: 'access_token', label: p.id ? 'Access token (leave empty to keep the saved one)' : 'Conversions API access token', type: 'password', required: !p.id, help: 'Events Manager → Settings → Conversions API → Generate access token. Stored encrypted.' }];
    const clean = (b) => { if (!b.access_token) delete b.access_token; return b; };
    q('#px-add').onclick = () => formModal('Add a Meta Pixel', pfields(), (b) => api(O('/ad-conversions/pixels'), { method: 'POST', body: clean(b) }).then(() => { toast('✅ Pixel connected. Won sales will be sent to it.'); views.integrations(); }), 'Check & save');
    card.querySelectorAll('[data-pxe]').forEach((x) => x.onclick = () => { const p = d.pixels.find((i) => i.id === x.dataset.pxe);
      formModal('Edit Pixel', pfields(p), (b) => api(O(`/ad-conversions/pixels/${p.id}`), { method: 'PUT', body: clean(b) }).then(() => { toast('Pixel saved'); views.integrations(); }), 'Check & save'); });
    card.querySelectorAll('[data-pxd]').forEach((x) => x.onclick = () => confirm('Remove this Pixel? Won sales will no longer be sent to it.') && api(O(`/ad-conversions/pixels/${x.dataset.pxd}`), { method: 'DELETE' }).then(() => views.integrations()).catch(fail));
    card.querySelectorAll('[data-pxt]').forEach((x) => x.onclick = () => formModal('Send a test sale', [{ name: 'test_code', label: 'Test code', required: true, placeholder: 'TEST12345', help: 'Events Manager → your Pixel → Test events → copy the test code. The test Purchase appears there within a minute.' }],
      (b) => api(O(`/ad-conversions/pixels/${x.dataset.pxt}/test`), { method: 'POST', body: b }).then(() => toast('Test sale sent. Check Test events in Events Manager.')), 'Send'));
  }

  /** Google Meet: keys from Google Cloud, then "Connect Google" (OAuth). */
  async function meetCard(content, after) {
    if (!can('admin')) return;
    const g = await api(O('/google-meet')).catch(() => null); if (!g) return;
    const card = document.createElement('div'); card.className = 'card'; card.id = 'gmeet';
    const ready = g.client_id && g.has_secret;
    card.innerHTML = `<div class="row"><h3><span class="hi">${ic('video', 16)}</span>Google Meet</h3>${g.connected ? tag('connected', 'ok') : ready ? tag('not connected yet', 'warn') : ''}<span class="right"></span>
${ready ? `<button class="btn ${g.connected ? 'ghost ' : ''}sm" id="gm-go">${g.connected ? 'Connect again' : 'Connect Google'}</button>` : ''} <button class="btn ${ready ? 'ghost ' : ''}sm" id="gm-keys">${ready ? 'Change keys' : 'Add keys'}</button>${ready ? ' <button class="btn ghost sm" id="gm-del">Remove</button>' : ''}</div>
<p class="muted">${g.connected ? 'Press the camera button in any chat to create a meeting and send the link to the customer.' : 'Send a Google Meet link to a customer with one click from the chat.'}</p>
${g.last_error ? `<p class="err">${esc(g.last_error)}</p>` : ''}
${g.connected ? '' : `<ol class="small"><li>In Google Cloud, turn on <b>Google Meet REST API</b>.</li><li>In <b>Google Auth Platform → Clients</b>, create a <b>Web application</b> client with this redirect address:<pre class="code" style="margin:4px 0;user-select:all">${esc(g.redirect_uri)}</pre></li><li>Press <b>Add keys</b> and paste the Client ID and Client secret.</li><li>Press <b>Connect Google</b>. If Google says the app is not verified, press <b>Advanced</b> and continue: it is your own app.</li></ol>`}`;
    if (!after.isConnected) return; // left Integrations while this was loading
    content.insertBefore(card, after.nextSibling);
    document.getElementById('gm-keys').onclick = () => formModal('Google Meet keys', [{ name: 'client_id', label: 'Client ID', value: g.client_id, required: true, help: 'Ends with .apps.googleusercontent.com' }, { name: 'client_secret', label: 'Client secret', type: 'password', required: !g.has_secret, help: g.has_secret ? 'Leave empty to keep the saved one.' : 'Stored encrypted on the server and never shown again.' }],
      (b) => api(O('/google-meet'), { method: 'PUT', body: b }).then(() => { toast('Keys saved. Now press Connect Google.'); views.integrations(); }), 'Save');
    const go = document.getElementById('gm-go'); if (go) go.onclick = () => api(O('/google-meet/connect'), { method: 'POST' }).then((r) => { location.href = r.url; }).catch(fail);
    const del = document.getElementById('gm-del'); if (del) del.onclick = () => confirm('Remove Google Meet from this workspace?') && api(O('/google-meet'), { method: 'DELETE' }).then(() => views.integrations()).catch(fail);
  }

  /** Applantics ERP: one connection code, pasted once in the ERP settings. */
  async function erpCard(content, after) {
    if (!can('admin')) return;
    const g = await api(O('/erp')).catch(() => null); if (!g) return;
    const card = document.createElement('div'); card.className = 'card'; card.id = 'erpcard';
    card.innerHTML = `<div class="row"><h3><span class="hi">${ic('doc', 16)}</span>Applantics ERP</h3>${g.connected ? tag('connected', 'ok') : g.waiting ? tag('waiting for the ERP', 'warn') : ''}<span class="right"></span>
<button class="btn ${g.connected ? 'ghost ' : ''}sm" id="erp-code">${g.connected || g.waiting ? 'New connection code' : 'Connect the ERP'}</button>${g.connected || g.waiting ? ' <button class="btn ghost sm" id="erp-del">Remove</button>' : ''}</div>
<p class="muted">${g.connected ? `Connected to <b>${esc(g.erp_url)}</b>. Press the document button in any chat to make a quotation or invoice.` : 'Make a quotation or invoice from a chat. The ERP sends the PDF to that customer.'}</p>`;
    if (!after.isConnected) return; // left Integrations while this was loading
    content.insertBefore(card, after.nextSibling);
    card.querySelector('#erp-code').onclick = async () => {
      if ((g.connected || g.waiting) && !confirm('Make a new code? The old code stops working, and you must paste the new one in the ERP.')) return;
      try {
        const r = await api(O('/erp/code'), { method: 'POST' });
        modal('Connect the ERP', `<ol class="small"><li>Copy this code. It is shown only once.</li><li>In the ERP, open <b>Settings → Chat connection</b>.</li><li>Paste the code and press <b>Connect</b>.</li></ol><pre class="code" style="user-select:all;white-space:pre-wrap;word-break:break-all">${esc(r.code)}</pre><p class="muted small">Keep it secret: anyone with this code can read customers and send messages in your chats.</p><button class="btn" id="erp-copy">Copy code</button>`, (body) => {
          body.querySelector('#erp-copy').onclick = () => navigator.clipboard.writeText(r.code).then(() => toast('Code copied')).catch(() => toast('Select the code and copy it'));
        });
        views.integrations();
      } catch (x) { fail(x); }
    };
    const del = card.querySelector('#erp-del'); if (del) del.onclick = () => confirm('Disconnect the ERP? The Quotation / Invoice button stops working.') && api(O('/erp'), { method: 'DELETE' }).then(() => views.integrations()).catch(fail);
  }

  /** Facebook Pages (Messenger) and their linked Instagram accounts: customer DMs arrive in the Inbox; agent replies go back on the same channel. */
  async function metaCard(content, after) {
    const data = await api(O('/meta-pages')).catch(() => null); if (!data) return;
    const sites = (await siteOpts()).filter(([v]) => v);
    const card = document.createElement('div'); card.className = 'card';
    const copy = (label, value) => `<div style="margin:6px 0"><span class="small muted">${label}</span><pre class="code" style="margin:2px 0;user-select:all">${esc(value)}</pre></div>`;
    const anyMsg = (p) => p.messenger_last_message_at || p.instagram_last_message_at;
    card.innerHTML = `<div class="row"><h3><span class="hi fb">${ic('messenger', 16)}</span><span class="hi ig">${ic('instagram', 16)}</span>Facebook Messenger &amp; Instagram</h3><span class="right"></span>${data.available ? '<button class="btn sm" id="fb-add">Connect a Facebook Page</button>' : ''}</div>
<p class="muted">Messages to your Facebook Page and its linked Instagram account appear in your <a href="#/inbox">Inbox</a> and in Telegram. Any agent can reply, and the reply goes back on Messenger or Instagram. Replies are allowed within 24 hours of the customer's last message.</p>
${!data.available ? '<p>Messenger and Instagram are included in the Business plan. <a href="#/billing">Upgrade →</a></p>' : data.items.length ? data.items.map((p) => `<div class="card" style="margin:10px 0"><div class="row"><b>${esc(p.page_name || p.page_id)}</b>${p.ig_username ? `<span class="tag ig">${ic('instagram', 12)}@${esc(p.ig_username)}</span>` : '<span class="muted small" title="Link an Instagram professional account to this Page in Meta Business Suite, then click Edit → Check &amp; save.">no Instagram linked</span>'} ${!p.is_active ? tag('paused') : p.last_error ? '<span class="tag bad">error</span>' : tag('connected', 'ok')}<span class="muted small">· 🌐 ${esc(p.website_name || '—')}</span>
<span class="right"></span><button class="btn ghost sm" data-fbe="${p.id}">Edit</button> <button class="btn ghost sm" data-fbp="${p.id}" data-a="${p.is_active ? 0 : 1}">${p.is_active ? 'Pause' : 'Resume'}</button> <button class="btn ghost sm" data-fbd="${p.id}">Remove</button></div>
${p.last_error ? `<p class="err">${esc(p.last_error)}</p>` : ''}
<p class="small muted">Messenger: ${p.messenger_enabled !== false ? 'on' : 'off'}${p.ig_id ? ` · Instagram: ${p.instagram_enabled !== false ? 'on' : 'off'}` : ''}</p>
<details${anyMsg(p) ? '' : ' open'}><summary class="small">Webhook settings for Meta</summary><p class="small">In your Meta app, open <b>Messenger → Settings → Webhooks</b> (and for Instagram: <b>Instagram → Settings → Webhooks</b>, or <b>App Dashboard → Webhooks → Instagram</b>). Paste these two values, click <b>Verify and save</b>, then subscribe to <b>messages</b> and <b>messaging_postbacks</b>.</p>
${copy('Callback URL', p.webhook_url)}${copy('Verify token', p.verify_token)}</details></div>`).join('')
  : `<ol class="small"><li>Use the same Meta app as WhatsApp (or create one at <b>developers.facebook.com → My Apps → Create app</b>, type <b>Business</b>). Add the <b>Messenger</b> product, and <b>Instagram</b> if you want Instagram DMs.</li>
<li>For Instagram: in the Instagram app, switch the account to <b>Professional</b> and link it to your Facebook Page (<b>Meta Business Suite → Settings → Instagram accounts</b>). In Instagram → Settings → Privacy → Messages, turn on <b>Allow access to messages</b>.</li>
<li>Create a token: <b>business.facebook.com → Settings → Users → System users</b> → your system user → <b>Assign assets</b> → your Page (full control) → <b>Generate token</b> with <code>pages_messaging</code>, <code>pages_manage_metadata</code>, <code>pages_show_list</code>, <code>instagram_basic</code> and <code>instagram_manage_messages</code>. This token never expires.</li>
<li>Copy the <b>App secret</b> from <b>App settings → Basic</b>, and your <b>Page ID</b> (Facebook Page → About → Page transparency).</li>
<li>Click <b>Connect a Facebook Page</b> and paste them. The linked Instagram account is found automatically. This page then shows the webhook values to paste into Meta.</li></ol>
<p class="small muted">While your Meta app is in Development mode, only people with a role on the app can message it. Submit it for <b>App Review</b> (pages_messaging, instagram_manage_messages) to receive messages from all customers.</p>`}`;
    if (!after.isConnected) return; // left Integrations while this was loading
    content.insertBefore(card, after.nextSibling);
    const fields = (p = {}) => [
      { name: 'website_id', label: 'Show these chats under website', type: 'select', value: p.website_id || sites[0]?.[0] || '', options: sites, required: true },
      { name: 'page_id', label: 'Facebook Page ID', value: p.page_id || '', placeholder: '102345678901234', help: 'Facebook Page → About → Page transparency. Can be left empty if you paste a Page access token.' },
      { name: 'page_token', label: p.id ? 'Access token (leave empty to keep the saved one)' : 'System User or Page access token', type: 'password', value: '', required: !p.id },
      { name: 'app_secret', label: p.id ? 'App secret (leave empty to keep the saved one)' : 'App secret', type: 'password', value: '', required: !p.id, help: 'Meta app → App settings → Basic. Used to check that messages really come from Meta.' },
      { name: 'messenger_enabled', label: 'Receive Facebook Messenger messages', type: 'checkbox', value: p.messenger_enabled !== false },
      { name: 'instagram_enabled', label: 'Receive Instagram Direct messages (if an Instagram account is linked)', type: 'checkbox', value: p.instagram_enabled !== false },
    ];
    const clean = (b) => { for (const k of ['page_token', 'app_secret', 'page_id']) if (!b[k]) delete b[k]; b.messenger_enabled = !!b.messenger_enabled; b.instagram_enabled = !!b.instagram_enabled; return b; };
    const add = document.getElementById('fb-add');
    if (add) add.onclick = () => formModal('Connect a Facebook Page', fields(), async (b) => {
      const r = await api(O('/meta-pages'), { method: 'POST', body: clean(b) });
      toast(`✅ ${r.page_name || 'Page'} connected${r.ig_username ? ` with Instagram @${r.ig_username}` : ''}. Now paste the webhook values into Meta.`); views.integrations();
    }, 'Check & save');
    card.querySelectorAll('[data-fbe]').forEach((x) => x.onclick = () => { const p = data.items.find((i) => i.id === x.dataset.fbe);
      formModal(`Edit ${p.page_name || 'Facebook Page'}`, fields(p), async (b) => { await api(O(`/meta-pages/${p.id}`), { method: 'PUT', body: clean(b) }); toast('Facebook Page saved'); views.integrations(); }, 'Check & save'); });
    card.querySelectorAll('[data-fbp]').forEach((x) => x.onclick = () => api(O(`/meta-pages/${x.dataset.fbp}`), { method: 'PATCH', body: { is_active: x.dataset.a === '1' } }).then(() => views.integrations()).catch(fail));
    card.querySelectorAll('[data-fbd]').forEach((x) => x.onclick = () => confirm('Remove this Facebook Page? Existing chats stay in the Inbox, but new Messenger and Instagram messages will not arrive and replies will no longer be sent.') && api(O(`/meta-pages/${x.dataset.fbd}`), { method: 'DELETE' }).then(() => views.integrations()).catch(fail));
  }

  /** WhatsApp numbers (Meta WhatsApp Cloud API): customer WhatsApp messages arrive in the Inbox; agent replies are sent on WhatsApp. */
  async function whatsappCard(content, after) {
    const data = await api(O('/whatsapp')).catch(() => null); if (!data) return;
    const sites = (await siteOpts()).filter(([v]) => v);
    const card = document.createElement('div'); card.className = 'card';
    const copy = (label, value) => `<div style="margin:6px 0"><span class="small muted">${label}</span><pre class="code" style="margin:2px 0;user-select:all">${esc(value)}</pre></div>`;
    card.innerHTML = `<div class="row"><h3><span class="hi wa">${ic('whatsapp', 16)}</span>WhatsApp</h3><span class="right"></span>${data.available ? '<button class="btn sm" id="wa-add">Connect a WhatsApp number</button>' : ''}</div>
<p class="muted">Customer WhatsApp messages appear in your <a href="#/inbox">Inbox</a> and in Telegram. Any agent can reply, and the reply is sent on WhatsApp. Replies are free within 24 hours of the customer's last message.</p>
${!data.available ? '<p>WhatsApp is included in the Business plan. <a href="#/billing">Upgrade →</a></p>' : data.items.length ? data.items.map((n) => `<div class="card" style="margin:10px 0"><div class="row"><b>${esc(n.display_phone || n.phone_number_id)}</b>${n.verified_name ? `<span class="muted small">· ${esc(n.verified_name)}</span>` : ''} ${!n.is_active ? tag('paused') : n.last_error ? '<span class="tag bad">error</span>' : tag('connected', 'ok')}<span class="muted small">· 🌐 ${esc(n.website_name || '—')}</span>
<span class="right"></span><button class="btn ghost sm" data-wae="${n.id}">Edit</button> <button class="btn ghost sm" data-wap="${n.id}" data-a="${n.is_active ? 0 : 1}">${n.is_active ? 'Pause' : 'Resume'}</button> <button class="btn ghost sm" data-wad="${n.id}">Remove</button></div>
${n.last_error ? `<p class="err">${esc(n.last_error)}</p>` : ''}
${n.is_active ? `<div class="row small" data-wacall="${n.id}" style="margin:6px 0">📞 <b>WhatsApp calls</b> <span class="muted">checking…</span></div>` : ''}
<details${n.last_message_at ? '' : ' open'}><summary class="small">Webhook settings for Meta</summary><p class="small">In your Meta app open <b>WhatsApp → Configuration → Webhook → Edit</b>, paste these two values, click <b>Verify and save</b>, then under <b>Webhook fields</b> subscribe to <b>messages</b> (and <b>calls</b>, for WhatsApp calls). If this number is also used in the WhatsApp Business app on a phone, subscribe to <b>smb_message_echoes</b> too, so replies sent from the phone show here.</p>
${copy('Callback URL', n.webhook_url)}${copy('Verify token', n.verify_token)}</details></div>`).join('')
  : `<ol class="small"><li>Go to <b>developers.facebook.com</b> → <b>My Apps → Create app</b> → choose <b>Business</b> type, and add the <b>WhatsApp</b> product.</li>
<li>In <b>WhatsApp → API Setup</b>, add your business phone number and verify it with the SMS code. Copy the <b>Phone number ID</b> and <b>WhatsApp Business Account ID</b> shown there.</li>
<li>Create a permanent access token: <b>business.facebook.com → Settings → Users → System users</b> → add one (Admin), <b>Assign assets</b> → your app (full control) and your WhatsApp account, then <b>Generate token</b> with <code>whatsapp_business_messaging</code> and <code>whatsapp_business_management</code>.</li>
<li>Copy the <b>App secret</b> from <b>App settings → Basic</b>.</li>
<li>Click <b>Connect a WhatsApp number</b> and paste them. This page then shows the webhook values to paste back into Meta.</li></ol>
<p class="small muted">Using the WhatsApp Business app on the same number? Choose "Connect WhatsApp Business app" when adding the number in Meta, so the app keeps working too.</p>`}`;
    if (!after.isConnected) return; // left Integrations while this was loading
    content.insertBefore(card, after.nextSibling);
    const fields = (n = {}) => [
      { name: 'website_id', label: 'Show these chats under website', type: 'select', value: n.website_id || sites[0]?.[0] || '', options: sites, required: true },
      { name: 'phone_number_id', label: 'Phone number ID', value: n.phone_number_id || '', required: true, placeholder: '123456789012345', help: 'From WhatsApp → API Setup. It is a long ID, not your phone number.' },
      { name: 'waba_id', label: 'WhatsApp Business Account ID', value: n.waba_id || '', placeholder: '102345678901234', help: 'Also on API Setup. Needed so Meta sends your messages to this dashboard.' },
      { name: 'access_token', label: n.id ? 'Access token (leave empty to keep the saved one)' : 'Permanent access token', type: 'password', value: '', required: !n.id },
      { name: 'app_secret', label: n.id ? 'App secret (leave empty to keep the saved one)' : 'App secret', type: 'password', value: '', required: !n.id, help: 'Meta app → App settings → Basic. Used to check that messages really come from WhatsApp.' },
    ];
    const clean = (b) => { for (const k of ['access_token', 'app_secret']) if (!b[k]) delete b[k]; return b; };
    const add = document.getElementById('wa-add');
    if (add) add.onclick = () => formModal('Connect a WhatsApp number', fields(), async (b) => {
      await api(O('/whatsapp'), { method: 'POST', body: clean(b) });
      toast('✅ WhatsApp number connected. Now paste the webhook values into Meta.'); views.integrations();
    }, 'Check & save');
    card.querySelectorAll('[data-wae]').forEach((x) => x.onclick = () => { const n = data.items.find((i) => i.id === x.dataset.wae);
      formModal(`Edit ${n.display_phone || 'WhatsApp number'}`, fields(n), async (b) => { await api(O(`/whatsapp/${n.id}`), { method: 'PUT', body: clean(b) }); toast('WhatsApp number saved'); views.integrations(); }, 'Check & save'); });
    card.querySelectorAll('[data-wap]').forEach((x) => x.onclick = () => api(O(`/whatsapp/${x.dataset.wap}`), { method: 'PATCH', body: { is_active: x.dataset.a === '1' } }).then(() => views.integrations()).catch(fail));
    // WhatsApp calls per number: customers tap the call button in WhatsApp, the dashboard rings, an agent answers in the browser.
    const callRow = (el, st) => {
      el.innerHTML = `📞 <b>WhatsApp calls</b> ${st.error ? `<span class="err">${esc(st.error)}</span>` : st.on ? `${tag('on', 'ok')} <span class="muted">Customers can call this number; the dashboard rings and you answer in the browser.</span>` : '<span class="muted">Off. Turn on to let customers call this number on WhatsApp (free for you). Also tick <b>calls</b> under Webhook fields in Meta.</span>'}${st.restricted ? ` <span class="err">${esc(st.restricted)}</span>` : ''}
<span class="right"></span>${st.error ? '' : `<button class="btn ${st.on ? 'ghost ' : ''}sm" data-a="${st.on ? 0 : 1}">${st.on ? 'Turn off' : 'Turn on calls'}</button>`}`;
      const b = el.querySelector('button'); if (b) b.onclick = () => { b.disabled = true; api(O(`/whatsapp/${el.dataset.wacall}/calling`), { method: 'PUT', body: { on: b.dataset.a === '1' } })
        .then((s) => { callRow(el, s); toast(s.on ? '📞 WhatsApp calls are on. Keep this dashboard open to hear them ring.' : 'WhatsApp calls are off'); }).catch((e) => { b.disabled = false; fail(e); }); };
    };
    card.querySelectorAll('[data-wacall]').forEach((el) => api(O(`/whatsapp/${el.dataset.wacall}/calling`)).then((s) => callRow(el, s)).catch((e) => callRow(el, { error: e.message })));
    card.querySelectorAll('[data-wad]').forEach((x) => x.onclick = () => confirm('Remove this WhatsApp number? Existing chats stay in the Inbox, but new WhatsApp messages will not arrive and replies will no longer be sent on WhatsApp.') && api(O(`/whatsapp/${x.dataset.wad}`), { method: 'DELETE' }).then(() => views.integrations()).catch(fail));
    return card;
  }

  /** Email inboxes (IMAP + SMTP): customer emails arrive in the Inbox; any agent can reply and it is sent from the mailbox. */
  async function mailboxCard(content, after) {
    const data = await api(O('/mailboxes')).catch(() => null); if (!data) return;
    const sites = await siteOpts();
    const card = document.createElement('div'); card.className = 'card';
    const ago = (t) => { if (!t) return 'not yet'; const m = Math.round((Date.now() - new Date(t)) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : dt(t); };
    card.innerHTML = `<div class="row"><h3><span class="hi">${ic('inbox', 16)}</span>Email inboxes</h3><span class="right"></span><button class="btn sm" id="mb-add">Add mailbox</button></div>
<p class="muted">Customer emails to these addresses appear in your <a href="#/inbox">Inbox</a>. Any agent can reply, and the reply is sent from the same address. Emails stay unread in webmail, and replies are saved in its Sent folder.</p>
${data.items.length ? `<table><thead><tr><th>Mailbox</th><th>Website</th><th>Status</th><th>Last checked</th><th></th></tr></thead><tbody>${data.items.map((m) => `<tr>
<td><b>${esc(m.email)}</b>${m.display_name ? `<div class="muted small">${esc(m.display_name)}</div>` : ''}</td>
<td>${esc(m.website_name || '—')}</td>
<td>${!m.is_active ? tag('paused') : m.last_error ? `<span class="tag bad" title="${esc(m.last_error)}">error</span>` : tag('connected', 'ok')}${m.last_error ? `<div class="small" style="color:var(--bad);max-width:280px">${esc(m.last_error)}</div>` : ''}</td>
<td class="small">${esc(ago(m.last_checked_at))}</td>
<td style="white-space:nowrap"><button class="btn ghost sm" data-mbc="${m.id}">Check now</button> <button class="btn ghost sm" data-mbe="${m.id}">Edit</button> <button class="btn ghost sm" data-mbp="${m.id}" data-a="${m.is_active ? 0 : 1}">${m.is_active ? 'Pause' : 'Resume'}</button> <button class="btn ghost sm" data-mbd="${m.id}">Remove</button></td></tr>`).join('')}</tbody></table>`
  : '<p class="small">Add a mailbox with its address and password. For cPanel, the servers are usually <code>mail.yourdomain.com</code>, IMAP port <b>993</b> and SMTP port <b>465</b>, and they are filled in for you.</p>'}`;
    if (!after.isConnected) return; // left Integrations while this was loading
    content.insertBefore(card, after.nextSibling);
    const fields = (m = {}) => [
      { name: 'email', label: 'Email address', type: 'email', value: m.email || '', required: true, placeholder: 'support@yourdomain.com' },
      { name: 'password', label: m.id ? 'Password (leave empty to keep the saved one)' : 'Password', type: 'password', value: '', required: !m.id },
      { name: 'display_name', label: 'Sender name shown to customers', value: m.display_name || '', placeholder: 'POSSystem.lk Support' },
      { name: 'website_id', label: 'Show conversations under website', type: 'select', value: m.website_id || '', options: [['', 'Automatic (match the email domain)'], ...sites.filter(([v]) => v)] },
      ...(m.id ? [] : [{ name: 'import_days', label: 'Import existing emails', type: 'select', value: '0', options: [['0', 'No — only new emails from now on'], ['1', 'From the last 24 hours'], ['3', 'From the last 3 days'], ['7', 'From the last 7 days']] }]),
      { name: 'imap_host', label: 'Incoming server (IMAP)', value: m.imap_host || '', placeholder: 'Automatic: mail.yourdomain.com' },
      { name: 'imap_port', label: 'IMAP port', type: 'number', value: m.imap_port || 993 },
      { name: 'smtp_host', label: 'Outgoing server (SMTP)', value: m.smtp_host || '', placeholder: 'Automatic: mail.yourdomain.com' },
      { name: 'smtp_port', label: 'SMTP port', type: 'number', value: m.smtp_port || 465 },
      { name: 'allow_invalid_cert', label: 'Allow server certificates that don\'t match the host name (some shared cPanel servers)', type: 'checkbox', value: !!m.allow_invalid_cert },
    ];
    const clean = (b) => { for (const k of ['password', 'imap_host', 'smtp_host', 'website_id', 'display_name']) if (!b[k]) delete b[k]; return b; };
    document.getElementById('mb-add').onclick = () => formModal('Add mailbox', fields(), async (b) => {
      await api(O('/mailboxes'), { method: 'POST', body: clean(b) });
      toast('✅ Mailbox connected. The login was checked for both incoming and outgoing mail.'); views.integrations();
    }, 'Test & save');
    card.querySelectorAll('[data-mbe]').forEach((x) => x.onclick = () => { const m = data.items.find((i) => i.id === x.dataset.mbe);
      formModal(`Edit ${m.email}`, fields(m), async (b) => { await api(O(`/mailboxes/${m.id}`), { method: 'PUT', body: clean(b) }); toast('Mailbox saved'); views.integrations(); }, 'Test & save'); });
    card.querySelectorAll('[data-mbc]').forEach((x) => x.onclick = async () => { x.disabled = true; x.textContent = 'Checking…';
      try { const r = await api(O(`/mailboxes/${x.dataset.mbc}/check`), { method: 'POST' }); toast(r.mailbox.last_error ? `⚠️ ${r.mailbox.last_error}` : r.imported ? `${r.imported} new email(s) added to the Inbox` : 'No new emails'); } catch (e) { fail(e); }
      views.integrations(); });
    card.querySelectorAll('[data-mbp]').forEach((x) => x.onclick = () => api(O(`/mailboxes/${x.dataset.mbp}`), { method: 'PATCH', body: { is_active: x.dataset.a === '1' } }).then(() => views.integrations()).catch(fail));
    card.querySelectorAll('[data-mbd]').forEach((x) => x.onclick = () => confirm('Remove this mailbox? Existing conversations stay in the Inbox, but new emails will not be imported and replies will no longer be emailed.') && api(O(`/mailboxes/${x.dataset.mbd}`), { method: 'DELETE' }).then(() => views.integrations()).catch(fail));
  }

  /** Workspace mailbox (SMTP, e.g. cPanel): replies to visitors who left, transcripts, team alerts. */
  async function emailCard(content, after) {
    const s = await api(O('/email-settings')).catch(() => null); if (!s) return;
    const card = document.createElement('div'); card.className = 'card';
    const yes = (v) => (v ? '✅' : '—');
    card.innerHTML = `<div class="row"><h3><span class="hi">${ic('mail', 16)}</span>Email (SMTP)</h3>${s.configured ? `${s.is_active ? tag('connected', 'ok') : tag('paused')}${s.last_error ? tag('last send failed', 'bad') : ''}` : ''}
<span class="right"></span>${s.configured ? `<button class="btn ghost sm" id="em-test">Send test email</button> <button class="btn ghost sm" id="em-pause">${s.is_active ? 'Pause' : 'Resume'}</button> <button class="btn ghost sm" id="em-del">Remove</button> ` : ''}<button class="btn sm" id="em-edit">${s.configured ? 'Edit settings' : 'Connect your mailbox'}</button></div>
<p class="muted">Send emails from your own address (for example <b>support@yourdomain.com</b> from cPanel). Customers who leave the website get your team's replies by email, and you can send them a copy of the chat.</p>
${s.configured ? `<div class="kv" style="max-width:560px">
<div><span>Sends as</span><b>${esc(s.from_name ? `${s.from_name} <${s.from_email}>` : s.from_email)}</b></div>
<div><span>Mail server</span><b>${esc(s.host)}:${esc(s.port)} · ${esc({ ssl: 'SSL/TLS', starttls: 'STARTTLS', none: 'no encryption' }[s.security])}</b></div>
<div><span>Replies go to</span><b>${esc(s.reply_to || s.from_email)}</b></div>
<div><span>Email replies to customers who left</span><b>${yes(s.email_visitors !== false)}</b></div>
<div><span>Send chat transcript when resolved</span><b>${yes(s.send_transcripts)}</b></div>
<div><span>Team alerts from this mailbox</span><b>${yes(s.notify_team !== false)}</b></div></div>
${s.last_error ? `<p class="small" style="color:var(--bad)">⚠️ ${esc(s.last_error)}</p>` : ''}`
  : `<ol class="small"><li>In <b>cPanel → Email Accounts</b>, create a mailbox (e.g. support@yourdomain.com), then open <b>Connect Devices</b> to see the outgoing (SMTP) server.</li>
<li>Click <b>Connect your mailbox</b> and enter: host (e.g. <code>mail.yourdomain.com</code>), port <b>465</b> with <b>SSL/TLS</b>, username = the full email address, and the mailbox password.</li>
<li>We test the connection before saving. Then use <b>Send test email</b>.</li></ol>`}`;
    if (!after.isConnected) return; // left Integrations while this was loading
    content.insertBefore(card, after.nextSibling);

    const fields = [
      { name: 'host', label: 'SMTP host', value: s.host || '', required: true, placeholder: 'mail.yourdomain.com', help: 'cPanel → Email Accounts → Connect Devices → "Outgoing Server".' },
      { name: 'port', label: 'Port', type: 'number', value: s.port || 465, required: true },
      { name: 'security', label: 'Security', type: 'select', value: s.security || 'ssl', options: [['ssl', 'SSL/TLS (port 465 — recommended for cPanel)'], ['starttls', 'STARTTLS (port 587)'], ['none', 'None (not recommended)']] },
      { name: 'username', label: 'Username', value: s.username || '', placeholder: 'support@yourdomain.com', help: 'Usually the full email address.' },
      { name: 'password', label: s.has_password ? 'Password (leave empty to keep the saved one)' : 'Password', type: 'password', value: '' },
      { name: 'from_email', label: 'Send from (email address)', type: 'email', value: s.from_email || '', required: true, placeholder: 'support@yourdomain.com' },
      { name: 'from_name', label: 'Sender name', value: s.from_name || S.org.name, placeholder: 'POSSystem.lk Support' },
      { name: 'reply_to', label: 'Customer replies go to (optional)', type: 'email', value: s.reply_to || '', allowEmpty: true, help: 'Leave empty to receive replies at the "send from" address.' },
      { name: 'email_visitors', label: 'Email our replies to customers who have left the website', type: 'checkbox', value: s.email_visitors !== false },
      { name: 'send_transcripts', label: 'Email the customer a copy of the chat when it is resolved', type: 'checkbox', value: !!s.send_transcripts },
      { name: 'notify_team', label: 'Send team alerts (new offline messages) from this mailbox', type: 'checkbox', value: s.notify_team !== false },
      { name: 'allow_invalid_cert', label: 'Allow server certificates that don\'t match the host name (some shared cPanel servers)', type: 'checkbox', value: !!s.allow_invalid_cert },
    ];
    document.getElementById('em-edit').onclick = () => formModal(s.configured ? 'Email (SMTP) settings' : 'Connect your mailbox', fields, async (b) => {
      if (!b.password) delete b.password;
      if (!b.username) delete b.username;
      await api(O('/email-settings'), { method: 'PUT', body: b });
      toast('✅ Mailbox connected — the login was checked successfully'); views.integrations();
    }, 'Test & save');
    if (!s.configured) return;
    document.getElementById('em-test').onclick = () => formModal('Send a test email', [{ name: 'to', label: 'Send to', type: 'email', required: true, value: S.me.email }],
      (b) => api(O('/email-settings/test'), { method: 'POST', body: b }).then(() => toast(`Test email sent to ${b.to}`)), 'Send');
    document.getElementById('em-pause').onclick = () => api(O('/email-settings'), { method: 'PATCH', body: { is_active: !s.is_active } }).then(() => views.integrations()).catch(fail);
    document.getElementById('em-del').onclick = () => confirm('Remove the mailbox? Emails will no longer be sent from your address.') && api(O('/email-settings'), { method: 'DELETE' }).then(() => views.integrations()).catch(fail);
  }
  /** Amazon SES: email campaigns are delivered through SES (still from the mailbox's address); bounces come back through Amazon SNS. */
  const SES_REGIONS = [['ap-south-1', 'Asia Pacific (Mumbai)'], ['ap-southeast-1', 'Asia Pacific (Singapore)'], ['ap-southeast-2', 'Asia Pacific (Sydney)'], ['ap-northeast-1', 'Asia Pacific (Tokyo)'],
    ['me-central-1', 'Middle East (UAE)'], ['eu-west-1', 'Europe (Ireland)'], ['eu-west-2', 'Europe (London)'], ['eu-central-1', 'Europe (Frankfurt)'], ['us-east-1', 'US East (N. Virginia)'], ['us-east-2', 'US East (Ohio)'], ['us-west-2', 'US West (Oregon)']];
  async function sesCard(content, after) {
    const s = await api(O('/email-ses')).catch(() => null); if (!s) return;
    const card = document.createElement('div'); card.className = 'card';
    const regionName = (r) => (SES_REGIONS.find(([v]) => v === r) || [r, r])[1];
    card.innerHTML = `<div class="row"><h3><span class="hi">${ic('send', 16)}</span>Amazon SES (email campaigns)</h3>${s.configured ? `${s.is_active ? tag('connected', 'ok') : tag('paused')}${s.last_error ? tag('last send failed', 'bad') : ''}` : ''}
<span class="right"></span>${s.configured ? `<button class="btn ghost sm" id="ses-pause">${s.is_active ? 'Pause' : 'Resume'}</button> <button class="btn ghost sm" id="ses-del">Remove</button> ` : ''}<button class="btn sm" id="ses-edit">${s.configured ? 'Edit settings' : 'Connect Amazon SES'}</button></div>
<p class="muted">Send email campaigns through Amazon SES instead of your mailbox's server: thousands an hour, without your hosting blocking your address. Emails still go out from the mailbox you pick, so replies come back to the Inbox.</p>
${s.configured ? `<div class="kv" style="max-width:620px">
<div><span>Region</span><b>${esc(regionName(s.region))} · ${esc(s.host)}:587</b></div>
<div><span>Used for email campaigns</span><b>${s.use_for_campaigns !== false && s.is_active ? '✅' : '— (campaigns use the mailbox servers)'}</b></div>
<div><span>Sender domains (verified in SES)</span><b>${(s.domains || []).length ? esc(s.domains.join(', ')) : '⚠️ none yet: click Edit settings'}</b></div>
${s.config_set ? `<div><span>Configuration set</span><b>${esc(s.config_set)}</b></div>` : ''}
<div><span>Bounces and complaints (SNS)</span><b>${s.topic_arn ? `✅ connected · ${num(s.bounced_count || 0)} bounced, ${num(s.complaint_count || 0)} complaints (never emailed again)` : 'not connected yet (see below)'}</b></div></div>
${s.last_error ? `<p class="small" style="color:var(--bad)">⚠️ ${esc(s.last_error)}</p>` : ''}
<details style="margin-top:10px"${s.topic_arn ? '' : ' open'}><summary class="small"><b>Connect bounces and complaints</b></summary><ol class="small">
<li>In AWS, open <b>Amazon SNS</b> (same region) → <b>Topics</b> → <b>Create topic</b> → <b>Standard</b>, name it e.g. <code>ses-feedback</code>.</li>
<li>Open the topic → <b>Create subscription</b> → protocol <b>HTTPS</b>, endpoint:<br><code style="word-break:break-all">${esc(s.sns_url)}</code> <button class="btn ghost sm" id="ses-copy" type="button">Copy</button><br>We confirm the subscription automatically.</li>
<li>In <b>SES → Identities</b>, open each domain → <b>Notifications</b> → <b>Edit</b> → set <b>Bounce</b> and <b>Complaint</b> feedback to this topic. (Or add the topic as an event destination of your configuration set.)</li></ol></details>`
  : `<ol class="small"><li>In AWS <b>SES → Identities</b>, verify each domain you send from (e.g. possystem.lk), and request <b>production access</b>.</li>
<li>In <b>SES → SMTP settings</b>, click <b>Create SMTP credentials</b> and download them.</li>
<li>Click <b>Connect Amazon SES</b>, choose the same region and enter the SMTP username and password. We check the login before saving.</li></ol>`}`;
    if (!after.isConnected) return;
    content.insertBefore(card, after.nextSibling);
    const fields = [
      { name: 'region', label: 'SES region', type: 'select', value: s.region || 'ap-south-1', options: SES_REGIONS.map(([v, l]) => [v, `${l} · ${v}`]), help: 'The region where your domains are verified (top right of the SES console).' },
      { name: 'username', label: 'SMTP username', value: s.username || '', required: true, placeholder: 'AKIA…', help: 'From SES → SMTP settings → Create SMTP credentials. Not your AWS access key.' },
      { name: 'password', label: s.has_password ? 'SMTP password (leave empty to keep the saved one)' : 'SMTP password', type: 'password', value: '' },
      { name: 'domains', label: 'Sender domains verified in SES', value: (s.domains || []).join(', '), required: true, placeholder: 'possystem.lk, e-sms.lk', help: 'Only mailboxes on these domains send through SES (SES → Identities must show them Verified). Mailboxes on other domains keep sending from their own server.' },
      { name: 'config_set', label: 'Configuration set (optional)', value: s.config_set || '', allowEmpty: true, placeholder: 'campaigns', help: 'For SES event tracking. Leave empty if you have not made one.' },
      { name: 'use_for_campaigns', label: 'Send email campaigns through Amazon SES', type: 'checkbox', value: s.use_for_campaigns !== false },
    ];
    document.getElementById('ses-edit').onclick = () => formModal(s.configured ? 'Amazon SES settings' : 'Connect Amazon SES', fields, async (b) => {
      if (!b.password) delete b.password;
      if (!b.config_set) delete b.config_set;
      await api(O('/email-ses'), { method: 'PUT', body: b });
      toast('✅ Amazon SES connected — the login was checked successfully'); views.integrations();
    }, 'Test & save');
    if (!s.configured) return;
    document.getElementById('ses-copy').onclick = () => navigator.clipboard.writeText(s.sns_url).then(() => toast('Copied'));
    document.getElementById('ses-pause').onclick = () => api(O('/email-ses'), { method: 'PATCH', body: { is_active: !s.is_active } }).then(() => views.integrations()).catch(fail);
    document.getElementById('ses-del').onclick = () => confirm('Remove Amazon SES? Email campaigns will be sent from the mailbox servers again.') && api(O('/email-ses'), { method: 'DELETE' }).then(() => views.integrations()).catch(fail);
  }
  /** Campaign form: say when the chosen mailbox's emails go through Amazon SES (its domain is verified there), and allow a faster pace then. */
  async function sesHint(f) {
    const d = await api(O('/email-sending')).catch(() => null); if (!d?.ses) return;
    const note = document.createElement('span'); note.className = 'muted small'; note.style.fontWeight = '400';
    f.mailbox_id.closest('label').append(note);
    const fast = new Option('1000 per hour (Amazon SES)', '1000');
    const show = () => {
      const o = f.mailbox_id.selectedOptions[0]; const email = ((o?.text || '').match(/<([^>]+)>/)?.[1] || o?.text || '').trim().toLowerCase();
      const dom = email.split('@')[1] || '';
      const on = !!dom && (d.domains || []).some((x) => dom === x || dom.endsWith(`.${x}`));
      note.textContent = on ? `Delivered through Amazon SES (${d.region}); replies still come to this mailbox.` : `Sent from this mailbox's own server (${dom || 'this domain'} is not set up in Amazon SES).`;
      if (on && !fast.parentNode) f.per_hour.add(fast);
      if (!on && fast.parentNode) { if (f.per_hour.value === '1000') f.per_hour.value = '100'; fast.remove(); }
    };
    f.mailbox_id.addEventListener('change', show); show();
  }
  const integrationsList = () => collectionView({
    title: 'Integrations', path: 'integrations', intro: 'Connect WhatsApp, Facebook Messenger and Instagram (Business plan), Shopify/WooCommerce (Professional), Slack and more.', reload: () => views.integrations(),
    columns: [['Type', 'type'], ['Active', (i) => (i.is_active ? tag('active') : tag('paused'))], ['Created', (i) => date(i.created_at)]],
    fields: async (i = {}) => [{ name: 'type', label: 'Integration', type: 'select', value: i.type, options: [['slack', 'Slack'], ['zapier', 'Zapier'], ['shopify', 'Shopify'], ['woocommerce', 'WooCommerce'], ['whatsapp', 'WhatsApp'], ['messenger', 'Messenger'], ['email', 'Email']] }, { name: 'website_id', label: 'Website', type: 'select', value: i.website_id || '', options: await siteOpts(), nullable: true }, { name: 'config', label: 'Configuration (JSON)', type: 'json', value: i.config || {} }, { name: 'is_active', label: 'Active', type: 'checkbox', value: i.is_active ?? true }],
  });

  views.developers = async () => {
    const [keys, hooks] = await Promise.all([api(O('/api-keys')).catch(() => ({ items: [] })), api(O('/webhooks')).catch(() => ({ items: [], events: [] }))]);
    shell(`<h1>API & webhooks</h1><div class="card"><div class="row"><h3>API keys</h3><button class="btn sm right" id="ak">Create key</button></div><p class="muted small">Use with the <a href="/docs/rest-api" target="_blank">REST API</a>. ${S.ent.limits.monthly_api_calls ? `${num(S.ent.limits.monthly_api_calls)} calls/month on your plan.` : ''}</p>
${table([['Name', 'name'], ['Prefix', 'prefix'], ['Last used', (k) => (k.last_used_at ? ago(k.last_used_at) : 'never')], ['', (k) => `<button class="btn ghost sm" data-k="${k.id}">Revoke</button>`]], keys.items, { empty: 'No API keys.' })}</div>
<div class="card"><div class="row"><h3>Webhooks</h3><button class="btn sm right" id="wh">Add endpoint</button></div><p class="muted small">Events: ${esc(hooks.events.join(', '))}. Verify the X-Applantics-Signature header — see <a href="/docs/webhooks" target="_blank">docs</a>.</p>
${table([['URL', 'url'], ['Events', (w) => esc(w.events.join(', ') || 'all')], ['Secret', (w) => `<code>${esc(w.secret.slice(0, 12))}…</code>`], ['Failures', 'failure_count'], ['', (w) => `<button class="btn ghost sm" data-w="${w.id}">Delete</button>`]], hooks.items, { empty: 'No webhooks.' })}</div>`);
    document.getElementById('ak').onclick = () => formModal('Create API key', [{ name: 'name', label: 'Name', required: true }], async (b) => { const r = await api(O('/api-keys'), { method: 'POST', body: b }); modal('Your new API key', `<p>Copy it now — it will not be shown again.</p><pre class="code">${esc(r.key)}</pre>`); views.developers(); });
    document.getElementById('wh').onclick = () => formModal('Add webhook', [{ name: 'url', label: 'Endpoint URL', type: 'url', required: true }, { name: 'events', label: 'Events (comma separated, empty = all)' }], (b) => api(O('/webhooks'), { method: 'POST', body: { url: b.url, events: (b.events || '').split(',').map((s) => s.trim()).filter(Boolean) } }).then(() => views.developers()));
    document.querySelectorAll('[data-k]').forEach((x) => x.onclick = () => api(O(`/api-keys/${x.dataset.k}`), { method: 'DELETE' }).then(() => views.developers()));
    document.querySelectorAll('[data-w]').forEach((x) => x.onclick = () => api(O(`/webhooks/${x.dataset.w}`), { method: 'DELETE' }).then(() => views.developers()));
  };

  views.branding = async () => {
    const b = S.org.branding || {};
    const domains = has('custom_domains') ? (await api(O('/domains'))).items : [];
    shell(`<h1>Branding & white-label</h1><div class="grid g2"><div class="card"><h3>Workspace branding</h3>${has('custom_branding') || has('white_label') ? `<form id="bf">${[{ name: 'brand_name', label: 'Brand name', value: b.brand_name }, { name: 'logo_url', label: 'Logo URL', value: b.logo_url }, { name: 'primary_color', label: 'Primary colour', type: 'color', value: b.primary_color || '#2563eb' },
      ...(has('white_label') ? [{ name: 'dashboard_title', label: 'Dashboard title (white-label)', value: b.dashboard_title }, { name: 'powered_by_text', label: 'Widget footer text (white-label)', value: b.powered_by_text }, { name: 'powered_by_url', label: 'Widget footer link', value: b.powered_by_url }] : [])].map(UI.fieldHtml).join('')}<button class="btn">Save</button></form>` : '<p>Custom branding is available on the Business plan; full white-label on Enterprise.</p><a class="btn" href="#/billing">Upgrade</a>'}
<p class="muted small">Platform branding in the widget: ${has('remove_branding') || has('white_label') ? 'removed ✓' : 'shown (remove on Professional+)'}</p></div>
<div class="card"><h3>Custom domains</h3>${has('custom_domains') ? `${table([['Domain', 'domain'], ['Verified', (d) => (d.verified_at ? tag('verified', 'ok') : `<code>${esc(d.verification_token)}</code> <button class="btn sm" data-v="${d.id}">Verify</button>`)]], domains, { empty: 'No custom domains.' })}<button class="btn ghost" id="ad">Add domain</button>` : '<p class="muted">Available on Enterprise.</p>'}</div></div>`);
    const f = document.getElementById('bf'); if (f) f.onsubmit = async (e) => { e.preventDefault(); const body = Object.fromEntries(new FormData(f)); for (const k in body) if (!body[k]) delete body[k]; await api(O('/branding'), { method: 'PUT', body }).then(async () => { toast('Saved'); await loadOrg(S.org.id); }).catch(fail); };
    const ad = document.getElementById('ad'); if (ad) ad.onclick = () => formModal('Add custom domain', [{ name: 'domain', label: 'Domain', placeholder: 'chat.example.com', required: true }], async (x) => { const r = await api(O('/domains'), { method: 'POST', body: x }); modal('DNS setup', `<p>${esc(r.instructions)}</p>`); views.branding(); });
    document.querySelectorAll('[data-v]').forEach((x) => x.onclick = async () => { const r = await api(O(`/domains/${x.dataset.v}/verify`), { method: 'POST' }); toast(r.verified ? 'Domain verified' : 'TXT record not found yet', !r.verified); views.branding(); });
  };

  // ------------------------------------------------------------------ agency clients
  views.clients = async () => {
    if (!S.org.is_agency) { shell('<h1>Agency clients</h1><div class="card">This workspace is not an agency. <a href="/partners">Apply to the partner programme</a>.</div>'); return; }
    const { clients } = await api(O('/clients'));
    const team = (await api(O('/team'))).members;
    shell(`<div class="row"><h1>Client workspaces</h1><button class="btn right" id="add">New client workspace</button></div><p class="muted">Each client is fully isolated. Agency owners and admins can open any client from the workspace switcher; assign agents to individual clients below.</p>
${table([['Client', 'name'], ['Status', (c) => tag(c.lifecycle_status)], ['Websites', 'websites'], ['Agents', 'agents'], ['Chats (30d)', 'conversations_30d'], ['', (c) => `<button class="btn ghost sm" data-a="${c.id}">Assign agent</button> <button class="btn ghost sm" data-o="${c.id}">Open</button>`]], clients, { empty: 'No clients yet.' })}
<div class="card"><h3>Combined reporting</h3><div class="grid g3">${stat('Clients', clients.length)}${stat('Websites', num(clients.reduce((t, c) => t + c.websites, 0)))}${stat('Conversations (30d)', num(clients.reduce((t, c) => t + c.conversations_30d, 0)))}</div></div>`);
    document.getElementById('add').onclick = () => formModal('New client workspace', [{ name: 'name', label: 'Client name', required: true }, { name: 'max_websites', label: 'Max websites for this client (empty = agency limit)', type: 'number' }, { name: 'max_agents', label: 'Max agents for this client', type: 'number' }],
      async (b) => { const cl = {}; if (b.max_websites !== undefined) cl.max_websites = b.max_websites; if (b.max_agents !== undefined) cl.max_agents = b.max_agents; await api(O('/clients'), { method: 'POST', body: { name: b.name, client_limits: cl } }); S.orgs = (await api('/api/auth/me')).organizations; views.clients(); });
    document.querySelectorAll('[data-a]').forEach((x) => x.onclick = () => formModal('Assign agent to client', [{ name: 'user_id', label: 'Team member', type: 'select', options: team.map((m) => [m.user_id, `${m.name} (${m.email})`]) }, { name: 'role', label: 'Role in client', type: 'select', options: [['agent', 'Agent'], ['manager', 'Manager'], ['admin', 'Admin']] }], (b) => api(O(`/clients/${x.dataset.a}/agents`), { method: 'POST', body: b }).then(() => { toast('Assigned'); views.clients(); })));
    document.querySelectorAll('[data-o]').forEach((x) => x.onclick = async () => { await loadOrg(x.dataset.o); S.orgs = (await api('/api/auth/me')).organizations; location.hash = '#/inbox'; route(); });
  };

  // ------------------------------------------------------------------ billing
  views.billing = async () => {
    const [b, u] = await Promise.all([api(O('/billing')), api(O('/usage'))]);
    const sub = b.entitlements.subscription; const plan = b.entitlements.plan;
    const st = { cur: sub?.currency && sub.currency !== 'USD' ? sub.currency : b.default_currency, int: sub?.interval === 'year' ? 'year' : 'month' };
    const draw = () => {
      document.getElementById('plans').innerHTML = b.plans.map((p) => {
        const pr = p.prices.find((x) => x.currency === st.cur && x.interval === st.int);
        const cur = plan?.code === p.code;
        return `<div class="plan ${cur ? 'cur' : ''}"><b>${esc(p.name)}</b><div class="pr">${p.is_free ? 'Free' : p.contact_sales ? 'Custom' : pr ? money(pr.amount, st.cur) : '—'}${pr && !p.is_free ? `<span class="muted small">/${st.int === 'year' ? 'yr' : 'mo'}</span>` : ''}</div>
<ul class="small">${p.highlights.slice(0, 6).map((h) => `<li>${esc(h)}</li>`).join('')}</ul>${cur ? '<span class="tag ok">Current plan</span>' : p.contact_sales ? '<a class="btn ghost sm" href="/contact" target="_blank">Contact sales</a>' : can('admin') ? `<button class="btn sm" data-p="${p.code}">${p.is_free ? 'Downgrade' : 'Choose'}</button>${!b.trial_used && p.trial_days ? ` <button class="btn ghost sm" data-t="${p.code}">Free trial</button>` : ''}` : ''}</div>`;
      }).join('');
      document.querySelectorAll('[data-p]').forEach((x) => x.onclick = () => choose(x.dataset.p));
      document.querySelectorAll('[data-t]').forEach((x) => x.onclick = () => api(O('/billing/trial'), { method: 'POST', body: { plan_code: x.dataset.t } }).then(async () => { toast('Trial started'); await loadOrg(S.org.id); views.billing(); }).catch(fail));
    };
    const choose = async (code) => {
      const body = { plan_code: code, interval: st.int, currency: st.cur };
      let q; try { q = await api(O('/billing/quote'), { method: 'POST', body }); } catch (x) { return fail(x); }
      const providers = b.providers.filter((p) => p.currencies.includes(st.cur));
      modal(q.kind === 'downgrade' ? 'Confirm downgrade' : 'Confirm your plan', `${q.kind === 'downgrade' ? `<p>Your plan will change to <b>${esc(code)}</b>${q.effective_at ? ` on ${date(q.effective_at)}` : ' now'}. Your existing data is kept; you will not be able to add resources beyond the new limits.</p>` :
        `<table class="t">${q.lines.map((l) => `<tr><td>${esc(l.description)}</td><td style="text-align:right">${money(l.amount, q.currency)}</td></tr>`).join('')}<tr><th>Total due now</th><th style="text-align:right">${money(q.total, q.currency)}</th></tr></table>
<label>Coupon code<input id="cpn" placeholder="Optional"></label><label>Pay with<select id="prov">${providers.map((p) => `<option value="${p.code}">${esc(p.label)}</option>`).join('') || '<option value="">No provider available</option>'}</select></label>`}
<button class="btn" id="go">${q.kind === 'downgrade' ? 'Confirm downgrade' : 'Continue to payment'}</button>`, (m, close) => {
        m.querySelector('#go').onclick = async () => {
          try {
            const r = await api(O('/billing/checkout'), { method: 'POST', body: { ...body, coupon_code: m.querySelector('#cpn')?.value || undefined, provider: m.querySelector('#prov')?.value || undefined } });
            if (r.applied) { close(); toast('Plan updated'); await loadOrg(S.org.id); return views.billing(); }
            payRedirect(r.checkout);
          } catch (x) { fail(x); }
        };
      });
    };
    const openInv = b.invoices.filter((i) => i.status === 'open');
    shell(`<h1>Billing & plan</h1>
<div class="grid g3">${stat('Current plan', esc(plan?.name || 'Free'), sub ? `${tag(sub.status)} ${sub.current_period_end ? `· ${sub.cancel_at_period_end ? 'ends' : 'renews'} ${date(sub.current_period_end)}` : ''}` : '')}${stat('Billing', sub && sub.interval ? `${esc(sub.currency)} · ${sub.interval === 'year' ? 'annual' : 'monthly'}` : '—', b.scheduled_plan ? `Changing to ${esc(b.scheduled_plan.name)} at renewal` : '')}${stat('Open invoices', openInv.length, openInv.length ? money(openInv.reduce((t, i) => t + i.total, 0), openInv[0].currency) : '')}</div>
${openInv.map((i) => `<div class="banner warn" style="border-radius:10px;margin:10px 0">Invoice ${esc(i.number)} — ${money(i.total, i.currency)} is due. <button class="btn sm" data-pay="${i.id}">Pay now</button></div>`).join('')}
<div class="card"><div class="row"><h3>Plans</h3><div class="right row"><select id="bcur" style="width:auto">${['USD', 'LKR'].map((c) => `<option ${c === st.cur ? 'selected' : ''}>${c}</option>`).join('')}</select><select id="bint" style="width:auto"><option value="month">Monthly</option><option value="year" ${st.int === 'year' ? 'selected' : ''}>Annual (2 months free)</option></select></div></div><div class="plans" id="plans"></div>
${sub && !plan?.is_internal && sub.status !== 'trialing' && plan?.code !== 'free' && can('owner') ? `<p>${sub.cancel_at_period_end ? '<button class="btn ghost sm" id="resume">Resume subscription</button>' : '<button class="btn ghost sm" id="cancel">Cancel subscription</button>'}</p>` : ''}
${sub?.status === 'trialing' && can('owner') ? '<p><button class="btn ghost sm" id="cancel">End trial now</button></p>' : ''}</div>
<div class="card"><h3>Usage</h3><div class="grid g3">${u.usage.filter((x) => x.limit !== 0).map((x) => `<div><b class="small">${esc(x.label)}</b>${meter(x.used, x.limit)}</div>`).join('')}</div></div>
<div class="card"><h3>Add-ons</h3><div class="row">${b.addons.map((a) => `<button class="btn ghost" data-ad="${a.code}">${esc(a.name)} — ${a.prices[sub?.currency || 'USD'] ? money(a.prices[sub?.currency || 'USD'], sub?.currency || 'USD') : '—'}${a.kind === 'recurring' ? '/mo' : ''}</button>`).join('')}</div></div>
<div class="grid g2"><div class="card"><h3>Invoices</h3>${table([['Number', 'number'], ['Date', (i) => date(i.created_at)], ['Total', (i) => money(i.total, i.currency)], ['Status', (i) => tag(i.status)], ['', (i) => `<button class="btn ghost sm" data-iv="${i.id}">View</button>`]], b.invoices, { empty: 'No invoices yet.' })}</div>
<div class="card"><h3>Payments</h3>${table([['Date', (p) => date(p.created_at)], ['Amount', (p) => money(p.amount, p.currency)], ['Method', 'provider'], ['Status', (p) => tag(p.status)]], b.payments, { empty: 'No payments yet.' })}</div></div>
<div class="card"><h3>Billing details</h3><form id="bd">${['company', 'email', 'address', 'city', 'country', 'phone', 'tax_id'].map((k) => UI.fieldHtml({ name: k, label: k.replace('_', ' ').replace(/^\w/, (c) => c.toUpperCase()), value: b.billing_details[k] })).join('')}<button class="btn">Save</button></form></div>`);
    draw();
    document.getElementById('bcur').onchange = (e) => { st.cur = e.target.value; draw(); };
    document.getElementById('bint').onchange = (e) => { st.int = e.target.value; draw(); };
    document.querySelectorAll('[data-pay]').forEach((x) => x.onclick = async () => { try { payRedirect((await api(O(`/billing/invoices/${x.dataset.pay}/pay`), { method: 'POST', body: {} })).checkout); } catch (e) { fail(e); } });
    document.querySelectorAll('[data-ad]').forEach((x) => x.onclick = () => formModal('Buy add-on', [{ name: 'quantity', label: 'Quantity', type: 'number', value: 1, min: 1 }], async (f) => { const r = await api(O('/billing/addons'), { method: 'POST', body: { code: x.dataset.ad, quantity: f.quantity } }); if (r.applied) { toast('Add-on active'); views.billing(); } else payRedirect(r.checkout); }, 'Continue'));
    document.querySelectorAll('[data-iv]').forEach((x) => x.onclick = async () => { const { invoice: i, organization: o } = await api(O(`/billing/invoices/${x.dataset.iv}`)); modal(`Invoice ${i.number}`, `<p><b>${esc(o.billing_details.company || o.name)}</b><br>${esc(o.billing_details.address || '')}</p><p>Date: ${date(i.created_at)} · Status: ${tag(i.status)}</p><table class="t">${i.lines.map((l) => `<tr><td>${esc(l.description)}</td><td style="text-align:right">${money(l.amount, i.currency)}</td></tr>`).join('')}<tr><th>Total</th><th style="text-align:right">${money(i.total, i.currency)}</th></tr></table><p><button class="btn ghost sm" id="print-inv">Print</button></p>`); document.getElementById('print-inv').onclick = () => window.print(); });
    const cn = document.getElementById('cancel'); if (cn) cn.onclick = () => confirm('Cancel your subscription? You keep access until the end of the paid period.') && api(O('/billing/cancel'), { method: 'POST', body: {} }).then(async () => { await loadOrg(S.org.id); views.billing(); }).catch(fail);
    const rs = document.getElementById('resume'); if (rs) rs.onclick = () => api(O('/billing/resume'), { method: 'POST' }).then(() => views.billing()).catch(fail);
    document.getElementById('bd').onsubmit = async (e) => { e.preventDefault(); const d = Object.fromEntries(new FormData(e.target)); await api(O(), { method: 'PATCH', body: { billing_details: d } }).then(() => toast('Saved')).catch(fail); };
    if (location.hash.includes('paid=1')) { toast('Payment received — thank you!'); await loadOrg(S.org.id); history.replaceState(null, '', '#/billing'); }
  };
  function payRedirect(co) {
    if (!co) return;
    if (co.type === 'redirect') { location.href = co.url; return; }
    const f = document.createElement('form'); f.method = 'POST'; f.action = co.action;
    for (const [k, v] of Object.entries(co.fields)) { const i = document.createElement('input'); i.type = 'hidden'; i.name = k; i.value = v; f.appendChild(i); }
    document.body.appendChild(f); f.submit();
  }

  // ------------------------------------------------------------------ support centre
  views.support = async (id) => {
    if (id) {
      const { ticket: t } = await api(O(`/support/tickets/${id}`));
      shell(`<a href="#/support">← Tickets</a><h1>${esc(t.subject)} <span class="muted small">${esc(t.number)}</span></h1><p>${tag(t.status)} ${tag(t.priority)} ${tag(t.category)}</p>
${t.messages.map((m) => `<div class="card" style="${m.is_staff ? 'border-left:3px solid var(--brand)' : ''}"><b>${esc(m.is_staff ? `${m.author_name} (Support)` : m.author_name)}</b> <span class="muted small">${dt(m.created_at)}</span><p style="white-space:pre-wrap">${esc(m.body)}</p></div>`).join('')}
${t.status !== 'closed' ? '<div class="card"><textarea id="rb" rows="4" placeholder="Write a reply…"></textarea><p><button class="btn" id="rp">Reply</button></p></div>' : ''}`);
      const rp = document.getElementById('rp'); if (rp) rp.onclick = () => api(O(`/support/tickets/${id}/replies`), { method: 'POST', body: { body: document.getElementById('rb').value } }).then(() => views.support(id)).catch(fail);
      return;
    }
    const { tickets } = await api(O('/support/tickets'));
    shell(`<div class="row"><h1>Help & support</h1><button class="btn right" id="nt">New ticket</button></div><p class="muted">Questions about your account, billing or the product? Our team is here. Browse the <a href="/help" target="_blank">knowledge base</a>, <a href="/docs" target="_blank">documentation</a> or <a href="/status" target="_blank">service status</a>.</p>
${table([['Ticket', 'number'], ['Subject', 'subject'], ['Category', (t) => tag(t.category)], ['Priority', (t) => tag(t.priority)], ['Status', (t) => tag(t.status)], ['Created', (t) => date(t.created_at)]], tickets, { onClick: (t) => location.hash = `#/support/${t.id}`, empty: 'No tickets.' })}`);
    document.getElementById('nt').onclick = () => formModal('New support ticket', [{ name: 'category', label: 'Category', type: 'select', options: [['technical', 'Technical issue'], ['billing', 'Billing'], ['account', 'Account'], ['feature_request', 'Feature request'], ['bug_report', 'Bug report'], ['other', 'Other']] }, { name: 'priority', label: 'Priority', type: 'select', value: 'normal', options: [['low', 'Low'], ['normal', 'Normal'], ['high', 'High'], ['urgent', has('priority_support') ? 'Urgent' : 'Urgent (Enterprise)']] }, { name: 'subject', label: 'Subject', required: true }, { name: 'body', label: 'Description', type: 'textarea', rows: 6, required: true }],
      (b) => api(O('/support/tickets'), { method: 'POST', body: b }).then((r) => { location.hash = `#/support/${r.ticket.id}`; }), 'Submit');
  };

  // ------------------------------------------------------------------ affiliate
  views.affiliate = async () => {
    const { dashboard: d } = await api('/api/affiliate');
    if (!d) {
      shell('<h1>Affiliate programme</h1><div class="card"><p>Refer customers and earn recurring commission. <a href="/affiliates" target="_blank">Programme details</a></p><form id="af"><label>Your website or channel<input name="website"></label><label>Who is your audience?<textarea name="audience"></textarea></label><label>Payout details (bank / PayPal)<input name="payout"></label><button class="btn">Apply</button></form></div>');
      document.getElementById('af').onsubmit = async (e) => { e.preventDefault(); const f = Object.fromEntries(new FormData(e.target)); await api('/api/affiliate/apply', { method: 'POST', body: { website: f.website, application: { audience: f.audience }, payout_details: { details: f.payout } } }).then(() => views.affiliate()).catch(fail); };
      return;
    }
    const link = `${location.origin}${d.referral_link}`;
    shell(`<h1>Affiliate dashboard</h1><p>Status: ${tag(d.affiliate.status)}</p>${d.affiliate.status === 'approved' ? `<div class="card"><h3>Your referral link</h3><pre class="code">${esc(link)}</pre></div>` : '<div class="card">Your application is under review.</div>'}
<div class="grid g4">${stat('Referrals', num(d.referrals))}${stat('Paying customers', num(d.paying_referrals))}${stat('Pending', money(d.pending_usd))}${stat('Available', money(d.available_usd))}</div>
<p><button class="btn" id="po" ${d.available_usd < d.min_payout_usd ? 'disabled' : ''}>Request payout</button> <span class="muted small">Minimum ${money(d.min_payout_usd)}</span></p>
<div class="grid g2"><div class="card"><h3>Commissions</h3>${table([['Date', (c) => date(c.created_at)], ['Amount', (c) => money(c.amount_usd)], ['Status', (c) => tag(c.status)]], d.commissions)}</div><div class="card"><h3>Payouts</h3>${table([['Date', (p) => date(p.created_at)], ['Amount', (p) => money(p.amount_usd)], ['Status', (p) => tag(p.status)]], d.payouts)}</div></div>`);
    document.getElementById('po').onclick = () => api('/api/affiliate/payouts', { method: 'POST' }).then(() => { toast('Payout requested'); views.affiliate(); }).catch(fail);
  };

  // ------------------------------------------------------------------ settings
  views.settings = async () => {
    const logs = can('admin') ? (await api(O('/audit-logs'))).logs : [];
    const push = await api(O('/push/config')).catch(() => ({ enabled: false, publicKey: null }));
    const pushPrefs = await api(O('/push/preferences')).catch(() => ({ preferences: { web_push: true, new_messages: true } }));
    const pushDevices = await api(O('/push/devices')).catch(() => ({ devices: [] }));
    const pushLog = can('admin') ? await api(O('/push/delivery-log')).catch(() => ({ log: [] })) : { log: [] };
    shell(`<h1>Settings</h1><div class="grid g2"><div class="card"><h3>Organisation</h3><form id="of">${[{ name: 'name', label: 'Name', value: S.org.name }, { name: 'country', label: 'Country', value: S.org.country }, { name: 'industry', label: 'Industry', value: S.org.industry }, { name: 'timezone', label: 'Time zone', value: S.org.timezone },
      { name: 'language', label: 'Language', value: S.org.language }, { name: 'default_currency', label: 'Billing currency', type: 'select', value: S.org.default_currency, options: [['USD', 'USD'], ['LKR', 'LKR']] }].map(UI.fieldHtml).join('')}<p class="muted small">Workspace ID: ${esc(S.org.id)} · slug: ${esc(S.org.slug)}</p>${can('admin') ? '<button class="btn">Save</button>' : ''}</form></div>
<div class="card"><h3>Your profile</h3><form id="pf"><label>Name<input name="name" value="${esc(S.me.name)}"></label><label>Current password<input name="current_password" type="password"></label><label>New password<input name="password" type="password" minlength="8"></label><button class="btn">Update</button></form></div></div>
<div class="card notif-card" id="notif"><h3>${ic('bell', 18)}Desktop notifications</h3>
<p class="muted small">${push.enabled ? 'Get a Windows notification for new chats, follow-ups and problems, even when the dashboard tab is closed.' : 'Desktop notifications are not set up on this server.'}</p>
<div class="notif-status" id="nStatus">Checking this device…</div>
<div class="row" style="margin:10px 0 4px"><button class="btn" id="enablePush" ${push.enabled ? '' : 'disabled'}>${ic('bell', 16)}Turn on for this device</button><button class="btn ghost" id="testPush" ${push.enabled ? '' : 'disabled'}>Send a test</button><button class="btn ghost" id="disablePush">Turn off for this device</button></div>
<h4>Notify me about</h4><div class="notif-prefs">
<label class="inline"><input type="checkbox" data-pref="web_push"> <b>All desktop notifications</b> <span class="muted small">(main switch)</span></label>
<label class="inline"><input type="checkbox" data-pref="new_messages"> New customer messages</label>
<label class="inline"><input type="checkbox" data-pref="chat_assigned"> Chats assigned to me</label>
<label class="inline"><input type="checkbox" data-pref="task_due"> Follow-up reminders and sales leads</label>
${can('admin') ? `<label class="inline"><input type="checkbox" data-pref="connection_problem"> WhatsApp / email / Facebook disconnected</label>
<label class="inline"><input type="checkbox" data-pref="account"> Account and billing</label>` : ''}</div>
<h4>My devices</h4><div id="nDevices"></div>
<details class="notif-help"><summary>Not seeing notifications on Windows?</summary><ol class="small">
<li>Windows <b>Settings → System → Notifications</b>: turn notifications on, and turn on <b>Google Chrome</b> (or Microsoft Edge). Turn off <b>Do not disturb</b>.</li>
<li>Chrome <b>Settings → System</b>: turn on <b>"Continue running background apps when Google Chrome is closed"</b>. Then notifications arrive even with all Chrome windows closed.</li>
<li>If this page says <b>Blocked</b>: click the icon left of the address bar → <b>Notifications → Allow</b>, then reload.</li>
<li>Notifications cannot arrive while the PC is shut down or offline. Ones from the last few hours are shown when it comes back online.</li></ol></details></div>
${can('admin') ? `<div class="card"><h3>Browser notification delivery log</h3>${pushLog.log.length ? table([['When', (l) => dt(l.created_at)], ['Agent', (l) => esc(l.agent_name || 'Agent')], ['Conversation', (l) => esc(l.conversation_subject || l.conversation_id || 'Test')], ['Status', (l) => tag(l.status, l.status === 'sent' ? 'ok' : 'bad')], ['HTTP', (l) => esc(l.status_code || '-')]], pushLog.log) : '<p class="muted">No push delivery attempts yet.</p>'}</div>` : ''}
${can('owner') ? `<div class="card"><h3>Your data</h3><p>Export everything in this workspace (businesses, websites, contacts, conversations, messages, invoices) as JSON.</p><a class="btn ghost" href="${O('/export')}">Download export</a>
<h3 style="margin-top:20px;color:var(--bad)">Delete workspace</h3>${S.org.scheduled_deletion_at ? `<p>Scheduled for deletion on <b>${date(S.org.scheduled_deletion_at)}</b>.</p><button class="btn" id="undel">Cancel deletion</button>` : '<p>Your workspace will be scheduled for permanent deletion after the retention period. You can export your data until then.</p><button class="btn danger" id="del">Delete workspace</button>'}</div>` : ''}
${logs.length ? `<div class="card"><h3>Audit log</h3>${table([['When', (l) => dt(l.created_at)], ['Who', (l) => esc(l.actor_name || l.actor_type)], ['Action', 'action']], logs.slice(0, 50))}</div>` : ''}`);
    document.getElementById('of').onsubmit = async (e) => { e.preventDefault(); const b = Object.fromEntries(new FormData(e.target)); for (const k in b) if (!b[k]) delete b[k]; await api(O(), { method: 'PATCH', body: b }).then(async () => { toast('Saved'); await loadOrg(S.org.id); }).catch(fail); };
    document.getElementById('pf').onsubmit = async (e) => { e.preventDefault(); const b = Object.fromEntries(new FormData(e.target)); for (const k in b) if (!b[k]) delete b[k]; await api('/api/auth/me', { method: 'PATCH', body: b }).then(() => toast('Profile updated')).catch(fail); };
    // Desktop notifications: status of this device, per-type settings, device list.
    const prefs = pushPrefs.preferences || {};
    document.querySelectorAll('#notif [data-pref]').forEach((c) => {
      c.checked = prefs[c.dataset.pref] !== false;
      c.onchange = () => api(O('/push/preferences'), { method: 'PATCH', body: { [c.dataset.pref]: c.checked } }).then(() => { prefs[c.dataset.pref] = c.checked; syncPrefs(); toast('Saved'); }).catch(fail);
    });
    const syncPrefs = () => document.querySelectorAll('#notif [data-pref]:not([data-pref="web_push"])').forEach((c) => { c.disabled = prefs.web_push === false; });
    syncPrefs();
    let devices = pushDevices.devices || []; let myTail = null;
    const swReg = async () => ('serviceWorker' in navigator ? navigator.serviceWorker.getRegistration('/push-sw.js') : null);
    const drawStatus = async () => {
      const el = document.getElementById('nStatus'); if (!el) return;
      const sub = await swReg().then((r) => r?.pushManager.getSubscription()).catch(() => null);
      myTail = sub ? sub.endpoint.slice(-24) : null;
      const perm = 'Notification' in window ? Notification.permission : 'unsupported';
      const on = myTail && devices.some((d) => d.endpoint_tail === myTail);
      el.className = `notif-status ${perm === 'denied' ? 'bad' : on ? 'ok' : 'off'}`;
      el.innerHTML = perm === 'unsupported' ? `${ic('alert', 15)}This browser cannot show notifications. Use Chrome or Edge.`
        : perm === 'denied' ? `${ic('alert', 15)}<span><b>Blocked in this browser.</b> Click the icon left of the address bar → Notifications → Allow, then reload this page.</span>`
        : on ? `${ic('check', 15)}<span><b>On for this device.</b> ${prefs.web_push === false ? 'But the main switch below is off.' : 'You will get notifications even with this tab closed.'}</span>`
        : `${ic('bell', 15)}<span><b>Off for this device.</b> Click "Turn on for this device".</span>`;
      document.getElementById('enablePush').style.display = on ? 'none' : '';
      document.getElementById('disablePush').style.display = on ? '' : 'none';
      drawDevices();
    };
    const drawDevices = () => {
      const box = document.getElementById('nDevices'); if (!box) return;
      box.innerHTML = devices.length ? `<div class="notif-devices">${devices.map((d) => `<div class="nd">${ic(/Android|iPhone/.test(d.name) ? 'phone' : 'monitor', 16)}<div class="grow"><b>${esc(d.name)}</b>${d.endpoint_tail === myTail ? ' <span class="tag ok">This device</span>' : ''}<div class="muted small">Added ${esc(date(d.created_at))}${d.last_used_at ? ` · last notification ${esc(ago(d.last_used_at))}` : ''}</div></div><button class="btn ghost sm" data-rmdev="${esc(d.id)}">Remove</button></div>`).join('')}</div>`
        : '<p class="muted small">No devices yet. Turn notifications on for each PC or phone you use.</p>';
      box.querySelectorAll('[data-rmdev]').forEach((b) => b.onclick = async () => {
        try {
          await api(O(`/push/devices/${b.dataset.rmdev}`), { method: 'DELETE' });
          const d = devices.find((x) => x.id === b.dataset.rmdev);
          if (d && d.endpoint_tail === myTail) await swReg().then((r) => r?.pushManager.getSubscription()).then((s2) => s2?.unsubscribe()).catch(() => {});
          devices = devices.filter((x) => x.id !== b.dataset.rmdev); toast('Device removed'); drawStatus(); drawPushButton(true);
        } catch (e) { fail(e); }
      });
    };
    const reloadDevices = async () => { devices = (await api(O('/push/devices')).catch(() => ({ devices: [] }))).devices; await drawStatus(); drawPushButton(true); };
    drawStatus();
    const enablePush = document.getElementById('enablePush');
    if (enablePush) enablePush.onclick = async () => {
      try {
        await turnOnPush();
        if (prefs.web_push === false) { await api(O('/push/preferences'), { method: 'PATCH', body: { web_push: true } }); prefs.web_push = true; document.querySelector('#notif [data-pref="web_push"]').checked = true; syncPrefs(); }
        await reloadDevices();
        toast('Desktop notifications are on for this device');
      } catch (e) { fail(e); drawStatus(); }
    };
    const testPush = document.getElementById('testPush');
    if (testPush) testPush.onclick = () => api(O('/push/test'), { method: 'POST' }).then((r) => toast(r.sent ? `Test sent to ${r.sent} device${r.sent === 1 ? '' : 's'}. It should pop up in a few seconds.` : 'No devices: turn notifications on first')).then(reloadDevices).catch(fail);
    const disablePush = document.getElementById('disablePush');
    disablePush.onclick = async () => {
      try {
        const subscription = await swReg().then((r) => r?.pushManager.getSubscription());
        if (subscription) {
          await api(O('/push/subscriptions'), { method: 'DELETE', body: { endpoint: subscription.endpoint } });
          await subscription.unsubscribe();
        }
        await reloadDevices();
        toast('Notifications turned off for this device');
      } catch (e) { fail(e); }
    };
    const del = document.getElementById('del'); if (del) del.onclick = () => formModal('Delete workspace', [{ name: 'confirm', label: `Type "${S.org.slug}" to confirm`, required: true }], (b) => api(O('/delete'), { method: 'POST', body: b }).then(async () => { await loadOrg(S.org.id); views.settings(); }), 'Schedule deletion');
    const ud = document.getElementById('undel'); if (ud) ud.onclick = () => api(O('/delete/cancel'), { method: 'POST' }).then(async () => { await loadOrg(S.org.id); views.settings(); });
  };

  boot();
})();
