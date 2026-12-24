const { io } = require('./config');
const { Notice, User } = require('./models');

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
    translatedText: n.translatedText || null,
    mediaType: n.mediaType || 'text',
    mediaUrl: n.mediaUrl || null,
    createdAt: n.createdAt,
    readAt: n.readAt || null
});

const unescapeHtml = (s) => String(s || '')
    .replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#x2F;/g, '/').replace(/&amp;/g, '&');

// ================= {name} + TAFSIRI =================
const NAME_TOKEN = 'Zqxv'; // neno la mfano linalolindwa wakati wa kutafsiri, kisha kubadilishwa na jina halisi
const NAME_RE = /\{name\}/gi;
const hasName = (t) => /\{name\}/i.test(t);
const fillName = (t, name) => String(t).replace(NAME_RE, () => name || 'friend');

// Inarudisha Map: userId -> { text, translated }
//  text       = ujumbe asili wenye jina la mtu huyo
//  translated = tafsiri kwa lugha yake (kama ameshawasha tafsiri), vinginevyo null
// Tafsiri inafanywa MARA MOJA kwa kila lugha, si kwa kila mtu.
async function buildTexts(userIds, template, { translate = true, personalize = true } = {}) {
    const ids = [...new Set((userIds || []).map(String))];
    const out = new Map();
    const tpl = String(template || '');
    const personal = personalize && hasName(tpl);
    if (!ids.length) return out;

    const wantsTranslate = translate && tpl.trim().length > 0;
    if (!personal && !wantsTranslate) {
        ids.forEach((id) => out.set(id, { text: tpl, translated: null }));
        return out;
    }

    const users = await User.find({ _id: { $in: ids } })
        .select('fname appSettings.translationEnabled appSettings.language').lean();
    const byId = new Map(users.map((u) => [String(u._id), u]));

    const langs = new Set();
    if (wantsTranslate) {
        for (const u of users) {
            if (u.appSettings && u.appSettings.translationEnabled) langs.add(u.appSettings.language || 'en');
        }
    }

    const byLang = new Map();
    if (langs.size) {
        const { translateText } = require('./services');
        const src = personal ? tpl.replace(NAME_RE, NAME_TOKEN) : tpl;
        await Promise.all([...langs].slice(0, 15).map(async (lang) => {
            try {
                const r = await translateText(src, lang);
                if (!r || !r.success || !r.translatedText) return;
                const t = String(r.translatedText);
                if (personal && !new RegExp(NAME_TOKEN, 'i').test(t)) return; // jina limepotea, usitume tafsiri mbovu
                if (t.trim().toLowerCase() === src.trim().toLowerCase()) return; // tayari ipo kwa lugha hiyo
                byLang.set(lang, t);
            } catch (e) { console.error('Notice translate error:', e.message); }
        }));
    }

    for (const id of ids) {
        const u = byId.get(id);
        const name = u ? unescapeHtml(u.fname).trim() : '';
        const text = personal ? fillName(tpl, name) : tpl;
        let translated = null;
        if (u && u.appSettings && u.appSettings.translationEnabled) {
            const t = byLang.get(u.appSettings.language || 'en');
            if (t) translated = personal ? t.replace(new RegExp(NAME_TOKEN, 'gi'), () => name || 'friend') : t;
        }
        out.set(id, { text, translated });
    }
    return out;
}

// Inahifadhi notice kwa kila mpokeaji (hata asiye online) na kuwasukuma walio online papo hapo
async function sendNotices(userIds, { type, message = '', mediaType = 'text', mediaUrl = null, translate = true, personalize = true }) {
    const ids = [...new Set((userIds || []).map(String))];
    if (!ids.length) return 0;
    const texts = await buildTexts(ids, message, { translate, personalize });
    let total = 0;
    const now = new Date();
    for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        const docs = await Notice.insertMany(
            chunk.map((userId) => {
                const t = texts.get(userId);
                return {
                    userId, type,
                    message: t ? t.text : message,
                    translatedText: t ? t.translated : null,
                    mediaType, mediaUrl, createdAt: now
                };
            }),
            { ordered: false }
        );
        for (const d of docs) io.to(`user:${d.userId}`).emit('notice-new', { notice: noticeDto(d) });
        total += docs.length;
    }
    return total;
}

// Ujumbe wa kukaribisha, mara moja tu kwa kila mtumiaji
async function sendWelcome(user) {
    const id = user._id.toString();
    if (await Notice.exists({ userId: id, type: 'welcome' })) return;
    const name = user.fname ? `, ${unescapeHtml(user.fname)}` : '';
    await sendNotices([id], {
        type: 'welcome',
        message: `Welcome to GtalkLite${name}! 🎉\n\nCongratulations on creating your account. Chat, call and translate messages instantly with friends anywhere in the world.\n\nYou're most welcome! 💙`,
        translate: false,
        personalize: false
    });
}

module.exports = { normType, noticeDto, sendNotices, sendWelcome, buildTexts };