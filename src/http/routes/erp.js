import express from 'express';
import { Router } from '../middleware.js';
import { badRequest } from '../../lib/errors.js';
import * as erp from '../../services/erp.js';

/** Server-to-server API for the Applantics ERP. Mounted before the JSON parser: the signature covers the exact bytes. */
const r = Router();
r.use(express.raw({ type: () => true, limit: '15mb' })); // a 10 MB PDF in base64
const on = (path, fn) => r.post(path, async (req, res) => {
  const conn = await erp.verifyRequest({ id: req.get('x-erp-id'), time: req.get('x-erp-time'), signature: req.get('x-erp-signature'), path, raw: req.body });
  let body; try { body = JSON.parse(req.body.toString('utf8')); } catch { throw badRequest('Invalid JSON'); }
  res.json(await fn(conn, body));
});
on('/hello', erp.hello);
on('/customer', erp.customer);
on('/documents', erp.receiveDocument);
export default r;
