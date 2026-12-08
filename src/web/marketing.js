import express from 'express';
import { db, fromJson } from '../db/index.js';
import { getSetting } from '../lib/settings.js';
import { escapeHtml as e } from '../lib/mailer.js';
import { config } from '../config.js';

/**
 * Application 1 — public marketing website. Server-rendered for speed and SEO.
 * Dynamic content (plans, blog, help centre, docs, status) comes from the database,
 * so nothing commercial is hardcoded here.
 */
export const SOLUTIONS = {
  ecommerce: { title: 'E-commerce', lead: 'Recover abandoned carts and answer product questions before customers leave.', points: ['Proactive campaigns on checkout pages', 'See the cart page each visitor is on', 'Shopify & WooCommerce integrations', 'Conversion radar highlights high-intent shoppers'] },
  saas: { title: 'SaaS & software', lead: 'Turn trial visitors into customers and support users inside your product.', points: ['Identify logged-in users with one line of code', 'Route billing questions to the right department', 'Webhooks and REST API for your stack', 'AI chatbot trained on your docs'] },
  education: { title: 'Education', lead: 'Answer applicants and students instantly, across every campus website.', points: ['Multiple websites, one shared inbox', 'Departments for admissions, finance and IT', 'Offline messages captured by email', 'Multilingual widget'] },
  travel: { title: 'Travel & hospitality', lead: 'Help guests book with confidence, around the clock.', points: ['AI answers common booking questions 24/7', 'WhatsApp integration', 'Agents reply from desktop or mobile', 'Satisfaction ratings after every chat'] },
  agencies: { title: 'Agencies & resellers', lead: 'Run live chat for all your clients from one agency workspace.', points: ['Create isolated client workspaces', 'Assign agents per client', 'White-label branding & custom domains', 'Combined reporting across clients'] },
  realestate: { title: 'Real estate', lead: 'Capture every enquiry from property listings.', points: ['Collect contact details automatically', 'Built-in CRM with conversation history', 'Proactive messages on listing pages', 'Assign leads to agents by area'] },
};
export const INTEGRATIONS = [
  { slug: 'wordpress', name: 'WordPress', desc: 'Add live chat to any WordPress site in a minute.' },
  { slug: 'woocommerce', name: 'WooCommerce', desc: 'Chat with shoppers and see what they are browsing.' },
  { slug: 'shopify', name: 'Shopify', desc: 'Install on your Shopify theme and support customers in real time.' },
  { slug: 'google-tag-manager', name: 'Google Tag Manager', desc: 'Deploy the widget without touching your site code.' },
  { slug: 'whatsapp', name: 'WhatsApp', desc: 'Answer WhatsApp messages from the same inbox. (Business plan)' },
  { slug: 'webhooks', name: 'Webhooks', desc: 'Send conversations and contacts to any system, signed and in real time.' },
  { slug: 'rest-api', name: 'REST API', desc: 'Read conversations, post messages and sync contacts.' },
  { slug: 'zapier', name: 'Zapier', desc: 'Connect to thousands of apps using webhooks.' },
  { slug: 'slack', name: 'Slack', desc: 'Get notified about new chats in your team channel.' },
];

