import fs from 'node:fs';
import path from 'node:path';

// Minimal .env loader (no dependency). Real environment variables win.
const envFile = path.resolve(process.cwd(), '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}

const env = process.env;
const bool = (v, d = false) => (v === undefined || v === '' ? d : ['1', 'true', 'yes'].includes(String(v).toLowerCase()));

export const config = {
  env: env.NODE_ENV || 'development',
  isProd: env.NODE_ENV === 'production',
  isTest: env.NODE_ENV === 'test',
  port: Number(env.PORT || 3000),
  appUrl: (env.APP_URL || 'http://localhost:3000').replace(/\/$/, ''),
  jwtSecret: env.JWT_SECRET || 'dev-insecure-secret',
  db: {
    client: env.DB_CLIENT || 'sqlite',
    sqliteFile: env.SQLITE_FILE || './data/applantics.sqlite',
    url: env.DATABASE_URL,
  },
  redisUrl: env.REDIS_URL || '',
  platformAdmin: {
    email: env.PLATFORM_ADMIN_EMAIL || '',
    password: env.PLATFORM_ADMIN_PASSWORD || '',
    name: env.PLATFORM_ADMIN_NAME || 'Platform Admin',
  },
  mail: { driver: env.MAIL_DRIVER || 'console', from: env.MAIL_FROM || 'Applantics LiveChat <no-reply@example.com>', smtpUrl: env.SMTP_URL || '' },
  google: { clientId: env.GOOGLE_CLIENT_ID || '', clientSecret: env.GOOGLE_CLIENT_SECRET || '' },
  payments: {
    sandbox: bool(env.PAYMENT_SANDBOX_ENABLED, env.NODE_ENV !== 'production'),
    payhere: { merchantId: env.PAYHERE_MERCHANT_ID || '', secret: env.PAYHERE_MERCHANT_SECRET || '', sandbox: bool(env.PAYHERE_SANDBOX, true) },
    stripe: { secretKey: env.STRIPE_SECRET_KEY || '', webhookSecret: env.STRIPE_WEBHOOK_SECRET || '' },
  },
  telegram: { apiBase: (env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/$/, ''), polling: env.TELEGRAM_POLLING || 'auto' }, // auto: webhook when APP_URL is https, else long polling
  ai: { provider: env.AI_PROVIDER || 'none', anthropicKey: env.ANTHROPIC_API_KEY || '', model: env.AI_MODEL || 'claude-opus-5-5' },
};

if (config.isProd && config.jwtSecret === 'dev-insecure-secret') {
  throw new Error('JWT_SECRET must be set in production');
}
