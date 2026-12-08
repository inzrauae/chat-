import { db } from '../db/index.js';
import { config } from '../config.js';
import { consume, getEntitlements } from './entitlements.js';

/**
 * AI chatbot. Answers visitor questions from the organisation's own knowledge base.
 * Providers:
 *   none      – keyword retrieval over knowledge articles (no external calls, no cost)
 *   anthropic – Claude via the official Anthropic SDK, grounded in the same articles
 * Every call is metered against the org's AI conversation and token allowances.
 */
let client = null;
async function anthropic() {
  if (!client) {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    client = new Anthropic({ apiKey: config.ai.anthropicKey || undefined });
  }
  return client;
}

const words = (s) => String(s || '').toLowerCase().match(/[a-z0-9\u0D80-\u0DFF]{3,}/g) || [];

export async function searchKnowledge(orgId, websiteId, question, limit = 4) {
  const rows = await db('knowledge_articles').where({ org_id: orgId }).andWhere((q) => q.whereNull('website_id').orWhere({ website_id: websiteId }));
  const qw = new Set(words(question));
  return rows.map((r) => ({ ...r, score: words(`${r.title} ${r.title} ${r.body}`).filter((w) => qw.has(w)).length }))
    .filter((r) => r.score > 0).sort((a, b) => b.score - a.score).slice(0, limit);
}

/**
 * Returns { reply, handoff } or null when the bot should stay silent.
 * `history` is [{ sender_type, body }] oldest first.
 */
export async function botReply({ orgId, websiteId, question, history = [], businessName }) {
  const ent = await getEntitlements(orgId);
  if (!ent.features.has('ai_chatbot') || ent.restricted) return null;
  await consume(orgId, 'ai_conversations', 1, { ent }); // throws 402 when the allowance is used up
  const articles = await searchKnowledge(orgId, websiteId, question);

  if (config.ai.provider !== 'anthropic') {
    if (!articles.length) return { reply: "I'm not sure about that — let me connect you with a member of our team.", handoff: true };
    const a = articles[0];
    return { reply: `${a.title}: ${a.body.length > 600 ? `${a.body.slice(0, 600)}…` : a.body}`, handoff: false };
  }

  const kb = articles.map((a, i) => `<article index="${i + 1}" title="${a.title.replace(/"/g, "'")}">\n${a.body}\n</article>`).join('\n');
  const system = `You are the customer support assistant for ${businessName || 'this business'}, chatting with a website visitor.
Answer only from the knowledge base below. Keep replies short (1-4 sentences), friendly and in the visitor's language.
If the knowledge base does not contain the answer, or the visitor asks for a person, reply with exactly: HANDOFF
<knowledge_base>
${kb || '(empty)'}
</knowledge_base>`;
  const messages = history.slice(-10).filter((m) => m.body)
    .map((m) => ({ role: m.sender_type === 'visitor' ? 'user' : 'assistant', content: m.body }));
  if (!messages.length || messages[messages.length - 1].role !== 'user') messages.push({ role: 'user', content: question });
  while (messages.length && messages[0].role !== 'user') messages.shift();

  const ai = await anthropic();
  let response;
  try {
    response = await ai.beta.messages.create({
      model: config.ai.model,
      max_tokens: 2048,
      system,
      messages,
      output_config: { effort: 'low' },               // chat: fast, inexpensive replies
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',                           // re-run on a fallback model if a request is declined
    });
  } catch (err) {
    console.error('[ai] request failed:', err.status || '', err.message);
    return { reply: 'Let me connect you with a member of our team.', handoff: true };
  }
  const tokens = (response.usage?.input_tokens || 0) + (response.usage?.output_tokens || 0);
  await consume(orgId, 'ai_tokens', tokens, { soft: true, ent });
  if (response.stop_reason === 'refusal') return { reply: 'Let me connect you with a member of our team.', handoff: true };
  const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
  if (!text || text === 'HANDOFF' || text.includes('HANDOFF')) return { reply: "I'll connect you with a member of our team.", handoff: true };
  return { reply: text, handoff: false, tokens };
}
