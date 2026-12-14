const path = require('path');
const express = require('express');
const multer = require('multer');
const AdmZip = require('adm-zip');
const { db } = require('../db');
const { requireRole, asyncHandler } = require('../lib/auth');
const { flash } = require('../lib/flash');
const { audit } = require('../lib/audit');
const { gradeFromMarks, normaliseGrade } = require('../lib/grading');
const { FILE_TYPES, magicOk, sendResultFile } = require('../lib/files');

const router = express.Router();

const SEMESTERS = ['Semester 1', 'Semester 2'];
const PER_PAGE = 20;
const BULK_MAX_ROWS = 500;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (ext in FILE_TYPES) return cb(null, true);
    cb(new Error('Unsupported file type. Only PDF (.pdf) and Word (.doc, .docx) files are allowed.'));
  },
});

const bulkUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 50 * 1024 * 1024,
    files: 2,
  },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (file.fieldname === 'csv' && ext === '.csv') return cb(null, true);
    if (file.fieldname === 'zip' && ext === '.zip') return cb(null, true);
    cb(new Error('Please attach a .csv file and optionally a .zip of documents.'));
  },
}).fields([
  { name: 'csv', maxCount: 1 },
  { name: 'zip', maxCount: 1 },
]);

// ------------------------------------------------------------- RBAC helpers
function assignedSubjectIds(lecturerId) {
  return new Set(
    db.prepare('SELECT subject_id FROM subject_assignments WHERE lecturer_id = ?')
      .all(lecturerId).map((r) => r.subject_id)
  );
}

function lecturerIsAssigned(user, subjectId) {
  return assignedSubjectIds(user.id).has(Number(subjectId));
}

// ------------------------------------------------------------ result lookup
function ownResult(userId, id) {
  return db.prepare('SELECT * FROM results WHERE id = ? AND lecturer_id = ?').get(id, userId);
}

function parseOptionalMarks(raw) {
  if (raw == null || String(raw).trim() === '') return null;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) ? n : NaN;
}

