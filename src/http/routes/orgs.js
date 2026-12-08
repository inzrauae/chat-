import { z } from 'zod';
import { Router, validate, requireUser } from '../middleware.js';
import { listUserOrgs, createOrganization } from '../../services/orgs.js';
import { db } from '../../db/index.js';

/** Organisation directory for the signed-in user: list + create additional workspaces. */
const r = Router();
r.use(requireUser);
r.get('/', async (req, res) => res.json({ organizations: await listUserOrgs(req.user.id) }));
r.post('/', async (req, res) => {
  const b = validate(z.object({ name: z.string().min(1).max(200), country: z.string().length(2).optional(), industry: z.string().max(80).optional(),
    company_size: z.string().max(20).optional(), timezone: z.string().max(64).optional(), language: z.string().max(10).optional() }), req.body);
  const org = await createOrganization(req.user, b);
  await db('users').where({ id: req.user.id }).update({ last_org_id: org.id });
  res.status(201).json({ organization: { id: org.id, slug: org.slug, name: org.name } });
});
export default r;
