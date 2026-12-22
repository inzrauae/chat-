import { Server } from 'socket.io';
import { recordPage } from '../services/interests.js';
import { db, now } from '../db/index.js';
import { config } from '../config.js';
import { bus } from '../lib/bus.js';
import { sha256 } from '../lib/crypto.js';
import { userFromToken, SESSION_COOKIE } from '../services/auth.js';
import { resolveMembership } from '../services/orgs.js';
import { getEntitlements } from '../services/entitlements.js';
import * as presence from '../services/presence.js';
import * as files from '../services/files.js';
import * as chat from '../services/chat.js';
import { hit } from '../services/ratelimit.js';
import { isLocalUrl } from '../lib/traffic.js';

/**
 * Realtime layer.
 *   /widget  – visitors. Auth: widget key + visitor token. Rooms: visitor:{id}
 *   /agent   – dashboard users. Auth: session JWT + org id. Rooms: org:{id}, conv:{id}
 * Domain events from the chat service are fanned out to the right rooms only; a room name
 * always embeds the organisation or visitor id, so events never cross tenants.
 * With REDIS_URL set, the Redis adapter lets any number of WebSocket nodes share rooms.
 */
export async function attachRealtime(httpServer) {
  const io = new Server(httpServer, { cors: { origin: true, credentials: true }, maxHttpBufferSize: 1e6, pingInterval: 25000, pingTimeout: 20000 });

  if (config.redisUrl) {
    try {
      const { createAdapter } = await import('@socket.io/redis-adapter');
      const { createClient } = await import('redis');
      const pub = createClient({ url: config.redisUrl }); const sub = pub.duplicate();
      await Promise.all([pub.connect(), sub.connect()]);
      io.adapter(createAdapter(pub, sub));
      const { setRateLimitStore, createRedisStore } = await import('../services/ratelimit.js');
      setRateLimitStore(createRedisStore(pub));
      console.log('[realtime] Redis adapter enabled');
    } catch (e) { console.warn('[realtime] REDIS_URL set but Redis adapter unavailable (npm i @socket.io/redis-adapter redis):', e.message); }
  }

  const widget = io.of('/widget');
  const agent = io.of('/agent');

  // ---------------- visitors
  widget.use(async (socket, next) => {
    try {
      const { key, token } = socket.handshake.auth || {};
      const website = await chat.websiteByKey(key);
      if (!chat.originAllowed(website, socket.handshake.headers.origin)) return next(new Error('origin_not_allowed'));
      const visitor = token ? await db('visitors').where({ token_hash: sha256(token), website_id: website.id }).first() : null;
      if (!visitor) return next(new Error('unknown_visitor'));
      const ent = await getEntitlements(website.org_id);
      const contact = visitor.contact_id ? await db('contacts').where({ id: visitor.contact_id }).first() : null;
      socket.data = { website, visitor, contact, visitorLimit: ent.limits.max_concurrent_visitors };
      next();
    } catch (e) { next(new Error(e.code || 'unauthorized')); }
  });

  // Handlers are attached synchronously so no early client event is lost.
  widget.on('connection', (socket) => {
    const { website, visitor } = socket.data;
    const limit = socket.data.visitorLimit;
    const already = presence.isVisitorOnline(website.id, visitor.id);
    // Visitors beyond the plan's concurrent limit can still chat, but are not live-tracked. Robots and test copies (localhost) are never live-tracked.
    socket.data.tracked = visitor.source !== 'bot' && !isLocalUrl(visitor.current_url) && (already || limit === null || limit === undefined || presence.orgVisitorCount(website.org_id) < limit);
    socket.join(`visitor:${visitor.id}`);
    socket.join(`org:${website.org_id}`);
    if (socket.data.tracked) {
      presence.visitorOnline(website.org_id, website.id, visitor.id, { url: visitor.current_url, title: visitor.current_title });
      // `known` = they told us who they are before (name, email or phone), so the dashboard can alert the team when a customer comes back.
      const c = socket.data.contact;
      agent.to(`org:${website.org_id}`).emit('visitor:online', { visitor_id: visitor.id, website_id: website.id, url: visitor.current_url, title: visitor.current_title,
        name: visitor.name || c?.name || null, known: !!(visitor.name || visitor.email || visitor.phone || c), returning: (visitor.visits || 0) > 1, first: !already });
    }
    socket.emit('ready', { tracked: socket.data.tracked, agents_online: presence.onlineAgentIds(website.org_id).length > 0 });

    socket.on('page', async (p = {}) => {
      if (!(await hit(`vpage:${visitor.id}`, 60)).ok) return;
      const url = String(p.url || '').slice(0, 1000); const title = String(p.title || '').slice(0, 300);
      await db('visitors').where({ id: visitor.id }).update({ current_url: url, current_title: title, page_views: db.raw('page_views + 1'), last_seen_at: now() });
      if (visitor.source !== 'bot') recordPage(visitor, url, title).catch(() => {}); // pages they looked at, for campaign audiences
      if (socket.data.tracked) {
        presence.visitorUpdate(website.id, visitor.id, { url, title });
        agent.to(`org:${website.org_id}`).emit('visitor:page', { visitor_id: visitor.id, url, title });
      }
    });
    socket.on('message', async (m = {}, ack) => {
      try {
        const fresh = await db('visitors').where({ id: visitor.id }).first();
        const attachments = await files.resolveAttachments(website.org_id, { type: 'visitor', id: visitor.id }, Array.isArray(m.attachments) ? m.attachments : []);
        const out = await chat.visitorMessage(website, fresh, { body: typeof m.body === 'string' ? m.body.slice(0, 5000) : '', email: m.email, name: m.name, attachments });
        ack?.({ ok: true, message: out.message, conversation_id: out.conversation.id });
      } catch (e) { ack?.({ ok: false, error: e.message, code: e.code }); }
    });
    socket.on('typing', ({ conversation_id, typing, preview } = {}) => {
      if (conversation_id) agent.to(`org:${website.org_id}`).emit('typing', { conversation_id, who: 'visitor', typing: !!typing, preview: String(preview || '').slice(0, 200) });
    });
    socket.on('disconnect', () => {
      if (socket.data.tracked && presence.visitorOffline(website.id, visitor.id)) {
        agent.to(`org:${website.org_id}`).emit('visitor:offline', { visitor_id: visitor.id, website_id: website.id });
        db('visitors').where({ id: visitor.id }).update({ last_seen_at: now() }).catch(() => {});
      }
    });
  });

  // ---------------- agents
  agent.use(async (socket, next) => {
    try {
      const cookie = socket.handshake.headers.cookie || '';
      const fromCookie = cookie.split(';').map((c) => c.trim().split('=')).find(([k]) => k === SESSION_COOKIE)?.[1];
      const user = await userFromToken(socket.handshake.auth?.token || decodeURIComponent(fromCookie || ''));
      if (!user) return next(new Error('unauthorized'));
      const access = await resolveMembership(user.id, socket.handshake.auth?.org_id);
      if (!access) return next(new Error('forbidden'));
      const ent = await getEntitlements(access.org.id);
      const maxSockets = ent.limits.max_socket_connections;
      if (maxSockets !== null && maxSockets !== undefined && presence.agentSocketCount(access.org.id) >= maxSockets) return next(new Error('connection_quota_exceeded'));
      socket.data = { user, org: access.org, member: { ...access.membership, role: access.role, user_id: user.id } };
      next();
    } catch { next(new Error('unauthorized')); }
  });

  agent.on('connection', (socket) => {
    const { user, org } = socket.data;
    const wasOnline = presence.onlineAgentIds(org.id).includes(user.id);
    presence.agentConnected(org.id, socket.id, user.id);
    socket.join(`org:${org.id}`);
    socket.join(`user:${user.id}`);
    if (!wasOnline) { agent.to(`org:${org.id}`).emit('agent:online', { user_id: user.id }); widget.to(`org:${org.id}`).emit('agents', { online: true }); }

    socket.on('typing', async ({ conversation_id, typing } = {}) => {
      const conv = await db('conversations').where({ id: conversation_id, org_id: org.id }).first();
      if (conv?.visitor_id) widget.to(`visitor:${conv.visitor_id}`).emit('typing', { who: 'agent', typing: !!typing, name: user.name });
    });
    socket.on('disconnect', () => {
      presence.agentDisconnected(org.id, socket.id);
      if (!presence.onlineAgentIds(org.id).includes(user.id)) agent.to(`org:${org.id}`).emit('agent:offline', { user_id: user.id });
    });
  });

  // ---------------- domain events -> rooms
  bus.on('message.created', async ({ orgId, conversation, message }) => {
    agent.to(`org:${orgId}`).emit('message', { conversation, message });
    if (!message.is_internal_note && conversation.visitor_id) {
      const [withAuthor] = await chat.withAuthors([message]);
      widget.to(`visitor:${conversation.visitor_id}`).emit('message', withAuthor);
    }
  });
  bus.on('conversation.created', ({ orgId, conversation }) => agent.to(`org:${orgId}`).emit('conversation:new', conversation));
  bus.on('conversation.updated', ({ orgId, conversation }) => {
    agent.to(`org:${orgId}`).emit('conversation:updated', conversation);
    if (conversation.visitor_id) widget.to(`visitor:${conversation.visitor_id}`).emit('conversation', { id: conversation.id, status: conversation.status });
  });
  bus.on('visitor.invite', ({ orgId, visitorId, message, agent: name }) => {
    widget.to(`visitor:${visitorId}`).emit('invite', { message, agent: name });
    void orgId;
  });
  bus.on('contact.stage', ({ orgId, contact, conversationId }) => agent.to(`org:${orgId}`).emit('pipeline:changed', { ...contact, conversation_id: conversationId }));
  bus.on('website.installed', ({ orgId, websiteId }) => agent.to(`org:${orgId}`).emit('website:installed', { website_id: websiteId }));
  // WhatsApp calls: ringing / answered / ended, to every dashboard of the workspace (wacalls.js).
  bus.on('wacall', ({ orgId, type, call }) => agent.to(`org:${orgId}`).emit('wacall', { type, call }));
  bus.on('notification.created', ({ userId, orgId, notification }) => agent.to(`user:${userId}`).emit('notification', { ...notification, org_id: orgId || null }));

  return io;
}
