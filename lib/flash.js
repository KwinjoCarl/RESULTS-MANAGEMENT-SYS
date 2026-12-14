// Session-based flash messages, surfaced by the header partial.

function flash(req, type, text) {
  (req.session.messages = req.session.messages || []).push({ type, text });
}

module.exports = { flash };
