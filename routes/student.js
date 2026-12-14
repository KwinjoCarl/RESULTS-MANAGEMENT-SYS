const express = require('express');
const { db } = require('../db');
const { requireRole, asyncHandler } = require('../lib/auth');
const { flash } = require('../lib/flash');
const { audit } = require('../lib/audit');
const { gpaFor, averageFor } = require('../lib/grading');
const { sendResultFile } = require('../lib/files');

const router = express.Router();

// Students may only ever see their own *Published* results.
const PUBLISHED = " AND r.status = 'Published'";

router.get('/', requireRole('student'), (req, res) => {
  const user = res.locals.user;
  const { subject, semester, academic_year: year } = req.query;

  let sql = `
    SELECT r.id, r.marks, r.grade, r.semester, r.academic_year, r.updated_at,
           s.code AS subject_code, s.name AS subject_name,
           r.file_key, r.original_filename
    FROM results r JOIN subjects s ON s.id = r.subject_id
    WHERE r.student_id = ?${PUBLISHED}
  `;
  const params = [user.id];
  if (subject) { sql += ' AND r.subject_id = ?'; params.push(subject); }
  if (semester) { sql += ' AND r.semester = ?'; params.push(semester); }
  if (year) { sql += ' AND r.academic_year = ?'; params.push(year); }
  sql += ' ORDER BY r.academic_year DESC, r.semester DESC, s.code';

  const results = db.prepare(sql).all(...params);

  // Semester summaries (per academic_year + semester) with average and GPA
  const semesterMap = new Map();
  for (const r of results) {
    const key = `${r.academic_year}||${r.semester}`;
    if (!semesterMap.has(key)) {
      semesterMap.set(key, { academic_year: r.academic_year, semester: r.semester, results: [] });
    }
    semesterMap.get(key).results.push(r);
  }
  const semesters = [...semesterMap.values()].map((g) => ({
    academic_year: g.academic_year,
    semester: g.semester,
    count: g.results.length,
    average: averageFor(g.results),
    gpa: gpaFor(g.results),
  }));

  const myReports = db.prepare(`
    SELECT dr.id, dr.message, dr.status, dr.created_at, dr.resolved_at,
           s.code AS subject_code, s.name AS subject_name, r.semester, r.academic_year
    FROM discrepancy_reports dr
    JOIN results r ON r.id = dr.result_id
    JOIN subjects s ON s.id = r.subject_id
    WHERE dr.student_id = ?
    ORDER BY dr.created_at DESC
  `).all(user.id);

  res.render('student/dashboard', {
    title: 'My Results',
    results,
    semesters,
    average: averageFor(results),
    gpa: gpaFor(results),
    myReports,
    subjectOptions: db.prepare(`
      SELECT DISTINCT s.id, s.code, s.name FROM results r
      JOIN subjects s ON s.id = r.subject_id WHERE r.student_id = ?${PUBLISHED} ORDER BY s.code
    `).all(user.id),
    semesterOptions: db.prepare(
      `SELECT DISTINCT r.semester AS v FROM results r WHERE r.student_id = ?${PUBLISHED} ORDER BY v DESC`
    ).all(user.id).map((r) => r.v),
    yearOptions: db.prepare(
      `SELECT DISTINCT r.academic_year AS v FROM results r WHERE r.student_id = ?${PUBLISHED} ORDER BY v DESC`
    ).all(user.id).map((r) => r.v),
    filters: { subject: subject || '', semester: semester || '', academic_year: year || '' },
  });
});

// ---- View a published result in its exact uploaded format ----
router.get('/results/:id', requireRole('student'), (req, res) => {
  const result = db.prepare(`
    SELECT r.*, s.code AS subject_code, s.name AS subject_name
    FROM results r JOIN subjects s ON s.id = r.subject_id
    WHERE r.id = ? AND r.student_id = ?${PUBLISHED}
  `).get(req.params.id, res.locals.user.id);
  if (!result) {
    flash(req, 'error', 'Result not found.');
    return res.redirect('/student');
  }
  const ext = (require('path').extname(result.file_key || '') || '').toLowerCase();
  const docKind = !result.file_key ? 'none'
    : ext === '.pdf' ? 'pdf'
    : ext === '.docx' ? 'docx'
    : ext === '.doc' ? 'doc'
    : 'other';
  res.render('student/result', {
    title: `${result.subject_code} result`,
    result,
    docKind,
  });
});

// ---- View / download own published result document ----
router.get('/results/:id/file', requireRole('student'), asyncHandler(async (req, res) => {
  const result = db.prepare(
    `SELECT r.* FROM results r WHERE r.id = ? AND r.student_id = ?${PUBLISHED}`
  ).get(req.params.id, res.locals.user.id);
  if (!result) {
    flash(req, 'error', 'Result not found.');
    return res.redirect('/student');
  }
  await sendResultFile(req, res, result, { flash, backUrl: '/student' });
}));

// ---- Report a discrepancy on a published result ----
router.post('/results/:id/discrepancy', requireRole('student'), (req, res) => {
  const message = (req.body.message || '').toString().trim();
  if (message.length < 5) {
    flash(req, 'error', 'Please describe the problem in a little more detail (at least 5 characters).');
    return res.redirect('/student');
  }
  if (message.length > 2000) {
    flash(req, 'error', 'Please keep your report under 2000 characters.');
    return res.redirect('/student');
  }
  const result = db.prepare(
    `SELECT r.id FROM results r WHERE r.id = ? AND r.student_id = ?${PUBLISHED}`
  ).get(req.params.id, res.locals.user.id);
  if (!result) {
    flash(req, 'error', 'Result not found.');
    return res.redirect('/student');
  }
  db.prepare(`
    INSERT INTO discrepancy_reports (result_id, student_id, message, status, created_at)
    VALUES (?, ?, ?, 'open', ?)
  `).run(result.id, res.locals.user.id, message, new Date().toISOString());
  audit(res.locals.user.id, 'UPDATE', result.id, { discrepancy_reported: true });
  flash(req, 'success', 'Thank you — your report was sent to the lecturer/admin for review.');
  res.redirect('/student');
});

module.exports = router;
