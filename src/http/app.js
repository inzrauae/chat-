import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { fileForDownload } from '../services/files.js';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { config } from '../config.js';
import { loadUser, errorHandler, Router, requireUser } from './middleware.js';
import authRoutes from './routes/auth.js';
import publicRoutes from './routes/public.js';
import orgRoutes from './routes/orgs.js';
import tenantRoutes from './routes/tenant.js';
import widgetRoutes from './routes/widget.js';
import webhookRoutes from './routes/webhooks.js';
import erpRoutes from './routes/erp.js';
import adminRoutes from './routes/admin.js';
import affiliateRoutes from './routes/affiliate.js';
import apiV1 from './routes/api-v1.js';
import { marketingRouter } from '../web/marketing.js';
import { sandboxSign } from '../services/payments/sandbox.js';
import { settleInvoice, recordFailedPayment } from '../services/billing.js';
import { safeEqual, uuid } from '../lib/crypto.js';
import { badRequest, notFound } from '../lib/errors.js';
import { db } from '../db/index.js';
import { finishConnect } from '../services/googlemeet.js';
import { initTelegram } from '../services/telegram.js';
import { initEmail } from '../services/email.js';
import { initEmailInbox } from '../services/emailinbox.js';
import { initSalesAutomation } from '../services/salesauto.js';
import { initInterests } from '../services/interests.js';
import { initLeadEvents } from '../services/adconversions.js';
import { initWhatsApp } from '../services/whatsapp.js';
import { initWhatsAppCalls } from '../services/wacalls.js';
import { initMetaMessaging } from '../services/metamsg.js';
import { initWaCampaigns } from '../services/wacampaigns.js';

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../public');

