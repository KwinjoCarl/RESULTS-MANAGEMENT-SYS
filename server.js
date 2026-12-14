const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const multer = require('multer');

const { db, UPLOADS_DIR } = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.urlencoded({ extended: false }));

// Persistent session secret (generated once, kept on disk)
const DATA_DIR = path.join(__dirname, 'data');
const secretFile = path.join(DATA_DIR, 'session-secret.txt');
let sessionSecret;
try {
  sessionSecret = fs.readFileSync(secretFile, 'utf8').trim();
} catch {
  sessionSecret = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(secretFile, sessionSecret);
}

app.use(session({
  secret: sessionSecret,
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', maxAge: 7 * 24 * 60 * 60 * 1000 },
}));

// Make current user + flash messages available to all views
app.use((req, res, next) => {
  res.locals.messages = req.session.messages || [];
  delete req.session.messages;
  res.locals.user = null;
  if (req.session.userId) {
    res.locals.user = db.prepare(`
      SELECT id, name, surname, username, email, role, reg_number
      FROM users WHERE id = ?
    `).get(req.session.userId) || null;
    if (!res.locals.user) delete req.session.userId;
  }
  res.locals.currentPath = req.path;
  next();
});

function flash(req, type, text) {
  (req.session.messages = req.session.messages || []).push({ type, text });
}

function requireAuth(req, res, next) {
  if (!res.locals.user) return res.redirect('/login');
  next();
}

function requireRole(role) {
  return (req, res, next) => {
    if (!res.locals.user) return res.redirect('/login');
    if (res.locals.user.role !== role) return res.redirect('/dashboard');
    next();
  };
}

// ---------------------------------------------------------------- Homepage
app.get('/', (req, res) => {
  res.render('index', { title: 'Home' });
});

// ------------------------------------------------------------- Registration
app.get('/register', (req, res) => {
  if (res.locals.user) return res.redirect('/dashboard');
  res.render('register', { title: 'Register', error: null, old: {} });
});

