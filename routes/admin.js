const express = require('express');
const { db } = require('../db');
const { requireRole, asyncHandler } = require('../lib/auth');
const { flash } = require('../lib/flash');
const { audit } = require('../lib/audit');
const { sendResultFile } = require('../lib/files');

const router = express.Router();

const SEMESTERS = ['Semester 1', 'Semester 2'];
const PER_PAGE = 20;
const AUDIT_LIMIT = 100;

router.get('/', requireRole('admin'), (req, res) => {
  const { student, subject, semester, academic_year: year, status } = req.query;

  const SORTABLE = {
    reg_number: 'u.reg_number',
    lecturer: 'lu.surname',
    subject: 's.code',
    academic_year: 'r.academic_year',
    semester: 'r.semester',
    marks: 'r.marks',
    status: 'r.status',
    updated_at: 'r.updated_at',
  };
  const sortCol = SORTABLE[req.query.sort] || 'r.updated_at';
  const sortDir = req.query.dir === 'asc' ? 'ASC' : 'DESC';

  let where = ' WHERE 1 = 1';
  const params = [];
  if (student) { where += ' AND r.student_id = ?'; params.push(student); }
  if (subject) { where += ' AND r.subject_id = ?'; params.push(subject); }
  if (semester) { where += ' AND r.semester = ?'; params.push(semester); }
  if (year) { where += ' AND r.academic_year = ?'; params.push(year); }
  if (status === 'Draft' || status === 'Published') { where += ' AND r.status = ?'; params.push(status); }

  const baseFrom = `
    FROM results r
    JOIN subjects s  ON s.id  = r.subject_id
    JOIN users u     ON u.id  = r.student_id
    JOIN users lu    ON lu.id = r.lecturer_id
  `;

  const total = db.prepare(`SELECT COUNT(*) AS n ${baseFrom}${where}`).get(...params).n;
  const pages = Math.max(1, Math.ceil(total / PER_PAGE));
  const pageNum = Math.min(Math.max(parseInt(req.query.page, 10) || 1, 1), pages);

  const results = db.prepare(`
    SELECT r.id, r.marks, r.grade, r.semester, r.academic_year, r.status, r.updated_at,
           r.file_key, r.original_filename,
           s.code AS subject_code, s.name AS subject_name,
           u.name AS student_name, u.surname AS student_surname, u.reg_number,
           lu.name AS lecturer_name, lu.surname AS lecturer_surname
    ${baseFrom}${where}
    ORDER BY ${sortCol} ${sortDir}, r.id DESC
    LIMIT ? OFFSET ?
  `).all(...params, PER_PAGE, (pageNum - 1) * PER_PAGE);

  const buildUrl = (overrides) => {
    const qs = new URLSearchParams();
    const merged = {
      student: student || '', subject: subject || '', semester: semester || '',
      academic_year: year || '', status: status || '',
      sort: req.query.sort || '', dir: req.query.dir || '', page: pageNum,
      ...overrides,
    };
    for (const [k, v] of Object.entries(merged)) if (v) qs.set(k, v);
    const str = qs.toString();
    return '/admin' + (str ? `?${str}` : '') + '#results';
  };

  const distinct = (col) => db.prepare(
    `SELECT DISTINCT ${col} AS v FROM results ORDER BY v DESC`
  ).all().map((r) => r.v);

  const auditLogs = db.prepare(`
    SELECT a.id, a.action, a.target_result_id, a.metadata, a.created_at,
           u.username AS actor
    FROM audit_logs a
    LEFT JOIN users u ON u.id = a.user_id
    ORDER BY a.created_at DESC, a.id DESC
    LIMIT ?
  `).all(AUDIT_LIMIT);

  const reports = db.prepare(`
    SELECT dr.id, dr.message, dr.status, dr.created_at, dr.result_id,
           s.code AS subject_code, u.reg_number, u.name AS student_name, u.surname AS student_surname
    FROM discrepancy_reports dr
    JOIN results r ON r.id = dr.result_id
    JOIN subjects s ON s.id = r.subject_id
    JOIN users u ON u.id = dr.student_id
    WHERE dr.status = 'open'
    ORDER BY dr.created_at DESC
  `).all();

  res.render('admin/dashboard', {
    title: 'Admin Dashboard',
    stats: {
      results: db.prepare('SELECT COUNT(*) AS n FROM results').get().n,
      students: db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'student'").get().n,
      lecturers: db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'lecturer'").get().n,
      drafts: db.prepare("SELECT COUNT(*) AS n FROM results WHERE status = 'Draft'").get().n,
    },
    results,
    total,
    page: pageNum,
    pages,
    sortUrl: (col) => buildUrl({
      sort: col,
      dir: req.query.sort === col && req.query.dir !== 'asc' ? 'asc' : 'desc',
      page: 1,
    }),
    pageUrl: (p) => buildUrl({ page: p }),
    activeSort: { col: req.query.sort || 'updated_at', dir: sortDir.toLowerCase() },
    auditLogs,
    auditLimit: AUDIT_LIMIT,
    reports,
    assignments: db.prepare(`
      SELECT sa.id, s.code, s.name AS subject_name, u.id AS lecturer_id,
             u.name AS lecturer_name, u.surname AS lecturer_surname
      FROM subject_assignments sa
      JOIN subjects s ON s.id = sa.subject_id
      JOIN users u ON u.id = sa.lecturer_id
      ORDER BY s.code, u.surname
    `).all(),
    lecturers: db.prepare("SELECT id, name, surname FROM users WHERE role = 'lecturer' ORDER BY surname").all(),
    subjects: db.prepare('SELECT * FROM subjects ORDER BY code').all(),
    semesters: SEMESTERS,
    semesterOptions: distinct('semester'),
    yearOptions: distinct('academic_year'),
    statusOptions: ['Draft', 'Published'],
    filters: {
      student: student || '', subject: subject || '', semester: semester || '',
      academic_year: year || '', status: status || '',
    },
  });
});

