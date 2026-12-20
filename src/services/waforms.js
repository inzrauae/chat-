import { db, fromJson, toJson, now } from '../db/index.js';
import { postMessage, replyParts, postReplyParts, DEFAULT_WIDGET, AUTO_REPLY_ID } from './chat.js';
import { graph, numberForOrg, sendQueued } from './whatsapp.js';
import { upsertCallRequest } from './followup.js';

/**
 * WhatsApp forms (Meta "WhatsApp Flows") in the automatic reply, when a website switches on wa_form_on:
 * - the last part of the automatic reply gets a button that opens the details form: business name and business type;
 * - when the customer submits it: their answers are shown in the chat (and saved on the CRM contact), a demo time goes to Need call,
 *   then form_after_message (e.g. the website link) and form_call_message with a button that opens the call-time form;
 * - the call-time form's answer goes to Need call.
 * The forms are made and published at Meta for each WhatsApp number and language the first time they are needed (one API call each);
 * if that fails the message is sent as plain text, so the customer always gets it.
 */
export const FORM_ID = 'wa_form'; // sender_id of our form messages (the link / call-time messages after the form)
const FORM_VERSION = 2; // 2: without the demo time field // raise when the forms below change: new forms are made at Meta

const T = {
  si: { cta: 'විස්තර දෙන්න', call_cta: 'Time එක දෙන්න', submit: 'යවන්න', business: 'Business එකේ නම', type: 'ව්‍යාපාර වර්ගය', demo: 'Demo එකට free time',
    demo_help: 'උදා: හෙට උදේ 10ට', call: 'Call එකට time එක', call_help: 'උදා: අද හවස 4ට',
    types: ['සුපර් මාර්කට්', 'සිල්ලර කඩය', 'ෆාමසි', 'අවන්හල / කැෆේ', 'හාඩ්වෙයාර්', 'ඇඟලුම් සාප්පුව', 'වෙනත්'] },
  en: { cta: 'Fill in details', call_cta: 'Give a time', submit: 'Send', business: 'Business name', type: 'Business type', demo: 'Free time for a demo',
    demo_help: 'e.g. tomorrow 10 am', call: 'Time for a call', call_help: 'e.g. today 4 pm',
    types: ['Supermarket', 'Grocery / retail shop', 'Pharmacy', 'Restaurant / café', 'Hardware', 'Clothing shop', 'Other'] },
  ta: { cta: 'விவரங்கள் தர', call_cta: 'நேரம் தர', submit: 'அனுப்பு', business: 'Business பெயர்', type: 'வணிக வகை', demo: 'Demo-க்கு நேரம்',
    demo_help: 'எ.கா: நாளை காலை 10', call: 'Call நேரம்', call_help: 'எ.கா: இன்று மாலை 4',
    types: ['சூப்பர் மார்க்கெட்', 'மளிகைக் கடை', 'மருந்தகம்', 'உணவகம் / கஃபே', 'ஹார்ட்வேர்', 'ஆடைக் கடை', 'மற்றவை'] },
};
const TYPE_IDS = ['supermarket', 'retail', 'pharmacy', 'restaurant', 'hardware', 'clothing', 'other'];
const langOf = (l) => (T[l] ? l : 'en');

/** The Flow JSON of a form: 'lead' (3 fields) or 'call' (1 field). */
export function flowJson(kind, lang, title) {
  const t = T[langOf(lang)];
  const input = (name, label, required, help) => ({ type: 'TextInput', name, label, required, 'input-type': 'text', ...(help ? { 'helper-text': help } : {}) });
  const fields = kind === 'lead'
    ? [input('business_name', t.business, true), { type: 'Dropdown', name: 'business_type', label: t.type, required: true, 'data-source': TYPE_IDS.map((id, i) => ({ id, title: t.types[i] })) }]
    : [input('call_time', t.call, true, t.call_help)];
  const payload = Object.fromEntries(fields.map((f) => [f.name, `\${form.${f.name}}`]));
  return { version: '6.0', screens: [{ id: kind === 'lead' ? 'LEAD' : 'CALL', title: String(title || 'Details').slice(0, 30), terminal: true, success: true,
    layout: { type: 'SingleColumnLayout', children: [{ type: 'Form', name: 'form', children: [...fields, { type: 'Footer', label: t.submit, 'on-click-action': { name: 'complete', payload } }] }] } }] };
}

/** The form's id at Meta for this number, language and kind; made and published the first time. Null when it cannot be made. */
export async function ensureFlow(website, conv, kind, lang) {
  const n = await numberForOrg(conv.org_id, conv.whatsapp_id);
  if (!n?.config.waba_id) return null;
  lang = langOf(lang);
  const key = `${n.row.id}:${lang}:${kind}:v${FORM_VERSION}`;
  const fresh = await db('websites').where({ id: website.id }).first('widget_config');
  const cfg = fromJson(fresh?.widget_config, {});
  if (cfg.wa_forms?.[key]) return cfg.wa_forms[key];
  try {
    const r = await graph(n.token, 'POST', `/${n.config.waba_id}/flows`, { name: `${website.name} ${kind} ${lang} v${FORM_VERSION} ${Date.now().toString(36)}`.slice(0, 200), categories: ['LEAD_GENERATION'],
      flow_json: JSON.stringify(flowJson(kind, lang, website.name)), publish: true });
    if (!r.id || r.validation_errors?.length) throw new Error(`Meta did not accept the form: ${JSON.stringify(r.validation_errors || r).slice(0, 300)}`);
    const again = fromJson((await db('websites').where({ id: website.id }).first('widget_config'))?.widget_config, {});
    await db('websites').where({ id: website.id }).update({ widget_config: toJson({ ...again, wa_forms: { ...(again.wa_forms || {}), [key]: r.id }, wa_form_error: null }) });
    return r.id;
  } catch (e) {
    console.error('[forms]', e.message);
    const again = fromJson((await db('websites').where({ id: website.id }).first('widget_config'))?.widget_config, {});
    await db('websites').where({ id: website.id }).update({ widget_config: toJson({ ...again, wa_form_error: String(e.message).slice(0, 300) }) });
    return null;
  }
}