app.post('/register', (req, res) => {
  const old = {};
  for (const k of ['name', 'surname', 'username', 'email', 'role', 'reg_number']) {
    old[k] = (req.body[k] || '').toString().trim();
  }
  const { name, surname, username, email, role, reg_number } = old;
  const password = (req.body.password || '').toString();
  const confirm = (req.body.confirm || '').toString();

  const fail = (error) => res.render('register', { title: 'Register', error, old });

  if (!name || !surname) return fail('Name and surname are required.');
  if (!/^[A-Za-z0-9_.]{3,30}$/.test(username)) {
    return fail('Username must be 3-30 characters (letters, numbers, dot or underscore).');
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail('Please enter a valid email address.');
  if (role !== 'student' && role !== 'lecturer') return fail('Please select an account type.');
  if (role === 'student' && !reg_number) {
    return fail('Registration number is required for student accounts.');
  }
  if (role === 'student' && !/^[A-Za-z0-9/\-]{2,30}$/.test(reg_number)) {
    return fail('Registration number must be 2-30 characters (letters, numbers, / or -).');
  }
  if (password.length < 6) return fail('Password must be at least 6 characters long.');
  if (password !== confirm) return fail('Passwords do not match.');

  if (db.prepare('SELECT id FROM users WHERE username = ?').get(username)) {
    return fail('That username is already taken. Please choose another one.');
  }
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(email)) {
    return fail('An account with that email already exists.');
  }
  if (reg_number && db.prepare('SELECT id FROM users WHERE reg_number = ?').get(reg_number)) {
    return fail('That registration number is already registered.');
  }

  const hash = bcrypt.hashSync(password, 10);
  const info = db.prepare(`
    INSERT INTO users (name, surname, username, email, password, role, reg_number)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(name, surname, username, email, hash, role, role === 'student' ? reg_number : null);

  req.session.userId = info.lastInsertRowid; // auto-login after registration
  flash(req, 'success', `Welcome, ${name}! Your ${role} account has been created.`);
  res.redirect('/dashboard');
});

// ------------------------------------------------------------------- Login
app.get('/login', (req, res) => {
  if (res.locals.user) return res.redirect('/dashboard');
  res.render('login', { title: 'Login', error: null, old: {} });
});

app.post('/login', (req, res) => {
  const username = (req.body.username || '').toString().trim();
  const password = (req.body.password || '').toString();
  const fail = () => res.render('login', { title: 'Login', error: 'Invalid username or password.', old: { username } });

  if (!username || !password) return fail();
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!user || !bcrypt.compareSync(password, user.password)) return fail();

  req.session.userId = user.id;
  res.redirect('/dashboard');
});

app.get('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/'));
});

app.get('/dashboard', requireAuth, (req, res) => {
  if (res.locals.user.role === 'lecturer') return res.redirect('/lecturer');
  res.redirect('/student');
});

// --------------------------------------------------------- Lecturer side
const SEMESTERS = ['Semester 1', 'Semester 2'];
const FILE_TYPES = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (ext in FILE_TYPES) return cb(null, true);
    cb(new Error('Unsupported file type. Only PDF (.pdf) and Word (.doc, .docx) files are allowed.'));
  },
});

function magicOk(buffer, ext) {
  const head = buffer.subarray(0, 8);
  if (ext === '.pdf') return head.subarray(0, 4).toString('latin1') === '%PDF';
  if (ext === '.docx') return head[0] === 0x50 && head[1] === 0x4b; // zip "PK"
  if (ext === '.doc') {
    return head.equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])); // OLE2
  }
  return false;
}

function saveResultFile(originalname, buffer) {
  const ext = path.extname(originalname).toLowerCase();
  const storedName = crypto.randomBytes(16).toString('hex') + ext;
  fs.writeFileSync(path.join(UPLOADS_DIR, storedName), buffer);
  return { file_path: storedName, file_name: path.basename(originalname) };
}

function deleteResultFile(storedName) {
  if (!storedName) return;
  try { fs.unlinkSync(path.join(UPLOADS_DIR, storedName)); } catch { /* already gone */ }
}

function gradeFromMarks(marks) {
  if (marks >= 80) return 'A';
  if (marks >= 70) return 'B';
  if (marks >= 60) return 'C';
  if (marks >= 50) return 'D';
  return 'F';
}

function parseOptionalMarks(raw) {
  if (raw == null || String(raw).trim() === '') return null;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) ? n : NaN;
}

function serveResultFile(req, res, result, backUrl) {
  if (!result.file_path) {
    flash(req, 'error', 'No document is attached to this result.');
    return res.redirect(backUrl);
  }
  const filePath = path.join(UPLOADS_DIR, result.file_path);
  if (!fs.existsSync(filePath)) {
    flash(req, 'error', 'The attached document is missing on the server.');
    return res.redirect(backUrl);
  }
  const ext = path.extname(result.file_path).toLowerCase();
  const displayName = result.file_name || 'result' + ext;
  const asciiName = displayName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_');
  const inline = ext === '.pdf' && req.query.download !== '1';
  res.setHeader('Content-Type', FILE_TYPES[ext] || 'application/octet-stream');
  res.setHeader(
    'Content-Disposition',
    `${inline ? 'inline' : 'attachment'}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(displayName)}`
  );
  fs.createReadStream(filePath).pipe(res);
}

app.get('/lecturer', requireRole('lecturer'), (req, res) => {
  const user = res.locals.user;
  const { subject, semester, year, student } = req.query;

  let sql = `
    SELECT r.id, r.marks, r.grade, r.semester, r.year, r.file_path, r.file_name,
           s.code AS subject_code, s.name AS subject_name,
           u.name AS student_name, u.surname AS student_surname, u.reg_number
    FROM results r
    JOIN subjects s ON s.id = r.subject_id
    JOIN users u    ON u.id = r.student_id
    WHERE r.lecturer_id = ?
  `;
  const params = [user.id];
  if (subject) { sql += ' AND r.subject_id = ?'; params.push(subject); }
  if (semester) { sql += ' AND r.semester = ?'; params.push(semester); }
  if (year) { sql += ' AND r.year = ?'; params.push(year); }
  if (student) { sql += ' AND r.student_id = ?'; params.push(student); }
  sql += ' ORDER BY r.year DESC, r.semester DESC, s.code, u.reg_number';

  const results = db.prepare(sql).all(...params);
  const distinct = (col) => db.prepare(
    `SELECT DISTINCT ${col} AS v FROM results WHERE lecturer_id = ? ORDER BY v DESC`
  ).all(user.id).map((r) => r.v);

  res.render('lecturer/dashboard', {
    title: 'Lecturer Dashboard',
    subjects: db.prepare('SELECT * FROM subjects ORDER BY name').all(),
    students: db.prepare(
      "SELECT id, name, surname, reg_number FROM users WHERE role = 'student' ORDER BY reg_number"
    ).all(),
    results,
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
    yearOptions: distinct('year'),
    filters: { subject: subject || '', semester: semester || '', year: year || '', student: student || '' },
  });
});

app.post('/lecturer/subject', requireRole('lecturer'), (req, res) => {
  const name = (req.body.name || '').toString().trim();
  const code = (req.body.code || '').toString().trim().toUpperCase();
  if (!name || !code) {
    flash(req, 'error', 'Subject name and code are both required.');
    return res.redirect('/lecturer#subjects');
  }
  if (code.length > 15) {
    flash(req, 'error', 'Subject code must be at most 15 characters.');
    return res.redirect('/lecturer#subjects');
  }
  if (db.prepare('SELECT id FROM subjects WHERE code = ?').get(code)) {
    flash(req, 'error', `Subject code ${code} already exists.`);
    return res.redirect('/lecturer#subjects');
  }
  db.prepare('INSERT INTO subjects (name, code) VALUES (?, ?)').run(name, code);
  flash(req, 'success', `Subject "${name}" (${code}) added.`);
  res.redirect('/lecturer#subjects');
});

// ---- Upload a single student's result document (PDF or Word) ----
app.post('/lecturer/upload', requireRole('lecturer'), upload.single('file'), (req, res) => {
  const back = () => res.redirect('/lecturer');
  try {
    const user = res.locals.user;
    const { student_id, subject_id, year, semester } = req.body;
    const marks = parseOptionalMarks(req.body.marks);
    let grade = (req.body.grade || '').toString().trim().toUpperCase();

    const student = db.prepare(
      "SELECT * FROM users WHERE id = ? AND role = 'student'"
    ).get(student_id);
    if (!student) {
      flash(req, 'error', 'Please choose a registered student for this result.');
      return back();
    }
    const subject = db.prepare('SELECT * FROM subjects WHERE id = ?').get(subject_id);
    if (!subject) { flash(req, 'error', 'Please choose a valid subject.'); return back(); }
    const yr = (year || '').toString().trim();
    if (!yr) { flash(req, 'error', 'Academic year is required.'); return back(); }
    if (!SEMESTERS.includes(semester)) { flash(req, 'error', 'Please choose a valid semester.'); return back(); }
    if (marks !== null && (Number.isNaN(marks) || marks < 0 || marks > 100)) {
      flash(req, 'error', 'Marks must be a number between 0 and 100, or left empty.');
      return back();
    }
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

    const { file_path, file_name } = saveResultFile(req.file.originalname, req.file.buffer);
    const existing = db.prepare(`
      SELECT id, file_path FROM results
      WHERE student_id = ? AND subject_id = ? AND semester = ? AND year = ?
    `).get(student.id, subject.id, semester, yr);

    if (existing) {
      db.prepare(`
        UPDATE results
        SET file_path = ?, file_name = ?, lecturer_id = ?,
            marks = COALESCE(?, marks), grade = COALESCE(?, grade)
        WHERE id = ?
      `).run(file_path, file_name, user.id, marks, grade, existing.id);
      deleteResultFile(existing.file_path);
      flash(req, 'success', `Replaced the existing result for ${student.name} ${student.surname} (${student.reg_number}) — ${subject.code}, ${semester} ${yr}.`);
    } else {
      db.prepare(`
        INSERT INTO results (student_id, subject_id, lecturer_id, semester, year, marks, grade, file_path, file_name)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(student.id, subject.id, user.id, semester, yr, marks, grade, file_path, file_name);
      flash(req, 'success', `Result uploaded for ${student.name} ${student.surname} (${student.reg_number}) — ${subject.code}, ${semester} ${yr}.`);
    }
  } catch (err) {
    console.error('Upload failed:', err);
    flash(req, 'error', 'Upload failed. Please try again.');
  }
  back();
});

