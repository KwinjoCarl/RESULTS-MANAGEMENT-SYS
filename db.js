const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');

// PORTAL_DATA_DIR lets tests/dev runs point at a scratch database
const DATA_DIR = process.env.PORTAL_DATA_DIR || path.join(__dirname, 'data');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'results.db'));
db.pragma('journal_mode = WAL');

const now = () => new Date().toISOString();

// ------------------------------------------------------------------ schema
// Fresh installs get the full target schema directly. Existing databases are
// upgraded in migrate() below — every step is idempotent.
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT    NOT NULL,
    surname    TEXT    NOT NULL,
    username   TEXT    NOT NULL COLLATE NOCASE UNIQUE,
    email      TEXT    NOT NULL COLLATE NOCASE UNIQUE,
    password   TEXT    NOT NULL,
    role       TEXT    NOT NULL CHECK (role IN ('student', 'lecturer', 'admin')),
    reg_number TEXT    COLLATE NOCASE UNIQUE
  );

  CREATE TABLE IF NOT EXISTS subjects (
    id   INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    code TEXT NOT NULL COLLATE NOCASE UNIQUE
  );

  CREATE TABLE IF NOT EXISTS results (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id        INTEGER NOT NULL REFERENCES users(id)    ON DELETE CASCADE,
    subject_id        INTEGER NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
    lecturer_id       INTEGER NOT NULL REFERENCES users(id),
    semester          TEXT    NOT NULL,
    academic_year     TEXT    NOT NULL,
    grade             TEXT,
    marks             REAL,
    status            TEXT    NOT NULL DEFAULT 'Published' CHECK (status IN ('Draft', 'Published')),
    file_key          TEXT,
    original_filename TEXT,
    created_at        TEXT    NOT NULL,
    updated_at        TEXT    NOT NULL
  );

  -- One result per student per subject per semester/year; re-uploads replace it
  CREATE UNIQUE INDEX IF NOT EXISTS idx_results_unique
    ON results (student_id, subject_id, semester, academic_year);

  CREATE TABLE IF NOT EXISTS subject_assignments (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    lecturer_id INTEGER NOT NULL REFERENCES users(id)    ON DELETE CASCADE,
    subject_id  INTEGER NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
    created_at  TEXT    NOT NULL,
    UNIQUE (lecturer_id, subject_id)
  );

  CREATE TABLE IF NOT EXISTS audit_logs (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id          INTEGER REFERENCES users(id) ON DELETE SET NULL,
    action           TEXT NOT NULL,
    target_result_id INTEGER,
    metadata         TEXT,
    created_at       TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs (created_at DESC);

  CREATE TABLE IF NOT EXISTS discrepancy_reports (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    result_id   INTEGER NOT NULL REFERENCES results(id) ON DELETE CASCADE,
    student_id  INTEGER NOT NULL REFERENCES users(id)   ON DELETE CASCADE,
    message     TEXT    NOT NULL,
    status      TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
    resolved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at  TEXT    NOT NULL,
    resolved_at TEXT
  );
`);

db.pragma('foreign_keys = ON');

// ---------------------------------------------------------------- migrations
function migrate() {
  const foreignKeysWereOn = db.pragma('foreign_keys', { simple: true });
  db.pragma('foreign_keys = OFF');

  const run = db.transaction(() => {
    // --- users: rebuild if the role CHECK does not yet allow 'admin'
    // Recipe per SQLite docs: with foreign_keys OFF, create a new table, copy
    // the rows, drop the old one, then rename. A rename of `users` itself
    // would rewrite the REFERENCES clauses in results/subject_assignments, so
    // the old table is only dropped, never renamed.
    const usersSql = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'"
    ).get();
    if (usersSql && !usersSql.sql.includes("'admin'")) {
      db.exec(`
        CREATE TABLE users_new (
          id         INTEGER PRIMARY KEY AUTOINCREMENT,
          name       TEXT    NOT NULL,
          surname    TEXT    NOT NULL,
          username   TEXT    NOT NULL COLLATE NOCASE UNIQUE,
          email      TEXT    NOT NULL COLLATE NOCASE UNIQUE,
          password   TEXT    NOT NULL,
          role       TEXT    NOT NULL CHECK (role IN ('student', 'lecturer', 'admin')),
          reg_number TEXT    COLLATE NOCASE UNIQUE
        );
        INSERT INTO users_new (id, name, surname, username, email, password, role, reg_number)
          SELECT id, name, surname, username, email, password, role, reg_number FROM users;
        DROP TABLE users;
        ALTER TABLE users_new RENAME TO users;
      `);
    }

    // --- results: rename legacy columns, then add the new ones
    const renameIf = (from, to) => {
      const cols = db.prepare('PRAGMA table_info(results)').all().map((c) => c.name);
      if (cols.includes(from) && !cols.includes(to)) {
        db.exec(`ALTER TABLE results RENAME COLUMN ${from} TO ${to}`);
      }
    };
    renameIf('file_path', 'file_key');
    renameIf('file_name', 'original_filename');
    renameIf('year', 'academic_year');

    const addIf = (column, ddl) => {
      const cols = db.prepare('PRAGMA table_info(results)').all().map((c) => c.name);
      if (!cols.includes(column)) db.exec(`ALTER TABLE results ADD COLUMN ${ddl}`);
    };
    addIf('status', "status TEXT NOT NULL DEFAULT 'Published'");
    addIf('created_at', "created_at TEXT");
    addIf('updated_at', "updated_at TEXT");

    db.prepare("UPDATE results SET status = 'Published' WHERE status IS NULL OR status = ''").run();
    const ts = now();
    db.prepare("UPDATE results SET created_at = ?, updated_at = ? WHERE created_at IS NULL OR updated_at IS NULL").run(ts, ts);

    // Unique index under the new column name (legacy name is dropped if present)
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'results'").all();
    if (indexes.some((i) => i.name === 'idx_results_unique')) {
      const idxSql = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'idx_results_unique'").get();
      if (idxSql && idxSql.sql && idxSql.sql.includes(', year')) {
        db.exec('DROP INDEX idx_results_unique');
        db.exec('CREATE UNIQUE INDEX idx_results_unique ON results (student_id, subject_id, semester, academic_year)');
      }
    } else {
      db.exec('CREATE UNIQUE INDEX idx_results_unique ON results (student_id, subject_id, semester, academic_year)');
    }

    // --- backfill lecturer subject assignments from existing results
    const hasAssignments = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'subject_assignments'"
    ).get();
    if (hasAssignments) {
      const assignedCount = db.prepare('SELECT COUNT(*) AS n FROM subject_assignments').get().n;
      if (assignedCount === 0) {
        db.exec(`
          INSERT OR IGNORE INTO subject_assignments (lecturer_id, subject_id, created_at)
          SELECT DISTINCT r.lecturer_id, r.subject_id, '${ts}'
          FROM results r
        `);
        // Demo convenience: a database seeded by an older version gets its
        // first lecturer assigned to every subject so nothing stops working.
        const firstLecturer = db.prepare(
          "SELECT id FROM users WHERE role = 'lecturer' ORDER BY id LIMIT 1"
        ).get();
        if (firstLecturer) {
          db.prepare(`
            INSERT OR IGNORE INTO subject_assignments (lecturer_id, subject_id, created_at)
            SELECT ?, id, ? FROM subjects
          `).run(firstLecturer.id, ts);
        }
      }
    }

    // Roll back the whole migration if anything violates FK integrity
    const violations = db.pragma('foreign_key_check');
    if (violations.length) throw new Error('foreign_key_check failed inside migration: ' + JSON.stringify(violations.slice(0, 5)));
  });

  try {
    run();
  } finally {
    if (foreignKeysWereOn) db.pragma('foreign_keys = ON');
  }
}
migrate();

// ------------------------------------------------------------------- helpers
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
    insertUser.run('Portal', 'Admin', 'admin', 'admin@example.com', bcrypt.hashSync('admin123', 10), 'admin', null);

    // Demo lecturer is responsible for every seeded subject
    db.prepare(`
      INSERT OR IGNORE INTO subject_assignments (lecturer_id, subject_id, created_at)
      SELECT ?, id, ? FROM subjects
    `).run(lecturerId, now());

    const subjectByCode = db.prepare('SELECT id, name FROM subjects WHERE code = ?');
    const insertResult = db.prepare(`
      INSERT INTO results (student_id, subject_id, lecturer_id, semester, academic_year, marks, grade, status, file_key, original_filename, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'Published', ?, ?, ?, ?)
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
      const ts = now();
      insertResult.run(studentId, subject.id, lecturerId, semester, year, marks, grade, stored, fileName, ts, ts);
    }
  }

  // Older databases upgraded by migrate() may not have an admin yet
  const hasAdmin = db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get();
  if (!hasAdmin) {
    db.prepare(`
      INSERT INTO users (name, surname, username, email, password, role, reg_number)
      VALUES ('Portal', 'Admin', 'admin', 'admin@example.com', ?, 'admin', NULL)
    `).run(bcrypt.hashSync('admin123', 10));
  }
}
seed();

module.exports = { db, UPLOADS_DIR, DATA_DIR };