/** Post `text` in the chat and send it on WhatsApp with a button that opens the form (plain text when the form cannot be made). */
async function sendWithForm(conv, website, cfg, { text, kind, lang, senderId, via = 'auto_reply' }) {
  const flowId = await ensureFlow(website, conv, kind, lang);
  const t = T[langOf(lang)];
  const sender = { sender_type: 'bot', sender_id: senderId, sender_name: cfg.agent_name || 'Support team' };
  if (!flowId) return postMessage(conv, { ...sender, body: text, via });
  const cta = kind === 'lead' ? t.cta : t.call_cta;
  const msg = await postMessage(conv, { ...sender, body: `${text}\n\n[📝 ${cta}]`, via: 'auto_reply_form' });
  await sendQueued(conv, msg, { interactive: { type: 'flow', body: { text: text.slice(0, 1024) }, action: { name: 'flow', parameters: {
    flow_message_version: '3', flow_token: `${kind}:${langOf(lang)}:${conv.id}`, flow_id: flowId, flow_cta: cta, flow_action: 'navigate', flow_action_payload: { screen: kind === 'lead' ? 'LEAD' : 'CALL' } } } } });
  return msg;
}

/** Several messages (--- between them) with a form button on the last one: kind 'lead' (details form) or 'call' (call-time box). */
export async function sendPartsWithForm(conv, website, cfg, text, { kind, lang, senderId, via = 'auto_reply' }) {
  const parts = replyParts(text);
  const last = parts.pop();
  if (parts.length) await postReplyParts(conv, parts.join('\n---\n'), { sender_type: 'bot', sender_id: senderId, sender_name: cfg.agent_name || 'Support team', via });
  return last ? sendWithForm(conv, website, cfg, { text: last, kind, lang, senderId, via }) : null;
}
/** The automatic reply with a form on its last part: the details form, or the call-time box when wa_form_kind is 'call'. */
export const sendReplyWithForm = (conv, website, cfg, text, lang) =>
  sendPartsWithForm(conv, website, cfg, text, { kind: cfg.wa_form_kind === 'call' ? 'call' : 'lead', lang, senderId: AUTO_REPLY_ID });

/** A submitted form in an incoming message: { kind, lang, conversationId, answers }, or null. */
export function formReply(m) {
  if (m?.type !== 'interactive' || m.interactive?.type !== 'nfm_reply') return null;
  const data = fromJson(m.interactive.nfm_reply?.response_json, {}) || {};
  const [kind, lang, conversationId] = String(data.flow_token || '').split(':');
  if (!['lead', 'call'].includes(kind)) return null;
  const answers = {};
  for (const k of ['business_name', 'business_type', 'demo_time', 'call_time']) if (data[k] !== undefined && String(data[k]).trim()) answers[k] = String(data[k]).trim().slice(0, 200);
  return { kind, lang: langOf(lang), conversationId, answers };
}
const typeName = (id) => T.en.types[TYPE_IDS.indexOf(id)] || id;
/** How a submitted form shows in the chat (for the team, in English). */
export function formText(m) {
  const f = formReply(m);
  if (!f) return null;
  const a = f.answers;
  if (f.kind === 'call') return `📞 Time for a call: ${a.call_time || '-'}`;
  return [`📝 Business name: ${a.business_name || '-'}`, `Business type: ${typeName(a.business_type) || '-'}`, a.demo_time ? `Free time for a demo: ${a.demo_time}` : null].filter(Boolean).join('\n');
}

/** After a form is submitted: save the answers, Need call, and (details form) the next messages. */
export async function onFormSubmitted(conv, website, f) {
  const cfg = { ...DEFAULT_WIDGET, ...fromJson(website.widget_config, {}) };
  const a = f.answers;
  if (f.kind === 'call') return upsertCallRequest(conv, { add: a.call_time || '(no time)' });
  if (conv.contact_id) {
    const c = await db('contacts').where({ id: conv.contact_id }).first('attributes');
    if (c) await db('contacts').where({ id: conv.contact_id }).update({ attributes: toJson({ ...fromJson(c.attributes, {}), business_name: a.business_name, business_type: typeName(a.business_type) }), updated_at: now() });
  }
  if (a.demo_time) await upsertCallRequest(conv, { add: `Demo: ${a.demo_time} · ${a.business_name || ''} (${typeName(a.business_type) || ''})` });
  const pick = (k) => String({ si: cfg[`${k}_si`], ta: cfg[`${k}_ta`] }[f.lang] || cfg[k] || '').trim();
  const after = pick('form_after_message'); const call = pick('form_call_message');
  if (after) await postMessage(conv, { sender_type: 'bot', sender_id: FORM_ID, sender_name: cfg.agent_name || 'Support team', body: after, via: 'auto_reply' });
  if (call) await sendWithForm(conv, website, cfg, { text: call, kind: 'call', lang: f.lang, senderId: FORM_ID });
  return true;
}
