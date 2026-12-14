// Storage abstraction for result documents.
//
//   const storage = require('./services/storage');
//   const { fileKey } = await storage.put(buffer, { ext, originalName });
//   const stream  = storage.createReadStream(fileKey);
//   await storage.remove(fileKey);
//
// Drivers:
//   - "local" (default): data/uploads on disk, keys are random hex + ext.
//   - "s3": any S3-compatible object store via @aws-sdk/client-s3. The SDK is
//     required lazily so dev machines don't need it installed. Configure with:
//       STORAGE_DRIVER=s3
//       S3_BUCKET=my-bucket            (required)
//       S3_ENDPOINT=...                (optional, for MinIO/R2/compatible stores)
//       S3_REGION=...  AWS_ACCESS_KEY_ID=...  AWS_SECRET_ACCESS_KEY=...
//       AWS_SDK_LOAD_CONFIG / IAM roles also work — pass no keys for that.

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { UPLOADS_DIR } = require('../db');

const DRIVER = (process.env.STORAGE_DRIVER || 'local').toLowerCase();
const S3_BUCKET = process.env.S3_BUCKET || '';

// ---------------------------------------------------------------- local disk
const local = {
  // Synchronous by design: mirrors buffered writes for all local callers.
  // `await storage.put(...)` still works because awaiting a plain value is fine.
  put(buffer, { ext }) {
    const key = crypto.randomBytes(16).toString('hex') + ext;
    fs.writeFileSync(path.join(UPLOADS_DIR, key), buffer);
    return key;
  },
  exists(fileKey) {
    return fs.existsSync(path.join(UPLOADS_DIR, fileKey));
  },
  createReadStream(fileKey) {
    return fs.createReadStream(path.join(UPLOADS_DIR, fileKey));
  },
  async remove(fileKey) {
    if (!fileKey) return;
    try { fs.unlinkSync(path.join(UPLOADS_DIR, fileKey)); } catch { /* already gone */ }
  },
};

// --------------------------------------------------------------- s3 (lazy)
const s3 = {
  client: null,
  sdk() {
    if (!this.client) {
      // Lazy require: only machines running the s3 driver need the SDK
      const { S3Client } = require('@aws-sdk/client-s3');
      this.client = new S3Client({
        region: process.env.S3_REGION || undefined,
        endpoint: process.env.S3_ENDPOINT || undefined,
        forcePathStyle: Boolean(process.env.S3_ENDPOINT),
      });
    }
    return this.client;
  },
  async put(buffer, { ext }) {
    const { PutObjectCommand } = require('@aws-sdk/client-s3');
    const key = crypto.randomBytes(16).toString('hex') + ext;
    await this.sdk().send(new PutObjectCommand({
      Bucket: S3_BUCKET,
      Key: `results/${key}`,
      Body: buffer,
    }));
    return key;
  },
  async head(fileKey) {
    const { HeadObjectCommand } = require('@aws-sdk/client-s3');
    try {
      await this.sdk().send(new HeadObjectCommand({ Bucket: S3_BUCKET, Key: `results/${fileKey}` }));
      return true;
    } catch {
      return false;
    }
  },
  async get(fileKey) {
    const { GetObjectCommand } = require('@aws-sdk/client-s3');
    const res = await this.sdk().send(new GetObjectCommand({ Bucket: S3_BUCKET, Key: `results/${fileKey}` }));
    return res.Body; // stream-like (sdk v3 returns a Readable)
  },
  async remove(fileKey) {
    if (!fileKey) return;
    const { DeleteObjectCommand } = require('@aws-sdk/client-s3');
    await this.sdk().send(new DeleteObjectCommand({ Bucket: S3_BUCKET, Key: `results/${fileKey}` }));
  },
  createReadStream() {
    // S3 bodies are async iterables; callers serving files should use
    // storage.streamToRes() instead of createReadStream for this driver.
    throw new Error('s3 driver: use storage.sendToRes() instead of createReadStream()');
  },
  async sendToRes(res, fileKey) {
    const body = await this.get(fileKey);
    body.pipe ? body.pipe(res) : res.end(await streamToBuffer(body));
  },
};

async function streamToBuffer(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

const impl = DRIVER === 's3' ? s3 : local;
if (DRIVER === 's3' && !S3_BUCKET) {
  throw new Error('STORAGE_DRIVER=s3 requires S3_BUCKET to be set.');
}

// Driver-agnostic helpers -----------------------------------------------
module.exports = {
  driver: DRIVER,
  async put(buffer, { ext, originalName } = {}) {
    if (!ext) ext = path.extname(originalName || '') || '.bin';
    return impl.put(buffer, { ext: ext.toLowerCase(), originalName });
  },
  exists: (key) => impl.exists(key),
  createReadStream: (key) => impl.createReadStream(key),
  remove: (key) => impl.remove(key),
  // Serve a stored object over HTTP with proper download headers
  async sendToRes(res, fileKey) {
    if (impl.sendToRes && DRIVER === 's3') return impl.sendToRes(res, fileKey);
    return new Promise((resolve, reject) => {
      const stream = impl.createReadStream(fileKey);
      stream.on('error', reject);
      stream.on('end', resolve);
      stream.pipe(res);
    });
  },
};
