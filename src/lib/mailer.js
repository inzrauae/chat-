import { config } from '../config.js';
import { addEmailFooter } from './email-footer.js';

/** Mail adapter. `console` driver keeps an in-memory outbox (used by tests and dev). */
export const outbox = [];
let transport = null;

async function smtp() {
  if (!transport) {
    const nodemailer = (await import('nodemailer')).default;
    transport = nodemailer.createTransport(config.mail.smtpUrl);
  }
  return transport;
}

export async function sendMail({ to, subject, text, html }) {
  const msg = { from: config.mail.from, to, subject, text, html: html || `<pre style="font-family:inherit">${escapeHtml(text)}</pre>` };
  addEmailFooter(msg);
  if (config.mail.driver === 'smtp' && config.mail.smtpUrl) {
    await (await smtp()).sendMail(msg);
  } else {
    outbox.push({ ...msg, at: new Date().toISOString() });
    if (outbox.length > 500) outbox.shift();
    if (!config.isTest) console.log(`[mail] to=${to} subject="${subject}"\n${text}\n`);
  }
}
export const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
