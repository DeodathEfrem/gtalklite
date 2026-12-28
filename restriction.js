async function getRestriction(userId) {
    const { User } = require('./models');
    const u = await User.findById(userId).select('temporaryRestriction').lean();
    const t = u && u.temporaryRestriction;
    if (!t || !t.isRestricted) return null;
    if (t.restrictedUntil && t.restrictedUntil <= new Date()) return null; // muda umeisha
    return {
        message: 'Account is temporarily restricted. You can only receive calls and messages.',
        until: t.restrictedUntil || null
    };
}

async function blockIfRestricted(req, res, next) {
    try {
        const r = await getRestriction(req.user.userId);
        if (r) return res.status(403).json({ error: r.message, until: r.until });
        next();
    } catch (err) {
        console.error('Restriction check error:', err);
        res.status(500).json({ error: 'Server error' });
    }
}

module.exports = { getRestriction, blockIfRestricted };