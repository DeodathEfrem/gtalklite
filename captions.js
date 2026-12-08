// ============================================================
//  captions.js — manukuu ya moja kwa moja: msemaji → server (tafsiri) → msomaji
// ============================================================
const { translateText } = require('./services');

const isOid = (v) => typeof v === 'string' && /^[a-f\d]{24}$/i.test(v);
const room = (id) => `user:${id}`;
const LANGS = new Set(['en', 'sw', 'fr', 'ar', 'es', 'pt', 'de', 'zh', 'hi', 'ru']);
const subs = new Map(); // speakerId -> Map(subscriberId -> lugha ya kusomea)

function attach(io, socket) {
    const me = socket.userId;
    let tokens = 6;
    let last = Date.now();
    const take = () => {
        const now = Date.now();
        tokens = Math.min(6, tokens + (now - last) / 500);
        last = now;
        if (tokens < 1) return false;
        tokens -= 1;
        return true;
    };

    // "Nataka kusoma manukuu ya hawa watu, nitafsiriwe kwa lugha hii"
    socket.on('caption-sub', (d) => {
        const { peerIds, on, lang } = d || {};
        if (!Array.isArray(peerIds) || !LANGS.has(lang)) return;
        for (const pid of [...new Set(peerIds)].filter(isOid).slice(0, 12)) {
            if (pid === me) continue;
            let m = subs.get(pid);
            if (on === true) {
                if (!m) { m = new Map(); subs.set(pid, m); }
                m.set(me, lang);
            } else if (m) {
                m.delete(me);
                if (!m.size) subs.delete(pid);
            }
            io.to(room(pid)).emit('caption-need', { from: me, on: on === true });
        }
    });

    // Msemaji anatuma kilichotambuliwa; "to" = walio kwenye simu naye
    socket.on('caption-say', async (d) => {
        try {
            const { text, srcLang, to } = d || {};
            if (typeof text !== 'string' || !text.trim() || !Array.isArray(to) || !take()) return;
            const clean = text.trim().slice(0, 300);
            const src = LANGS.has(srcLang) ? srcLang : 'en';
            const mine = subs.get(me);
            if (!mine) return;
            const targets = [...mine].filter(([sid]) => to.includes(sid));
            if (!targets.length) return;

            const byLang = new Map();
            targets.forEach(([, lang]) => byLang.set(lang, clean));
            await Promise.all([...byLang.keys()].map(async (lang) => {
                if (lang === src) return;
                const r = await translateText(clean, lang);
                if (r && r.success) byLang.set(lang, r.translatedText);
            }));
            for (const [sid, lang] of targets) {
                io.to(room(sid)).emit('caption', {
                    from: me, text: byLang.get(lang), original: clean, srcLang: src, translated: lang !== src
                });
            }
        } catch (e) {
            console.error('caption-say error:', e);
        }
    });

    socket.on('disconnect', () => {
        const left = io.sockets.adapter.rooms.get(room(me));
        if (left && left.size > 0) return; // ana kifaa kingine kilichounganishwa
        for (const [pid, m] of subs) {
            if (m.delete(me)) {
                io.to(room(pid)).emit('caption-need', { from: me, on: false });
                if (!m.size) subs.delete(pid);
            }
        }
        subs.delete(me);
    });
}

module.exports = { attach };