// ---------------------------------------------------------------- dashboard
router.get('/', requireRole('lecturer'), (req, res) => {
  const user = res.locals.user;
  const { student, subject, semester, academic_year: year, status } = req.query;

  const SORTABLE = {
    reg_number: 'u.reg_number',
    student: 'u.surname',
    subject: 's.code',
    academic_year: 'r.academic_year',
    semester: 'r.semester',
    marks: 'r.marks',
    grade: 'r.grade',
    status: 'r.status',
    updated_at: 'r.updated_at',
  };
  const sortCol = SORTABLE[req.query.sort] || 'r.updated_at';
  const sortDir = req.query.dir === 'asc' ? 'ASC' : 'DESC';

  let where = ' WHERE r.lecturer_id = ?';
  const params = [user.id];
  if (student) { where += ' AND r.student_id = ?'; params.push(student); }
  if (subject) { where += ' AND r.subject_id = ?'; params.push(subject); }
  if (semester) { where += ' AND r.semester = ?'; params.push(semester); }
  if (year) { where += ' AND r.academic_year = ?'; params.push(year); }
  if (status === 'Draft' || status === 'Published') { where += ' AND r.status = ?'; params.push(status); }

  const total = db.prepare(`
    SELECT COUNT(*) AS n FROM results r
    JOIN subjects s ON s.id = r.subject_id
    JOIN users u ON u.id = r.student_id${where}
  `).get(...params).n;

  const pages = Math.max(1, Math.ceil(total / PER_PAGE));
  const pageNum = Math.min(Math.max(parseInt(req.query.page, 10) || 1, 1), pages);

  const results = db.prepare(`
    SELECT r.id, r.marks, r.grade, r.semester, r.academic_year, r.status,
           r.file_key, r.original_filename, r.updated_at,
           s.code AS subject_code, s.name AS subject_name,
           u.name AS student_name, u.surname AS student_surname, u.reg_number
    FROM results r
    JOIN subjects s ON s.id = r.subject_id
    JOIN users u    ON u.id = r.student_id${where}
    ORDER BY ${sortCol} ${sortDir}, r.id DESC
    LIMIT ? OFFSET ?
  `).all(...params, PER_PAGE, (pageNum - 1) * PER_PAGE);

  const distinct = (col) => db.prepare(
    `SELECT DISTINCT ${col} AS v FROM results WHERE lecturer_id = ? ORDER BY v DESC`
  ).all(user.id).map((r) => r.v);

  // URL builder for sortable column headers and pagination, preserving filters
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
    return '/lecturer' + (str ? `?${str}` : '') + '#results';
  };
  const sortUrl = (col) => buildUrl({
    sort: col,
    dir: req.query.sort === col && req.query.dir !== 'asc' ? 'asc' : 'desc',
    page: 1,
  });
  const pageUrl = (p) => buildUrl({ page: p });

  const assigned = assignedSubjectIds(user.id);
  const openReports = db.prepare(`
    SELECT dr.id, dr.message, dr.created_at, dr.result_id,
           s.code AS subject_code, u.reg_number, u.name AS student_name, u.surname AS student_surname
    FROM discrepancy_reports dr
    JOIN results r ON r.id = dr.result_id
    JOIN subjects s ON s.id = r.subject_id
    JOIN users u ON u.id = dr.student_id
    WHERE r.lecturer_id = ? AND dr.status = 'open'
    ORDER BY dr.created_at DESC
  `).all(user.id);

  res.render('lecturer/dashboard', {
    title: 'Lecturer Dashboard',
    subjects: db.prepare(`
      SELECT s.* FROM subjects s
      WHERE s.id IN (${[...assigned].map(() => '?').join(',') || 'NULL'})
      ORDER BY s.name
    `).all(...assigned),
    students: db.prepare(
      "SELECT id, name, surname, reg_number FROM users WHERE role = 'student' ORDER BY reg_number"
    ).all(),
    results,
    total,
    page: pageNum,
    pages,
    perPage: PER_PAGE,
    sortUrl,
    pageUrl,
    activeSort: { col: req.query.sort || 'updated_at', dir: sortDir.toLowerCase() },
    semesters: SEMESTERS,
    subjectOptions: db.prepare(`
      SELECT DISTINCT s.id, s.code FROM results r
      JOIN subjects s ON s.id = r.subject_id WHERE r.lecturer_id = ? ORDER BY s.code
    `).all(user.id),
    studentOptions: db.prepare(`
      SELECT DISTINCT u.id, u.reg_number FROM results r
      JOIN users u ON u.id = r.student_id WHERE r.lecturer_id = ? ORDER BY u.reg_number
    `).all(user.id),
    semesterOptions: distinct('semester'),
    yearOptions: distinct('academic_year'),
    statusOptions: ['Draft', 'Published'],
    filters: {
      student: student || '', subject: subject || '', semester: semester || '',
      academic_year: year || '', status: status || '',
    },
    openReports,
    gradeScale: require('../lib/grading').GRADE_SCALE,
  });
});

// ----------------------------------------------------- subjects (assigned only)
router.post('/subject', requireRole('lecturer'), (req, res) => {
  const name = (req.body.name || '').toString().trim();
  const code = (req.body.code || '').toString().trim().toUpperCase();
  const back = '/lecturer#subjects';
  if (!name || !code) { flash(req, 'error', 'Subject name and code are both required.'); return res.redirect(back); }
  if (code.length > 15) { flash(req, 'error', 'Subject code must be at most 15 characters.'); return res.redirect(back); }
  if (db.prepare('SELECT id FROM subjects WHERE code = ?').get(code)) {
    flash(req, 'error', `Subject code ${code} already exists.`);
    return res.redirect(back);
  }
  const info = db.prepare('INSERT INTO subjects (name, code) VALUES (?, ?)').run(name, code);
  db.prepare('INSERT OR IGNORE INTO subject_assignments (lecturer_id, subject_id, created_at) VALUES (?, ?, ?)')
    .run(res.locals.user.id, info.lastInsertRowid, new Date().toISOString());
  flash(req, 'success', `Subject "${name}" (${code}) added — you are now responsible for it.`);
  res.redirect(back);
});

