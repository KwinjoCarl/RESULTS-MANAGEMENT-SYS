// Auth middlewares. requireRole also accepts an array of allowed roles so
// shared endpoints (e.g. admin oversight + lecturer actions) stay simple.

function requireAuth(req, res, next) {
  if (!res.locals.user) return res.redirect('/login');
  next();
}

function roleAllowed(user, roles) {
  const list = Array.isArray(roles) ? roles : [roles];
  return list.includes(user.role);
}

function requireRole(roles) {
  const list = Array.isArray(roles) ? roles : [roles];
  return (req, res, next) => {
    if (!res.locals.user) return res.redirect('/login');
    if (!roleAllowed(res.locals.user, list)) return res.redirect('/dashboard');
    next();
  };
}

// JSON variant for fetch/XHR endpoints: 401/403 payloads instead of redirects
function requireApiRole(roles) {
  const list = Array.isArray(roles) ? roles : [roles];
  return (req, res, next) => {
    if (!res.locals.user) {
      return res.status(401).json({ error: 'You must be signed in.' });
    }
    if (!roleAllowed(res.locals.user, list)) {
      return res.status(403).json({ error: 'You are not allowed to do that.' });
    }
    next();
  };
}

// Express 4 does not catch rejections from async route handlers — without
// this wrapper a throw becomes an unhandledRejection and kills the process.
const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

module.exports = { requireAuth, requireRole, requireApiRole, roleAllowed, asyncHandler };