// ---- View / download a result document (uploader only) ----
app.get('/lecturer/results/:id/file', requireRole('lecturer'), (req, res) => {
  const result = db.prepare(
    'SELECT * FROM results WHERE id = ? AND lecturer_id = ?'
  ).get(req.params.id, res.locals.user.id);
  if (!result) {
    flash(req, 'error', 'Result not found.');
    return res.redirect('/lecturer');
  }
  serveResultFile(req, res, result, '/lecturer');
});

// ---- Edit / delete previously uploaded results ----
app.get('/lecturer/results/:id/edit', requireRole('lecturer'), (req, res) => {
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
    subjects: db.prepare('SELECT * FROM subjects ORDER BY name').all(),
    semesters: SEMESTERS,
  });
});

app.post('/lecturer/results/:id/edit', requireRole('lecturer'), upload.single('file'), (req, res) => {
  const backToEdit = () => res.redirect(`/lecturer/results/${req.params.id}/edit`);
  try {
    const result = db.prepare(
      'SELECT * FROM results WHERE id = ? AND lecturer_id = ?'
    ).get(req.params.id, res.locals.user.id);
    if (!result) {
      flash(req, 'error', 'Result not found.');
      return res.redirect('/lecturer');
    }

    const subject = db.prepare('SELECT * FROM subjects WHERE id = ?').get(req.body.subject_id);
    const year = (req.body.year || '').toString().trim();
    const semester = req.body.semester;
    const marks = parseOptionalMarks(req.body.marks);
    let grade = (req.body.grade || '').toString().trim().toUpperCase();

    if (!subject) { flash(req, 'error', 'Please choose a valid subject.'); return backToEdit(); }
    if (!year) { flash(req, 'error', 'Academic year is required.'); return backToEdit(); }
    if (!SEMESTERS.includes(semester)) { flash(req, 'error', 'Please choose a valid semester.'); return backToEdit(); }
    if (marks !== null && (Number.isNaN(marks) || marks < 0 || marks > 100)) {
      flash(req, 'error', 'Marks must be a number between 0 and 100, or left empty.');
      return backToEdit();
    }

    if (!grade && marks !== null) grade = gradeFromMarks(marks);
    if (!grade) grade = null;

    let filePath = result.file_path;
    let fileName = result.file_name;
    if (req.file) {
      const ext = path.extname(req.file.originalname).toLowerCase();
      if (!magicOk(req.file.buffer, ext)) {
        flash(req, 'error', 'That file does not look like a real PDF or Word document.');
        return backToEdit();
      }
      const saved = saveResultFile(req.file.originalname, req.file.buffer);
      filePath = saved.file_path;
      fileName = saved.file_name;
    }

    db.prepare(`
      UPDATE results
      SET subject_id = ?, semester = ?, year = ?, marks = ?, grade = ?, file_path = ?, file_name = ?
      WHERE id = ? AND lecturer_id = ?
    `).run(subject.id, semester, year, marks, grade, filePath, fileName, req.params.id, res.locals.user.id);

    if (req.file) deleteResultFile(result.file_path);
    flash(req, 'success', req.file ? 'Result updated with a new document.' : 'Result updated.');
    res.redirect('/lecturer');
  } catch (err) {
    console.error('Edit failed:', err);
    flash(req, 'error', 'Could not save the result. Please try again.');
    backToEdit();
  }
});

