const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');

const DATA_DIR = path.join(__dirname, 'data');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'results.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT    NOT NULL,
    surname    TEXT    NOT NULL,
    username   TEXT    NOT NULL COLLATE NOCASE UNIQUE,
    email      TEXT    NOT NULL COLLATE NOCASE UNIQUE,
    password   TEXT    NOT NULL,
    role       TEXT    NOT NULL CHECK (role IN ('student', 'lecturer')),
    reg_number TEXT    COLLATE NOCASE UNIQUE
  );

  CREATE TABLE IF NOT EXISTS subjects (
    id   INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    code TEXT NOT NULL COLLATE NOCASE UNIQUE
  );

  CREATE TABLE IF NOT EXISTS results (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id INTEGER NOT NULL REFERENCES users(id)    ON DELETE CASCADE,
    subject_id INTEGER NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
    lecturer_id INTEGER NOT NULL REFERENCES users(id),
    semester   TEXT    NOT NULL,
    year       TEXT    NOT NULL,
    grade      TEXT,
    marks      REAL,
    file_path  TEXT,
    file_name  TEXT
  );

  -- One result per student per subject per semester/year; re-uploads replace it
  CREATE UNIQUE INDEX IF NOT EXISTS idx_results_unique
    ON results (student_id, subject_id, semester, year);
`);

// Migration: add document columns to databases created before file support
{
  const cols = db.prepare('PRAGMA table_info(results)').all().map((c) => c.name);
  if (!cols.includes('file_path')) db.exec('ALTER TABLE results ADD COLUMN file_path TEXT');
  if (!cols.includes('file_name')) db.exec('ALTER TABLE results ADD COLUMN file_name TEXT');
}

// Minimal single-page PDF generator (used to seed demo result documents)
function makePdf(lines) {
  const esc = (s) => s.replace(/[\\()]/g, (c) => '\\' + c);
  let content = 'BT\n/F1 16 Tf\n24 TL\n50 780 Td\n';
  lines.forEach((line, i) => {
    content += `(${esc(line)}) Tj${i < lines.length - 1 ? ' T*' : ''}\n`;
  });
  content += 'ET';

  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(content, 'utf8')} >>\nstream\n${content}\nendstream`,
  ];

  let pdf = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefStart = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  offsets.forEach((off) => { pdf += `${String(off).padStart(10, '0')} 00000 n \n`; });
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`;
  return Buffer.from(pdf, 'utf8');
}

function seed() {
  const subjectsEmpty = db.prepare('SELECT COUNT(*) AS n FROM subjects').get().n === 0;
  if (subjectsEmpty) {
    const insertSubject = db.prepare('INSERT INTO subjects (name, code) VALUES (?, ?)');
    const subjects = [
      ['Introduction to Programming', 'CS101'],
      ['Discrete Mathematics', 'MTH201'],
      ['Data Structures and Algorithms', 'CS204'],
      ['Statistics', 'STA210'],
    ];
    for (const [name, code] of subjects) insertSubject.run(name, code);
  }

  const usersEmpty = db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0;
  if (usersEmpty) {
    const password = bcrypt.hashSync('password123', 10);
    const insertUser = db.prepare(`
      INSERT INTO users (name, surname, username, email, password, role, reg_number)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const lecturerId = insertUser.run(
      'John', 'Mwansa', 'lecturer1', 'lecturer1@example.com', password, 'lecturer', null
    ).lastInsertRowid;
    const studentId = insertUser.run(
      'Chanda', 'Banda', 'student1', 'student1@example.com', password, 'student', 'STU001'
    ).lastInsertRowid;
    insertUser.run('Mary', 'Phiri', 'student2', 'student2@example.com', password, 'student', 'STU002');

    const subjectByCode = db.prepare('SELECT id, name FROM subjects WHERE code = ?');
    const insertResult = db.prepare(`
      INSERT INTO results (student_id, subject_id, lecturer_id, semester, year, marks, grade, file_path, file_name)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const samples = [
      ['CS101', 'Semester 1', '2025/2026', 85, 'A'],
      ['MTH201', 'Semester 1', '2025/2026', 72, 'B'],
      ['CS204', 'Semester 2', '2025/2026', 64, 'C'],
    ];
    for (const [code, semester, year, marks, grade] of samples) {
      const subject = subjectByCode.get(code);
      const stored = crypto.randomBytes(8).toString('hex') + '.pdf';
      const fileName = `${code}-${semester.replace(/\s/g, '')}-${year.replace(/\//g, '-')}-STU001.pdf`;
      fs.writeFileSync(path.join(UPLOADS_DIR, stored), makePdf([
        'ACADEMIC RESULTS SLIP',
        '',
        'Student: Chanda Banda',
        'Registration number: STU001',
        `Subject: ${subject.name} (${code})`,
        `Academic year: ${year}`,
        `Semester: ${semester}`,
        `Marks: ${marks}`,
        `Grade: ${grade}`,
      ]));
      insertResult.run(studentId, subject.id, lecturerId, semester, year, marks, grade, stored, fileName);
    }
  }
}
seed();

module.exports = { db, UPLOADS_DIR };