// ------------------------------------------------- publish / unpublish / delete
router.post('/results/:id/status', requireRole('admin'), (req, res) => {
  const result = db.prepare('SELECT * FROM results WHERE id = ?').get(req.params.id);
  if (!result) { flash(req, 'error', 'Result not found.'); return res.redirect('/admin'); }
  const status = req.body.status === 'Published' ? 'Published' : 'Draft';
  db.prepare('UPDATE results SET status = ?, updated_at = ? WHERE id = ?')
    .run(status, new Date().toISOString(), result.id);
  audit(res.locals.user.id, status === 'Published' ? 'PUBLISH' : 'UNPUBLISH', result.id, {
    before: { status: result.status }, after: { status }, by: 'admin',
  });
  flash(req, 'success', `Result ${status === 'Published' ? 'published' : 'moved to drafts'}.`);
  res.redirect('/admin#results');
});

router.post('/results/:id/delete', requireRole('admin'), (req, res) => {
  const result = db.prepare('SELECT * FROM results WHERE id = ?').get(req.params.id);
  const info = db.prepare('DELETE FROM results WHERE id = ?').run(req.params.id);
  if (info.changes > 0) {
    if (result) require('../services/storage').remove(result.file_key);
    audit(res.locals.user.id, 'DELETE', Number(req.params.id), { by: 'admin' });
    flash(req, 'success', 'Result deleted.');
  } else {
    flash(req, 'error', 'Result not found.');
  }
  res.redirect('/admin#results');
});

router.get('/results/:id/file', requireRole('admin'), asyncHandler(async (req, res) => {
  const result = db.prepare('SELECT * FROM results WHERE id = ?').get(req.params.id);
  if (!result) {
    flash(req, 'error', 'Result not found.');
    return res.redirect('/admin');
  }
  await sendResultFile(req, res, result, { flash, backUrl: '/admin' });
}));

// -------------------------------------------------------- discrepancy reports
router.post('/discrepancies/:id/resolve', requireRole('admin'), (req, res) => {
  const report = db.prepare("SELECT * FROM discrepancy_reports WHERE id = ? AND status = 'open'")
    .get(req.params.id);
  if (!report) {
    flash(req, 'error', 'Report not found (or already resolved).');
    return res.redirect('/admin#reports');
  }
  db.prepare("UPDATE discrepancy_reports SET status = 'resolved', resolved_by = ?, resolved_at = ? WHERE id = ?")
    .run(res.locals.user.id, new Date().toISOString(), report.id);
  audit(res.locals.user.id, 'UPDATE', report.result_id, { discrepancy_resolved: report.id });
  flash(req, 'success', 'Discrepancy marked as resolved.');
  res.redirect('/admin#reports');
});

// ------------------------------------------------- subject → lecturer assignments
router.post('/assignments', requireRole('admin'), (req, res) => {
  const lecturerId = parseInt(req.body.lecturer_id, 10);
  const subjectId = parseInt(req.body.subject_id, 10);
  const lecturer = db.prepare("SELECT id FROM users WHERE id = ? AND role = 'lecturer'").get(lecturerId);
  const subject = db.prepare('SELECT id FROM subjects WHERE id = ?').get(subjectId);
  if (!lecturer || !subject) {
    flash(req, 'error', 'Please choose a valid lecturer and subject.');
    return res.redirect('/admin#assignments');
  }
  db.prepare(`
    INSERT OR IGNORE INTO subject_assignments (lecturer_id, subject_id, created_at)
    VALUES (?, ?, ?)
  `).run(lecturerId, subjectId, new Date().toISOString());
  flash(req, 'success', 'Subject assigned to lecturer.');
  res.redirect('/admin#assignments');
});

router.post('/assignments/:id/remove', requireRole('admin'), (req, res) => {
  const info = db.prepare('DELETE FROM subject_assignments WHERE id = ?').run(req.params.id);
  flash(req, info.changes > 0 ? 'success' : 'error',
    info.changes > 0 ? 'Assignment removed.' : 'Assignment not found.');
  res.redirect('/admin#assignments');
});

module.exports = router;
