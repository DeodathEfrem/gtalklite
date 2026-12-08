// ============================================================
//  middleware.js  —  Middleware za Uthibitisho (Auth) na Entry Gate
//  Inatoa: verifyUser, verifyAdmin, verifySystemAdmin, Entry Gate helpers
// ============================================================

const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const config = require('./config');

const { 
    JWT_SECRET, 
    USER_JWT_SECRET, 
    tokenBlacklist, 
    ENTRY_GATE_SECRET, 
    ENTRY_COOKIE, 
    ENTRY_TTL_MS,
    strictLimiter,
    dashboardLimiter
} = config;

// ================= ENTRY GATE (Dashboard Protection) =================
function signEntryToken() {
    const ts = Date.now().toString();
    const sig = crypto.createHmac('sha256', ENTRY_GATE_SECRET).update(ts).digest('hex');
    return `${ts}.${sig}`;
}

function verifyEntryToken(tok) {
    if (!tok) return false;
    const [ts, sig] = tok.split('.');
    if (!ts || !sig) return false;
    const expected = crypto.createHmac('sha256', ENTRY_GATE_SECRET).update(ts).digest('hex');
    if (expected !== sig) return false;
    return (Date.now() - parseInt(ts)) <= ENTRY_TTL_MS;
}

function requireEntryGate(req, res, next) {
    if (!verifyEntryToken(req.cookies[ENTRY_COOKIE])) {
        return res.redirect('/');
    }
    next();
}






async function verifyUser(req, res, next) {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) {
        return res.status(401).json({ error: 'Unauthorized - No token provided' });
    }
    if (tokenBlacklist.has(token)) {
        return res.status(401).json({ error: 'Token has been invalidated' });
    }

    let decoded;
    try {
        decoded = jwt.verify(token, USER_JWT_SECRET);
    } catch (err) {
        if (err.name === 'TokenExpiredError') {
            return res.status(401).json({ error: 'Session expired - Please login again' });
        }
        return res.status(401).json({ error: 'Invalid token' });
    }

    if (decoded.role !== 'user') {
        return res.status(403).json({ error: 'Invalid token type' });
    }

    try {
        const { User } = require('./models'); // lazy require kuepuka circular import
        const dbUser = await User.findById(decoded.userId).select('isBlocked');
        if (!dbUser) return res.status(401).json({ error: 'User not found' });
        if (dbUser.isBlocked) return res.status(403).json({ error: 'Your account has been blocked' });
        req.user = decoded;
        const sess = await require('./sessions').touchSession(decoded.userId, token, req);
        if (sess.revoked) return res.status(401).json({ error: 'This session was ended from another device' });
        next();
    } catch (err) {
        console.error('verifyUser DB error:', err);
        return res.status(500).json({ error: 'Server error' });
    }
}

// ================= ADMIN AUTHENTICATION =================
async function verifyAdmin(req, res, next) {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) {
        return res.status(401).json({ error: 'Unauthorized - No token provided' });
    }
    if (tokenBlacklist.has(token)) {
        return res.status(401).json({ error: 'Token has been invalidated' });
    }
    try {
        const decoded = jwt.verify(token, JWT_SECRET);
        // ⬅️ MUHIMU: kataa token yoyote isiyo ya admin/system_admin
        if (decoded.role !== 'admin' && decoded.role !== 'system_admin') {
            return res.status(403).json({ error: 'Access denied - Admin credentials required' });
        }
        req.admin = decoded;
        next();
    } catch (err) {
        if (err.name === 'TokenExpiredError') {
            return res.status(401).json({ error: 'Token expired - Please login again' });
        }
        return res.status(401).json({ error: 'Invalid token' });
    }
}

// ================= SYSTEM ADMIN AUTHENTICATION =================
function verifySystemAdmin(req, res, next) {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) {
        return res.status(401).json({ error: 'Unauthorized - No token provided' });
    }
    if (tokenBlacklist.has(token)) {
        return res.status(401).json({ error: 'Token has been invalidated' });
    }
    try {
        const decoded = jwt.verify(token, JWT_SECRET);
        if (decoded.dashboard !== 'system') {
            return res.status(403).json({ error: 'Access denied - System dashboard only' });
        }
        req.admin = decoded;
        next();
    } catch (err) {
        if (err.name === 'TokenExpiredError') {
            return res.status(401).json({ error: 'Token expired - Please login again' });
        }
        return res.status(401).json({ error: 'Invalid token' });
    }
}

// ================= EXPORTS =================
module.exports = {
    // Entry Gate
    signEntryToken,
    verifyEntryToken,
    requireEntryGate,
    
    // Auth Middlewares
    verifyUser,
    verifyAdmin,
    verifySystemAdmin,
    
    // Rate Limiters (Re-exported kutoka config kwa urahisi wa routes)
    strictLimiter,
    dashboardLimiter
};