import fs from 'node:fs';
import path from 'node:path';
import { db, now } from '../db/index.js';
import { randomString } from '../lib/crypto.js';
import { badRequest } from '../lib/errors.js';

/**
 * Files shared in chats (photos, PDFs, documents) by visitors and agents.
 * Stored on disk under UPLOAD_DIR (default ./data/uploads/<org>/), served at /files/<id>/<name>: the 32-character random id is the key,
 * so a file link works for the visitor and the team without a login but cannot be guessed.
 */
export const MAX_BYTES = 10 * 1024 * 1024;
const TYPES = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic',
  pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip', mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', wav: 'audio/wav', mp4: 'video/mp4', mov: 'video/quicktime',
};
// Photos must really be photos (checked by their first bytes), so a renamed web page can never pass as an image.
const MAGIC = { 'image/jpeg': [[0xff, 0xd8, 0xff]], 'image/png': [[0x89, 0x50, 0x4e, 0x47]], 'image/gif': [[0x47, 0x49, 0x46, 0x38]], 'image/webp': [[0x52, 0x49, 0x46, 0x46]], 'application/pdf': [[0x25, 0x50, 0x44, 0x46]] };

const dir = () => path.resolve(process.env.UPLOAD_DIR || './data/uploads');
export const ALLOWED_EXTENSIONS = Object.keys(TYPES);

/** The extension this inbox stores a file type under (e.g. 'audio/ogg; codecs=opus' → 'ogg'), or null when it does not take that type. */
export function extensionFor(mime) {
  const m = String(mime || '').split(';')[0].trim().toLowerCase();
  return Object.keys(TYPES).find((ext) => TYPES[ext] === m) || null;
}

/** A clean file name: no folders, no odd characters, keeps the extension. */
function cleanName(name) {
  const base = path.basename(String(name || 'file')).replace(/[\u0000-\u001f<>:"/\\|?*]+/g, '').replace(/\s+/g, ' ').trim();
  return (base || 'file').slice(-120);
}

/** Save an uploaded file. `uploader` = { type: 'visitor' | 'agent', id }. Returns the attachment object stored on messages. */
export async function saveUpload(orgId, uploader, { name, buffer }) {
  if (!buffer?.length) throw badRequest('The file is empty.');
  if (buffer.length > MAX_BYTES) throw badRequest('Files can be up to 10 MB.');
  const fileName = cleanName(name);
  const ext = path.extname(fileName).slice(1).toLowerCase();
  const mime = TYPES[ext];
  if (!mime) throw badRequest('This file type is not supported. Send a photo, PDF, Word, Excel, text, ZIP, audio or video file.');
  const magic = MAGIC[mime];
  if (magic && !magic.some((sig) => sig.every((b, i) => buffer[i] === b))) throw badRequest('This file looks damaged or is not really a ' + ext.toUpperCase() + ' file.');
  const id = randomString(32);
  const rel = path.join(orgId, `${id}.${ext}`);
  fs.mkdirSync(path.join(dir(), orgId), { recursive: true });
  await fs.promises.writeFile(path.join(dir(), rel), buffer);
  const row = { id, org_id: orgId, name: fileName, mime, size: buffer.length, path: rel, uploader_type: uploader.type, uploader_id: uploader.id, created_at: now() };
  await db('files').insert(row);
  return publicFile(row);
}

export const publicFile = (f) => ({ id: f.id, name: f.name, type: f.mime, size: f.size, url: `/files/${f.id}/${encodeURIComponent(f.name)}` });

/**
 * Attachments a message may carry: files this same visitor / this organisation's agents uploaded, looked up by id
 * (never trusting names or links sent by the browser).
 */
export async function resolveAttachments(orgId, uploader, list) {
  const ids = [...new Set((list || []).map((a) => (typeof a === 'string' ? a : a?.id)).filter(Boolean))].slice(0, 10);
  if (!ids.length) return [];
  const q = db('files').where({ org_id: orgId }).whereIn('id', ids);
  if (uploader.type === 'visitor') q.where({ uploader_type: 'visitor', uploader_id: uploader.id });
  else q.where({ uploader_type: 'agent' });
  const rows = await q;
  if (rows.length !== ids.length) throw badRequest('A file could not be found. Please attach it again.');
  return ids.map((id) => publicFile(rows.find((r) => r.id === id)));
}

/** For a file download: the row and its absolute path on disk, or null. */
export async function fileForDownload(id) {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(String(id))) return null;
  const f = await db('files').where({ id }).first();
  if (!f) return null;
  const abs = path.join(dir(), f.path);
  return fs.existsSync(abs) ? { ...f, abs } : null;
}

/** Text form of a message's files, for channels that only carry text, or files a channel cannot take. */
export const filesAsText = (attachments, appUrl) => (attachments || []).map((a) => `📎 ${a.name || 'file'}: ${String(a.url || '').startsWith('http') ? a.url : `${appUrl}${a.url || ''}`}`).join('\n');
