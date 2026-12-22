import { pagesOfContacts, contactsUsingWords } from './interests.js';
import { config } from '../config.js';
import { db, toJson, fromJson, now } from '../db/index.js';
import { uuid } from '../lib/crypto.js';
import { badRequest, notFound } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { graph, friendly, waHooks, numberForOrg } from './whatsapp.js';
import { postMessage } from './chat.js';

/**
 * WhatsApp marketing campaigns. A campaign sends one Meta-approved message template from a connected
 * WhatsApp number to an audience of CRM contacts (filtered by tag and website). Sending runs in the
 * background in small batches; Meta's delivery statuses (sent → delivered → read, or failed) and
 * customer replies update the campaign's counts. A customer who replies STOP is unsubscribed from
 * future campaigns (START subscribes again). Meta charges per delivered marketing message, and only
 * approved templates can be sent outside the 24-hour customer-service window.
 */
const BATCH = 25; // messages per tick (a tick runs every few seconds)
const REPLY_WINDOW_DAYS = 7; // a reply within this time counts as a reply to the campaign
const STOP_WORDS = new Set(['STOP', 'UNSUBSCRIBE', 'STOP PROMOTIONS', 'OPT OUT', 'OPTOUT', 'STOP ALL']);
const START_WORDS = new Set(['START', 'SUBSCRIBE', 'OPT IN']);
// Errors that stop the whole campaign until someone fixes the cause, and errors that only mean "slow down".
const CAMPAIGN_ERRORS = new Set([190, 131042, 131048, 132000, 132001, 132015, 132016, 10, 200]);
const THROTTLE_ERRORS = new Set([130429, 131056, 80007, 4, 613]);

/** WhatsApp expects digits with the country code; local numbers (0XXXXXXXXX) get the default country code. */
export function waDigits(phone) {
  const raw = String(phone || '').trim();
  let d = raw.replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  else if (d.startsWith('0')) d = config.whatsapp.countryCode + d.slice(1);
  else if (!raw.startsWith('+') && d.length <= 9) d = config.whatsapp.countryCode + d; // e.g. 771234567
  return d.length >= 8 && d.length <= 15 ? d : null;
}

const publicCampaign = (c) => ({ ...c, variables: fromJson(c.variables, []), audience: fromJson(c.audience, {}) });
async function campaignRow(orgId, id) {
  const c = await db('wa_campaigns').where({ org_id: orgId, id }).first();
  if (!c) throw notFound('Campaign not found');
  return c;
}
async function sender(orgId, integrationId) {
  const n = await numberForOrg(orgId, integrationId);
  if (!n) throw badRequest('Choose one of your connected WhatsApp numbers.');
  return n;
}

// ------------------------------------------------------------------ templates
const placeholders = (text) => [...new Set((String(text || '').match(/\{\{\s*(\d+)\s*\}\}/g) || []).map((x) => Number(x.replace(/\D/g, ''))))].sort((a, b) => a - b);
function templateView(t) {
  const comp = (type) => (t.components || []).find((c) => c.type === type) || null;
  const body = comp('BODY')?.text || '';
  return { name: t.name, language: t.language, status: t.status, category: t.category, rejected_reason: t.rejected_reason || null,
    body, header: comp('HEADER') ? { format: comp('HEADER').format, text: comp('HEADER').text || null } : null, footer: comp('FOOTER')?.text || null,
    buttons: (comp('BUTTONS')?.buttons || []).map((b) => ({ type: b.type, text: b.text, url: b.url || null })), params: placeholders(body).length };
}

/** The message templates of a number's WhatsApp Business Account, as Meta has them (approved, pending and rejected). */
export async function listTemplates(orgId, integrationId) {
  const n = await sender(orgId, integrationId);
  if (!n.config.waba_id) throw badRequest('Add the WhatsApp Business Account ID to this number (Integrations → WhatsApp → Edit) to use templates.');
  try {
    const r = await graph(n.token, 'GET', `/${n.config.waba_id}/message_templates?fields=name,language,status,category,components,rejected_reason&limit=200`);
    return (r.data || []).map(templateView);
  } catch (e) { throw badRequest(friendly(e)); }
}

