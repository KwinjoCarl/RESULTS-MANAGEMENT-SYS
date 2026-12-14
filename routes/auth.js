const express = require('express');
const bcrypt = require('bcryptjs');
const { db } = require('../db');
const { requireAuth } = require('../lib/auth');
const { flash } = require('../lib/flash');

const router = express.Router();

// ---------------------------------------------------------------- Registration
router.get('/register', (req, res) => {
  if (res.locals.user) return res.redirect('/dashboard');
  res.render('register', { title: 'Register', error: null, old: {} });
});

router.post('/register', (req, res) => {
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
  if (!/^[^\s@]+@[^\s@]+\.[^\s]+$/.test(email)) return fail('Please enter a valid email address.');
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

// ---------------------------------------------------------------------- Login
router.get('/login', (req, res) => {
  if (res.locals.user) return res.redirect('/dashboard');
  res.render('login', { title: 'Login', error: null, old: {} });
});

router.post('/login', (req, res) => {
  const username = (req.body.username || '').toString().trim();
  const password = (req.body.password || '').toString();
  const fail = () => res.render('login', { title: 'Login', error: 'Invalid username or password.', old: { username } });

  if (!username || !password) return fail();
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!user || !bcrypt.compareSync(password, user.password)) return fail();

  req.session.userId = user.id;
  res.redirect('/dashboard');
});

router.get('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/'));
});

// ------------------------------------------------------------------ Dashboard
router.get('/dashboard', requireAuth, (req, res) => {
  const role = res.locals.user.role;
  if (role === 'lecturer') return res.redirect('/lecturer');
  if (role === 'admin') return res.redirect('/admin');
  res.redirect('/student');
});

module.exports = router;