export function createApp() {
  initTelegram();
  initEmail();
  initEmailInbox();
  initWhatsApp();
  initWhatsAppCalls(); // customers' WhatsApp calls ring in the dashboard
  initMetaMessaging();
  initWaCampaigns();
  initSalesAutomation();
  initInterests();
  initLeadEvents(); // a website lead → Meta Conversions API
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(helmet({
    contentSecurityPolicy: { directives: {
      defaultSrc: ["'self'"], scriptSrc: ["'self'", "'unsafe-inline'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:', 'https:'],
      connectSrc: ["'self'", 'ws:', 'wss:'], formAction: ["'self'", 'https://sandbox.payhere.lk', 'https://www.payhere.lk'], frameAncestors: ["'self'"],
    } },
    crossOriginResourcePolicy: { policy: 'cross-origin' }, // widget.js is loaded by customer websites
    crossOriginEmbedderPolicy: false,
  }));
  app.use(cookieParser());

  // Webhooks need raw bodies for signature verification: mount before the JSON parser.
  app.use('/api/webhooks', webhookRoutes);
  app.use('/api/erp', erpRoutes);
  // Widget API is public and CORS-enabled for customer websites.
  app.use('/widget/v1', widgetRoutes);

  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: false }));
  app.use(loadUser);

  // Files shared in chats. The random id in the link is the key; files never run as pages (sandbox) and non-media files download.
  app.get('/files/:id/:name', async (req, res) => {
    const f = await fileForDownload(req.params.id);
    if (!f) return res.status(404).send('File not found');
    const inline = /^(image\/(jpeg|png|gif|webp)|application\/pdf|audio\/|video\/)/.test(f.mime);
    res.set({ 'Content-Type': f.mime, 'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'", 'Cache-Control': 'private, max-age=86400', 'X-Robots-Tag': 'noindex' });
    res.sendFile(f.abs);
  });
  // Campaign emails: the open image and counted links (emailtracking.js). Always answer quickly; a bad token just gets the image / a plain page.
  const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  app.get('/e/o/:token', async (req, res) => {
    const { recordOpen } = await import('../services/emailtracking.js');
    await recordOpen(req.params.token).catch(() => false);
    res.set({ 'Content-Type': 'image/gif', 'Cache-Control': 'no-store, no-cache, must-revalidate, private', 'X-Robots-Tag': 'noindex' }).send(GIF);
  });
  app.get('/e/c/:token', async (req, res) => {
    const { recordClick } = await import('../services/emailtracking.js');
    const url = await recordClick(req.params.token, req.query.u).catch(() => null);
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer' });
    if (url) return res.redirect(302, url);
    res.status(400).type('text').send('This link is not valid.');
  });
  // Unsubscribe link of marketing emails: the page (GET) and the mail apps' one-click unsubscribe (POST).
  app.all('/unsubscribe/:token', async (req, res) => {
    const { unsubscribe } = await import('../services/emailcampaigns.js');
    const email = await unsubscribe(req.params.token);
    if (req.method === 'POST') return res.status(email ? 200 : 400).end();
    const esc = (x) => String(x).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
    res.status(email ? 200 : 400).type('html').send(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Unsubscribe</title></head>
<body style="font-family:Arial,Helvetica,sans-serif;background:#f3f6f5;margin:0;padding:60px 16px;color:#1f2937"><div style="max-width:460px;margin:auto;background:#fff;border-radius:14px;padding:32px;text-align:center">
${email ? `<h1 style="font-size:22px;margin:0 0 10px">You are unsubscribed</h1><p style="margin:0;color:#4b5563">${esc(email)} will not receive these emails again.</p>` : '<h1 style="font-size:22px;margin:0 0 10px">This link is not valid</h1><p style="margin:0;color:#4b5563">Please use the unsubscribe link from the email.</p>'}</div></body></html>`);
  });
  app.get('/healthz', async (_req, res) => { await db.raw('select 1'); res.json({ ok: true }); });
  // Google sends the admin back here after "Connect Google" (Google Meet).
  app.get('/api/google/callback', async (req, res, next) => {
    try {
      if (!req.user) return res.redirect('/login');
      const ok = await finishConnect(req.user, { state: req.query.state, code: req.query.code, error: req.query.error });
      if (!ok) return res.status(400).type('text').send('This Google link has expired. Go back to the dashboard: Integrations, Google Meet, and press Connect Google again.');
      res.redirect('/app#/integrations');
    } catch (e) { next(e); }
  });
  app.use('/api/auth', authRoutes);
  app.use('/api/public', publicRoutes);
  app.use('/api/orgs', orgRoutes);       // GET/POST /api/orgs
  app.use('/api/orgs', tenantRoutes);    // /api/orgs/:orgId/...
  if (config.personalMode) {
    // Personal mode: no platform admin panel or affiliate programme.
    app.use(['/api/admin', '/api/affiliate'], (_req, res) => res.status(404).json({ error: { code: 'not_found', message: 'Not found' } }));
  }
  app.use('/api/admin', adminRoutes);
  app.use('/api/affiliate', affiliateRoutes);
  app.use('/api/v1', apiV1);

  // Sandbox checkout completion (simulates the provider's signed webhook).
  const dev = Router();
  dev.post('/sandbox-pay', async (req, res) => {
    const { invoice, sig, ok } = req.body || {};
    if (!config.payments.sandbox || !safeEqual(sig || '', sandboxSign(invoice || ''))) throw badRequest('Invalid sandbox session');
    const inv = await db('invoices').where({ id: invoice }).first();
    if (!inv) throw notFound();
    const pid = `sbx_${uuid()}`;
    if (ok) {
      const r = await settleInvoice(inv.id, { provider: 'sandbox', providerPaymentId: pid, amount: inv.total, currency: inv.currency, eventId: `evt_${pid}` });
      if (r.status !== 'applied') throw badRequest(`Payment not applied: ${r.status}`);
      return res.json({ ok: true });
    }
    await recordFailedPayment({ invoiceId: inv.id, provider: 'sandbox', providerPaymentId: pid, amount: inv.total, currency: inv.currency, reason: 'Card declined (test)', eventId: `evt_${pid}` });
    res.status(402).json({ ok: false, message: 'Card declined (test). Your plan has not changed.' });
  });
  app.use('/api/dev', dev);
  app.use('/api', (_req, res) => res.status(404).json({ error: { code: 'not_found', message: 'Not found' } }));

  // Applantics entry points: go straight to login or the dashboard.
  const home = (user) => (user.platform_role && !config.personalMode ? '/admin' : '/app');
  app.get('/', (req, res) => {
    if (!req.user) return res.redirect('/login');
    return res.redirect(home(req.user));
  });
  app.get('/login', (req, res, next) => {
    if (req.user) return res.redirect(home(req.user));
    next();
  });
  app.get('/signup', (req, res, next) => {
    if (req.user) return res.redirect(home(req.user));
    if (config.personalMode && !req.query.invite) return res.redirect('/login'); // only invited team members may sign up
    next();
  });
  if (config.personalMode) app.get(['/admin', '/r/:code'], (_req, res) => res.redirect('/app'));
  // Application 2 & 3: single-page dashboards
  app.get('/app', requireAppOrLogin, (_req, res) => res.sendFile(path.join(publicDir, 'app.html')));
  app.get('/admin', requireUserOrLogin, (_req, res) => res.sendFile(path.join(publicDir, 'admin.html')));
  // Application 4: the embeddable widget (long cache with revalidation)
  app.get('/widget.js', (_req, res) => { res.set('Cache-Control', 'public, max-age=600, stale-while-revalidate=86400'); /* instant from cache; updates load in the background */ res.sendFile(path.join(publicDir, 'widget.js')); });
  // Files requested with a version (?v=…) never change: browsers keep them for a year and do not re-check.
  app.use(express.static(publicDir, { maxAge: config.isProd ? '1h' : 0, index: false, setHeaders: (res, _p) => { if (res.req.query.v && config.isProd) res.set('Cache-Control', 'public, max-age=31536000, immutable'); } }));
  // Portal only: no public marketing website. Keep auth pages, legal pages and widget/billing helpers.
  app.use((req, res, next) => {
    if (PORTAL_PATHS.has(req.path) || /^\/r\/[^/]+$/.test(req.path)) return next();
    return res.redirect('/login');
  });
  app.use(marketingRouter());

  app.use((req, res) => res.status(404).type('html').send('<h1>Page not found</h1><a href="/">Home</a>'));
  app.use(errorHandler);
  return app;
}

const PORTAL_PATHS = new Set(['/signup', '/login', '/verify-email', '/accept-invite', '/forgot-password', '/reset-password',
  '/privacy', '/terms', '/demo-preview', '/billing/sandbox-checkout']);

function requireUserOrLogin(req, res, next) {
  if (!req.user) return res.redirect('/login?next=/admin');
  if (!req.user.platform_role) return res.status(403).type('html').send('<h1>Platform staff only</h1><a href="/app">Go to your dashboard</a>');
  next();
}
function requireAppOrLogin(req, res, next) {
  if (!req.user) return res.redirect('/login?next=/app');
  next();
}
void requireUser;
