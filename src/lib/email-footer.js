import { readFileSync } from 'node:fs';
import addressparser from 'nodemailer/lib/addressparser/index.js';

const marker = '<!-- possystem.lk-footer -->';
const template = readFileSync(new URL('../../email-footer.html', import.meta.url), 'utf8');
const footer = marker + template.match(/<table\b[\s\S]*<\/table>/i)[0];
const plain = '\n\n--\nPOSSystem.lk | Powered by Applantics (Pvt) Ltd\nSales: 070 524 30 21 | Support: 077 271 8001\nadmin@possystem.lk | https://possystem.lk/\nHead office: 02 UB Wijekoon St, Narammala\nColombo: 101 Horton Pl, Colombo 00700';
const escape = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const esmsTemplate = readFileSync(new URL('../../esms-email-footer.html', import.meta.url), 'utf8');
const attendanceTemplate = readFileSync(new URL('../../attendance-email-footer.html', import.meta.url), 'utf8');
const applanticsTemplate = readFileSync(new URL('../../applantics-email-footer.html', import.meta.url), 'utf8');
const brands = {
  'applantics.com': {
    marker: '<!-- applantics.com-footer -->',
    footer: '<!-- applantics.com-footer -->' + applanticsTemplate.match(/<table\b[\s\S]*<\/table>/i)[0],
    plain: '\n\n--\nApplantics (Pvt) Ltd\n+94 70 524 3021\ncontact@applantics.com | https://applantics.com/\nNo. 2, U.B. Wijekoon Mawatha, Narammala, Sri Lanka',
  },
  'attendancesystem.lk': {
    marker: '<!-- attendancesystem.lk-footer -->',
    footer: '<!-- attendancesystem.lk-footer -->' + attendanceTemplate.match(/<table\b[\s\S]*<\/table>/i)[0],
    plain: '\n\n--\nAttendanceSystem.lk | Powered by Applantics (Pvt) Ltd\nSales: 070 524 3021 | Support: 077 271 8001\nadmin@attendancesystem.lk | https://attendancesystem.lk/\nHead office: 02 UB Wijekoon St, Narammala\nColombo: 101 Horton Pl, Colombo 07',
  },
  'possystem.lk': { marker, footer, plain },
  'e-sms.lk': {
    marker: '<!-- e-sms.lk-footer -->',
    footer: '<!-- e-sms.lk-footer -->' + esmsTemplate.match(/<table\b[\s\S]*<\/table>/i)[0],
    plain: '\n\n--\ne-SMS.lk | Powered by Applantics (Pvt) Ltd\nHotline: 070 139 0139\nsupport@e-sms.lk | https://e-sms.lk/\nU.B. Wijekoon Mawatha, Narammala, Sri Lanka',
  },
};

/** The designed footer for a sender address ({ marker, footer, plain }), or null when its domain has none. */
export function footerFor(address) {
  const domain = /^[^@\s]+@([^@\s]+)$/.exec(String(address || '').trim())?.[1]?.toLowerCase();
  return Object.hasOwn(brands, domain) ? brands[domain] : null;
}

/** Apply to the actual From address, never recipient or display name. */
export function addEmailFooter(mail) {
  const addresses = typeof mail.from === 'string' ? addressparser(mail.from) : [mail.from];
  if (addresses.length !== 1) return mail;
  const brand = footerFor(addresses[0]?.address);
  if (!brand) return mail;
  if (typeof mail.html === 'string' && mail.html.includes(brand.marker)) return mail;
  const html = mail.html || `<div style="white-space:pre-wrap">${escape(mail.text)}</div>`;
  const block = `<div style="margin-top:24px;">${brand.footer}</div>`;
  mail.html = /<\/body\s*>/i.test(html) ? html.replace(/<\/body\s*>/i, () => `${block}</body>`) : html + block;
  if (typeof mail.text === 'string') mail.text += brand.plain;
  return mail;
}

export function footerTransport(transport) {
  const send = transport.sendMail.bind(transport);
  transport.sendMail = (mail, ...args) => send(addEmailFooter(mail), ...args);
  return transport;
}
