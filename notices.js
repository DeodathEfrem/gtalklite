const { io } = require('./config');
const { Notice, User, UserPref } = require('./models');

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



// Fallback: tafsiri kila kipande kando, kisha unganisha kwa NAME_TOKEN
async function translateSegments(tpl, lang, translateText) {
    const out = [];
    for (const p of tpl.split(NAME_RE)) {
        const m = p.match(/^(\s*)([\s\S]*?)(\s*)$/);
        if (!m[2]) { out.push(p); continue; }
        const r = await translateText(m[2], lang);
        if (!r?.success || !r.translatedText) return null;
        out.push(m[1] + String(r.translatedText) + m[3]);
    }
    return out.join(NAME_TOKEN);
}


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

    const [users, prefs] = await Promise.all([
        User.find({ _id: { $in: ids } })
            .select('fname appSettings.translationEnabled appSettings.language').lean(),
        UserPref.find({ userId: { $in: ids } }).select('userId prefs').lean()
    ]);
    const byId = new Map(users.map((u) => [String(u._id), u]));
    const appLangs = new Map(prefs.map((p) => [p.userId, p.prefs && p.prefs.appLang]));

    // Lugha: 1) ya tafsiri (ikiwa imewashwa) 2) ya app 3) appSettings.language isiyo default
    // Kipaumbele: lugha ya tafsiri aliyoweka mtumiaji, kisha lugha ya app (ikiwa si 'en' ya default)
    const langOf = (id) => {
        const s = byId.get(id)?.appSettings || {};
        const app = appLangs.get(id);
        if (s.translationEnabled) return s.language || 'en';
        if (s.language && s.language !== 'en') return s.language;
        if (app && app !== 'en') return app;
        return null;
    };


    const byLang = new Map();
    const langs = wantsTranslate ? [...new Set(ids.map(langOf).filter(Boolean))] : [];
    if (langs.length) {
        const { translateText } = require('./services');
        const src = personal ? tpl.replace(NAME_RE, NAME_TOKEN) : tpl;
        for (const lang of langs) { // moja moja, kuepuka kuzuiwa na translator
            try {
                const r = await translateText(src, lang);
                if (!r?.success || !r.translatedText) {
                    console.warn(`Notice translate failed [${lang}]:`, r?.error || r);
                    continue;
                }
                let t = String(r.translatedText);
                if (personal && !new RegExp(NAME_TOKEN, 'i').test(t)) {
                    console.warn(`Notice translate [${lang}]: name tag lost, retrying by segments`);
                    t = await translateSegments(tpl, lang, translateText);
                    if (!t) continue;
                }
                if (t.trim().toLowerCase() !== src.trim().toLowerCase()) byLang.set(lang, t);


            } catch (e) { console.error(`Notice translate error [${lang}]:`, e.message); }
        }
    }



    console.log('NOTICE LANGS:', ids.slice(0, 20).map(id => ({
    id,
    lugha: langOf(id),
    settings: byId.get(id)?.appSettings,
    appLang: appLangs.get(id)
})), 'Translated:', [...byLang.keys()]);


    for (const id of ids) {
        const u = byId.get(id);
        const name = u ? unescapeHtml(u.fname).trim() : '';
        const text = personal ? fillName(tpl, name) : tpl;
        const t = byLang.get(langOf(id));
        const translated = t && personal ? t.replace(new RegExp(NAME_TOKEN, 'gi'), () => name || 'friend') : (t || null);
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