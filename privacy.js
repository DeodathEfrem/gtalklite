// ============================================================
//  privacy.js — nani anaona online/picha yangu, nani ananiongeza kwenye vikundi, typing
// ============================================================
const { PrivacySetting, User, Message } = require('./models');

const DEFAULT = { presence: 'everyone', photo: 'everyone', groupsAdd: 'everyone', typing: true };
const TTL = 60 * 1000;
const cache = new Map();        // userId -> { at, p }
const partnerCache = new Map(); // userId -> { at, set }
const typingOff = new Set();

PrivacySetting.find({ typing: false }).select('userId').lean()
    .then((rows) => rows.forEach((r) => typingOff.add(r.userId)))
    .catch(() => {});

async function getPrivacy(userId) {
    const hit = cache.get(userId);
    if (hit && Date.now() - hit.at < TTL) return hit.p;
    const doc = await PrivacySetting.findOne({ userId }).lean();
    const p = { ...DEFAULT, ...(doc || {}) };
    cache.set(userId, { at: Date.now(), p });
    return p;
}

function invalidate(userId, p) {
    cache.delete(userId);
    if (p && p.typing === false) typingOff.add(userId);
    else typingOff.delete(userId);
}

// Anayeandika "typing" kwa sasa amezima? (inaitwa kwenye handlers za sockets, bila await)
const typingHidden = (userId) => typingOff.has(userId);

// "Contacts" = watu ambao mmeshawahi kuchati
async function getPartners(userId) {
    const hit = partnerCache.get(userId);
    if (hit && Date.now() - hit.at < TTL) return hit.set;
    const [a, b] = await Promise.all([
        Message.distinct('receiver', { sender: userId }),
        Message.distinct('sender', { receiver: userId })
    ]);
    const set = new Set([...a, ...b].filter((x) => x && x !== userId));
    partnerCache.set(userId, { at: Date.now(), set });
    return set;
}

// items: [{ id: userId, dto: { isOnline, photoUrl, ... } }]; inabadilisha dto kulingana na faragha ya mwenye akaunti
async function applyPrivacy(viewerId, items) {
    const list = items.filter((x) => x && x.dto && x.id && String(x.id) !== viewerId);
    if (!list.length) return;
    const ids = [...new Set(list.map((x) => String(x.id)))];
    const [settings, owners, partners] = await Promise.all([
        PrivacySetting.find({ userId: { $in: ids } }).lean(),
        User.find({ _id: { $in: ids } }).select('blockedUsers.userId').lean(),
        getPartners(viewerId)
    ]);
    const sBy = new Map(settings.map((s) => [s.userId, s]));
    const blockedMe = new Set(owners
        .filter((o) => (o.blockedUsers || []).some((b) => b.userId === viewerId))
        .map((o) => o._id.toString()));
    const ok = (mode, id) => mode === 'everyone' || (mode === 'contacts' && partners.has(id));
    for (const x of list) {
        const id = String(x.id);
        const s = sBy.get(id) || DEFAULT;
        const blocked = blockedMe.has(id);
        if (blocked || !ok(s.presence || 'everyone', id)) x.dto.isOnline = false;
        if (blocked || !ok(s.photo || 'everyone', id)) x.dto.photoUrl = null;
    }
}

// Presence: inatumwa kwa watu mliochati nao tu (si kila mtu), na ikiwa sijaficha
async function emitPresence(io, userId, action) {
    try {
        const p = await getPrivacy(userId);
        if (p.presence === 'nobody') return;
        const partners = await getPartners(userId);
        for (const pid of partners) {
            io.to(`user:${pid}`).emit('user-status-change', { userId, action, timestamp: new Date() });
        }
    } catch (e) {
        console.error('emitPresence error:', e);
    }
}

// Watumiaji wanaoruhusiwa kuongezwa kwenye kundi na adderId
async function addableUsers(adderId, users) {
    if (!users.length) return users;
    const ids = users.map((u) => u._id.toString());
    const [settings, partners] = await Promise.all([
        PrivacySetting.find({ userId: { $in: ids } }).lean(),
        getPartners(adderId)
    ]);
    const sBy = new Map(settings.map((s) => [s.userId, s]));
    return users.filter((u) => {
        const id = u._id.toString();
        const mode = (sBy.get(id) || DEFAULT).groupsAdd || 'everyone';
        return mode === 'everyone' || (mode === 'contacts' && partners.has(id));
    });
}

module.exports = { getPrivacy, invalidate, typingHidden, getPartners, applyPrivacy, emitPresence, addableUsers };