/** Submit a new template to Meta for approval (usually approved within minutes to a day). */
export async function createTemplate(orgId, input, actor) {
  const n = await sender(orgId, input.integration_id);
  if (!n.config.waba_id) throw badRequest('Add the WhatsApp Business Account ID to this number (Integrations → WhatsApp → Edit) to create templates.');
  const name = String(input.name || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!/^[a-z0-9_]{1,512}$/.test(name)) throw badRequest('Template names use only lowercase letters, numbers and underscores, e.g. new_year_offer.');
  const body = String(input.body || '').trim();
  if (!body || body.length > 1024) throw badRequest('Write the message (up to 1024 characters).');
  const nums = placeholders(body);
  if (nums.some((x, i) => x !== i + 1)) throw badRequest('Number the placeholders in order: {{1}}, {{2}}, {{3}}…');
  const examples = (input.examples || []).map((x) => String(x || '').trim());
  if (examples.length < nums.length || examples.slice(0, nums.length).some((x) => !x)) throw badRequest('Give an example value for every {{placeholder}} (Meta needs them to review the template).');
  const components = [{ type: 'BODY', text: body, ...(nums.length ? { example: { body_text: [examples.slice(0, nums.length)] } } : {}) }];
  if (input.header_text?.trim()) components.unshift({ type: 'HEADER', format: 'TEXT', text: input.header_text.trim().slice(0, 60) });
  if (input.footer?.trim()) components.push({ type: 'FOOTER', text: input.footer.trim().slice(0, 60) });
  if (input.button_text?.trim() && input.button_url?.trim()) {
    if (!/^https:\/\//.test(input.button_url.trim())) throw badRequest('The button link must start with https://');
    components.push({ type: 'BUTTONS', buttons: [{ type: 'URL', text: input.button_text.trim().slice(0, 25), url: input.button_url.trim() }] });
  }
  try {
    const r = await graph(n.token, 'POST', `/${n.config.waba_id}/message_templates`, { name, language: input.language || 'en', category: input.category === 'UTILITY' ? 'UTILITY' : 'MARKETING', components });
    await audit({ orgId, actorId: actor.id, action: 'whatsapp.template_created', targetType: 'integration', targetId: n.row.id, meta: { name } });
    return { id: r.id, name, status: r.status || 'PENDING', category: r.category };
  } catch (e) { throw badRequest(friendly(e)); }
}

// ------------------------------------------------------------------ audience
/**
 * Clean audience filters: websites, lead stages and traffic sources (any of each; empty = all), tags (any),
 * and contacts the user unticked. `website_id` is the older single-website form.
 */
export function normalizeAudience(a = {}) {
  const list = (v, max = 50) => [...new Set((Array.isArray(v) ? v : []).map((x) => String(x).trim()).filter(Boolean))].slice(0, max);
  const websiteIds = list([...(a.website_ids || []), ...(a.website_id ? [a.website_id] : [])]);
  return { website_ids: websiteIds, stages: list(a.stages, 10), sources: list(a.sources, 20), tags: list(a.tags, 20), exclude: list(a.exclude, 20000),
    pages: list(a.pages, 50), words: list(a.words, 20) };
}

/** CRM contacts with a WhatsApp number who have not opted out, matching the filters. One entry per number. */
export async function buildAudience(orgId, audience = {}) {
  const a = normalizeAudience(audience);
  const q = db('contacts').where({ org_id: orgId }).whereNotNull('phone').where('phone', '!=', '');
  if (a.website_ids.length) q.whereIn('website_id', a.website_ids);
  if (a.stages.length) q.whereIn(db.raw("coalesce(stage, 'new')"), a.stages);
  if (a.sources.length) q.whereIn(db.raw("coalesce(source, 'direct')"), a.sources);
  const rows = await q.select('id', 'name', 'phone', 'tags', 'wa_opt_out', 'website_id', 'stage', 'source').orderBy('created_at', 'desc');
  // Anyone who replied STOP on any of their contact records is never messaged.
  const blocked = new Set((await db('contacts').where({ org_id: orgId, wa_opt_out: true }).select('phone')).map((r) => waDigits(r.phone)).filter(Boolean));
  const tags = a.tags.map((t) => t.toLowerCase());
  const exclude = new Set(a.exclude);
  // Interest: pages they opened (any of the picked pages) or words they used (in their messages or pages). Both picked = either.
  const pagesOf = await pagesOfContacts(orgId);
  const saidWords = a.words.length ? await contactsUsingWords(orgId, a.words) : null;
  const wantPages = new Set(a.pages);
  const interested = (id) => (!wantPages.size && !saidWords) || (wantPages.size && (pagesOf.get(id) || []).some((p) => wantPages.has(p))) || (saidWords && saidWords.has(id));
  const out = new Map();
  for (const r of rows) {
    if (r.wa_opt_out || exclude.has(r.id)) continue;
    if (tags.length && !fromJson(r.tags, []).some((t) => tags.includes(String(t).toLowerCase()))) continue;
    if (!interested(r.id)) continue;
    const phone = waDigits(r.phone);
    if (!phone || blocked.has(phone) || out.has(phone)) continue;
    out.set(phone, { contact_id: r.id, phone, name: r.name || null, website_id: r.website_id || null, stage: r.stage || 'new', source: r.source || 'direct', pages: pagesOf.get(r.id) || [] });
  }
  return [...out.values()];
}

/** Paste-in import: one contact per line, "phone, name" (name optional). Updates existing contacts with the same number. */
export async function importContacts(orgId, { text, tags = [], website_id = null }) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length > 5000) throw badRequest('Import up to 5000 numbers at a time.');
  const existing = await db('contacts').where({ org_id: orgId }).whereNotNull('phone').select('id', 'phone', 'tags', 'name');
  const byPhone = new Map(existing.map((c) => [waDigits(c.phone), c]));
  let created = 0; let updated = 0; const invalid = [];
  for (const line of lines) {
    const [p, ...rest] = line.split(/[,;\t]/);
    const phone = waDigits(p);
    if (!phone) { invalid.push(line.slice(0, 60)); continue; }
    const name = rest.join(' ').trim().slice(0, 200) || null;
    const cur = byPhone.get(phone);
    if (cur) {
      const t = [...new Set([...fromJson(cur.tags, []), ...tags])];
      await db('contacts').where({ id: cur.id }).update({ tags: toJson(t), ...(name && !cur.name ? { name } : {}), updated_at: now() });
      cur.tags = toJson(t); updated++;
    } else {
      const row = { id: uuid(), org_id: orgId, website_id, name, phone: `+${phone}`, tags: toJson(tags), attributes: toJson({ source: 'import' }), created_at: now() };
      await db('contacts').insert(row); byPhone.set(phone, row); created++;
    }
  }
  return { created, updated, invalid };
}