app.post('/lecturer/results/:id/delete', requireRole('lecturer'), (req, res) => {
  const result = db.prepare(
    'SELECT file_path FROM results WHERE id = ? AND lecturer_id = ?'
  ).get(req.params.id, res.locals.user.id);
  const info = db.prepare(
    'DELETE FROM results WHERE id = ? AND lecturer_id = ?'
  ).run(req.params.id, res.locals.user.id);
  if (info.changes > 0) {
    if (result) deleteResultFile(result.file_path);
    flash(req, 'success', 'Result deleted.');
  } else {
    flash(req, 'error', 'Result not found.');
  }
  res.redirect('/lecturer');
});

// ---------------------------------------------------------- Student side
app.get('/student', requireRole('student'), (req, res) => {
  const user = res.locals.user;
  const { subject, semester, year } = req.query;

  let sql = `
    SELECT r.id, r.marks, r.grade, r.semester, r.year, r.file_path, r.file_name,
           s.code AS subject_code, s.name AS subject_name
    FROM results r JOIN subjects s ON s.id = r.subject_id
    WHERE r.student_id = ?
  `;
  const params = [user.id];
  if (subject) { sql += ' AND r.subject_id = ?'; params.push(subject); }
  if (semester) { sql += ' AND r.semester = ?'; params.push(semester); }
  if (year) { sql += ' AND r.year = ?'; params.push(year); }
  sql += ' ORDER BY r.year DESC, r.semester DESC, s.code';

  const results = db.prepare(sql).all(...params);
  const marked = results.filter((r) => r.marks != null);
  const average = marked.length
    ? (marked.reduce((sum, r) => sum + r.marks, 0) / marked.length).toFixed(1)
    : null;

  res.render('student/dashboard', {
    title: 'My Results',
    results,
    average,
    subjectOptions: db.prepare(`
      SELECT DISTINCT s.id, s.code, s.name FROM results r
      JOIN subjects s ON s.id = r.subject_id WHERE r.student_id = ? ORDER BY s.code
    `).all(user.id),
    semesterOptions: db.prepare(
      'SELECT DISTINCT semester AS v FROM results WHERE student_id = ? ORDER BY v DESC'
    ).all(user.id).map((r) => r.v),
    yearOptions: db.prepare(
      'SELECT DISTINCT year AS v FROM results WHERE student_id = ? ORDER BY v DESC'
    ).all(user.id).map((r) => r.v),
    filters: { subject: subject || '', semester: semester || '', year: year || '' },
  });
});

