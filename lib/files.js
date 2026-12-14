// Shared result-document helpers: type checks and HTTP serving, all routed
// through the storage abstraction so the driver is irrelevant here.

const path = require('path');
const storage = require('../services/storage');

const FILE_TYPES = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

function magicOk(buffer, ext) {
  const head = buffer.subarray(0, 8);
  if (ext === '.pdf') return head.subarray(0, 4).toString('latin1') === '%PDF';
  if (ext === '.docx') return head[0] === 0x50 && head[1] === 0x4b; // zip "PK"
  if (ext === '.doc') {
    return head.equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])); // OLE2
  }
  return false;
}

// Stream a result document to the client, preserving the original filename.
// `flash` + `backUrl` handle the "missing document" case for HTML flows.
async function sendResultFile(req, res, result, { flash, backUrl } = {}) {
  if (!result.file_key) {
    if (flash) { flash(req, 'error', 'No document is attached to this result.'); return res.redirect(backUrl); }
    return res.status(404).json({ error: 'No document attached.' });
  }
  if (!storage.exists(result.file_key)) {
    if (flash) { flash(req, 'error', 'The attached document is missing on the server.'); return res.redirect(backUrl); }
    return res.status(404).json({ error: 'Document missing.' });
  }
  const ext = path.extname(result.file_key).toLowerCase();
  const displayName = result.original_filename || 'result' + ext;
  const asciiName = displayName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_');
  const inline = ext === '.pdf' && req.query.download !== '1';
  res.setHeader('Content-Type', FILE_TYPES[ext] || 'application/octet-stream');
  res.setHeader(
    'Content-Disposition',
    `${inline ? 'inline' : 'attachment'}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(displayName)}`
  );
  await storage.sendToRes(res, result.file_key);
}

module.exports = { FILE_TYPES, magicOk, sendResultFile };
