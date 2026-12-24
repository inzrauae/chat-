import http from 'node:http';
import { config } from './config.js';
import { initDb, migrate } from './db/index.js';
import { createApp } from './http/app.js';
import { attachRealtime } from './realtime/socket.js';
import { startWebhookDispatcher } from './services/webhooks.js';
import { seedDefaults } from './db/seed.js';
import { runLifecycleJobs } from './services/lifecycle.js';
import { startTelegramPolling } from './services/telegram.js';
import { startEmailPolling } from './services/emailinbox.js';
import { startAdConversions } from './services/adconversions.js';
import { startDailyReports } from './services/dailyreport.js';
import { startWaCampaigns } from './services/wacampaigns.js';
import { startEmailCampaigns } from './services/emailcampaigns.js';
import { startLeadFinder } from './services/leadfinder.js';
import { startLeadAutopilot } from './services/leadautopilot.js';
import { startEmailVerifier } from './services/emailverifier.js';
import { startGeo } from './services/geo.js';
import { startReminders } from './services/crm.js';
import { startFollowUps } from './services/followup.js';

const db = initDb();
await migrate(db);
await seedDefaults();
const app = createApp();
const server = http.createServer(app);
const io = await attachRealtime(server);
startWebhookDispatcher();
startTelegramPolling(); // only active in local development (no https APP_URL)
startEmailPolling(); // connected email inboxes (IMAP)
startAdConversions(); // Won sales go to the Meta Pixels (Conversions API)
startDailyReports(); // yesterday's numbers in the Telegram groups at 8:00
startWaCampaigns(); // WhatsApp marketing campaigns send in the background
startEmailCampaigns(); // email marketing campaigns send in the background, at each campaign's pace
startLeadFinder(); // lead finder searches run in the background, only while the server is not busy
startLeadAutopilot(); // lead autopilots: next search, new businesses with an email queued in their SES campaign
startEmailVerifier(); // email verifier: checks the addresses of its lists in the background
startGeo(); // visitor location database (downloaded monthly), fills in older visitors
startReminders(); // follow-up reminders: notify the agent when a follow-up is due
startFollowUps(); // WhatsApp: one follow-up when a customer goes quiet after getting the details

// In a single-node setup the web process also runs lifecycle jobs. In production run
// `npm run worker` separately and set RUN_JOBS_IN_WEB=false.
if (process.env.RUN_JOBS_IN_WEB !== 'false') {
  const tick = () => runLifecycleJobs().catch((e) => console.error('[jobs]', e));
  setTimeout(tick, 10000); setInterval(tick, 15 * 60000).unref();
}

server.listen(config.port, () => console.log(`Applantics LiveChat listening on ${config.appUrl} (port ${config.port}, db=${config.db.client})`));
// Clean stop (systemctl restart): close live chat sockets first, otherwise the HTTP server waits for them and the stop times out.
const shutdown = () => {
  setTimeout(() => process.exit(0), 5000).unref();
  io.close(() => db.destroy().finally(() => process.exit(0)));
  server.closeAllConnections?.();
};
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
