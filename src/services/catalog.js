/**
 * Catalogue of every entitlement the platform understands.
 * Plans store their own values in the database; this file only describes the keys
 * (for validation and for the admin plan editor) and provides *editable* seed data.
 * Controllers never check plan names — they ask the entitlement engine for a key.
 */

export const LIMITS = {
  max_client_workspaces: { label: 'Client workspaces (agency)', unit: 'count' },
  max_businesses: { label: 'Businesses', unit: 'count' },
  max_websites: { label: 'Websites', unit: 'count' },
  max_agents: { label: 'Team members', unit: 'count' },
  max_concurrent_visitors: { label: 'Concurrent tracked visitors', unit: 'count' },
  monthly_conversations: { label: 'Conversations / month', unit: 'monthly', metric: 'conversations' },
  history_retention_days: { label: 'Chat history retention (days)', unit: 'days' },
  max_campaigns: { label: 'Proactive campaigns', unit: 'count' },
  monthly_api_calls: { label: 'API calls / month', unit: 'monthly', metric: 'api_calls' },
  monthly_ai_conversations: { label: 'AI conversations / month', unit: 'monthly', metric: 'ai_conversations' },
  monthly_ai_tokens: { label: 'AI tokens / month', unit: 'monthly', metric: 'ai_tokens' },
  storage_mb: { label: 'File storage (MB)', unit: 'total', metric: 'storage_bytes', scale: 1024 * 1024 },
  monthly_automation_runs: { label: 'Automation executions / month', unit: 'monthly', metric: 'automation_runs' },
  monthly_notifications: { label: 'Notifications / month', unit: 'monthly', metric: 'notifications' },
  monthly_emails: { label: 'Emails sent / month', unit: 'monthly', metric: 'emails' },
  max_departments: { label: 'Departments', unit: 'count' },
  max_webhooks: { label: 'Webhooks', unit: 'count' },
  max_automations: { label: 'Automation rules', unit: 'count' },
  max_attachment_mb: { label: 'Attachment size (MB)', unit: 'size' },
  api_rate_per_minute: { label: 'API requests / minute', unit: 'rate' },
  max_socket_connections: { label: 'Agent WebSocket connections', unit: 'count' },
};

/** Monthly metric -> limit key. */
export const METRIC_LIMIT = Object.fromEntries(
  Object.entries(LIMITS).filter(([, v]) => v.metric).map(([k, v]) => [v.metric, k]),
);

export const FEATURES = {
  basic_widget: 'Chat widget',
  push_notifications: 'Push notifications',
  basic_reports: 'Basic reports',
  team_reports: 'Team performance reports',
  topic_insights: 'Chat topic insights',
  advanced_reporting: 'Advanced reporting',
  conversion_radar: 'Conversion radar',
  chat_supervision: 'Chat supervision',
  chat_takeover: 'Chat takeover',
  canned_responses: 'Shared canned responses',
  campaigns: 'Proactive campaigns',
  automation: 'Automation',
  advanced_automation: 'Advanced automation',
  ai_chatbot: 'AI chatbot',
  api_access: 'API access',
  webhooks: 'Webhooks',
  ecommerce: 'E-commerce integration',
  whatsapp: 'WhatsApp integration',
  remove_branding: 'Remove platform branding',
  custom_branding: 'Custom branding',
  white_label: 'White-label',
  custom_domains: 'Custom domains',
  agency: 'Agency / client workspaces',
  advanced_integrations: 'Advanced integrations',
  dedicated_infrastructure: 'Dedicated infrastructure options',
  priority_support: 'Priority support',
  data_export: 'Data export',
};

const ESSENTIAL_FEATURES = ['basic_widget', 'push_notifications', 'basic_reports', 'campaigns', 'automation', 'api_access', 'data_export', 'ai_chatbot'];
const PROFESSIONAL_FEATURES = [...ESSENTIAL_FEATURES, 'chat_supervision', 'chat_takeover', 'canned_responses', 'team_reports', 'topic_insights', 'conversion_radar', 'ecommerce', 'remove_branding', 'webhooks'];
const BUSINESS_FEATURES = [...PROFESSIONAL_FEATURES, 'advanced_automation', 'whatsapp', 'advanced_reporting', 'custom_branding'];
const ENTERPRISE_FEATURES = [...BUSINESS_FEATURES, 'white_label', 'custom_domains', 'advanced_integrations', 'dedicated_infrastructure', 'priority_support', 'agency'];

const base = {
  max_client_workspaces: 0, max_departments: 1, max_webhooks: 0, max_automations: 0, max_attachment_mb: 5,
  monthly_ai_conversations: 0, monthly_ai_tokens: 0, storage_mb: 100, monthly_automation_runs: 0,
  monthly_notifications: 1000, monthly_emails: 500, api_rate_per_minute: 30, max_socket_connections: 5,
};