// --------------------------------------- overwrite check (Phase 1 confirmation)
router.get('/results/exists', requireRole('lecturer'), (req, res) => {
  const { student_id, subject_id, academic_year, semester } = req.query;
  if (!student_id || !subject_id || !academic_year || !semester) {
    return res.status(400).json({ error: 'student, subject, year and semester are required.' });
  }
  const existing = db.prepare(`
    SELECT r.id, r.marks, r.grade, r.status, r.updated_at,
           u.name, u.surname, u.reg_number, s.code AS subject_code
    FROM results r
    JOIN users u ON u.id = r.student_id
    JOIN subjects s ON s.id = r.subject_id
    WHERE r.student_id = ? AND r.subject_id = ? AND r.academic_year = ? AND r.semester = ?
  `).get(student_id, subject_id, academic_year, semester);
  res.json({ exists: Boolean(existing), existing: existing || null });
});

// -------------------------------------------------- upload a single result
router.post('/upload', requireRole('lecturer'), upload.single('file'), async (req, res) => {
  const back = () => res.redirect('/lecturer');
  try {
    const user = res.locals.user;
    const storage = require('../services/storage');
    const { student_id, subject_id, academic_year, semester, status } = req.body;
    const academicYear = (academic_year || '').toString().trim();
    const marks = parseOptionalMarks(req.body.marks);
    let grade = normaliseGrade(req.body.grade);
    const resultStatus = status === 'Draft' ? 'Draft' : 'Published';

    const student = db.prepare(
      "SELECT * FROM users WHERE id = ? AND role = 'student'"
    ).get(student_id);
    if (!student) { flash(req, 'error', 'Please choose a registered student for this result.'); return back(); }
    const subject = db.prepare('SELECT * FROM subjects WHERE id = ?').get(subject_id);
    if (!subject) { flash(req, 'error', 'Please choose a valid subject.'); return back(); }
    if (!lecturerIsAssigned(user, subject.id)) {
      flash(req, 'error', `You are not assigned to ${subject.code}. Ask an admin to assign you this subject.`);
      return back();
    }
    if (!academicYear) { flash(req, 'error', 'Academic year is required.'); return back(); }
    if (!SEMESTERS.includes(semester)) { flash(req, 'error', 'Please choose a valid semester.'); return back(); }
    if (marks !== null && (Number.isNaN(marks) || marks < 0 || marks > 100)) {
      flash(req, 'error', 'Marks must be a number between 0 and 100, or left empty.');
      return back();
    }
    if (grade === undefined) { flash(req, 'error', 'Grade must look like A, B+, C or F.'); return back(); }
    if (!req.file) {
      flash(req, 'error', 'Please attach the student result document (.pdf, .doc or .docx).');
      return back();
    }
    const ext = path.extname(req.file.originalname).toLowerCase();
    if (!magicOk(req.file.buffer, ext)) {
      flash(req, 'error', 'That file does not look like a real PDF or Word document.');
      return back();
    }

    if (!grade && marks !== null) grade = gradeFromMarks(marks);
    if (!grade) grade = null;

    const key = await storage.put(req.file.buffer, { ext, originalName: req.file.originalname });
    const existing = db.prepare(`
      SELECT id, file_key, marks, grade, status FROM results
      WHERE student_id = ? AND subject_id = ? AND semester = ? AND academic_year = ?
    `).get(student.id, subject.id, semester, academicYear);
    const ts = new Date().toISOString();

    if (existing) {
      db.prepare(`
        UPDATE results
        SET file_key = ?, original_filename = ?, lecturer_id = ?, status = ?,
            marks = COALESCE(?, marks), grade = COALESCE(?, grade), updated_at = ?
        WHERE id = ?
      `).run(key, path.basename(req.file.originalname), user.id, resultStatus, marks, grade, ts, existing.id);
      storage.remove(existing.file_key);
      audit(user.id, 'OVERWRITE', existing.id, {
        source: 'single', student: student.reg_number, subject: subject.code,
        semester, academic_year: academicYear,
        before: { marks: existing.marks, grade: existing.grade, status: existing.status },
        after: { marks: marks ?? existing.marks, grade: grade ?? existing.grade, status: resultStatus },
      });
      flash(req, 'success', `Replaced the existing result for ${student.name} ${student.surname} (${student.reg_number}) — ${subject.code}, ${semester} ${academicYear}.`);
    } else {
      const info = db.prepare(`
        INSERT INTO results (student_id, subject_id, lecturer_id, semester, academic_year, marks, grade, status, file_key, original_filename, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(student.id, subject.id, user.id, semester, academicYear, marks, grade, resultStatus, key, path.basename(req.file.originalname), ts, ts);
      audit(user.id, 'CREATE', info.lastInsertRowid, {
        source: 'single', student: student.reg_number, subject: subject.code,
        semester, academic_year: academicYear,
        after: { marks, grade, status: resultStatus },
      });
      flash(req, 'success', `Result uploaded for ${student.name} ${student.surname} (${student.reg_number}) — ${subject.code}, ${semester} ${academicYear}.`);
    }
  } catch (err) {
    console.error('Upload failed:', err);
    flash(req, 'error', 'Upload failed. Please try again.');
  }
  back();
});

// ------------------------------------------------- publish / unpublish a result
router.post('/results/:id/status', requireRole('lecturer'), (req, res) => {
  const result = ownResult(res.locals.user.id, req.params.id);
  if (!result) { flash(req, 'error', 'Result not found.'); return res.redirect('/lecturer'); }
  const status = req.body.status === 'Published' ? 'Published' : 'Draft';
  db.prepare('UPDATE results SET status = ?, updated_at = ? WHERE id = ?')
    .run(status, new Date().toISOString(), result.id);
  audit(res.locals.user.id, status === 'Published' ? 'PUBLISH' : 'UNPUBLISH', result.id, {
    before: { status: result.status }, after: { status },
  });
  flash(req, 'success', `Result ${status === 'Published' ? 'published' : 'moved to drafts'}.`);
  res.redirect(req.get('referer') || '/lecturer');
});

// ------------------------------------------------------- view / download file
router.get('/results/:id/file', requireRole('lecturer'), asyncHandler(async (req, res) => {
  const result = ownResult(res.locals.user.id, req.params.id);
  if (!result) {
    flash(req, 'error', 'Result not found.');
    return res.redirect('/lecturer');
  }
  await sendResultFile(req, res, result, { flash, backUrl: '/lecturer' });
}));

// ------------------------------------------------------------- edit / delete
router.get('/results/:id/edit', requireRole('lecturer'), (req, res) => {
  const result = db.prepare(`
    SELECT r.*, s.code AS subject_code
    FROM results r JOIN subjects s ON s.id = r.subject_id
    WHERE r.id = ? AND r.lecturer_id = ?
  `).get(req.params.id, res.locals.user.id);
  if (!result) {
    flash(req, 'error', 'Result not found.');
    return res.redirect('/lecturer');
  }
  res.render('lecturer/edit-result', {
    title: 'Edit Result',
    result,
    subjects: db.prepare(`
      SELECT s.* FROM subjects s
      WHERE s.id IN (SELECT subject_id FROM subject_assignments WHERE lecturer_id = ?)
      ORDER BY s.name
    `).all(res.locals.user.id),
    semesters: SEMESTERS,
    gradeScale: require('../lib/grading').GRADE_SCALE,
  });
});

router.post('/results/:id/edit', requireRole('lecturer'), upload.single('file'), async (req, res) => {
  const backToEdit = () => res.redirect(`/lecturer/results/${req.params.id}/edit`);
  try {
    const user = res.locals.user;
    const storage = require('../services/storage');
    const result = ownResult(user.id, req.params.id);
    if (!result) {
      flash(req, 'error', 'Result not found.');
      return res.redirect('/lecturer');
    }

    const subject = db.prepare('SELECT * FROM subjects WHERE id = ?').get(req.body.subject_id);
    const academicYear = (req.body.academic_year || '').toString().trim();
    const semester = req.body.semester;
    const marks = parseOptionalMarks(req.body.marks);
    let grade = normaliseGrade(req.body.grade);
    const status = req.body.status === 'Draft' ? 'Draft' : 'Published';

    if (!subject) { flash(req, 'error', 'Please choose a valid subject.'); return backToEdit(); }
    if (!lecturerIsAssigned(user, subject.id)) {
      flash(req, 'error', `You are not assigned to ${subject.code}.`);
      return backToEdit();
    }
    if (!academicYear) { flash(req, 'error', 'Academic year is required.'); return backToEdit(); }
    if (!SEMESTERS.includes(semester)) { flash(req, 'error', 'Please choose a valid semester.'); return backToEdit(); }
    if (marks !== null && (Number.isNaN(marks) || marks < 0 || marks > 100)) {
      flash(req, 'error', 'Marks must be a number between 0 and 100, or left empty.');
      return backToEdit();
    }
    if (grade === undefined) { flash(req, 'error', 'Grade must look like A, B+, C or F.'); return backToEdit(); }

    if (!grade && marks !== null) grade = gradeFromMarks(marks);
    if (!grade) grade = null;

    let fileKey = result.file_key;
    let fileName = result.original_filename;
    if (req.file) {
      const ext = path.extname(req.file.originalname).toLowerCase();
      if (!magicOk(req.file.buffer, ext)) {
        flash(req, 'error', 'That file does not look like a real PDF or Word document.');
        return backToEdit();
      }
      fileKey = await storage.put(req.file.buffer, { ext, originalName: req.file.originalname });
      fileName = path.basename(req.file.originalname);
    }

    // Moving the row onto an existing (student, subject, semester, year) must
    // not violate the unique index — reject with a friendly message.
    const clash = db.prepare(`
      SELECT id FROM results
      WHERE student_id = ? AND subject_id = ? AND semester = ? AND academic_year = ? AND id != ?
    `).get(result.student_id, subject.id, semester, academicYear, result.id);
    if (clash) {
      flash(req, 'error', 'Another result already exists for this student, subject, semester and year.');
      return backToEdit();
    }

    db.prepare(`
      UPDATE results
      SET subject_id = ?, semester = ?, academic_year = ?, marks = ?, grade = ?,
          status = ?, file_key = ?, original_filename = ?, updated_at = ?
      WHERE id = ? AND lecturer_id = ?
    `).run(subject.id, semester, academicYear, marks, grade, status, fileKey, fileName, new Date().toISOString(), req.params.id, user.id);

    if (req.file && fileKey !== result.file_key) storage.remove(result.file_key);
    audit(user.id, 'UPDATE', result.id, {
      before: { marks: result.marks, grade: result.grade, status: result.status, subject: result.subject_id },
      after: { marks, grade, status, subject: subject.id },
    });
    flash(req, 'success', req.file ? 'Result updated with a new document.' : 'Result updated.');
    res.redirect('/lecturer');
  } catch (err) {
    console.error('Edit failed:', err);
    flash(req, 'error', 'Could not save the result. Please try again.');
    backToEdit();
  }
});

router.post('/results/:id/delete', requireRole('lecturer'), (req, res) => {
  const result = ownResult(res.locals.user.id, req.params.id);
  const info = db.prepare('DELETE FROM results WHERE id = ? AND lecturer_id = ?')
    .run(req.params.id, res.locals.user.id);
  if (info.changes > 0) {
    if (result) require('../services/storage').remove(result.file_key);
    audit(res.locals.user.id, 'DELETE', Number(req.params.id), {
      reg_number: db.prepare('SELECT reg_number FROM users WHERE id = ?').get(result.student_id)?.reg_number,
      marks: result.marks, grade: result.grade, status: result.status,
    });
    flash(req, 'success', 'Result deleted.');
  } else {
    flash(req, 'error', 'Result not found.');
  }
  res.redirect('/lecturer');
});

// ------------------------------------------------------ discrepancy reports
router.post('/discrepancies/:id/resolve', requireRole('lecturer'), (req, res) => {
  const report = db.prepare(`
    SELECT dr.* FROM discrepancy_reports dr
    JOIN results r ON r.id = dr.result_id
    WHERE dr.id = ? AND r.lecturer_id = ? AND dr.status = 'open'
  `).get(req.params.id, res.locals.user.id);
  if (!report) {
    flash(req, 'error', 'Report not found (or already resolved).');
    return res.redirect('/lecturer#reports');
  }
  db.prepare("UPDATE discrepancy_reports SET status = 'resolved', resolved_by = ?, resolved_at = ? WHERE id = ?")
    .run(res.locals.user.id, new Date().toISOString(), report.id);
  audit(res.locals.user.id, 'UPDATE', report.result_id, { discrepancy_resolved: report.id });
  flash(req, 'success', 'Discrepancy marked as resolved.');
  res.redirect('/lecturer#reports');
});

// ============================================================== bulk upload
// Parse a CSV with quoted-field support. Returns array of string[] rows.
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else { inQuotes = false; }
      } else field += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field); field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      rows.push(row); row = [];
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((cell) => cell.trim() !== ''));
}

// Validate rows against the live DB. Shared by preview and commit so both see
// identical rules. Returns { rows, summary }.
function validateBulkRows(csvText, user, zipEntries) {
  const parsed = parseCsv(csvText);
  if (!parsed.length) {
    return { error: 'The CSV file is empty.' };
  }
  const header = parsed[0].map((h) => h.trim().toLowerCase());
  const need = ['reg_no', 'subject_code', 'academic_year', 'semester'];
  const missingCols = need.filter((c) => !header.includes(c));
  if (missingCols.length) {
    return { error: `Missing required column(s): ${missingCols.join(', ')}.` };
  }
  const idx = (name) => header.indexOf(name);

  const docByReg = new Map();
  for (const entry of zipEntries || []) {
    const base = path.basename(entry.entryName);
    const m = base.match(/^(.+)\.(pdf|doc|docx)$/i);
    if (m) {
      const existingDoc = docByReg.get(m[1].toLowerCase());
      if (!existingDoc) docByReg.set(m[1].toLowerCase(), { entry, ext: `.${m[2].toLowerCase()}`, name: base });
    }
  }

  const rows = [];
  const summary = { total: 0, valid: 0, invalid: 0, overwrites: 0, docsFound: 0, docsMissing: 0 };
  parsed.slice(1, BULK_MAX_ROWS + 1).forEach((cells, i) => {
    const lineNo = i + 2;
    const get = (name) => (idx(name) >= 0 ? (cells[idx(name)] || '').trim() : '');
    const row = {
      line: lineNo,
      reg_no: get('reg_no'),
      subject_code: get('subject_code'),
      academic_year: get('academic_year'),
      semester: get('semester'),
      marks: get('marks'),
      grade: get('grade'),
      errors: [],
      overwrite: null,
      doc: null,
    };
    summary.total++;

    row.student = row.reg_no
      ? db.prepare("SELECT id, name, surname, reg_number FROM users WHERE role = 'student' AND reg_number = ? COLLATE NOCASE").get(row.reg_no)
      : null;
    if (!row.student) row.errors.push('Unknown registration number');
    row.subject = row.subject_code
      ? db.prepare('SELECT id, code, name FROM subjects WHERE code = ? COLLATE NOCASE').get(row.subject_code)
      : null;
    if (!row.subject) row.errors.push('Unknown subject code');
    if (row.subject && user && !lecturerIsAssigned(user, row.subject.id)) {
      row.errors.push(`You are not assigned to ${row.subject.code}`);
    }
    if (!SEMESTERS.includes(row.semester)) row.errors.push('Semester must be "Semester 1" or "Semester 2"');
    if (!row.academic_year) row.errors.push('Academic year is required');

    let marks = null;
    if (row.marks !== '') {
      marks = Number.parseFloat(row.marks);
      if (!Number.isFinite(marks) || marks < 0 || marks > 100) {
        row.errors.push('Marks must be 0–100');
        marks = null;
      }
    }
    const grade = normaliseGrade(row.grade);
    if (grade === undefined) row.errors.push('Grade must look like A, B+, C or F');
    if (row.marks === '' && !grade) row.errors.push('Provide marks (grade is then auto-calculated) or a grade');
    row.marksValue = marks;
    row.gradeValue = grade || (marks != null ? gradeFromMarks(marks) : null);

    if (row.student && row.subject) {
      row.existing = db.prepare(`
        SELECT id, marks, grade, status, updated_at FROM results
        WHERE student_id = ? AND subject_id = ? AND semester = ? AND academic_year = ?
      `).get(row.student.id, row.subject.id, row.semester, row.academic_year) || null;
      if (row.existing) {
        row.overwrite = { marks: row.existing.marks, grade: row.existing.grade, status: row.existing.status };
        summary.overwrites++;
      }
    }

    const doc = docByReg.get(row.reg_no.toLowerCase());
    if (doc) {
      let buffer;
      try { buffer = doc.entry.getData(); } catch { row.errors.push('Could not read document from ZIP'); }
      if (buffer) {
        if (!magicOk(buffer, doc.ext)) row.errors.push(`Document ${doc.name} is not a valid ${doc.ext} file`);
        else row.doc = { buffer, ext: doc.ext, name: doc.name };
      }
      summary.docsFound++;
    } else {
      summary.docsMissing++;
    }

    if (row.errors.length) summary.invalid++; else summary.valid++;
    rows.push(row);
  });

  if (parsed.length - 1 > BULK_MAX_ROWS) {
    rows.push({ line: null, errorRow: `Only the first ${BULK_MAX_ROWS} rows were read.` });
  }
  return { rows, summary };
}

function rowsToJson(rows) {
  return rows.map((r) => ({
    line: r.line,
    reg_no: r.reg_no,
    student: r.student ? `${r.student.name} ${r.student.surname}` : null,
    subject_code: r.subject_code,
    subject: r.subject ? r.subject.name : null,
    academic_year: r.academic_year,
    semester: r.semester,
    marks: r.marksValue != null ? r.marksValue : (r.marks || ''),
    grade: r.gradeValue || '',
    errors: r.errors,
    overwrite: r.overwrite,
    doc: r.doc ? r.doc.name : null,
  }));
}

router.post('/bulk/preview', requireRole('lecturer'), bulkUpload, (req, res) => {
  const csvFile = (req.files.csv || [])[0];
  if (!csvFile) return res.status(400).json({ error: 'Please attach a .csv file.' });
  const zipFile = (req.files.zip || [])[0];

  let zipEntries = [];
  if (zipFile) {
    try {
      zipEntries = new AdmZip(zipFile.buffer).getEntries().filter((e) => !e.isDirectory);
    } catch {
      return res.status(400).json({ error: 'That ZIP file could not be opened.' });
    }
  }

  const result = validateBulkRows(csvFile.buffer.toString('utf8'), res.locals.user, zipEntries);
  if (result.error) return res.status(400).json({ error: result.error });
  res.json({ rows: rowsToJson(result.rows), summary: result.summary });
});

router.post('/bulk/commit', requireRole('lecturer'), bulkUpload, asyncHandler(async (req, res) => {
  const user = res.locals.user;
  const csvFile = (req.files.csv || [])[0];
  if (!csvFile) return res.status(400).json({ error: 'Please attach a .csv file.' });
  const zipFile = (req.files.zip || [])[0];
  const publish = req.body.publish === '1';

  let zipEntries = [];
  if (zipFile) {
    try {
      zipEntries = new AdmZip(zipFile.buffer).getEntries().filter((e) => !e.isDirectory);
    } catch {
      return res.status(400).json({ error: 'That ZIP file could not be opened.' });
    }
  }

  const validation = validateBulkRows(csvFile.buffer.toString('utf8'), user, zipEntries);
  if (validation.error) return res.status(400).json({ error: validation.error });

  const valid = validation.rows.filter((r) => !r.errors.length && !r.errorRow);
  if (!valid.length) {
    return res.status(400).json({ error: 'No valid rows to import — fix the errors shown in the preview.' });
  }

  const storage = require('../services/storage');
  const ts = new Date().toISOString();
  let created = 0;
  let overwritten = 0;
  const committed = [];

  // Store documents first (possibly async for the s3 driver), then apply all
  // database changes in one synchronous transaction.
  const docKeys = new Map();
  try {
    for (const row of valid) {
      if (row.doc) {
        const key = await storage.put(row.doc.buffer, { ext: row.doc.ext, originalName: row.doc.name });
        docKeys.set(row, { key, name: row.doc.name });
      }
    }
  } catch (err) {
    console.error('Bulk document storage failed:', err);
    return res.status(500).json({ error: 'Could not store the uploaded documents. Nothing was imported.' });
  }

  const apply = db.transaction(() => {
    for (const row of valid) {
      const doc = docKeys.get(row) || null;
      const key = doc ? doc.key : null;
      const fileName = doc ? doc.name : null;
      const status = publish ? 'Published' : 'Draft';
      if (row.existing) {
        db.prepare(`
          UPDATE results
          SET lecturer_id = ?, status = ?,
              marks = COALESCE(?, marks), grade = COALESCE(?, grade),
              file_key = COALESCE(?, file_key), original_filename = COALESCE(?, original_filename),
              updated_at = ?
          WHERE id = ?
        `).run(user.id, status, row.marksValue, row.gradeValue, key, fileName, ts, row.existing.id);
        audit(user.id, 'OVERWRITE', row.existing.id, {
          source: 'bulk', student: row.student.reg_number, subject: row.subject.code,
          before: { marks: row.existing.marks, grade: row.existing.grade, status: row.existing.status },
          after: { marks: row.marksValue ?? row.existing.marks, grade: row.gradeValue ?? row.existing.grade, status },
        });
        overwritten++;
      } else {
        const info = db.prepare(`
          INSERT INTO results (student_id, subject_id, lecturer_id, semester, academic_year, marks, grade, status, file_key, original_filename, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(row.student.id, row.subject.id, user.id, row.semester, row.academic_year, row.marksValue, row.gradeValue, status, key, fileName, ts, ts);
        audit(user.id, 'CREATE', info.lastInsertRowid, {
          source: 'bulk', student: row.student.reg_number, subject: row.subject.code,
          after: { marks: row.marksValue, grade: row.gradeValue, status },
        });
        created++;
      }
      committed.push(`${row.student.reg_number} · ${row.subject.code}`);
    }
  });
  apply();

  res.json({
    created,
    overwritten,
    skipped: validation.summary.invalid,
    publish,
    committed,
  });
}));

router.get('/bulk', requireRole('lecturer'), (req, res) => {
  res.render('lecturer/bulk', {
    title: 'Bulk Upload',
    maxRows: BULK_MAX_ROWS,
    subjects: db.prepare(`
      SELECT s.* FROM subjects s
      WHERE s.id IN (SELECT subject_id FROM subject_assignments WHERE lecturer_id = ?)
      ORDER BY s.code
    `).all(res.locals.user.id),
  });
});

module.exports = router;