async function layout(title, body, { description = '', active = '', scripts = '' } = {}) {
  const name = await getSetting('platform_name');
  void active; // portal-only layout: no marketing navigation
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${e(title)} · ${e(name)}</title><meta name="description" content="${e(description || `${name} — live chat, AI chatbot and customer messaging for growing businesses.`)}">
<link rel="stylesheet" href="/site.css"><link rel="icon" href="/favicon.svg"></head><body>
<header class="nav"><div class="wrap"><a class="logo" href="/login"><span class="dot"></span>${e(name)}</a></div></header>
<main>${body}</main>
<footer><div class="wrap muted small">© ${new Date().getFullYear()} ${e(name)} · <a href="/privacy">Privacy policy</a> · <a href="/terms">Terms</a></div></footer>
${scripts}<script>const mb=document.querySelector('.menu-btn'),mn=document.getElementById('main-nav');if(mb&&mn){mb.onclick=()=>{const open=mn.classList.toggle('open');mb.setAttribute('aria-expanded',open?'true':'false');mb.textContent=open?'×':'☰'}};</script></body></html>`;
}

const LOGO_SVG = '<svg viewBox="0 0 32 32" aria-hidden="true"><path d="M16 7c-5.5 0-10 3.6-10 8 0 2.4 1.3 4.6 3.4 6.1L8.5 25l4.2-2.2c1 .3 2.1.4 3.3.4 5.5 0 10-3.6 10-8s-4.5-8.2-10-8.2z" fill="#fff"/></svg>';

/** Split-screen login/signup portal page. The form itself is rendered by /auth.js. */
async function authLayout(title, page) {
  const name = await getSetting('platform_name');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${e(title)} · ${e(name)}</title><meta name="robots" content="noindex"><meta name="theme-color" content="#635bff">
<link rel="stylesheet" href="/auth.css"><link rel="icon" href="/favicon.svg">
<link rel="manifest" href="/manifest.webmanifest"><link rel="apple-touch-icon" href="/apple-touch-icon.png"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Applantics Chat"></head><body class="auth-body">
<div class="auth-shell">
<aside class="auth-brand" aria-hidden="true">
  <a class="brand-logo" href="/login" tabindex="-1"><span class="mark">${LOGO_SVG}</span>${e(name)}</a>
  <div>
    <div class="brand-copy"><h2>Every customer conversation, in one place.</h2>
    <p>Answer website chats, Telegram and email from a single inbox. Get alerts the moment a customer writes.</p>
    <ul class="brand-points"><li><span>✓</span>Real-time inbox for your whole team</li><li><span>✓</span>Browser and Telegram notifications</li><li><span>✓</span>AI assistant and canned replies</li></ul></div>
    <div class="chat-preview">
      <div class="chat-head"><div class="av">S</div><div><b>Sarah · Customer</b><small>Online now</small></div></div>
      <div class="bubble in">Hi! Is my order ready for pickup? 📦</div>
      <div class="bubble out">Yes, it's ready! We're open until 7 pm today.</div>
      <div class="bubble in">Perfect, thank you so much! 🙌</div>
      <div class="typing"><i></i><i></i><i></i></div>
    </div>
  </div>
  <div class="brand-foot">© ${new Date().getFullYear()} ${e(name)}</div>
</aside>
<main class="auth-main">
  <a class="mobile-logo" href="/login"><span class="mark">${LOGO_SVG}</span>${e(name)}</a>
  <div class="auth-card" id="auth" data-page="${e(page)}"><p class="muted">Loading…</p></div>
  <div class="auth-legal"><a href="/privacy">Privacy policy</a> · <a href="/terms">Terms</a></div>
</main>
</div>
<script src="/auth.js" defer></script></body></html>`;
}

const md = (s) => e(s || '').split(/\n{2,}/).map((p) => (p.startsWith('## ') ? `<h2>${p.slice(3)}</h2>` : p.startsWith('- ') ? `<ul>${p.split('\n').map((l) => `<li>${l.replace(/^- /, '')}</li>`).join('')}</ul>` : `<p>${p.replace(/\n/g, '<br>')}</p>`)).join('');

