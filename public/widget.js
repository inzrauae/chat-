/*! Applantics LiveChat widget — embeddable, dependency-free loader.
 *  <script async src="https://YOUR-DOMAIN/widget.js" data-key="wk_..."></script>
 *  JS API: window.ApplanticsChat.open() | close() | toggle() | identify({name,email,...}) | send(text) | on(event, fn)
 */
(function () {
  if (window.ApplanticsChat && window.ApplanticsChat._loaded) return;
  var script = document.currentScript || document.querySelector('script[data-key][src*="widget.js"]');
  if (!script) return;
  var KEY = script.getAttribute('data-key');
  var BASE = new URL(script.src).origin;
  var API = BASE + '/widget/v1/' + encodeURIComponent(KEY);
  var STORE = 'al_vt_' + KEY;
  var queue = (window.ApplanticsChat && window.ApplanticsChat.q) || [];
  var listeners = {};
  var state = { open: false, cfg: null, token: null, conv: null, messages: [], unread: 0, socket: null, agentsOnline: false, typing: false, emailKnown: false, shownCampaigns: {}, started: Date.now() };

  function emit(ev, data) { (listeners[ev] || []).forEach(function (f) { try { f(data); } catch (e) {} }); }
  /* Ad tracking: tells the website's own Meta Pixel and Google tag (if the site has them) that the visitor chatted, so ads can retarget the visitors
   * who did not. chat_started → Meta "Contact"; lead (shared phone or email) → Meta "Lead" + Google "generate_lead"; whatsapp → Meta "Contact".
   * Each fires once (per chat / per visitor). Also pushed to the Google Tag Manager dataLayer as applantics_chat_started / applantics_lead / applantics_whatsapp_click. */
  function adEvent(kind, once) {
    if (once) { if (get(STORE + '_ev_' + once)) return; set(STORE + '_ev_' + once, '1'); }
    var meta = { chat_started: ['Contact', { content_name: 'Live chat' }], lead: ['Lead', { content_name: 'Live chat' }], whatsapp: ['Contact', { content_name: 'WhatsApp' }] }[kind];
    var google = { chat_started: 'chat_started', lead: 'generate_lead', whatsapp: 'whatsapp_click' }[kind];
    var site = String(location.hostname || '').replace(/^www\./, ''); // lets one Pixel / Google tag tell the websites apart
    if (meta) meta[1].website = site;
    var vid = state.visitor && state.visitor.id; // the same event id is sent by the server (Conversions API), so Meta counts the lead once
    try { if (typeof window.fbq === 'function' && meta) window.fbq('track', meta[0], meta[1], kind === 'lead' && vid ? { eventID: 'lead_' + vid } : undefined); } catch (e) {}
    try { if (typeof window.gtag === 'function') window.gtag('event', google, { method: kind === 'whatsapp' ? 'WhatsApp' : 'Live chat', website: site }); } catch (e) {}
    try { if (window.dataLayer && window.dataLayer.push) window.dataLayer.push({ event: 'applantics_' + (kind === 'whatsapp' ? 'whatsapp_click' : kind), website: site }); } catch (e) {}
  }
  function cookie(n) { try { var m = document.cookie.match(new RegExp('(?:^|; )' + n + '=([^;]*)')); return m ? decodeURIComponent(m[1]) : null; } catch (e) { return null; } }
  function get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  function api(path, method, body) {
    var h = { 'content-type': 'application/json' };
    if (state.token) h['x-visitor-token'] = state.token;
    return fetch(API + path, { method: method || 'GET', headers: h, body: body ? JSON.stringify(body) : undefined }).then(function (r) {
      return r.json().then(function (j) { if (!r.ok) throw new Error((j.error && j.error.message) || 'Request failed'); return j; });
    });
  }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  var WA_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2zm0 18.2c-1.5 0-3-.4-4.3-1.2l-.3-.2-3 .8.8-2.9-.2-.3A8.2 8.2 0 1 1 12 20.2zm4.5-6.1c-.2-.1-1.5-.7-1.7-.8-.2-.1-.4-.1-.6.1l-.8 1c-.1.2-.3.2-.5.1a6.7 6.7 0 0 1-3.3-2.9c-.2-.4.2-.4.7-1.3.1-.2 0-.3 0-.5l-.8-1.8c-.2-.5-.4-.4-.6-.4h-.5c-.2 0-.5.1-.7.3-.2.3-.9.9-.9 2.2s.9 2.5 1 2.7c.1.2 1.8 2.8 4.4 3.9 1.6.7 2.3.8 3.1.6.5-.1 1.5-.6 1.7-1.2.2-.6.2-1.1.1-1.2l-.6-.3z"/></svg>';
  function linkify(s) {
    var wa = [];
    s = String(s == null ? '' : s).replace(/https:\/\/wa\.me\/[^\s<]+/g, function (u) { wa.push(u); return ''; }); // WhatsApp links become a button
    var html = esc(s.replace(/\s+$/, '')).replace(/(^|[\s(])\*(\S(?:[^*\n]*?\S)?)\*(?=$|[\s.,!?:;)])/gm, '$1<b>$2</b>') // *bold* as in WhatsApp
      .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>').replace(/\n/g, '<br>');
    wa.forEach(function (u) { html += '<a class="wa-btn" href="' + esc(u) + '" target="_blank" rel="noopener noreferrer">' + WA_ICON + '<span>Chat on WhatsApp</span></a>'; });
    return html;
  }

  // ------------------------------------------------------------------ UI (Shadow DOM isolates styles from the host page)
  var host = document.createElement('div'); host.id = 'applantics-chat';
  var root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
  var els = {};
  var ICON = {
    chat: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 3C6.5 3 2 6.6 2 11c0 2.4 1.3 4.6 3.4 6.1L4.5 21l4.2-2.2c1 .3 2.1.4 3.3.4 5.5 0 10-3.6 10-8S17.5 3 12 3z"/></svg>',
    chatDots: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2.5C6.2 2.5 1.5 6.4 1.5 11.2c0 2.6 1.4 5 3.6 6.6l-.9 3.6c-.1.5.4.9.9.7l4.3-2.2c1 .3 2.2.4 3.4.4 5.8 0 10.5-3.9 10.5-8.7S17.8 2.5 12 2.5z"/><g class="cd"><circle cx="7.6" cy="11.3" r="1.55"/><circle cx="12" cy="11.3" r="1.55"/><circle cx="16.4" cy="11.3" r="1.55"/></g></svg>',
    down: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>',
    send: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M3.4 20.4l17.45-7.48a1 1 0 000-1.84L3.4 3.6a.99.99 0 00-1.39.91L2 9.12c0 .5.37.93.87.99L17 12 2.87 13.88c-.5.07-.87.5-.87 1l.01 4.61c0 .71.73 1.2 1.39.91z"/></svg>',
    wa: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M17.5 14.4c-.3-.1-1.8-.9-2-1-.3-.1-.5-.1-.7.1-.2.3-.8 1-.9 1.2-.2.2-.3.2-.6.1-.3-.1-1.3-.5-2.4-1.5-.9-.8-1.5-1.8-1.7-2.1-.2-.3 0-.5.1-.6l.4-.5c.2-.2.2-.3.3-.5.1-.2 0-.4 0-.5l-.9-2.2c-.2-.6-.5-.5-.7-.5h-.6c-.2 0-.5.1-.8.4-.3.3-1 1-1 2.5s1.1 2.9 1.2 3.1c.1.2 2.1 3.2 5.1 4.5.7.3 1.3.5 1.7.6.7.2 1.4.2 1.9.1.6-.1 1.8-.7 2-1.4.2-.7.2-1.3.2-1.4-.1-.1-.3-.2-.6-.3zM12 2a10 10 0 00-8.6 15.1L2 22l5-1.3A10 10 0 1012 2zm0 18.2c-1.5 0-3-.4-4.2-1.2l-.3-.2-3 .8.8-2.9-.2-.3A8.2 8.2 0 1112 20.2z"/></svg>',
    smile: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8.5 14.5s1.3 1.8 3.5 1.8 3.5-1.8 3.5-1.8"/><path d="M9 9.5h.01M15 9.5h.01" stroke-width="3"/></svg>',
  };
  ICON.clip = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21.4 11.1l-8.5 8.5a5.5 5.5 0 01-7.8-7.8l8.5-8.5a3.7 3.7 0 015.2 5.2l-8.5 8.5a1.8 1.8 0 01-2.6-2.6l7.8-7.8"/></svg>';
  var FILE_ACCEPT = 'image/*,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.zip,.mp3,.m4a,.ogg,.wav,.mp4,.mov';
  var EMOJI = ['👍', '🙏', '😊', '😂', '❤️', '👋', '🎉', '🤔', '😢', '👌', '🔥', '✅'];

  /** Darker shade of the brand colour for the header gradient (hex like #2563eb). */
  function shade(hex, pct) {
    var m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '')); if (!m) return hex;
    var n = parseInt(m[1], 16); var f = 1 - pct;
    var r = Math.round((n >> 16) * f), g = Math.round(((n >> 8) & 255) * f), b = Math.round((n & 255) * f);
    return '#' + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1);
  }
  function initials(name) { return String(name || '?').trim().split(/\s+/).slice(0, 2).map(function (w) { return w.charAt(0); }).join('').toUpperCase() || '?'; }
  function time(iso) { var d = iso ? new Date(iso) : null; return d && !isNaN(d) ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : ''; }

  function css(c) {
    var side = c.position === 'left' ? 'left' : 'right';
    var B = c.brand_color || '#2563eb';
    // Text on the brand colour: white when readable, otherwise dark (keeps light brand colours like orange or yellow true to the website).
    var rgb = rgbOf(B) || [37, 99, 235]; var INK = 1.05 / (lum(rgb) + 0.05) >= 3 ? '#fff' : '#111827';
    var B2 = shade(B, INK === '#fff' ? 0.28 : 0.1);
    return ':host{all:initial}*{box-sizing:border-box;margin:0;font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Noto Sans Sinhala","Noto Sans Tamil",sans-serif;-webkit-font-smoothing:antialiased}' +
      // launcher: round button with live chat dots, a "24/7" chip, a breathing ring, and a teaser card beside it
      '.launch{position:fixed;bottom:22px;' + side + ':22px;z-index:2147483000;width:64px;height:64px;border-radius:50%;border:0;padding:0;background:radial-gradient(circle at 30% 25%,' + B + ' 0%,' + B2 + ' 100%);color:' + INK + ';box-shadow:0 12px 32px -6px ' + B + 'a6,0 4px 12px rgba(0,0,0,.14),inset 0 1px 0 rgba(255,255,255,.25);cursor:pointer;display:flex;align-items:center;justify-content:center;transition:transform .25s cubic-bezier(.34,1.56,.64,1),box-shadow .2s ease;animation:pop .6s cubic-bezier(.34,1.56,.64,1) both .3s}' +
      '@keyframes pop{from{transform:scale(0) rotate(-30deg);opacity:0}to{transform:none;opacity:1}}' +
      '.launch:hover{transform:translateY(-3px) scale(1.06)}.launch:active{transform:scale(.96)}.launch:focus-visible{outline:3px solid ' + B + '66;outline-offset:4px}' +
      '.launch::before{content:"";position:absolute;inset:-6px;border-radius:50%;border:2px solid ' + B + ';opacity:0;animation:breathe 3.2s ease-out infinite 1.2s;pointer-events:none}' +
      '@keyframes breathe{0%{transform:scale(.85);opacity:.55}70%,100%{transform:scale(1.35);opacity:0}}.launch.open::before{display:none}' +
      '.launch .ic{position:relative;width:32px;height:32px}.launch .ic>span{position:absolute;inset:0;display:flex;transition:transform .3s cubic-bezier(.34,1.56,.64,1),opacity .2s ease}.launch .ic svg{width:32px;height:32px}' +
      '.launch .ic .i2{opacity:0;transform:rotate(-90deg) scale(.5)}.launch.open .ic .i1{opacity:0;transform:rotate(90deg) scale(.5)}.launch.open .ic .i2{opacity:1;transform:none}' +
      '.launch .cd circle{fill:' + B2 + ';animation:cd 1.4s ease-in-out infinite}.launch .cd circle:nth-child(2){animation-delay:.18s}.launch .cd circle:nth-child(3){animation-delay:.36s}' +
      '@keyframes cd{0%,60%,100%{transform:translateY(0)}30%{transform:translateY(-1.6px)}}' +
      '.h24{position:absolute;top:-5px;' + (side === 'right' ? 'left' : 'right') + ':-8px;display:flex;align-items:center;gap:3px;background:#16a34a;color:#fff;border:2px solid #fff;border-radius:999px;font-size:10px;font-weight:800;letter-spacing:.02em;line-height:1;padding:3px 6px 3px 5px;box-shadow:0 2px 6px rgba(22,163,74,.45);transition:opacity .2s,transform .2s}' +
      '.h24 i{width:6px;height:6px;border-radius:50%;background:#bbf7d0;box-shadow:0 0 0 0 rgba(187,247,208,.9);animation:live 1.6s infinite}.launch.open .h24{opacity:0;transform:scale(.5)}' +
      '@keyframes live{0%{box-shadow:0 0 0 0 rgba(187,247,208,.9)}70%{box-shadow:0 0 0 5px rgba(187,247,208,0)}100%{box-shadow:0 0 0 0 rgba(187,247,208,0)}}' +
      '.badge{position:absolute;top:-4px;' + side + ':-4px;min-width:22px;height:22px;background:#ef4444;color:#fff;border:2px solid #fff;border-radius:11px;font-size:11px;font-weight:700;line-height:18px;text-align:center;padding:0 5px;display:none}' +
      '.launch.ping::after{content:"";position:absolute;inset:0;border-radius:inherit;box-shadow:0 0 0 0 ' + B + '80;animation:ping 1.8s ease-out infinite}' +
      // teaser card next to the button
      '.tease{position:fixed;bottom:28px;' + side + ':100px;z-index:2147483000;display:flex;align-items:center;gap:11px;max-width:290px;background:#fff;color:#0f172a;border-radius:18px;padding:11px 34px 11px 11px;box-shadow:0 14px 36px -8px rgba(15,23,42,.28),0 0 0 1px rgba(15,23,42,.05);cursor:pointer;opacity:0;transform:translateX(' + (side === 'right' ? '' : '-') + '12px);pointer-events:none;transition:opacity .35s ease,transform .35s cubic-bezier(.34,1.56,.64,1)}' +
      '.tease.on{opacity:1;transform:none;pointer-events:auto}.tease:hover{box-shadow:0 18px 40px -8px rgba(15,23,42,.34),0 0 0 1px rgba(15,23,42,.06)}' +
      '.tease::after{content:"";position:absolute;top:50%;' + side + ':-6px;width:12px;height:12px;background:#fff;transform:translateY(-50%) rotate(45deg);box-shadow:' + (side === 'right' ? '2px -2px' : '-2px 2px') + ' 3px rgba(15,23,42,.04)}' +
      '.tease .ta{position:relative;flex:none;width:42px;height:42px;border-radius:50%;background:linear-gradient(135deg,' + B + ',' + B2 + ');color:' + INK + ';display:flex;align-items:center;justify-content:center;font-weight:700;font-size:15px}.tease .ta img{width:100%;height:100%;border-radius:50%;object-fit:cover}' +
      '.tease .ta i{position:absolute;right:-1px;bottom:-1px;width:13px;height:13px;border-radius:50%;background:#22c55e;border:2.5px solid #fff}' +
      '.tease b{display:block;font-size:14px;font-weight:700;letter-spacing:-.01em;line-height:1.3}.tease small{display:flex;align-items:center;gap:5px;font-size:12px;font-weight:600;color:#16a34a;margin-top:2px}' +
      '.tease small i{width:7px;height:7px;border-radius:50%;background:#22c55e;animation:live2 1.6s infinite}@keyframes live2{0%{box-shadow:0 0 0 0 rgba(34,197,94,.6)}70%{box-shadow:0 0 0 5px rgba(34,197,94,0)}100%{box-shadow:0 0 0 0 rgba(34,197,94,0)}}' +
      '.tease .tx{position:absolute;top:6px;' + side + ':8px;width:20px;height:20px;border:0;border-radius:50%;background:#f1f5f9;color:#64748b;font-size:13px;line-height:20px;cursor:pointer;padding:0}.tease .tx:hover{background:#e2e8f0;color:#0f172a}' +
      '@media (max-width:480px){.tease{display:none}}' +
      '@keyframes ping{to{box-shadow:0 0 0 16px ' + B + '00}}' +
      // panel
      '.panel{position:fixed;bottom:96px;' + side + ':22px;z-index:2147483001;width:384px;max-width:calc(100vw - 24px);height:620px;max-height:calc(100vh - 120px);background:#fff;border-radius:22px;box-shadow:0 24px 64px -12px rgba(15,23,42,.35),0 0 0 1px rgba(15,23,42,.06);display:flex;flex-direction:column;overflow:hidden;color:#0f172a;' +
      'opacity:0;transform:translateY(16px) scale(.97);transform-origin:bottom ' + side + ';pointer-events:none;visibility:hidden;transition:opacity .22s ease,transform .22s ease,visibility 0s linear .22s}' +
      '.panel.on{opacity:1;transform:none;pointer-events:auto;visibility:visible;transition:opacity .22s ease,transform .22s ease}' +
      // header
      '.hd{position:relative;background:linear-gradient(135deg,' + B + ' 0%,' + B2 + ' 100%);color:' + INK + ';padding:18px 18px 22px;display:flex;gap:12px;align-items:center}' +
      '.hd::after{content:"";position:absolute;right:-40px;top:-60px;width:180px;height:180px;border-radius:50%;background:rgba(255,255,255,.08);pointer-events:none}' +
      '.av{position:relative;flex:none;width:44px;height:44px;border-radius:50%;background:rgba(255,255,255,.22);display:flex;align-items:center;justify-content:center;font-weight:700;font-size:16px;color:' + INK + ';box-shadow:0 0 0 2px rgba(255,255,255,.35)}' +
      '.av img{width:100%;height:100%;border-radius:50%;object-fit:cover;background:#fff}' +
      '.dot{position:absolute;right:0;bottom:0;width:12px;height:12px;border-radius:50%;background:#94a3b8;border:2px solid ' + B2 + '}.dot.on{background:#22c55e}' +
      '.hd .tt{min-width:0;flex:1}.hd b{display:block;font-size:16px;font-weight:700;letter-spacing:-.01em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.hd small{display:block;opacity:.88;font-size:12.5px;margin-top:2px}' +
      '.x{position:relative;z-index:1;flex:none;width:34px;height:34px;border-radius:10px;background:rgba(255,255,255,.14);border:0;color:' + INK + ';cursor:pointer;display:flex;align-items:center;justify-content:center;transition:background .15s}.x:hover{background:rgba(255,255,255,.26)}.x svg{width:20px;height:20px}' +
      // body
      '.body{flex:1;overflow-y:auto;padding:18px 16px 8px;background:#f8fafc;display:flex;flex-direction:column;gap:3px;scroll-behavior:smooth}' +
      '.body::-webkit-scrollbar{width:6px}.body::-webkit-scrollbar-thumb{background:#cbd5e1;border-radius:3px}' +
      '.day{align-self:center;font-size:11px;font-weight:600;color:#64748b;background:#e2e8f0;border-radius:999px;padding:3px 10px;margin:4px 0 10px}' +
      '.row{display:flex;align-items:flex-end;gap:8px;max-width:86%;animation:in .22s ease both}.row.me{align-self:flex-end;flex-direction:row-reverse}' +
      '@keyframes in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}' +
      '.mav{flex:none;width:28px;height:28px;border-radius:50%;background:' + B + '1f;color:' + B2 + ';font-size:11px;font-weight:700;display:flex;align-items:center;justify-content:center;overflow:hidden}.mav img{width:100%;height:100%;object-fit:cover}.mav.sp{visibility:hidden}' +
      '.m{padding:10px 14px;border-radius:18px;font-size:14px;line-height:1.45;word-wrap:break-word;overflow-wrap:anywhere;white-space:normal}.m a{color:inherit;text-decoration:underline}' +
      '.row.them .m{background:#fff;color:#0f172a;box-shadow:0 1px 2px rgba(15,23,42,.06),0 0 0 1px rgba(15,23,42,.05);border-bottom-left-radius:6px}' +
      '.row.me .m{background:linear-gradient(135deg,' + B + ',' + B2 + ');color:' + INK + ';border-bottom-right-radius:6px}' +
      '.m.pics{padding:4px;background:transparent!important;box-shadow:none!important}.att-img{display:block;margin:6px 0 2px}.m.pics .att-img{margin:0}.att-img+.att-img{margin-top:4px}.att-img img{display:block;max-width:220px;max-height:240px;width:auto;height:auto;border-radius:14px;object-fit:cover;background:#e2e8f0}' +
      '.att-file{display:flex!important;align-items:center;gap:10px;margin:6px 0 2px;padding:9px 12px;border-radius:12px;background:rgba(15,23,42,.06);text-decoration:none!important;color:inherit;max-width:240px}.row.me .att-file{background:rgba(255,255,255,.18)}.att-file .fic{flex:none;width:30px;height:30px;border-radius:9px;background:rgba(15,23,42,.08);display:flex;align-items:center;justify-content:center}.att-file .fic svg{width:16px;height:16px}.att-file b{display:block;font-weight:600;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:170px}.att-file small{display:block;opacity:.75;font-size:11.5px}' +
      '.ib.ab:disabled{opacity:.4;cursor:wait}' +
      '.who{font-size:11.5px;font-weight:600;color:#64748b;margin:10px 0 3px 36px}' +
      '.tm{font-size:10.5px;color:#94a3b8;margin:3px 4px 6px;align-self:flex-start;padding-left:36px}.tm.me{align-self:flex-end;padding:0}' +
      '.wa-btn{display:flex!important;align-items:center;justify-content:center;gap:8px;margin-top:10px;padding:10px 14px;border-radius:12px;background:#25D366;color:#fff!important;font-weight:600;text-decoration:none!important;box-shadow:0 4px 12px rgba(37,211,102,.35)}.wa-btn:hover{background:#1ebe5b}.wa-btn svg{flex:none}' +
      '.sys{align-self:center;color:#64748b;font-size:12px;text-align:center;padding:6px 12px;margin:6px 0}' +
      // typing
      '.typing{display:none;align-items:center;gap:8px;padding:2px 16px 8px 52px;background:#f8fafc;font-size:12px;color:#64748b}.typing.on{display:flex}' +
      '.dots{display:inline-flex;gap:3px;background:#fff;border-radius:14px;padding:9px 11px;box-shadow:0 0 0 1px rgba(15,23,42,.05)}.dots i{width:6px;height:6px;border-radius:50%;background:#94a3b8;animation:bl 1.2s infinite}.dots i:nth-child(2){animation-delay:.15s}.dots i:nth-child(3){animation-delay:.3s}' +
      '@keyframes bl{0%,60%,100%{opacity:.35;transform:none}30%{opacity:1;transform:translateY(-3px)}}' +
      // offline + composer
      '.offline{margin:12px 14px 0;padding:12px 14px;background:#fffbeb;border:1px solid #fde68a;border-radius:14px;font-size:13px;line-height:1.4;color:#78350f}.offline input{width:100%;margin-top:8px;padding:10px 12px;border:1px solid #fcd34d;border-radius:10px;font-size:14px;outline:none;background:#fff}.offline input:focus{border-color:' + B + ';box-shadow:0 0 0 3px ' + B + '26}' +
      '.ft{padding:10px 12px 12px;background:#fff;border-top:1px solid #eef2f7;position:relative}' +
      '.box{display:flex;align-items:flex-end;gap:6px;background:#f1f5f9;border:1.5px solid transparent;border-radius:24px;padding:5px 5px 5px 6px;transition:border-color .15s,background .15s}.box:focus-within{background:#fff;border-color:' + B + '66;box-shadow:0 0 0 4px ' + B + '14}' +
      '.ft textarea{flex:1;resize:none;border:0;background:transparent;padding:9px 4px;font-size:14px;line-height:20px;max-height:120px;min-height:38px;height:38px;outline:none;color:#0f172a}.ft textarea::placeholder{color:#94a3b8}' +
      '.ib{flex:none;width:38px;height:38px;border-radius:50%;border:0;background:transparent;color:#64748b;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:background .15s,color .15s,transform .15s}.ib svg{width:21px;height:21px}.ib:hover{background:#e2e8f0;color:#334155}' +
      '.send{background:linear-gradient(135deg,' + B + ',' + B2 + ');color:' + INK + '}.send:hover{background:linear-gradient(135deg,' + B + ',' + B2 + ');color:' + INK + ';transform:scale(1.06)}.send:disabled{background:#cbd5e1;cursor:default;transform:none}.send svg{width:18px;height:18px;margin-left:2px}' +
      '.emo{position:absolute;bottom:64px;left:12px;background:#fff;border-radius:16px;box-shadow:0 12px 32px rgba(15,23,42,.18),0 0 0 1px rgba(15,23,42,.06);padding:8px;display:none;grid-template-columns:repeat(6,1fr);gap:2px}.emo.on{display:grid}.emo button{border:0;background:none;font-size:22px;width:38px;height:38px;border-radius:10px;cursor:pointer}.emo button:hover{background:#f1f5f9}' +
      '.pw{text-align:center;font-size:11px;padding:0 0 10px;color:#94a3b8;background:#fff}.pw a{color:#94a3b8;text-decoration:none}.pw a:hover{color:#64748b}' +
      // rating + proactive bubble
      '.rate{display:flex;gap:6px;justify-content:center;padding:4px 0 10px}.rate button{border:0;background:#fff;box-shadow:0 0 0 1px #e2e8f0;border-radius:12px;width:44px;height:44px;cursor:pointer;font-size:22px;transition:transform .15s}.rate button:hover{transform:translateY(-2px) scale(1.1)}' +
      '.bubble{position:fixed;bottom:96px;' + side + ':22px;z-index:2147483000;max-width:290px;background:#fff;color:#0f172a;border-radius:18px;border-bottom-' + side + '-radius:6px;padding:14px 16px;box-shadow:0 16px 40px -8px rgba(15,23,42,.28),0 0 0 1px rgba(15,23,42,.05);font-size:14px;line-height:1.45;cursor:pointer;display:none;animation:in .3s ease both}.bubble.on{display:block}' +
      // pre-chat form (first-time visitors)
      '.pre{display:none;flex:1;overflow-y:auto;background:#f8fafc;padding:20px 18px}.panel.needpre .pre{display:block}.panel.needpre .body,.panel.needpre .typing,.panel.needpre .ft,.panel.needpre .offline{display:none!important}' +
      '.pre .card{background:#fff;border-radius:18px;padding:20px 18px;box-shadow:0 1px 3px rgba(15,23,42,.06),0 0 0 1px rgba(15,23,42,.05);animation:in .25s ease both}' +
      '.pre h3{font-size:16px;font-weight:700;letter-spacing:-.01em;margin-bottom:4px}.pre p{font-size:13px;color:#64748b;line-height:1.45;margin-bottom:16px}' +
      '.pre label{display:block;font-size:12.5px;font-weight:600;color:#334155;margin:12px 0 6px}.pre label span{font-weight:400;color:#94a3b8}' +
      '.pre input{width:100%;padding:11px 13px;border:1.5px solid #e2e8f0;border-radius:12px;font-size:14px;outline:none;background:#fff;color:#0f172a;transition:border-color .15s,box-shadow .15s}.pre input:focus{border-color:' + B + ';box-shadow:0 0 0 4px ' + B + '1f}.pre input.bad{border-color:#ef4444}' +
      '.pre .or{display:flex;align-items:center;gap:10px;font-size:11px;font-weight:600;color:#94a3b8;margin:12px 0 0;text-transform:uppercase;letter-spacing:.06em}.pre .or::before,.pre .or::after{content:"";flex:1;height:1px;background:#e2e8f0}' +
      '.pre .wa{position:relative}.pre .wa input{padding-left:40px}.pre .wa svg{position:absolute;left:13px;top:50%;width:18px;height:18px;transform:translateY(-50%);color:#25d366}' +
      '.pre .err{display:none;font-size:12.5px;color:#dc2626;margin-top:10px}.pre .err.on{display:block}' +
      '.pre button{width:100%;margin-top:18px;padding:13px;border:0;border-radius:12px;background:linear-gradient(135deg,' + B + ',' + B2 + ');color:' + INK + ';font-size:15px;font-weight:600;cursor:pointer;transition:transform .15s,opacity .15s}.pre button:hover{transform:translateY(-1px)}.pre button:disabled{opacity:.6;cursor:default;transform:none}' +
      '.pre .priv{font-size:11px;color:#94a3b8;text-align:center;margin-top:12px}' +
      '@media (max-width:480px){.panel{bottom:0;left:0;right:0;width:100vw;max-width:100vw;height:100%;max-height:100%;border-radius:0}.launch.open{display:none}}' +
      '@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}';
  }

  function avatarHtml(c) {
    var src = c.agent_avatar_url || c.logo_url;
    return src ? '<img alt="" src="' + esc(src) + '">' : esc(initials(c.agent_name || c.title));
  }

  function build() {
    var c = state.cfg;
    var style = document.createElement('style'); style.textContent = css(c); root.appendChild(style);
    var wrap = document.createElement('div');
    wrap.innerHTML =
      '<div class="bubble" part="bubble"></div>' +
      '<div class="panel" role="dialog" aria-label="' + esc(c.title) + '">' +
      '<div class="hd"><div class="av">' + avatarHtml(c) + '<span class="dot"></span></div><div class="tt"><b>' + esc(c.title) + '</b><small class="st"></small></div>' +
      '<button class="x" aria-label="Minimise chat">' + ICON.down + '</button></div>' +
      '<div class="offline" style="display:none"></div>' +
      '<form class="pre" novalidate><div class="card"><h3>👋 Welcome!</h3><p>Please tell us who you are so we can reply to you, even if you leave this page.</p>' +
      '<label>Your name</label><input name="name" autocomplete="name" maxlength="200" placeholder="e.g. Nimal Perera">' +
      '<label>WhatsApp or mobile number</label><div class="wa">' + ICON.wa + '<input name="phone" type="tel" inputmode="tel" autocomplete="tel" maxlength="30" placeholder="077 123 4567" required></div>' +
      '<label>Email <span>(optional)</span></label><input name="email" type="email" autocomplete="email" maxlength="200" placeholder="you@example.com">' +
      '<div class="err" role="alert"></div><button type="submit">Start chat</button><div class="priv">🔒 We only use this to reply to you.</div></div></form>' +
      '<div class="body" aria-live="polite"></div>' +
      '<div class="typing" aria-live="polite"><span class="dots"><i></i><i></i><i></i></span><span class="tn"></span></div>' +
      '<div class="ft"><div class="emo" role="menu">' + EMOJI.map(function (e) { return '<button type="button" aria-label="' + e + '">' + e + '</button>'; }).join('') + '</div>' +
      '<div class="box"><button type="button" class="ib eb" aria-label="Emoji">' + ICON.smile + '</button>' +
      '<button type="button" class="ib ab" aria-label="Send a photo or file" title="Send a photo or file">' + ICON.clip + '</button><input type="file" class="fi" hidden accept="' + FILE_ACCEPT + '">' +
      '<textarea rows="1" placeholder="Write a message…" aria-label="Message"></textarea>' +
      '<button type="button" class="ib send" aria-label="Send" disabled>' + ICON.send + '</button></div></div>' +
      (c.powered_by ? '<div class="pw"><a target="_blank" rel="noopener" href="' + esc(c.powered_by.url && c.powered_by.url.charAt(0) === '/' ? BASE + c.powered_by.url : c.powered_by.url || '#') + '">⚡ ' + esc(c.powered_by.text) + '</a></div>' : '') +
      '</div>' +
      (c.show_teaser !== false ? '<div class="tease" role="button" tabindex="0" aria-label="Open chat"><span class="ta">' + avatarHtml(c) + '<i></i></span><span><b>' + esc(c.launcher_text || 'Hi! How can we help? 👋') + '</b>' +
        (c.online_text ? '<small><i></i>' + esc(c.online_text) + '</small>' : '') + '</span><button type="button" class="tx" aria-label="Hide">×</button></div>' : '') +
      '<button class="launch" aria-label="Open chat"><span class="ic"><span class="i1">' + ICON.chatDots + '</span><span class="i2">' + ICON.down + '</span></span>' +
      (c.online_badge ? '<span class="h24"><i></i>' + esc(c.online_badge) + '</span>' : '') + '<span class="badge"></span></button>';
    root.appendChild(wrap);
    els = { panel: root.querySelector('.panel'), body: root.querySelector('.body'), input: root.querySelector('textarea'), send: root.querySelector('.send'), launch: root.querySelector('.launch'),
      badge: root.querySelector('.badge'), st: root.querySelector('.st'), dot: root.querySelector('.dot'), typing: root.querySelector('.typing'), typingName: root.querySelector('.tn'),
      offline: root.querySelector('.offline'), bubble: root.querySelector('.bubble'), emo: root.querySelector('.emo') };
    els.launch.onclick = function () { toggle(); };
    root.querySelector('.x').onclick = function () { close(); };
    els.send.onclick = submit;
    root.querySelector('.eb').onclick = function (e) { e.stopPropagation(); els.emo.classList.toggle('on'); };
    Array.prototype.forEach.call(els.emo.querySelectorAll('button'), function (b) {
      b.onclick = function () { insertText(b.textContent); els.emo.classList.remove('on'); };
    });
    els.panel.addEventListener('click', function (e) { if (!e.target.closest || !e.target.closest('.emo,.eb')) els.emo.classList.remove('on'); });
    els.panel.addEventListener('click', function (e) { if (e.target.closest && e.target.closest('.wa-btn')) adEvent('whatsapp', 'wa_' + new Date().toISOString().slice(0, 10)); }); // once a day
    els.panel.addEventListener('keydown', function (e) { if (e.key === 'Escape') { if (els.emo.classList.contains('on')) els.emo.classList.remove('on'); else close(); } });
    els.attach = root.querySelector('.ab'); els.file = root.querySelector('.fi');
    els.attach.onclick = function () { els.file.click(); };
    els.file.onchange = function () { var f = els.file.files && els.file.files[0]; els.file.value = ''; if (f) sendFile(f); };
    els.input.addEventListener('paste', function (e) { var f = e.clipboardData && e.clipboardData.files && e.clipboardData.files[0]; if (f) { e.preventDefault(); sendFile(f); } });
    els.input.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } });
    var t; els.input.addEventListener('input', function () {
      grow();
      if (!state.conv || !state.socket) return;
      state.socket.emit('typing', { conversation_id: state.conv.id, typing: true, preview: els.input.value });
      clearTimeout(t); t = setTimeout(function () { state.socket.emit('typing', { conversation_id: state.conv.id, typing: false }); }, 1500);
    });
    els.bubble.onclick = function () { els.bubble.classList.remove('on'); open(); };
    els.tease = root.querySelector('.tease');
    if (els.tease) {
      els.tease.onclick = function (e) { if (e.target.closest && e.target.closest('.tx')) return; open(); };
      els.tease.onkeydown = function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } };
      els.tease.querySelector('.tx').onclick = function () { els.tease.classList.remove('on'); try { sessionStorage.setItem(STORE + '_tease', '1'); } catch (e) {} };
      setTimeout(teaser, 1500);
    }
    els.pre = root.querySelector('.pre'); els.pre.addEventListener('submit', function (e) { e.preventDefault(); submitPrechat(); });
    document.body.appendChild(host);
    render(); status();
  }

  /** Teaser card beside the button: shown while the chat is closed, unless dismissed this visit or a campaign message is showing. */
  function teaser() {
    if (!els.tease) return;
    var dismissed = false; try { dismissed = sessionStorage.getItem(STORE + '_tease') === '1'; } catch (e) {}
    els.tease.classList.toggle('on', !state.open && !dismissed && !els.bubble.classList.contains('on'));
  }

  function grow() {
    els.input.style.height = '38px';
    els.input.style.height = Math.min(els.input.scrollHeight, 120) + 'px';
    els.send.disabled = !els.input.value.trim();
  }
  function insertText(s) {
    var i = els.input; var a = i.selectionStart || i.value.length; var b = i.selectionEnd || a;
    i.value = i.value.slice(0, a) + s + i.value.slice(b); i.focus(); i.selectionStart = i.selectionEnd = a + s.length; grow();
  }
  function showTyping(name) {
    if (!els.typing) return;
    els.typing.classList.toggle('on', !!name); els.typingName.textContent = name ? name + ' is typing…' : '';
    if (name) els.body.scrollTop = els.body.scrollHeight;
  }

  /** First-time visitors (no name + WhatsApp/mobile number yet, no chat yet) fill a short form before chatting. Email is optional. */
  function needPrechat() {
    var v = state.visitor || {};
    return state.cfg.prechat_form !== false && !(v.name && v.phone) && !state.messages.length;
  }
  /** A returning visitor who already told us their name or email only has to add their number. */
  function prefillPre() {
    var v = state.visitor || {}; if (!els.pre) return;
    ['name', 'email', 'phone'].forEach(function (n) { var i = els.pre.querySelector('[name=' + n + ']'); if (i && !i.value && v[n]) i.value = v[n]; });
  }
  function submitPrechat() {
    var f = els.pre; var err = f.querySelector('.err');
    var val = function (n) { return f.querySelector('[name=' + n + ']').value.trim(); };
    var name = val('name'), email = val('email'), phone = val('phone');
    Array.prototype.forEach.call(f.querySelectorAll('input'), function (i) { i.classList.remove('bad'); });
    var fail = function (field, msg) { if (field) f.querySelector('[name=' + field + ']').classList.add('bad'); err.textContent = msg; err.classList.add('on'); if (field) f.querySelector('[name=' + field + ']').focus(); };
    if (!name) return fail('name', 'Please enter your name.');
    var digits = phone.replace(/\D/g, '');
    if (!phone) return fail('phone', 'Please enter your WhatsApp or mobile number.');
    if (digits.length < 9 || digits.length > 15) return fail('phone', 'Please check your number, e.g. 077 123 4567 or +94 77 123 4567.');
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail('email', 'Please check your email address.');
    err.classList.remove('on');
    var btn = f.querySelector('button'); btn.disabled = true; btn.textContent = 'Starting…';
    api('/identify', 'POST', { name: name, email: email || undefined, phone: phone || undefined }).then(function (r) {
      state.visitor = r.visitor; state.emailKnown = true;
      status(); render(); setTimeout(function () { els.input.focus(); }, 50); emit('identified', r.visitor);
      if (r.visitor && (r.visitor.phone || r.visitor.email)) adEvent('lead', 'lead');
    }, function (e) { fail(null, e.message); }).then(function () { btn.disabled = false; btn.textContent = 'Start chat'; });
  }

  /** The team member who answered most recently (shown in the header). */
  function currentAgent() {
    for (var i = state.messages.length - 1; i >= 0; i--) { var m = state.messages[i]; if (m.sender_type === 'agent' && m.author && m.author.name) return m.author; }
    return null;
  }
  var keyOf = function (m) { return m ? m.sender_type + (m.sender_id || (m.author && m.author.name) || '') : null; };

  function status() {
    if (!els.st) return;
    els.panel.classList.toggle('needpre', needPrechat()); prefillPre();
    var agent = currentAgent();
    els.st.textContent = agent ? agent.name + ' is helping you' + (state.agentsOnline ? ' · Online' : '')
      : state.agentsOnline ? 'Online · we reply in a few minutes' : (state.cfg.ai_enabled ? 'Our assistant replies instantly' : 'Offline · leave a message');
    // Header avatar follows the agent handling the chat (unless the website set its own picture).
    var av = root.querySelector('.av');
    if (av && !(state.cfg.agent_avatar_url || state.cfg.logo_url)) av.firstChild.nodeValue = initials(agent ? agent.name : (state.cfg.agent_name || state.cfg.title));
    if (av && agent && agent.avatar_url) { var img = av.querySelector('img'); if (img) img.src = agent.avatar_url; }
    els.dot.classList.toggle('on', !!(state.agentsOnline || state.cfg.ai_enabled));
    // Ask for an email only when nobody (human or assistant) can answer right now.
    var needEmail = !state.agentsOnline && !state.cfg.ai_enabled && state.cfg.require_email_offline && !state.emailKnown;
    els.offline.style.display = needEmail ? 'block' : 'none';
    if (needEmail && !els.offline.firstChild) els.offline.innerHTML = esc(state.cfg.offline_message) + '<input type="email" class="em" placeholder="Your email address" aria-label="Email">';
  }

  function render() {
    if (!els.body) return;
    els.panel.classList.toggle('needpre', needPrechat()); prefillPre();
    var c = state.cfg; var html = '';
    var dayLabel = function (iso) { var d = new Date(iso || Date.now()); var t = new Date(); return d.toDateString() === t.toDateString() ? 'Today' : d.toLocaleDateString([], { day: 'numeric', month: 'short' }); };
    var themAv = function (m, show) {
      var name = m ? (m.author && m.author.name) || (m.sender_type === 'bot' ? 'Assistant' : c.agent_name) : c.agent_name;
      var inner = m && m.sender_type === 'bot' ? '🤖' : (m && m.author && m.author.avatar_url ? '<img alt="" src="' + esc(m.author.avatar_url) + '">' : (c.agent_avatar_url ? '<img alt="" src="' + esc(c.agent_avatar_url) + '">' : esc(initials(name))));
      return '<span class="mav' + (show ? '' : ' sp') + '">' + inner + '</span>';
    };
    var first = state.messages[0];
    html += '<div class="day">' + esc(dayLabel(first && first.created_at)) + '</div>';
    if (c.welcome_message) html += '<div class="who">' + esc(c.agent_name) + '</div><div class="row them">' + themAv(null, true) + '<div class="m">' + linkify(c.welcome_message) + '</div></div>';
    var lastDay = dayLabel(first && first.created_at); var joined = {};
    state.messages.forEach(function (m, i) {
      var next = state.messages[i + 1];
      var key = keyOf(m);
      var nextKey = keyOf(next);
      var prev = state.messages[i - 1]; var prevKey = prev ? keyOf(prev) : (c.welcome_message ? 'agent' : null);
      var d = dayLabel(m.created_at); if (d !== lastDay) { html += '<div class="day">' + esc(d) + '</div>'; lastDay = d; prevKey = null; }
      if (m.sender_type === 'system') { html += '<div class="sys">' + linkify(m.body) + '</div>'; return; }
      var mine = m.sender_type === 'visitor';
      if (m.sender_type === 'agent' && m.author && m.author.name && !joined[m.author.name]) { joined[m.author.name] = 1; html += '<div class="sys">👤 ' + esc(m.author.name) + ' joined the chat</div>'; prevKey = null; }
      if (!mine && prevKey !== key) html += '<div class="who">' + esc(m.author && m.author.name || (m.sender_type === 'bot' ? 'Assistant' : c.agent_name)) + '</div>';
      var lastOfGroup = nextKey !== key;
      var atts = attHtml(m); var onlyPics = !m.body && atts && !/att-file/.test(atts);
      html += '<div class="row ' + (mine ? 'me' : 'them') + '">' + (mine ? '' : themAv(m, lastOfGroup)) + '<div class="m' + (onlyPics ? ' pics' : '') + '">' + (m.body ? linkify(m.body) : '') + atts + '</div></div>';
      if (lastOfGroup && m.created_at) html += '<div class="tm' + (mine ? ' me' : '') + '">' + esc(time(m.created_at)) + '</div>';
    });
    if (state.conv && state.conv.status === 'closed' && !state.rated) html += '<div class="sys">How was this conversation?</div><div class="rate">' + [1, 2, 3, 4, 5].map(function (n) { return '<button data-r="' + n + '" aria-label="Rate ' + n + ' of 5">' + ['😞', '🙁', '😐', '🙂', '😍'][n - 1] + '</button>'; }).join('') + '</div>';
    els.body.innerHTML = html;
    Array.prototype.forEach.call(els.body.querySelectorAll('.rate button'), function (b) {
      b.onclick = function () { api('/rate', 'POST', { conversation_id: state.conv.id, rating: Number(b.getAttribute('data-r')) }); state.rated = true; addMessage({ id: 'thanks' + Date.now(), sender_type: 'system', body: 'Thanks for your feedback! 💙' }); };
    });
    els.body.scrollTop = els.body.scrollHeight;
    els.badge.style.display = state.unread ? 'block' : 'none'; els.badge.textContent = state.unread;
    els.launch.classList.toggle('ping', !!state.unread && !state.open);
  }

  // ------------------------------------------------------------------ message sounds
  // Generated with Web Audio (no files): 'in' = chime when the team answers, 'out' = soft pop when the visitor sends.
  // Browsers allow sound only after the visitor clicks or types on the page; that always happens before they chat.
  var audioCtx = null;
  function unlockAudio() {
    try { var AC = window.AudioContext || window.webkitAudioContext; if (!AC) return; audioCtx = audioCtx || new AC(); if (audioCtx.state === 'suspended') audioCtx.resume(); } catch (e) {}
  }
  ['pointerdown', 'keydown', 'touchstart'].forEach(function (ev) { document.addEventListener(ev, unlockAudio, { capture: true, passive: true }); });
  function chime(kind) {
    if (!audioCtx || (state.cfg && state.cfg.sound === false)) return;
    try {
      var t = audioCtx.currentTime;
      var notes = kind === 'out' ? [[660, 0, 0.08, 0.06]] : [[880, 0, 0.14, 0.12], [1320, 0.1, 0.22, 0.12]];
      notes.forEach(function (n) {
        var o = audioCtx.createOscillator(); var g = audioCtx.createGain();
        o.type = 'sine'; o.frequency.value = n[0];
        g.gain.setValueAtTime(0.0001, t + n[1]);
        g.gain.exponentialRampToValueAtTime(n[3], t + n[1] + 0.012);
        g.gain.exponentialRampToValueAtTime(0.0001, t + n[1] + n[2]);
        o.connect(g); g.connect(audioCtx.destination);
        o.start(t + n[1]); o.stop(t + n[1] + n[2] + 0.03);
      });
    } catch (e) {}
  }

  /** sound: true for messages arriving live (not history), so each new message plays one sound. */
  function addMessage(m, sound) {
    if (state.messages.some(function (x) { return x.id === m.id; })) return;
    if (!m.created_at) m.created_at = new Date().toISOString();
    state.messages.push(m);
    if (sound === true && m.sender_type !== 'system') chime(m.sender_type === 'visitor' ? 'out' : 'in');
    if (!state.open && m.sender_type !== 'visitor') state.unread++;
    if (m.sender_type !== 'visitor') showTyping(null);
    render(); status(); emit('message', m);
  }

  /** Photos show as pictures (tap to open full size); other files as a download link with their size. */
  function attHtml(m) {
    return (m.attachments || []).map(function (a) {
      var url = /^https?:/.test(a.url || '') ? a.url : BASE + (a.url || '');
      if (/^image\/(jpeg|png|gif|webp)$/.test(a.type || '')) return '<a class="att-img" href="' + esc(url) + '" target="_blank" rel="noopener"><img src="' + esc(url) + '" alt="' + esc(a.name) + '" loading="lazy"></a>';
      var kb = a.size ? (a.size >= 1048576 ? (a.size / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(a.size / 1024)) + ' KB') : '';
      return '<a class="att-file" href="' + esc(url) + '" target="_blank" rel="noopener" download><span class="fic">' + ICON.clip + '</span><span><b>' + esc(a.name) + '</b>' + (kb ? '<small>' + kb + '</small>' : '') + '</span></a>';
    }).join('');
  }

  /** Upload a photo or file, then send it as a message (with any text typed so far). */
  function sendFile(f) {
    if (f.size > 10 * 1024 * 1024) { addMessage({ id: 'err' + Date.now(), sender_type: 'system', body: 'Files can be up to 10 MB.' }); return; }
    var emEl = root.querySelector('.em'); var email = emEl && emEl.value.trim();
    if (emEl && els.offline.style.display !== 'none' && !email) { emEl.focus(); emEl.style.borderColor = '#ef4444'; return; }
    var tmp = { id: 'up' + Date.now(), sender_type: 'system', body: '📎 Sending ' + f.name + '…' };
    addMessage(tmp); els.attach.disabled = true;
    var h = { 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(f.name || 'photo.jpg') };
    if (state.token) h['x-visitor-token'] = state.token;
    fetch(API + '/files', { method: 'POST', headers: h, body: f }).then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error((j.error && j.error.message) || 'Upload failed'); return j; }); })
      .then(function (j) {
        state.messages = state.messages.filter(function (x) { return x.id !== tmp.id; });
        var text = els.input.value.trim(); els.input.value = ''; grow();
        send(text, email || undefined, [{ id: j.file.id }]);
      }, function (e) {
        state.messages = state.messages.filter(function (x) { return x.id !== tmp.id; });
        addMessage({ id: 'err' + Date.now(), sender_type: 'system', body: e.message || 'The file could not be sent.' });
      }).then(function () { els.attach.disabled = false; });
  }

  function submit() {
    var text = els.input.value.trim();
    if (!text) return;
    var emEl = root.querySelector('.em'); var email = emEl && emEl.value.trim();
    if (emEl && els.offline.style.display !== 'none' && !email) { emEl.focus(); emEl.style.borderColor = '#ef4444'; return; }
    els.input.value = ''; grow();
    send(text, email || undefined);
  }

  function send(text, email, attachments) {
    var payload = { body: text, email: email, attachments: attachments };
    var done = function (res) {
      if (!res || !res.ok && res.error) { addMessage({ id: 'err' + Date.now(), sender_type: 'system', body: res && res.error || 'Message could not be sent.' }); return; }
      if (email) { state.emailKnown = true; status(); adEvent('lead', 'lead'); }
      state.conv = { id: res.conversation_id || (res.conversation && res.conversation.id), status: 'open' };
      if (state.conv.id) adEvent('chat_started', 'chat_' + state.conv.id);
      addMessage(res.message, true);
    };
    if (state.socket && state.socket.connected) state.socket.emit('message', payload, done);
    else api('/messages', 'POST', payload).then(function (r) { done({ ok: true, message: r.message, conversation_id: r.conversation_id }); }, function (e) { done({ ok: false, error: e.message }); });
  }

  function open() { state.open = true; state.unread = 0; els.panel.classList.add('on'); els.launch.classList.add('open'); els.launch.setAttribute('aria-label', 'Close chat'); els.bubble.classList.remove('on'); teaser(); render(); setTimeout(function () { (needPrechat() ? els.pre.querySelector('input') : els.input).focus(); }, 60); emit('open'); }
  function close() { state.open = false; els.panel.classList.remove('on'); els.launch.classList.remove('open'); els.launch.setAttribute('aria-label', 'Open chat'); els.emo.classList.remove('on'); setTimeout(teaser, 400); emit('close'); }
  function toggle() { state.open ? close() : open(); }

  // ------------------------------------------------------------------ proactive campaigns
  function showCampaign(c) {
    if (state.shownCampaigns[c.id] || state.open || state.messages.length) return;
    state.shownCampaigns[c.id] = 1;
    els.bubble.textContent = c.message; els.bubble.classList.add('on'); teaser();
    api('/campaigns/' + c.id + '/shown', 'POST');
    els.bubble.onclick = function () { els.bubble.classList.remove('on'); api('/campaigns/' + c.id + '/engaged', 'POST'); open(); };
  }
  function runCampaigns() {
    var visits = Number(get(STORE + '_visits') || 0);
    (state.cfg.campaigns || []).forEach(function (c) {
      var t = c.trigger || {}; var v = t.value;
      if (t.type === 'time_on_page') setTimeout(function () { showCampaign(c); }, Number(v || 30) * 1000);
      else if (t.type === 'url_match' && location.href.indexOf(String(v || '')) !== -1) setTimeout(function () { showCampaign(c); }, 3000);
      else if (t.type === 'returning_visitor' && visits > 1) setTimeout(function () { showCampaign(c); }, 3000);
      else if (t.type === 'page_views' && Number(get(STORE + '_pv') || 0) >= Number(v || 3)) setTimeout(function () { showCampaign(c); }, 2000);
      else if (t.type === 'exit_intent') document.addEventListener('mouseout', function (e) { if (!e.relatedTarget && e.clientY < 10) showCampaign(c); });
    });
  }

  // ------------------------------------------------------------------ realtime
  function connect() {
    var s = document.createElement('script');
    s.src = BASE + '/socket.io/socket.io.min.js'; s.async = true;
    s.onload = function () {
      if (!window.io) return poll();
      var sock = window.io(BASE + '/widget', { auth: { key: KEY, token: state.token }, transports: ['websocket', 'polling'] });
      state.socket = sock;
      sock.on('ready', function (d) { state.agentsOnline = d.agents_online; status(); });
      sock.on('agents', function (d) { state.agentsOnline = d.online; status(); });
      sock.on('message', function (m) { addMessage(m, true); });
      sock.on('typing', function (d) { showTyping(d.typing ? (d.name || state.cfg.agent_name || 'Agent') : null); });
      sock.on('conversation', function (c) { state.conv = c; render(); });
      sock.on('invite', function (d) { if (!state.open) { els.bubble.textContent = d.message; els.bubble.classList.add('on'); teaser(); } });
      var lastUrl = location.href;
      var onNav = function () { if (location.href !== lastUrl) { lastUrl = location.href; sock.emit('page', { url: location.href, title: document.title }); } };
      ['pushState', 'replaceState'].forEach(function (k) { var o = history[k]; history[k] = function () { var r = o.apply(this, arguments); setTimeout(onNav, 0); return r; }; });
      window.addEventListener('popstate', onNav);
    };
    s.onerror = poll;
    document.head.appendChild(s);
  }
  function poll() { // fallback for networks that block WebSockets
    setInterval(function () { api('/messages').then(function (r) { (r.messages || []).forEach(function (m) { addMessage(m, true); }); if (r.conversation) state.conv = r.conversation; }, function () {}); }, 5000);
  }

  // ------------------------------------------------------------------ boot
  // ------------------------------------------------------------------ match the website's colours
  /** Parses "#abc", "#aabbcc" or "rgb(a)(…)" into [r,g,b]; null when transparent or unreadable. */
  function rgbOf(s) {
    s = String(s || '').trim();
    var m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
    if (m) { var h = m[1].length === 3 ? m[1].replace(/./g, '$&$&') : m[1]; var n = parseInt(h, 16); return [n >> 16, (n >> 8) & 255, n & 255]; }
    m = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)(?:[\s,/]+([\d.]+%?))?\s*\)$/i.exec(s);
    if (!m) return null;
    if (m[4] !== undefined && parseFloat(m[4]) < (m[4].indexOf('%') > -1 ? 50 : 0.5)) return null; // mostly transparent
    return [Number(m[1]), Number(m[2]), Number(m[3])];
  }
  function hexOf(c) { return '#' + c.map(function (v) { return ('0' + Math.max(0, Math.min(255, Math.round(v))).toString(16)).slice(-2); }).join(''); }
  function lum(c) { var a = c.map(function (v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }); return 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2]; }
  function sat(c) { var mx = Math.max.apply(null, c), mn = Math.min.apply(null, c); return mx === 0 ? 0 : (mx - mn) / mx; }
  /** A real brand colour: not white/black/grey. */
  function usable(c) { return c && sat(c) > 0.25 && lum(c) > 0.02 && lum(c) < 0.85; }


  /** Finds the website's main colour: theme-color meta, common CSS variables, then the colour of its buttons and links. */
  function detectSiteColor() {
    var picks = [];
    var meta = document.querySelector('meta[name="theme-color"]'); if (meta) picks.push(meta.getAttribute('content'));
    try {
      var cs = getComputedStyle(document.documentElement);
      ['--primary', '--primary-color', '--color-primary', '--brand', '--brand-color', '--color-brand', '--accent', '--accent-color', '--theme-color', '--main-color',
        '--bs-primary', '--wp--preset--color--primary', '--wp--preset--color--accent', '--e-global-color-primary', '--e-global-color-accent', '--ast-global-color-0', '--global-palette1']
        .forEach(function (v) { picks.push(cs.getPropertyValue(v)); });
      var els2 = document.querySelectorAll('button, .btn, .button, a[class*="btn"], a[class*="button"], input[type="submit"], .wp-block-button__link, header a, nav a');
      for (var i = 0; i < els2.length && i < 60; i++) {
        var e = els2[i]; if (host.contains(e) || !e.offsetParent) continue;
        var s = getComputedStyle(e); picks.push(s.backgroundColor); picks.push(s.borderTopColor);
      }
      var links = document.querySelectorAll('a[href]');
      for (var j = 0; j < links.length && j < 40; j++) if (links[j].offsetParent) picks.push(getComputedStyle(links[j]).color);
    } catch (e) {}
    for (var k = 0; k < picks.length; k++) { var c = rgbOf(picks[k]); if (usable(c)) return hexOf(c); }
    return null;
  }
  /** data-color="#hex" on the script tag wins; otherwise "auto" mode matches the website; else the colour set in the dashboard. */
  function chooseColor(cfg) {
    var forced = rgbOf(script.getAttribute('data-color'));
    if (forced) return hexOf(forced);
    if (cfg.color_mode !== 'custom') { var site = detectSiteColor(); if (site) return site; }
    return cfg.brand_color;
  }

  function boot() {
    // Settings and the visitor session are fetched at the same time (one round trip instead of two),
    // so the chat button appears as soon as possible.
    state.token = get(STORE);
    var session = api('/session', 'POST', { token: state.token || undefined, url: location.href, title: document.title, referrer: document.referrer, fbp: cookie('_fbp') || undefined, fbc: cookie('_fbc') || undefined });
    session.catch(function () {}); // handled below; avoids an "unhandled rejection" if the widget turns out to be disabled
    api('/config').then(function (cfg) {
      state.cfg = cfg;
      if (!cfg.enabled) return;
      if (!cfg.mobile_enabled && window.innerWidth < 600) return;
      state.agentsOnline = cfg.agents_online;
      set(STORE + '_pv', String(Number(get(STORE + '_pv') || 0) + 1));
      var lastVisit = Number(get(STORE + '_last') || 0);
      if (Date.now() - lastVisit > 30 * 60000) set(STORE + '_visits', String(Number(get(STORE + '_visits') || 0) + 1));
      set(STORE + '_last', String(Date.now()));
      return session.then(function (r) {
        state.token = r.visitor_token; set(STORE, r.visitor_token);
        state.visitor = r.visitor || {};
        state.emailKnown = !!(r.visitor && (r.visitor.email || r.visitor.phone));
        state.messages = r.messages || []; state.conv = r.conversation;
        cfg.brand_color = chooseColor(cfg);
        build(); connect(); runCampaigns();
        queue.forEach(function (c) { try { window.ApplanticsChat[c[0]].apply(null, c[1]); } catch (e) {} });
        emit('ready');
      });
    }).catch(function (e) { if (window.console) console.warn('[ApplanticsChat]', e.message); });
  }

  window.ApplanticsChat = {
    _loaded: true,
    open: function () { els.panel && open(); }, close: function () { els.panel && close(); }, toggle: function () { els.panel && toggle(); },
    send: function (t) { send(String(t)); },
    identify: function (data) { return api('/identify', 'POST', data || {}).then(function (r) { state.visitor = r.visitor; if (r.visitor && (r.visitor.email || r.visitor.phone)) state.emailKnown = true; if (els.panel) status(); }); },
    on: function (ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