// ---- View a result in its exact uploaded format (embedded document) ----
app.get('/student/results/:id', requireRole('student'), (req, res) => {
  const result = db.prepare(`
    SELECT r.*, s.code AS subject_code, s.name AS subject_name
    FROM results r JOIN subjects s ON s.id = r.subject_id
    WHERE r.id = ? AND r.student_id = ?
  `).get(req.params.id, res.locals.user.id);
  if (!result) {
    flash(req, 'error', 'Result not found.');
    return res.redirect('/student');
  }
  const ext = (path.extname(result.file_path || '') || '').toLowerCase();
  const docKind = !result.file_path ? 'none'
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

// ---- View / download own result document (student only) ----
app.get('/student/results/:id/file', requireRole('student'), (req, res) => {
  const result = db.prepare(
    'SELECT * FROM results WHERE id = ? AND student_id = ?'
  ).get(req.params.id, res.locals.user.id);
  if (!result) {
    flash(req, 'error', 'Result not found.');
    return res.redirect('/student');
  }
  serveResultFile(req, res, result, '/student');
});

// ------------------------------------------------------------------ 404
app.use((req, res) => {
  res.status(404).render('404', { title: 'Page Not Found' });
});

// ----------------------------------------------------------- Error handler
app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  const message = err instanceof multer.MulterError
    ? (err.code === 'LIMIT_FILE_SIZE' ? 'File is too large (max 10 MB).' : err.message)
    : (err.message || 'Something went wrong.');
  flash(req, 'error', message);
  res.redirect(req.get('referer') || '/');
});

app.listen(PORT, () => {
  console.log(`Results Portal running at http://localhost:${PORT}`);
});