// ------------------------------------------------------------------ campaigns
export async function listCampaigns(orgId) {
  return (await db('wa_campaigns').where({ org_id: orgId }).orderBy('created_at', 'desc').limit(200)).map(publicCampaign);
}
export async function getCampaign(orgId, id) {
  const c = await campaignRow(orgId, id);
  const recipients = await db('wa_campaign_recipients').where({ campaign_id: id }).orderByRaw("case status when 'failed' then 0 when 'queued' then 1 else 2 end").orderBy('sent_at', 'desc').limit(300);
  return { campaign: publicCampaign(c), recipients };
}

/** Create a campaign; it starts now, at a scheduled time, or stays a draft. The template is checked with Meta first. */
export async function createCampaign(orgId, input, actor) {
  const n = await sender(orgId, input.integration_id);
  if (!n.row.is_active) throw badRequest('This WhatsApp number is paused. Resume it under Integrations first.');
  if (!input.consent) throw badRequest('Confirm that these contacts agreed to receive WhatsApp messages from you. WhatsApp blocks numbers that message people without permission.');
  const name = String(input.name || '').trim().slice(0, 200);
  if (!name) throw badRequest('Give the campaign a name.');
  const t = (await listTemplates(orgId, n.row.id)).find((x) => x.name === input.template_name && x.language === input.template_language);
  if (!t) throw badRequest('Choose one of this number\'s templates.');
  if (t.status !== 'APPROVED') throw badRequest(`This template is ${String(t.status).toLowerCase()} at Meta. Only approved templates can be sent.`);
  const variables = (input.variables || []).map((v) => String(v ?? '').trim().slice(0, 500));
  if (variables.length < t.params || variables.slice(0, t.params).some((v) => !v)) throw badRequest(`Fill in all ${t.params} value${t.params === 1 ? '' : 's'} for the template's {{placeholders}}.`);
  if (t.header && ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(t.header.format) && !/^https:\/\//.test(input.header_image_url || '')) throw badRequest(`This template has a ${t.header.format.toLowerCase()} header: paste a public https link to the file.`);
  const audience = normalizeAudience(input);
  if (audience.website_ids.length && (await db('websites').where({ org_id: orgId }).whereIn('id', audience.website_ids)).length !== audience.website_ids.length) throw badRequest('Unknown website.');
  let scheduledAt = null;
  if (input.send === 'schedule') {
    const d = new Date(input.scheduled_at || '');
    if (Number.isNaN(d.getTime()) || d.getTime() < Date.now() - 60000) throw badRequest('Choose a date and time in the future.');
    scheduledAt = d.toISOString();
  }
  const row = { id: uuid(), org_id: orgId, integration_id: n.row.id, name, template_name: t.name, template_language: t.language, template_category: t.category,
    template_body: t.body, variables: toJson(variables.slice(0, t.params)), header_image_url: input.header_image_url || null, audience: toJson(audience),
    status: scheduledAt ? 'scheduled' : 'draft', scheduled_at: scheduledAt, created_by: actor.id, created_at: now() };
  await db('wa_campaigns').insert(row);
  await audit({ orgId, actorId: actor.id, action: 'whatsapp.campaign_created', targetType: 'wa_campaign', targetId: row.id, meta: { name, template: t.name } });
  if (input.send === 'now') await startCampaign(orgId, row.id);
  return publicCampaign(await db('wa_campaigns').where({ id: row.id }).first());
}

/** Take a snapshot of the audience and begin sending. */
export async function startCampaign(orgId, id) {
  const c = await campaignRow(orgId, id);
  if (!['draft', 'scheduled'].includes(c.status)) throw badRequest('This campaign has already started.');
  const people = await buildAudience(orgId, fromJson(c.audience, {}));
  if (!people.length) throw badRequest('No contacts match this audience. Contacts need a WhatsApp number and must not have replied STOP.');
  for (let i = 0; i < people.length; i += 200) {
    await db('wa_campaign_recipients').insert(people.slice(i, i + 200).map((p) => ({ id: uuid(), org_id: orgId, campaign_id: id, contact_id: p.contact_id, phone: p.phone, name: p.name, status: 'queued' })));
  }
  await db('wa_campaigns').where({ id }).update({ status: 'sending', total_count: people.length, started_at: now(), last_error: null, updated_at: now() });
  kick();
  return publicCampaign(await db('wa_campaigns').where({ id }).first());
}
export async function setCampaignState(orgId, id, action) {
  const c = await campaignRow(orgId, id);
  const next = { pause: c.status === 'sending' ? 'paused' : null, resume: c.status === 'paused' ? 'sending' : null, cancel: ['draft', 'scheduled', 'sending', 'paused'].includes(c.status) ? 'cancelled' : null }[action];
  if (!next) throw badRequest(`This campaign cannot be ${action === 'pause' ? 'paused' : action === 'resume' ? 'resumed' : 'cancelled'} now.`);
  await db('wa_campaigns').where({ id }).update({ status: next, ...(next === 'cancelled' ? { finished_at: now() } : {}), ...(next === 'sending' ? { last_error: null } : {}), updated_at: now() });
  if (next === 'sending') kick();
  return publicCampaign(await db('wa_campaigns').where({ id }).first());
}
export async function deleteCampaign(orgId, id) {
  const c = await campaignRow(orgId, id);
  if (['sending', 'paused'].includes(c.status)) throw badRequest('Cancel the campaign before deleting it.');
  await db('wa_campaign_recipients').where({ campaign_id: id }).delete();
  await db('wa_campaigns').where({ id }).delete();
}

/** The template text with this recipient's values filled in. */
const firstName = (n) => String(n || '').trim().split(/\s+/)[0] || '';
const fill = (v, r) => String(v).replace(/\{name\}/gi, firstName(r.name) || 'there').replace(/\{full_name\}/gi, r.name || 'there').replace(/\{phone\}/gi, `+${r.phone}`);
export const renderBody = (c, r) => String(c.template_body || '').replace(/\{\{\s*(\d+)\s*\}\}/g, (_, i) => fill(fromJson(c.variables, [])[Number(i) - 1] ?? '', r));

async function sendOne(c, n, r) {
  const params = fromJson(c.variables, []).map((v) => ({ type: 'text', text: fill(v, r).slice(0, 1000) || ' ' }));
  const components = [];
  if (c.header_image_url) {
    const kind = /\.(mp4|3gp)(\?|$)/i.test(c.header_image_url) ? 'video' : /\.(pdf|docx?|xlsx?)(\?|$)/i.test(c.header_image_url) ? 'document' : 'image';
    components.push({ type: 'header', parameters: [{ type: kind, [kind]: { link: c.header_image_url } }] });
  }
  if (params.length) components.push({ type: 'body', parameters: params });
  return graph(n.token, 'POST', `/${n.config.phone_number_id}/messages`, {
    messaging_product: 'whatsapp', recipient_type: 'individual', to: r.phone, type: 'template',
    template: { name: c.template_name, language: { code: c.template_language }, ...(components.length ? { components } : {}) },
  });
}

/** Send the next batch of every running campaign, and start scheduled ones that are due. */
let ticking = false;
export async function runCampaignTick() {
  if (ticking) return; ticking = true;
  try {
    for (const c of await db('wa_campaigns').where({ status: 'scheduled' }).where('scheduled_at', '<=', now())) {
      await startCampaign(c.org_id, c.id).catch(async (e) => db('wa_campaigns').where({ id: c.id }).update({ status: 'cancelled', last_error: String(e.message).slice(0, 500), finished_at: now() }));
    }
    for (const c of await db('wa_campaigns').where({ status: 'sending' })) {
      const n = await numberForOrg(c.org_id, c.integration_id);
      if (!n) { await db('wa_campaigns').where({ id: c.id }).update({ status: 'paused', last_error: 'The WhatsApp number of this campaign was removed.' }); continue; }
      const batch = await db('wa_campaign_recipients').where({ campaign_id: c.id, status: 'queued' }).limit(BATCH);
      if (!batch.length) { await db('wa_campaigns').where({ id: c.id }).update({ status: 'done', finished_at: now(), updated_at: now() }); continue; }
      for (const r of batch) {
        if ((await db('wa_campaigns').where({ id: c.id }).first())?.status !== 'sending') break; // paused or cancelled meanwhile
        try {
          const res = await sendOne(c, n, r);
          await db('wa_campaign_recipients').where({ id: r.id }).update({ status: 'sent', wamid: res.messages?.[0]?.id || null, sent_at: now() });
          await db('wa_campaigns').where({ id: c.id }).increment('sent_count', 1);
        } catch (e) {
          if (CAMPAIGN_ERRORS.has(e.code) || e.status === 401) { await db('wa_campaigns').where({ id: c.id }).update({ status: 'paused', last_error: friendly(e), updated_at: now() }); break; }
          if (THROTTLE_ERRORS.has(e.code)) break; // try again on the next tick
          await db('wa_campaign_recipients').where({ id: r.id }).update({ status: 'failed', error: friendly(e).slice(0, 500), sent_at: now() });
          await db('wa_campaigns').where({ id: c.id }).increment('failed_count', 1);
        }
      }
    }
  } finally { ticking = false; }
}

// ------------------------------------------------------------------ delivery statuses + replies
const RANK = { queued: 0, sent: 1, delivered: 2, read: 3 };
async function onStatus(row, s) {
  if (!s?.id) return;
  const r = await db('wa_campaign_recipients').where({ org_id: row.org_id, wamid: s.id }).first();
  if (!r || r.status === 'failed') return;
  if (s.status === 'failed') {
    const e = s.errors?.[0] || {};
    await db('wa_campaign_recipients').where({ id: r.id }).update({ status: 'failed', error: friendly({ code: e.code, message: e.error_data?.details || e.message || e.title || 'Not delivered' }).slice(0, 500) });
    await db('wa_campaigns').where({ id: r.campaign_id }).increment('failed_count', 1);
    return;
  }
  const to = RANK[s.status]; if (!to || to <= RANK[r.status]) return;
  const patch = { status: s.status, ...(s.status === 'delivered' ? { delivered_at: now() } : {}), ...(s.status === 'read' ? { read_at: now(), delivered_at: r.delivered_at || now() } : {}) };
  await db('wa_campaign_recipients').where({ id: r.id }).update(patch);
  if (RANK[r.status] < RANK.delivered) await db('wa_campaigns').where({ id: r.campaign_id }).increment('delivered_count', 1);
  if (s.status === 'read') await db('wa_campaigns').where({ id: r.campaign_id }).increment('read_count', 1);
}

async function contactsWithPhone(orgId, phone) {
  const rows = await db('contacts').where({ org_id: orgId }).whereNotNull('phone').select('id', 'phone');
  return rows.filter((c) => waDigits(c.phone) === phone).map((c) => c.id);
}

async function onIncoming(row, { phone, text, conversation, created }) {
  const word = String(text || '').trim().toUpperCase().replace(/[.!]+$/, '');
  if (STOP_WORDS.has(word) || START_WORDS.has(word)) {
    const stop = STOP_WORDS.has(word);
    const ids = await contactsWithPhone(row.org_id, phone);
    if (ids.length) await db('contacts').whereIn('id', ids).update({ wa_opt_out: stop, wa_opt_out_at: stop ? now() : null, updated_at: now() });
    await postMessage(conversation, { sender_type: 'system', is_internal_note: true,
      body: stop ? '🚫 This customer replied STOP, so they will not receive WhatsApp marketing campaigns any more. You can still reply to their messages.' : '✅ This customer replied START and will receive WhatsApp campaigns again.' });
  }
  const since = new Date(Date.now() - REPLY_WINDOW_DAYS * 86400000).toISOString();
  const r = await db('wa_campaign_recipients').where({ org_id: row.org_id, phone }).whereIn('status', ['sent', 'delivered', 'read']).where('sent_at', '>=', since).whereNull('replied_at').orderBy('sent_at', 'desc').first();
  if (!r) return;
  await db('wa_campaign_recipients').where({ id: r.id }).update({ replied_at: now() });
  await db('wa_campaigns').where({ id: r.campaign_id }).increment('replied_count', 1);
  if (created) { // show the agent what the customer is replying to
    const c = await db('wa_campaigns').where({ id: r.campaign_id }).first();
    await db('messages').insert({ id: uuid(), org_id: row.org_id, conversation_id: conversation.id, sender_type: 'system', sender_name: 'Campaign', is_internal_note: false,
      body: `📣 Campaign "${c.name}" sent:\n${renderBody(c, r)}`, attachments: toJson([]), created_at: r.sent_at || now() });
    await db('conversations').where({ id: conversation.id }).update({ subject: `Reply to campaign: ${c.name}`.slice(0, 120) });
  }
}

// ------------------------------------------------------------------ wiring
let timer = null;
const kick = () => { if (!config.isTest) setTimeout(() => runCampaignTick().catch((e) => console.error('[campaigns]', e.message)), 50); };
let hooked = false;
export function initWaCampaigns() {
  if (hooked) return; hooked = true;
  waHooks.status.push(onStatus);
  waHooks.incoming.push(onIncoming);
}
/** Background sending (web process only, not in tests). */
export function startWaCampaigns() {
  if (timer || config.isTest) return;
  timer = setInterval(() => runCampaignTick().catch((e) => console.error('[campaigns]', e.message)), 4000);
  timer.unref();
}
