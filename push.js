// ============================================================
//  push.js — arifa za web push (ujumbe, vikundi, simu ulizokosa)
// ============================================================
const { PushSub, NotifSetting, User } = require('./models');

let webpush = null;
try { webpush = require('web-push'); } catch { /* haijasakinishwa */ }
const PUB = process.env.VAPID_PUBLIC_KEY || '';
const PRIV = process.env.VAPID_PRIVATE_KEY || '';
const enabled = !!(webpush && PUB && PRIV);
if (enabled) webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com', PUB, PRIV);
else console.log('ℹ️  Web push is off (run: npm install web-push, and set VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY in .env).');

const publicKey = () => (enabled ? PUB : '');

async function allowed(userId, kind) {
    const s = await NotifSetting.findOne({ userId }).lean();
    if (!s) return { ok: true, preview: true };
    if (s.mutedUntil && new Date(s.mutedUntil) > new Date()) return { ok: false };
    if (s[kind] === false) return { ok: false };
    return { ok: true, preview: s.preview !== false };
}

async function sendRaw(userId, payload) {
    if (!enabled) return 0;
    const subs = await PushSub.find({ userId }).lean();
    let sent = 0;
    await Promise.all(subs.map(async (s) => {
        try {
            await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, JSON.stringify(payload), { TTL: 3600 });
            sent += 1;
        } catch (e) {
            if (e && (e.statusCode === 404 || e.statusCode === 410)) await PushSub.deleteOne({ endpoint: s.endpoint });
            else console.error('push error:', e && e.statusCode, e && e.body);
        }
    }));
    return sent;
}

async function notify(userId, kind, build) {
    if (!enabled) return;
    const a = await allowed(userId, kind);
    if (!a.ok) return;
    await sendRaw(userId, build(a.preview));
}

// Ujumbe wa mtu mmoja
async function notifyMessage(senderId, receiverId, message) {
    if (!enabled) return;
    const u = await User.findById(senderId).select('fname phoneNumber').lean();
    const name = (u && (u.fname || u.phoneNumber)) || 'New message';
    await notify(receiverId, 'messages', (preview) => ({
        title: name,
        body: preview ? (message.translatedText || message.text || (message.attachment ? '📎 Attachment' : 'New message')) : 'New message',
        tag: `chat:${senderId}`
    }));
}

// Ujumbe wa kundi (isPrivate = ujumbe unaopotea: maudhui hayaonyeshwi kwenye arifa)
async function notifyGroup(userId, group, senderName, text, isPrivate) {
    await notify(userId, 'groups', (preview) => ({
        title: group.name,
        body: preview && !isPrivate && text ? (senderName ? `${senderName}: ${text}` : text) : 'New message',
        tag: `group:${group._id}`
    }));
}

// Simu ambayo mpokeaji hakuwa mtandaoni
async function notifyMissedCall(receiverId, callerName, type) {
    await notify(receiverId, 'calls', () => ({
        title: 'Missed call',
        body: `${callerName} tried to call you (${type === 'video' ? 'video' : 'voice'})`,
        tag: `call:${receiverId}`
    }));
}

const sendTest = (userId) => sendRaw(userId, { title: 'GtalkLite', body: 'Notifications are working 🎉', tag: 'test' });

module.exports = { enabled, publicKey, notifyMessage, notifyGroup, notifyMissedCall, sendTest };