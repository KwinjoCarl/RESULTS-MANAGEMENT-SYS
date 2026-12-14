const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const multer = require('multer');

require('./db'); // opens the database and runs migrations/seed
const { db } = require('./db');
const { flash } = require('./lib/flash');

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

// Template helpers available in every view
app.locals.fmtDateTime = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-GB', {
    year: 'numeric', month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
};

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

// Routes -----------------------------------------------------------------
app.get('/', (req, res) => {
  res.render('index', { title: 'Home' });
});
app.use(require('./routes/auth'));
app.use('/lecturer', require('./routes/lecturer'));
app.use('/student', require('./routes/student'));
app.use('/admin', require('./routes/admin'));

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
  if (req.path.startsWith('/lecturer/bulk') || req.xhr || req.accepts('json') === 'json' && !req.accepts('html')) {
    return res.status(500).json({ error: message });
  }
  flash(req, 'error', message);
  res.redirect(req.get('referer') || '/');
});

// Safety net: Express 4 does not catch async-handler rejections, and a hard
// crash would take the whole portal down. Log loudly instead of dying; the
// request itself still fails (client sees a hung/reset connection) but the
// server keeps serving everyone else.
process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection (server kept alive):', err);
});
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception (server kept alive):', err);
});

app.listen(PORT, () => {
  console.log(`Results Portal running at http://localhost:${PORT}`);
});
