const { ModerationLog, User } = require('./models');
const { analyzeMessageContent } = require('./utils');

const BASE = process.env.PUBLIC_URL || 'https://gtalklite.onrender.com';
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/webm': 'webm', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg', 'audio/webm': 'webm', 'audio/wav': 'wav' };

const nameOf = async (id) => (await User.findById(id).select('fname').lean())?.fname || 'Unknown';
const toLog = (r, content, extra) => ({ ...extra, type: r.type, score: r.score, matchedWords: r.matched, content });

// Kabla ya kuhifadhi: inazuia maandishi yenye score 70+
async function isBlockedText(text, userId) {
    const bad = (analyzeMessageContent(text) || []).filter(r => r.score >= 70);
    if (!bad.length) return false;
    const userName = await nameOf(userId);
    await ModerationLog.insertMany(bad.map(r => toLog(r, text, { userId, userName, status: 'blocked' })));
    return true;
}

async function postForm(url, fields, fileField, buf, mime, headers = {}) {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    form.append(fileField, new Blob([buf], { type: mime }), `file.${EXT[mime]}`);
    const res = await fetch(url, { method: 'POST', headers, body: form, signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error(`${url}: ${res.status} ${await res.text()}`);
    return res.json();
}

// Baada ya kuhifadhi: inaweka kwenye queue
async function recordModeration(message) {
    const userId = String(message.sender);
    const base = { userId, userName: await nameOf(userId), messageId: String(message._id), source: message.groupId ? 'group' : 'direct' };
    const fromText = (text, media) => (analyzeMessageContent(text) || [])
        .filter(r => r.score < 70 || media === 'audio')
        .map(r => toLog(r, text, { ...base, media }));
    const logs = fromText(message.text, 'text');

    const att = message.attachment;
    const mime = (att?.mime || '').split(';')[0];
    if (att?.url && EXT[mime]) {
        try {
            const file = await fetch(new URL(att.url, BASE), { signal: AbortSignal.timeout(60000) });
            if (!file.ok) throw new Error(`Download: ${file.status}`);
            const buf = Buffer.from(await file.arrayBuffer());

            if (mime.startsWith('image/')) {
                const data = await postForm('https://api.sightengine.com/1.0/check.json',
                    { models: 'nudity-2.1', api_user: process.env.SIGHTENGINE_USER, api_secret: process.env.SIGHTENGINE_SECRET },
                    'media', buf, mime);
                const n = data.nudity || {};
                const score = Math.round(Math.max(n.sexual_activity || 0, n.sexual_display || 0, n.erotica || 0) * 100);
                if (score >= 50) logs.push({ ...base, media: 'image', type: 'nsfw', score, content: `Picha: ${att.url}` });
            } else {
                const data = await postForm('https://api.groq.com/openai/v1/audio/transcriptions',
                    { model: 'whisper-large-v3' }, 'file', buf, mime,
                    { Authorization: `Bearer ${process.env.GROQ_API_KEY}` });
                logs.push(...fromText(data.text, 'audio'));
            }
        } catch (e) { console.error('Media moderation error:', e.message); }
    }
    if (logs.length) await ModerationLog.insertMany(logs);
}

module.exports = { isBlockedText, recordModeration };