export function marketingRouter() {
  const r = express.Router();
  const send = (fn) => async (req, res, next) => { try { res.type('html').send(await fn(req, res)); } catch (err) { next(err); } };

  r.get('/', send(async () => layout('Live chat software for growing businesses', `
  <section class="hero"><div class="wrap two">
  <div><span class="pill">AI-powered customer conversations</span>
  <h1>Turn every website visit into a real conversation.</h1>
  <p class="lead">One beautifully simple inbox for live chat, AI support and proactive sales — built to help modern teams grow customer relationships.</p>
  <div class="actions"><a class="btn lg" href="/signup">Start your free trial</a><a class="btn ghost lg" href="/demo">Explore live demo</a></div>
  <p class="muted small">✓ Free plan &nbsp; ✓ No credit card &nbsp; ✓ 5-minute setup</p></div>
  <div class="mock"><div class="mock-window"><i></i><i></i><i></i></div><div class="mock-layout"><aside class="mock-side"><div class="mock-brand">Acme Support</div><div class="mock-line on"></div><div class="mock-line"></div><div class="mock-line short"></div><div class="mock-line"></div><div class="mock-line short"></div></aside><div class="mock-chat"><div class="mock-chat-head"><span class="online-dot"></span> Maya · Active visitor</div><div class="mock-messages"><div class="msg them">Hi! Can you help me choose the right plan?</div><div class="msg me">Absolutely — how many team members will you have?</div><div class="msg them">About 8. We also need live chat and AI.</div><div class="msg me">The Growth plan is a great fit. I can walk you through it.</div></div><div class="mock-meta">12 visitors online · 3 agents available</div></div></div></div></div></section>
  <div class="wrap trust-row"><span>Built for</span><b>e-commerce</b><b>SaaS</b><b>education</b><b>travel</b><b>real estate</b></div>
  <section class="wrap features"><div class="section-head"><h2>Everything you need to support and sell</h2><p>Bring conversations, automation and customer context together in one focused workspace.</p></div><div class="grid3">
  ${[['💬', 'Real-time live chat', 'Fast, beautiful chat across every website and device.'], ['◉', 'Visitor intelligence', 'Know who is browsing, what they viewed and when to reach out.'], ['✦', 'AI chatbot', 'Answer from your own knowledge base, day or night.'], ['▤', 'Shared team inbox', 'Route, assign and close every conversation without losing context.'], ['↗', 'Proactive campaigns', 'Start the right conversation at the right moment.'], ['⌁', 'Clear analytics', 'Measure response times, satisfaction and team performance.']].map(([i, t, d]) => `<div class="card"><div class="ico">${i}</div><h3>${t}</h3><p>${d}</p></div>`).join('')}
  </section>
<section class="band"><div class="wrap two"><div><h2>One workspace. Many businesses. Many websites.</h2><p class="lead">Run several brands from a single account: each business keeps its own branding, websites and widget — your support team works from one shared inbox.</p><a class="btn" href="/features">Explore features</a></div>
<ol class="steps"><li><b>Sign up</b> and create your workspace</li><li><b>Add your website</b> and customise the widget</li><li><b>Paste the snippet</b> — or use WordPress, Shopify or GTM</li><li><b>Invite your team</b> and start chatting</li></ol></div></section>
<section class="wrap center"><h2>Simple pricing that grows with you</h2><p class="lead">Start free. Upgrade when you need more agents, websites or automation.</p><a class="btn lg" href="/pricing">See pricing</a></section>
`, { active: '/' })));

  r.get('/features', send(async () => layout('Features', `<section class="wrap page"><h1>Everything you need to support and sell</h1>
<div class="grid2">${[
    ['Live chat widget', 'Custom colours, logo, welcome message, position and agent profile. Mobile-ready, loads asynchronously, never slows your site.'],
    ['Real-time visitor monitoring', 'Live list of visitors with current page, referrer, location and visit history. Send proactive invitations in one click.'],
    ['Shared team inbox', 'All websites in one inbox. Assign, transfer, tag, add internal notes and close conversations. Supervisors can take over chats.'],
    ['Departments & routing', 'Route each website to a department and auto-assign to the least busy available agent.'],
    ['Offline messages', 'When nobody is online, visitors leave a message and your team is notified by email.'],
    ['AI chatbot', 'Answers questions from your knowledge base articles, in your visitor’s language, and hands over to a human when unsure.'],
    ['Proactive campaigns', 'Engage visitors by time on page, URL, page views or returning visits.'],
    ['Automation', 'If-this-then-that rules: tag, route, auto-reply, enable the bot, or call a webhook.'],
    ['CRM', 'Contacts are created automatically from conversations, with tags, notes and full history.'],
    ['Analytics', 'Volume, first response time, satisfaction, team performance and chat topic insights.'],
    ['Integrations & API', 'WordPress, WooCommerce, Shopify, GTM, WhatsApp, webhooks and a REST API.'],
    ['Security', 'Strict data isolation between customers, audit logs, role-based access and encrypted transport.'],
  ].map(([t, d]) => `<div class="card"><h3>${t}</h3><p>${d}</p></div>`).join('')}</div>
<p class="center"><a class="btn lg" href="/signup">Start free trial</a></p></section>`, { active: '/features' })));

  r.get('/demo', send(async () => {
    const key = await getSetting('demo_widget_key');
    return layout('Interactive live demo', `<section class="wrap page"><h1>Try it live</h1>
<p class="lead">This page runs the real ${e(await getSetting('platform_name'))} widget. Open the chat bubble in the corner and send a message — the demo assistant answers from a sample knowledge base. Ask about <i>pricing</i>, <i>installation</i> or <i>WordPress</i>.</p>
<div class="grid3"><div class="card"><h3>1. Open the chat</h3><p>Click the bubble at the bottom-right.</p></div><div class="card"><h3>2. Ask a question</h3><p>Try “How do I install the widget?”</p></div><div class="card"><h3>3. See it in the inbox</h3><p>Start a free trial to watch conversations arrive in real time.</p></div></div>
${key ? '' : '<p class="notice">The demo widget is not configured yet. Run <code>npm run seed</code>.</p>'}</section>`,
    { active: '/demo', scripts: key ? `<script async src="/widget.js" data-key="${e(key)}"></script>` : '' });
  }));

  r.get(['/pricing', '/compare'], send(async (req) => layout(req.path === '/compare' ? 'Compare plans' : 'Pricing', `<section class="wrap page">
<h1 class="center">${req.path === '/compare' ? 'Compare plans' : 'Plans for every stage'}</h1>
<div class="center toggles"><select id="cur"></select>
<div class="seg"><button data-i="month" class="on">Monthly</button><button data-i="year">Annual <small>save ~17%</small></button></div></div>
<div id="plans" class="plans">Loading…</div>
<h2 class="center" id="calc">Pricing calculator</h2>
<div class="card calc"><label>Plan <select id="cp"></select></label><label>Extra agents <input id="ca" type="number" min="0" value="0"></label><label>Extra websites <input id="cw" type="number" min="0" value="0"></label><label>AI conversation packs (1,000) <input id="cai" type="number" min="0" value="0"></label><div class="total" id="ct"></div></div>
<h2 class="center">Full comparison</h2><div class="scroll"><table id="cmp" class="cmp"></table></div>
<p class="center muted">Need custom limits, white-label or dedicated infrastructure? <a href="/contact">Talk to sales</a>.</p></section>`,
  { active: '/pricing', scripts: '<script src="/pricing.js" defer></script>' })));

  r.get('/solutions', send(async () => layout('Industry solutions', `<section class="wrap page"><h1>Solutions by industry</h1><div class="grid3">
${Object.entries(SOLUTIONS).map(([k, s]) => `<a class="card link" href="/solutions/${k}"><h3>${s.title}</h3><p>${s.lead}</p></a>`).join('')}</div></section>`, { active: '/solutions' })));
  r.get('/solutions/:slug', send(async (req, res) => {
    const s = SOLUTIONS[req.params.slug];
    if (!s) { res.status(404); return layout('Not found', '<section class="wrap page"><h1>Not found</h1></section>'); }
    return layout(`${s.title} live chat`, `<section class="wrap page"><h1>Live chat for ${s.title.toLowerCase()}</h1><p class="lead">${s.lead}</p><ul class="checks">${s.points.map((p) => `<li>${p}</li>`).join('')}</ul><a class="btn lg" href="/signup">Start free trial</a></section>`, { active: '/solutions' });
  }));
  r.get('/integrations', send(async () => layout('Integrations', `<section class="wrap page"><h1>Integrations</h1><div class="grid3">
${INTEGRATIONS.map((i) => `<a class="card link" href="/integrations/${i.slug}"><h3>${i.name}</h3><p>${i.desc}</p></a>`).join('')}</div></section>`, { active: '/integrations' })));
  r.get('/integrations/:slug', send(async (req, res) => {
    const i = INTEGRATIONS.find((x) => x.slug === req.params.slug);
    const doc = await db('content_items').where({ type: 'integration', slug: req.params.slug, is_published: true }).first();
    if (!i) { res.status(404); return layout('Not found', '<section class="wrap page"><h1>Not found</h1></section>'); }
    return layout(`${i.name} integration`, `<section class="wrap page narrow"><h1>${i.name}</h1><p class="lead">${i.desc}</p>${doc ? md(doc.body) : '<p>Open <b>Websites → Install</b> in your dashboard for step-by-step instructions for this platform.</p>'}<a class="btn" href="/signup">Get started</a></section>`, { active: '/integrations' });
  }));

  // CMS-backed sections
  const listing = (type, title, base, intro) => send(async () => {
    const items = await db('content_items').where({ type, is_published: true }).orderBy(type === 'blog' ? 'published_at' : 'title', type === 'blog' ? 'desc' : 'asc');
    const faqs = type === 'help' ? await db('content_items').where({ type: 'faq', is_published: true }) : [];
    const cats = [...new Set(items.map((i) => i.category || 'General'))];
    return layout(title, `<section class="wrap page"><h1>${title}</h1><p class="lead">${intro}</p>
${type === 'help' ? '<input class="search" id="kbq" placeholder="Search articles…">' : ''}
${cats.map((c) => `<h2>${e(c)}</h2><div class="${type === 'blog' ? 'grid3' : 'kb'}">${items.filter((i) => (i.category || 'General') === c).map((i) => `<a class="${type === 'blog' ? 'card link' : ''}" href="${base}/${i.slug}">${type === 'blog' ? `<h3>${e(i.title)}</h3><p>${e(i.excerpt || '')}</p><small class="muted">${(i.published_at || '').slice(0, 10)}</small>` : e(i.title)}</a>`).join('')}</div>`).join('') || '<p class="muted">Nothing published yet.</p>'}
${faqs.length ? `<h2>Frequently asked questions</h2>${faqs.map((f) => `<details class="faq"><summary>${e(f.title)}</summary>${md(f.body)}</details>`).join('')}` : ''}
</section>`, { active: base, scripts: type === 'help' ? `<script>document.getElementById('kbq').addEventListener('input',function(){const v=this.value.toLowerCase();for(const a of document.querySelectorAll('.kb a'))a.style.display=a.textContent.toLowerCase().includes(v)?'':'none'})</script>` : '' });
  });
  const article = (type, base) => send(async (req, res) => {
    const a = await db('content_items').where({ type, slug: req.params.slug, is_published: true }).first();
    if (!a) { res.status(404); return layout('Not found', '<section class="wrap page"><h1>Article not found</h1></section>'); }
    return layout(a.title, `<article class="wrap page narrow"><a class="muted" href="${base}">← Back</a><h1>${e(a.title)}</h1>${type === 'blog' ? `<p class="muted">${(a.published_at || '').slice(0, 10)}</p>` : ''}${md(a.body)}</article>`, { active: base, description: a.excerpt });
  });
  r.get('/blog', listing('blog', 'Blog', '/blog', 'Guides and ideas for better customer conversations.'));
  r.get('/blog/:slug', article('blog', '/blog'));
  r.get('/help', listing('help', 'Knowledge base', '/help', 'Answers to common questions about setup, billing and features.'));
  r.get('/help/:slug', article('help', '/help'));
  r.get('/docs', listing('doc', 'Documentation', '/docs', 'Installation guides, widget JavaScript API, REST API and webhooks.'));
  r.get('/docs/:slug', article('doc', '/docs'));

  r.get('/status', send(async () => {
    const comps = await db('status_components').orderBy('sort_order');
    const ann = await db('content_items').where({ type: 'announcement', is_published: true }).orderBy('published_at', 'desc').limit(5);
    const ok = comps.every((c) => c.status === 'operational');
    return layout('Service status', `<section class="wrap page narrow"><h1>Service status</h1><div class="status-banner ${ok ? 'ok' : 'warn'}">${ok ? 'All systems operational' : 'Some systems are experiencing issues'}</div>
<ul class="status">${comps.map((c) => `<li><span>${e(c.name)}</span><b class="st-${c.status}">${c.status.replace('_', ' ')}</b>${c.message ? `<small>${e(c.message)}</small>` : ''}</li>`).join('')}</ul>
<h2>Announcements</h2>${ann.map((a) => `<div class="card"><h3>${e(a.title)}</h3><small class="muted">${(a.published_at || '').slice(0, 10)}</small>${md(a.body)}</div>`).join('') || '<p class="muted">No announcements.</p>'}</section>`);
  }));

  const form = (kind, title, intro) => send(async () => layout(title, `<section class="wrap page narrow"><h1>${title}</h1><p class="lead">${intro}</p>
<form class="card form" id="lead-form" data-kind="${kind}">
<label>Name<input name="name" required></label><label>Work email<input name="email" type="email" required></label><label>Company<input name="company"></label><label>Phone<input name="phone"></label><label>How can we help?<textarea name="message" rows="5"></textarea></label><button class="btn">Send</button></form></section>`,
    { scripts: `<script>document.getElementById('lead-form').addEventListener('submit',function(ev){ev.preventDefault();const f=this;const d=Object.fromEntries(new FormData(f));d.kind=f.dataset.kind;fetch('/api/public/leads',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(d)}).then(function(r){f.innerHTML=r.ok?'<h3>Thank you! We will be in touch shortly.</h3>':'<p class="err">Something went wrong. Please try again.</p>'})});</script>` }));
  r.get('/contact', form('sales', 'Contact sales', 'Tell us about your team. We will help you choose the right plan, or design an Enterprise package with custom limits, white-label and dedicated infrastructure.'));
  r.get('/partners', form('partner', 'Partner programme', 'Agencies and resellers can manage client workspaces, use white-label branding and earn recurring revenue. Apply below and our partner team will contact you.'));

  r.get('/affiliates', send(async () => {
    const a = await getSetting('affiliate');
    return layout('Affiliate programme', `<section class="wrap page narrow"><h1>Affiliate programme</h1>
<p class="lead">Earn ${a.default_percent}% commission${a.recurring ? ` on every payment for ${a.recurring_months} months` : ''} for each customer you refer.</p>
<ul class="checks"><li>Unique referral link with ${a.cookie_days}-day tracking</li><li>Coupon-based attribution</li><li>Real-time dashboard of referrals and earnings</li><li>Payouts from USD ${(a.min_payout_usd / 100).toFixed(0)}</li></ul>
<a class="btn lg" href="/app#/affiliate">Apply now</a> <span class="muted">You need a free account to apply.</span></section>`);
  }));

  r.get('/privacy', send(async () => layout('Privacy policy', legal('Privacy policy', [
    ['What we collect', 'Account data you provide (name, email, company), billing details, and the content of conversations processed on behalf of our customers. The chat widget stores an anonymous visitor identifier in the visitor’s browser.'],
    ['Customers’ data', 'For conversations, contacts and visitor data, our customers are the data controllers and we act as processor. Each customer’s data is logically isolated and never shared with other customers.'],
    ['How we use data', 'To provide and secure the service, process payments, send service and lifecycle emails, and improve the product. We do not sell personal data.'],
    ['Sub-processors', 'Hosting, email delivery, payment providers (for example PayHere and international card processors) and, where enabled by the customer, AI model providers.'],
    ['Retention & deletion', 'Chat history is retained according to the customer’s plan. Customers can export their data and request deletion of their workspace at any time from Settings.'],
    ['Your rights', 'You may request access, correction or deletion of your personal data by contacting us.'],
  ]))));
  r.get('/terms', send(async () => layout('Terms and conditions', legal('Terms and conditions', [
    ['Service', 'We provide live chat software as a subscription service. Features and limits depend on your plan.'],
    ['Accounts', 'You are responsible for your workspace, your team members and the content sent through your widget.'],
    ['Subscriptions & billing', 'Paid plans renew automatically each billing period until cancelled. Upgrades take effect immediately with a prorated credit; downgrades take effect at the end of the current period. Unpaid invoices enter a grace period, after which the workspace may be suspended.'],
    ['Free trials', 'Each workspace may use one free trial. At the end of the trial the workspace moves to the Free plan unless a paid plan is purchased.'],
    ['Acceptable use', 'No spam, unlawful content, or attempts to disrupt the service or access other customers’ data. We may apply rate limits to protect the platform.'],
    ['Cancellation', 'You can cancel at any time from Billing. Your data is kept after cancellation according to the retention policy and can be exported.'],
    ['Liability', 'The service is provided “as is” to the extent permitted by law.'],
  ]))));

  // Auth pages (rendered by the dashboard SPA's auth bundle)
  for (const p of ['/signup', '/login', '/verify-email', '/accept-invite', '/forgot-password', '/reset-password']) {
    r.get(p, send(async () => authLayout(p.slice(1).replace('-', ' ').replace(/^\w/, (c) => c.toUpperCase()), p.slice(1))));
  }

  // Onboarding step 9: a test page where a new customer chats with their own widget.
  r.get('/demo-preview', send(async (req) => {
    const key = String(req.query.key || '');
    const w = /^wk_[A-Za-z0-9]+$/.test(key) ? await db('websites').where({ widget_key: key }).first() : null;
    if (!w) return layout('Preview', '<section class="wrap page"><h1>Unknown widget</h1></section>');
    return layout('Widget preview', `<section class="wrap page narrow"><h1>Test page for ${e(w.name)}</h1><p class="lead">This page loads your real widget. Open the chat bubble, send a message as a visitor, and reply from your dashboard inbox.</p><p class="muted">Tip: open your Inbox in another window side by side.</p></section>`,
      { scripts: `<script async src="/widget.js" data-key="${e(key)}"></script>` });
  }));

  // Referral links: /r/:code sets an attribution cookie, then lands on signup.
  r.get('/r/:code', async (req, res, next) => {
    try {
      const a = await getSetting('affiliate');
      const aff = await db('affiliates').where({ code: req.params.code, status: 'approved' }).first();
      if (aff) res.cookie('al_ref', aff.code, { maxAge: a.cookie_days * 86400000, httpOnly: true, sameSite: 'lax', secure: config.isProd });
      res.redirect('/signup');
    } catch (err) { next(err); }
  });

  // Sandbox payment page (development / demos only)
  r.get('/billing/sandbox-checkout', send(async (req) => {
    const inv = await db('invoices').where({ id: String(req.query.invoice || '') }).first();
    if (!inv || !config.payments.sandbox) return layout('Checkout', '<section class="wrap page"><h1>Invalid checkout</h1></section>');
    const lines = fromJson(inv.lines, []);
    return layout('Sandbox checkout', `<section class="wrap page narrow"><div class="card"><span class="pill">Sandbox — no real money moves</span><h1>Pay ${e(inv.number)}</h1>
<table class="cmp">${lines.map((l) => `<tr><td>${e(l.description)}</td><td class="r">${(l.amount / 100).toFixed(2)}</td></tr>`).join('')}<tr><th>Total</th><th class="r">${e(inv.currency)} ${(inv.total / 100).toFixed(2)}</th></tr></table>
<p><button class="btn" id="pay">Pay with test card</button> <button class="btn ghost" id="fail">Simulate declined card</button></p><p id="out" class="muted"></p></div></section>`,
    { scripts: `<script>const q=new URLSearchParams(location.search);async function go(ok){document.getElementById('out').textContent='Processing…';const r=await fetch('/api/dev/sandbox-pay',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({invoice:q.get('invoice'),sig:q.get('sig'),ok})});const j=await r.json();if(ok&&r.ok)location.href=q.get('return')||'/app#/billing';else document.getElementById('out').textContent=j.message||'Payment declined.'}document.getElementById('pay').onclick=()=>go(true);document.getElementById('fail').onclick=()=>go(false);</script>` });
  }));

  return r;
}

function legal(title, sections) {
  return `<section class="wrap page narrow"><h1>${title}</h1><p class="muted">Last updated ${new Date().toISOString().slice(0, 10)}. This template must be reviewed by your legal advisor before publication.</p>${sections.map(([h, t]) => `<h2>${h}</h2><p>${t}</p>`).join('')}</section>`;
}
export { layout };
