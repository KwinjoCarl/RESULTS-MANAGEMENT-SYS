// Audit trail helper. Every state-changing action on a result goes through
// here: CREATE, UPDATE, OVERWRITE, DELETE, PUBLISH, UNPUBLISH.
// `metadata` is stored as JSON (before/after values, source route, etc.).

const { db } = require('../db');

function audit(userId, action, targetResultId, metadata) {
  try {
    db.prepare(`
      INSERT INTO audit_logs (user_id, action, target_result_id, metadata, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      userId ?? null,
      action,
      targetResultId ?? null,
      metadata ? JSON.stringify(metadata) : null,
      new Date().toISOString()
    );
  } catch (err) {
    // Auditing must never break the request that triggered it
    console.error('audit log failed:', err);
  }
}

module.exports = { audit };