/** Demonstration packages from the commercial specification. All values are editable in Super Admin. */
export const SEED_PLANS = [
  {
    code: 'free', name: 'Free', is_free: true, sort_order: 0, description: 'Get started with live chat on one website.',
    features: ['basic_widget', 'data_export'],
    limits: { ...base, max_businesses: 1, max_websites: 1, max_agents: 1, max_concurrent_visitors: 20, monthly_conversations: 100, history_retention_days: 14, max_campaigns: 0, monthly_api_calls: 0 },
    highlights: ['1 website', '1 agent', '20 concurrent tracked visitors', '100 conversations per month', '14 days chat history', 'Basic widget', 'Applantics branding'],
    prices: [],
  },
  {
    code: 'essential', name: 'Essential', sort_order: 1, trial_days: 14, description: 'For small teams answering customers every day.',
    features: ESSENTIAL_FEATURES,
    limits: { ...base, max_businesses: 1, max_websites: 1, max_agents: 3, max_concurrent_visitors: 100, monthly_conversations: null, history_retention_days: 90, max_campaigns: 5, monthly_api_calls: 5000, max_departments: 2, max_automations: 5, monthly_automation_runs: 2000, monthly_ai_conversations: 100, monthly_ai_tokens: 200000, storage_mb: 1024, api_rate_per_minute: 60, max_socket_connections: 15 },
    highlights: ['1 website', '3 agents', '100 concurrent tracked visitors', 'Unlimited conversations', '90 days chat history', '5 proactive campaigns', '5,000 monthly API calls', 'Basic reports', 'Push notifications'],
    prices: { USD: 1900, LKR: 570000 },
  },
  {
    code: 'professional', name: 'Professional', sort_order: 2, trial_days: 14, description: 'Supervision, insights and e-commerce for growing teams.',
    features: PROFESSIONAL_FEATURES,
    limits: { ...base, max_businesses: 1, max_websites: 3, max_agents: 10, max_concurrent_visitors: 400, monthly_conversations: null, history_retention_days: null, max_campaigns: 30, monthly_api_calls: 20000, max_departments: 5, max_webhooks: 5, max_automations: 20, monthly_automation_runs: 10000, monthly_ai_conversations: 500, monthly_ai_tokens: 1000000, storage_mb: 5120, max_attachment_mb: 10, api_rate_per_minute: 120, max_socket_connections: 50 },
    highlights: ['Everything in Essential', '3 websites', '10 agents', 'Chat supervision & takeover', 'Shared canned responses', 'Unlimited chat history', '400 concurrent tracked visitors', '30 proactive campaigns', 'Team performance reports', 'Chat topic insights', '20,000 monthly API calls', 'Conversion radar', 'E-commerce integration', 'Remove platform branding'],
    prices: { USD: 4900, LKR: 1470000 },
  },
  {
    code: 'business', name: 'Business', sort_order: 3, trial_days: 14, description: 'Multiple brands, WhatsApp and advanced automation.',
    features: BUSINESS_FEATURES,
    limits: { ...base, max_businesses: 5, max_websites: 10, max_agents: 25, max_concurrent_visitors: 1000, monthly_conversations: null, history_retention_days: null, max_campaigns: 100, monthly_api_calls: 100000, max_departments: 20, max_webhooks: 20, max_automations: 100, monthly_automation_runs: 50000, monthly_ai_conversations: 2000, monthly_ai_tokens: 5000000, storage_mb: 20480, max_attachment_mb: 20, api_rate_per_minute: 300, max_socket_connections: 150 },
    highlights: ['Everything in Professional', '5 businesses', '10 websites', '25 agents', '1,000 concurrent tracked visitors', '100 proactive campaigns', '100,000 monthly API calls', 'Advanced automation', 'WhatsApp integration', 'Advanced reporting', 'Custom branding'],
    prices: { USD: 14900, LKR: 4470000 },
  },
  {
    code: 'enterprise', name: 'Enterprise', sort_order: 4, contact_sales: true, description: 'Custom limits, white-label and dedicated infrastructure.',
    features: ENTERPRISE_FEATURES,
    limits: { ...base, max_client_workspaces: 50, max_businesses: 50, max_websites: 100, max_agents: 200, max_concurrent_visitors: 10000, monthly_conversations: null, history_retention_days: null, max_campaigns: null, monthly_api_calls: 1000000, max_departments: null, max_webhooks: 100, max_automations: null, monthly_automation_runs: 500000, monthly_ai_conversations: 20000, monthly_ai_tokens: 50000000, storage_mb: 102400, max_attachment_mb: 50, api_rate_per_minute: 1000, max_socket_connections: 1000 },
    highlights: ['Everything in Business', 'Custom business, website & agent limits', 'Custom visitor capacity & API limits', 'Dedicated infrastructure options', 'White-label & custom domains', 'Advanced integrations', 'Configurable AI allowance', 'Priority support'],
    prices: { USD: 49900, LKR: 14970000 },
  },
  {
    code: 'internal', name: 'Internal', sort_order: 99, is_public: false, is_internal: true, description: 'Private subscription for platform-owned businesses. No payments. Assigned by Platform Super Admin only.',
    features: Object.keys(FEATURES),
    limits: { ...base, max_client_workspaces: 0, max_businesses: 10, max_websites: 20, max_agents: 50, max_concurrent_visitors: 2000, monthly_conversations: null, history_retention_days: null, max_campaigns: null, monthly_api_calls: 200000, max_departments: null, max_webhooks: 50, max_automations: null, monthly_automation_runs: 100000, monthly_ai_conversations: 5000, monthly_ai_tokens: 10000000, storage_mb: 51200, max_attachment_mb: 25, api_rate_per_minute: 600, max_socket_connections: 300 },
    highlights: ['No subscription payments', 'All core features', 'Multiple businesses', 'Shared support team', 'Configurable resource limits'],
    prices: [],
  },
];

export const SEED_ADDONS = [
  { code: 'extra_agent', name: 'Additional agent', kind: 'recurring', limit_increments: { max_agents: 1, max_socket_connections: 5 }, prices: { USD: 1500, LKR: 450000 } },
  { code: 'extra_website', name: 'Additional website', kind: 'recurring', limit_increments: { max_websites: 1 }, prices: { USD: 1000, LKR: 300000 } },
  { code: 'ai_credits_1000', name: '1,000 AI conversations', kind: 'one_time', limit_increments: { monthly_ai_conversations: 1000, monthly_ai_tokens: 2000000 }, prices: { USD: 2000, LKR: 600000 } },
];
