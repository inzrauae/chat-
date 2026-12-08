import { z } from 'zod';
import { Router, validate, requireUser } from '../middleware.js';
import * as aff from '../../services/affiliates.js';

const r = Router();
r.use(requireUser);
r.get('/', async (req, res) => res.json({ dashboard: await aff.affiliateDashboard(req.user.id) }));
r.post('/apply', async (req, res) => {
  const b = validate(z.object({ website: z.string().max(500).optional(), application: z.object({ audience: z.string().max(2000).optional(), promotion: z.string().max(2000).optional() }).optional(),
    payout_details: z.record(z.string().max(500)).optional() }), req.body);
  res.status(201).json({ affiliate: await aff.applyAffiliate(req.user, b) });
});
r.post('/payouts', async (req, res) => res.status(201).json({ payout: await aff.requestPayout(req.user.id) }));
export default r;
