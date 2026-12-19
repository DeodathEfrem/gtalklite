const { io } = require('./config');
const { Notice } = require('./models');

const TYPES = ['announcement', 'info', 'alert'];

// Aina ya broadcast ya kawaida: announcement | info | alert
function normType(t) {
    const v = String(t || '').toLowerCase();
    if (v === 'warning') return 'alert';
    return TYPES.includes(v) ? v : 'announcement';
}

const noticeDto = (n) => ({
    id: n._id.toString(),
    type: n.type,
    message: n.message || '',
    mediaType: n.mediaType || 'text',
    mediaUrl: n.mediaUrl || null,
    createdAt: n.createdAt,
    readAt: n.readAt || null
});

// Inahifadhi notice kwa kila mpokeaji (hata asiye online) na kuwasukuma walio online papo hapo
async function sendNotices(userIds, { type, message = '', mediaType = 'text', mediaUrl = null }) {
    const ids = [...new Set((userIds || []).map(String))];
    let total = 0;
    const now = new Date();
    for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        const docs = await Notice.insertMany(
            chunk.map((userId) => ({ userId, type, message, mediaType, mediaUrl, createdAt: now })),
            { ordered: false }
        );
        for (const d of docs) io.to(`user:${d.userId}`).emit('notice-new', { notice: noticeDto(d) });
        total += docs.length;
    }
    return total;
}


const unescapeHtml = (s) => String(s || '')
    .replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#x2F;/g, '/').replace(/&amp;/g, '&');
// Ujumbe wa kukaribisha, mara moja tu kwa kila mtumiaji
async function sendWelcome(user) {
    const id = user._id.toString();
    if (await Notice.exists({ userId: id, type: 'welcome' })) return;
       const name = user.fname ? `, ${unescapeHtml(user.fname)}` : '';
    await sendNotices([id], {
        type: 'welcome',
        message: `Welcome to GtalkLite${name}! 🎉\n\nCongratulations on creating your account. Chat, call and translate messages instantly with friends anywhere in the world.\n\nYou're most welcome! 💙`
    });
}

module.exports = { normType, noticeDto, sendNotices, sendWelcome };