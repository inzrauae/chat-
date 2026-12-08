/**
 * Live presence of visitors and agents. Memory implementation for a single WebSocket node;
 * with REDIS_URL the socket layer uses the Redis adapter and per-node counts are summed via
 * Socket.IO's fetchSockets(), so quotas remain correct across nodes.
 */
const visitorsByWebsite = new Map(); // websiteId -> Map(visitorId -> info)
const agentSockets = new Map();      // orgId -> Map(socketId -> userId)

export function visitorOnline(orgId, websiteId, visitorId, info) {
  if (!visitorsByWebsite.has(websiteId)) visitorsByWebsite.set(websiteId, new Map());
  const m = visitorsByWebsite.get(websiteId);
  const cur = m.get(visitorId);
  m.set(visitorId, { ...info, orgId, websiteId, visitorId, sockets: (cur?.sockets || 0) + 1, since: cur?.since || Date.now() });
}
export function visitorUpdate(websiteId, visitorId, patch) {
  const v = visitorsByWebsite.get(websiteId)?.get(visitorId);
  if (v) Object.assign(v, patch);
}
export function visitorOffline(websiteId, visitorId) {
  const m = visitorsByWebsite.get(websiteId); const v = m?.get(visitorId);
  if (!v) return true;
  v.sockets -= 1;
  if (v.sockets <= 0) { m.delete(visitorId); return true; }
  return false;
}
export function isVisitorOnline(websiteId, visitorId) { return !!visitorsByWebsite.get(websiteId)?.has(visitorId); }
export function orgVisitorCount(orgId) {
  let n = 0;
  for (const m of visitorsByWebsite.values()) for (const v of m.values()) if (v.orgId === orgId) n++;
  return n;
}
export function orgVisitors(orgId) {
  const out = [];
  for (const m of visitorsByWebsite.values()) for (const v of m.values()) if (v.orgId === orgId) out.push(v);
  return out;
}
export function agentConnected(orgId, socketId, userId) {
  if (!agentSockets.has(orgId)) agentSockets.set(orgId, new Map());
  agentSockets.get(orgId).set(socketId, userId);
}
export function agentDisconnected(orgId, socketId) { agentSockets.get(orgId)?.delete(socketId); }
export function agentSocketCount(orgId) { return agentSockets.get(orgId)?.size || 0; }
export function onlineAgentIds(orgId) { return [...new Set(agentSockets.get(orgId)?.values() || [])]; }
export function presenceStats() {
  let visitors = 0; let agents = 0;
  for (const m of visitorsByWebsite.values()) visitors += m.size;
  for (const m of agentSockets.values()) agents += m.size;
  return { visitors, agent_sockets: agents, websites_live: visitorsByWebsite.size };
}
export function resetPresence() { visitorsByWebsite.clear(); agentSockets.clear(); }
