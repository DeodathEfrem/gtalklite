// ============================================================
//  sessions.js — vifaa vilivyoingia (kila token = kifaa kimoja)
// ============================================================
const crypto = require('crypto');
const { Session } = require('./models');

const cache = new Map(); // hash -> { at, revoked }
const TTL = 30 * 1000;
const hashOf = (token) => crypto.createHash('sha256').update(token).digest('hex');

function describeDevice(ua = '') {
    const os = /Windows/i.test(ua) ? 'Windows' : /Android/i.test(ua) ? 'Android'
        : /iPhone|iPad|iOS/i.test(ua) ? 'iOS' : /Mac OS X|Macintosh/i.test(ua) ? 'macOS'
            : /Linux/i.test(ua) ? 'Linux' : 'Unknown system';
    const br = /Edg\//i.test(ua) ? 'Edge' : /OPR\/|Opera/i.test(ua) ? 'Opera'
        : /Chrome\//i.test(ua) ? 'Chrome' : /Firefox\//i.test(ua) ? 'Firefox'
            : /Safari\//i.test(ua) ? 'Safari' : 'Browser';
    return `${br} on ${os}`;
}

// Inaitwa na verifyUser: inaunda/kusasisha kipindi (session) na kuangalia kama kimeondolewa
async function touchSession(userId, token, req) {
    const hash = hashOf(token);
    const device = describeDevice(req.headers['user-agent']);
    const hit = cache.get(hash);
    if (hit && Date.now() - hit.at < TTL && (hit.revoked || hit.device === device)) return { hash, revoked: hit.revoked };
    const ip = (req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].trim();
    const run = () => Session.findOneAndUpdate(
        { userId, hash },
        { $set: { lastActive: new Date(), lastIp: ip }, $setOnInsert: { device, ip, createdAt: new Date() } },
        { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    ).lean();
    let doc;
    try { doc = await run(); } catch (e) {
        if (e && e.code === 11000) doc = await run();
        else throw e;
    }
    if (doc.revoked) {
        await Session.updateOne({ _id: doc._id }, { $inc: { revokedHits: 1 }, $set: { lastRevokedHit: new Date() } });
    } else if (doc.device !== device) {
        await Session.updateOne({ _id: doc._id }, { $set: { hijackAt: new Date(), hijackInfo: `${doc.device} → ${device}, IP: ${ip}` } });
    }
    cache.set(hash, { at: Date.now(), revoked: !!doc.revoked, device });
    return { hash, revoked: !!doc.revoked };
}

// Kuondoa kipindi: kinakataliwa mara moja na sockets zake zinakatwa
async function revoke(io, doc) {
    await Session.updateOne({ _id: doc._id }, { $set: { revoked: true } });
    cache.set(doc.hash, { at: Date.now(), revoked: true });
    try {
        const sockets = await io.in(`user:${doc.userId}`).fetchSockets();
        for (const s of sockets) {
            const t = s.handshake && s.handshake.auth && s.handshake.auth.token;
            if (t && hashOf(t) === doc.hash) {
                s.emit('force-logout', { reason: 'session-ended' });
                s.disconnect(true);
            }
        }
    } catch (e) {
        console.error('revoke sockets error:', e);
    }
}

module.exports = { hashOf, touchSession, revoke };