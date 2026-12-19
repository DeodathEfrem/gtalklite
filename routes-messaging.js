// ============================================================
//  routes-messaging.js  —  Messaging, Calls, Polls, Spaces, Stego
//  Inashughulika: Messages, Polls, Events, Location, Ephemeral, Stego
// ============================================================

const express = require('express');
const router = express.Router();
const fs = require('fs');
const crypto = require('crypto');

const bcrypt = require('bcrypt');

const config = require('./config');
const { verifyUser, verifyAdmin } = require('./middleware');
const { sanitizeInput, addLog, logAdminActivity, analyzeMessageContent } = require('./utils');
const { 
    Message, EditHistory, Pin, SavedMessage, Poll, Event, LocationShare, 
    ReadReceiptSettings, MessageRecall, User, ModerationLog, 
    EphemeralMessage, EphemeralReport, SecureStegoMessage, SecureStegoReport, 
    Space, SpaceMessage, Room
} = require('./models');
const { userSocketsMap } = require('./sockets');
const { 
    translateText, Steganography, countWords, sendPasswordOutOfBand, 
    destroySecureStego, closeSpace, sendMessageNotification, deliveryMetrics
} = require('./services');

const { io, secureStegoUpload } = config;

// ================= HELPER: EPHEMERAL DESTROY NOTIFIER =================
async function notifyEphemeralDestroyed(sender, receiver, messageId) {
    try {
        const m = await EphemeralMessage.findById(messageId).select('mediaUrl').lean();
        const match = m && m.mediaUrl ? /^\/uploads\/([^/\\]+)$/.exec(m.mediaUrl) : null;
        if (match) {
            const name = decodeURIComponent(match[1]);
            if (!name.includes('/') && !name.includes('\\')) fs.unlink(`uploads/${name}`, () => {});
        }
    } catch (e) { console.error('Ephemeral media cleanup error:', e); }

    const socketIds = [];
    const senderSockets = userSocketsMap.get(sender);
    const receiverSockets = userSocketsMap.get(receiver);
    if (senderSockets) socketIds.push(...senderSockets);
    if (receiverSockets) socketIds.push(...receiverSockets);
    for (const socketId of socketIds) {
        const socket = io.sockets.sockets.get(socketId);
        if (socket) socket.emit('ephemeral-destroyed', { messageId, timestamp: new Date() });
    }
}











// ================= MESSAGES =================
router.post('/messages/send', verifyUser, async (req, res) => {
    try {
        const sender = req.user.userId;
        const { receiver, chatId } = req.body;
        const text = typeof req.body.text === 'string' ? req.body.text.trim().slice(0, 4000) : '';
        if (!receiver || !/^[a-f\d]{24}$/i.test(receiver)) return res.status(400).json({ error: 'Valid receiver required' });
        if (!text) return res.status(400).json({ error: 'Text required' });
        if (sender === receiver) return res.status(400).json({ error: 'Cannot send to yourself' });

        const [senderUser, receiverUser] = await Promise.all([
            User.findById(sender).select('isShadowBanned temporaryRestriction').lean(),
            User.findById(receiver).select('isBlocked blockedUsers appSettings.translationEnabled appSettings.language').lean()
        ]);
        if (!receiverUser || receiverUser.isBlocked) return res.status(404).json({ error: 'Receiver not found' });
                if ((receiverUser.blockedUsers || []).some((b) => b.userId === sender)) {
            return res.status(403).json({ error: 'You cannot message this person' });
        }

        // Moderation
        const moderationResults = analyzeMessageContent(text);
        let messageBlocked = false;
        if (moderationResults) {
            const senderInfo = await User.findById(sender).select('fname phoneNumber').lean();
            for (const r of moderationResults) {
                const status = r.score >= 70 ? 'blocked' : 'pending';
                if (status === 'blocked') messageBlocked = true;
                await ModerationLog.create({ type: r.type, content: text, userId: sender, userName: senderInfo?.fname || 'Unknown', score: r.score, matchedWords: r.matched, status });
            }
        }
        if (messageBlocked) return res.status(403).json({ error: 'Message blocked by moderation system' });

        // Restriction check
        if (senderUser?.temporaryRestriction?.isRestricted && senderUser.temporaryRestriction.restrictedUntil && new Date() < new Date(senderUser.temporaryRestriction.restrictedUntil)) {
            return res.status(403).json({ error: 'Account is temporarily restricted', until: senderUser.temporaryRestriction.restrictedUntil });
        }

        // Shadow-banned au amezuiliwa na mpokeaji: ujumbe unahifadhiwa kwa mtumaji tu
        const blockedByReceiver = (receiverUser.blockedUsers || []).some(b => b.userId === sender);
        const hidden = !!senderUser?.isShadowBanned || blockedByReceiver;

              // Translation (lugha ya mpokeaji mwenyewe; la sivyo lugha uliyomwekea)
        let finalTranslatedText = null;
        const targetLang = hidden ? null : await pickTargetLang(sender, receiver, receiverUser);
        if (targetLang) {
            const result = await translateText(text, targetLang);
            if (result.success) finalTranslatedText = result.translatedText;
        }

        const message = await Message.create({ sender, receiver, text, originalText: text, translatedText: finalTranslatedText, isShadowHidden: hidden, readBy: [], deliveredTo: [], createdAt: new Date() });

        if (hidden) return res.json({ success: true, message });

        await sendMessageNotification(sender, receiver, message, message._id, chatId);
                push.notifyMessage(sender, receiver, message).catch(() => {});
        res.json({ success: true, message });
    } catch (error) {
        console.error('Send message error:', error);
        res.status(500).json({ error: error.message });
    }
});





















router.post('/messages/edit', verifyAdmin, async (req, res) => {
    try {
        const { messageId, newText, userId } = req.body;
        if (!messageId || !newText || !userId) return res.status(400).json({ error: 'Message ID, new text, and user ID required' });
        const message = await Message.findById(messageId);
        if (!message) return res.status(404).json({ error: 'Message not found' });
        if (message.sender !== userId) return res.status(403).json({ error: 'Only sender can edit this message' });
        
        const oldText = message.text;
        message.text = newText;
        message.isEdited = true;
        message.editedAt = new Date();
        message.editCount = (message.editCount || 0) + 1;
        if (!message.editHistory) message.editHistory = [];
        message.editHistory.push({ oldText, editedAt: new Date(), editedBy: userId });
        await message.save();
        
        await EditHistory.create({ messageId: message._id, oldText, editedAt: new Date(), editedBy: userId });
        const receiverSockets = userSocketsMap.get(message.receiver);
        if (receiverSockets) {
            for (const socketId of receiverSockets) {
                const socket = io.sockets.sockets.get(socketId);
                if (socket) socket.emit('message-edited', { messageId: message._id, newText: message.text, editCount: message.editCount, editedAt: message.editedAt });
            }
        }
        res.json({ success: true, message });
    } catch (error) {
        console.error('Message edit error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/messages/:messageId/history', verifyAdmin, async (req, res) => {
    try {
        const { messageId } = req.params;
        const history = await EditHistory.find({ messageId }).sort({ editedAt: -1 }).lean();
        res.json({ success: true, history });
    } catch (error) {
        console.error('Get edit history error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.post('/messages/pin', verifyAdmin, async (req, res) => {
    try {
        const { messageId, chatId, userId } = req.body;
        if (!messageId || !chatId || !userId) return res.status(400).json({ error: 'Missing fields' });
        const message = await Message.findById(messageId);
        if (!message) return res.status(404).json({ error: 'Message not found' });
        
        const existingPin = await Pin.findOne({ messageId });
        if (existingPin) {
            existingPin.isPinned = false;
            await existingPin.save();
            message.isPinned = false;
            await message.save();
            io.to(chatId).emit('message-unpinned', { messageId, chatId });
            return res.json({ success: true, pinned: false });
        }
        
        await Pin.create({ messageId, chatId, pinnedBy: userId, pinnedAt: new Date() });
        message.isPinned = true;
        await message.save();
        io.to(chatId).emit('message-pinned', { messageId, chatId, pinnedBy: userId, pinnedAt: new Date() });
        res.json({ success: true, pinned: true });
    } catch (error) {
        console.error('Pin message error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/messages/pinned/:chatId', verifyAdmin, async (req, res) => {
    try {
        const { chatId } = req.params;
        const pins = await Pin.find({ chatId, isPinned: true }).sort({ pinnedAt: -1 }).populate('messageId').lean();
        res.json({ success: true, pins });
    } catch (error) {
        console.error('Get pinned messages error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.post('/messages/save', verifyAdmin, async (req, res) => {
    try {
        const { messageId, userId, chatId, note } = req.body;
        if (!messageId || !userId) return res.status(400).json({ error: 'Missing fields' });
        const message = await Message.findById(messageId);
        if (!message) return res.status(404).json({ error: 'Message not found' });
        
        const existing = await SavedMessage.findOne({ userId, messageId });
        if (existing) {
            await SavedMessage.findByIdAndDelete(existing._id);
            return res.json({ success: true, saved: false });
        }
        await SavedMessage.create({ userId, messageId, chatId: chatId || 'personal', note: note || '', savedAt: new Date() });
        res.json({ success: true, saved: true });
    } catch (error) {
        console.error('Save message error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/messages/saved/:userId', verifyAdmin, async (req, res) => {
    try {
        const { userId } = req.params;
        const limit = parseInt(req.query.limit) || 50;
        const page = parseInt(req.query.page) || 1;
        const saved = await SavedMessage.find({ userId }).sort({ savedAt: -1 }).skip((page - 1) * limit).limit(limit).populate('messageId').lean();
        const total = await SavedMessage.countDocuments({ userId });
        res.json({ success: true, saved, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
    } catch (error) {
        console.error('Get saved messages error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.post('/messages/recall', verifyAdmin, async (req, res) => {
    try {
        const { messageId, userId } = req.body;
        if (!messageId || !userId) return res.status(400).json({ error: 'Missing fields' });
        const message = await Message.findById(messageId);
        if (!message) return res.status(404).json({ error: 'Message not found' });
        if (message.sender !== userId) return res.status(403).json({ error: 'Only sender can recall' });
        
        const timeLimit = 2 * 60 * 1000;
        if (Date.now() - new Date(message.createdAt).getTime() > timeLimit) return res.status(400).json({ error: 'Can only recall within 2 minutes' });
        
        message.isRecalled = true;
        message.recalledAt = new Date();
        message.text = '[This message was recalled]';
        await message.save();
        await MessageRecall.create({ messageId: message._id, recalledBy: userId, recalledAt: new Date() });
        
        const receiverSockets = userSocketsMap.get(message.receiver);
        if (receiverSockets) {
            for (const socketId of receiverSockets) {
                const socket = io.sockets.sockets.get(socketId);
                if (socket) socket.emit('message-recalled', { messageId: message._id, recalledBy: userId, recalledAt: new Date() });
            }
        }
        res.json({ success: true, message });
    } catch (error) {
        console.error('Recall message error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.post('/messages/read', verifyAdmin, async (req, res) => {
    try {
        const { messageId, userId } = req.body;
        if (!messageId || !userId) return res.status(400).json({ error: 'Missing fields' });
        const settings = await ReadReceiptSettings.findOne({ userId });
        if (settings && !settings.readReceipts) return res.json({ success: true, readReceiptsOff: true });

        const message = await Message.findById(messageId);
        if (!message) return res.status(404).json({ error: 'Message not found' });
        if (!message.readBy) message.readBy = [];
        
        if (!message.readBy.some(r => r.userId === userId)) {
            const wasEmpty = message.readBy.length === 0;
            message.readBy.push({ userId, readAt: new Date() });
            await message.save();
            if (wasEmpty) {
                const delay = Date.now() - new Date(message.createdAt).getTime();
                          deliveryMetrics.readReceiptDelays.push(delay);
                if (deliveryMetrics.readReceiptDelays.length > 300) deliveryMetrics.readReceiptDelays.shift();
            }
            const senderSockets = userSocketsMap.get(message.sender);
            if (senderSockets) {
                for (const socketId of senderSockets) {
                    const socket = io.sockets.sockets.get(socketId);
                    if (socket) socket.emit('message-read', { messageId, userId, readAt: new Date() });
                }
            }
        }
        res.json({ success: true });
    } catch (error) {
        console.error('Mark message read error:', error);
        res.status(500).json({ error: error.message });
    }
});



// ================= CHAT API KWA USER (MPYA) =================
router.get('/me', verifyUser, async (req, res) => {
    try {
        const user = await User.findById(req.user.userId)
            .select('phoneNumber fname middleName lastname email gender photo appSettings isVerified createdAt status').lean();
        if (!user) return res.status(404).json({ error: 'User not found' });
        res.json({ success: true, user: { ...user, photoUrl: user.photo ? `/uploads/${user.photo}` : null } });
    } catch (err) {
        console.error('Get me error:', err);
        res.status(500).json({ error: err.message });
    }
});


// ================= NOTICES (GtalkLite official) =================
const { Notice } = require('./models');
const { noticeDto } = require('./notices');

router.get('/notices', verifyUser, async (req, res) => {
    try {
        const me = req.user.userId;
        const limit = Math.min(parseInt(req.query.limit) || 100, 200);
        const [rows, unread] = await Promise.all([
            Notice.find({ userId: me }).sort({ createdAt: -1 }).limit(limit).lean(),
            Notice.countDocuments({ userId: me, readAt: null })
        ]);
        res.json({ success: true, notices: rows.reverse().map(noticeDto), unread });
    } catch (err) {
        console.error('Notices error:', err);
        res.status(500).json({ error: err.message });
    }
});

router.post('/notices/read', verifyUser, async (req, res) => {
    try {
        await Notice.updateMany({ userId: req.user.userId, readAt: null }, { $set: { readAt: new Date() } });
        res.json({ success: true });
    } catch (err) {
        console.error('Notices read error:', err);
        res.status(500).json({ error: err.message });
    }
});


router.post('/notices/delete', verifyUser, async (req, res) => {
    try {
        const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).filter((x) => /^[a-f\d]{24}$/i.test(String(x))).slice(0, 200);
        if (!ids.length) return res.status(400).json({ error: 'No messages selected' });
        const r = await Notice.deleteMany({ userId: req.user.userId, _id: { $in: ids } });
        res.json({ success: true, deleted: r.deletedCount || 0 });
    } catch (err) {
        console.error('Notices delete error:', err);
        res.status(500).json({ error: err.message });
    }
});




router.get('/chat/lookup/:phone', verifyUser, async (req, res) => {
    try {
        const phone = req.params.phone.toString().replace(/\D/g, '');
        if (phone.length < 7) return res.status(400).json({ error: 'Invalid phone number' });
        const user = await User.findOne({ phoneNumber: phone, isVerified: true, isBlocked: false })
            .select('fname lastname photo isOnline').lean();
        if (!user || user._id.toString() === req.user.userId) return res.status(404).json({ error: 'User not found' });
        const dto = { id: user._id, fname: user.fname || '', lastname: user.lastname || '', photoUrl: user.photo ? `/uploads/${user.photo}` : null, isOnline: !!user.isOnline };
        await privacy.applyPrivacy(req.user.userId, [{ id: user._id.toString(), dto }]);
        res.json({ success: true, user: dto });
    } catch (err) {
        console.error('Lookup error:', err);
        res.status(500).json({ error: err.message });
    }
});

router.get('/conversations', verifyUser, async (req, res) => {
    try {
        const me = req.user.userId;
        const rows = await Message.aggregate([
                       { $match: { deletedFor: { $ne: me }, $or: [{ sender: me }, { receiver: me, isShadowHidden: { $ne: true } }] } },
            { $sort: { createdAt: -1 } },
            { $addFields: { other: { $cond: [{ $eq: ['$sender', me] }, '$receiver', '$sender'] } } },
            { $group: {
                _id: '$other',
                last: { $first: '$$ROOT' },
                unread: { $sum: { $cond: [
                    { $and: [
                        { $eq: ['$receiver', me] },
                        { $not: [{ $in: [me, { $map: { input: { $ifNull: ['$readBy', []] }, as: 'r', in: '$$r.userId' } }] }] }
                    ] }, 1, 0
                ] } }
            } },
            { $sort: { 'last.createdAt': -1 } },
            { $limit: 100 }
        ]);

        const ids = rows.map(r => r._id).filter(id => /^[a-f\d]{24}$/i.test(id));
        const users = await User.find({ _id: { $in: ids } }).select('fname lastname photo isOnline').lean();
        const byId = new Map(users.map(u => [u._id.toString(), u]));

        const conversations = rows.filter(r => byId.has(r._id)).map(r => {
            const u = byId.get(r._id);
            const m = r.last;
            return {
                userId: r._id,
                user: { fname: u.fname || '', lastname: u.lastname || '', photoUrl: u.photo ? `/uploads/${u.photo}` : null, isOnline: !!u.isOnline },
                lastMessage: { text: m.text || (m.attachment ? ({ image: '📷 Photo', video: '🎬 Video', document: '📄 Document' }[m.attachment.kind] || '📎 Attachment') : ''), translatedText: m.translatedText || null, fromMe: m.sender === me, isRecalled: !!m.isRecalled, createdAt: m.createdAt },
                unread: r.unread
            };
        });
                await privacy.applyPrivacy(me, conversations.map((c) => ({ id: c.userId, dto: c.user })));
        res.json({ success: true, conversations });
    } catch (err) {
        console.error('Conversations error:', err);
        res.status(500).json({ error: err.message });
    }
});

router.get('/messages/with/:otherId', verifyUser, async (req, res) => {
    try {
        const me = req.user.userId;
        const { otherId } = req.params;
        if (!/^[a-f\d]{24}$/i.test(otherId)) return res.status(400).json({ error: 'Invalid user id' });
        const limit = Math.min(parseInt(req.query.limit) || 30, 100);

               const query = { deletedFor: { $ne: me }, $or: [
            { sender: me, receiver: otherId },
            { sender: otherId, receiver: me, isShadowHidden: { $ne: true } }
        ] };
        if (req.query.before) {
            const d = new Date(req.query.before);
            if (!isNaN(d)) query.createdAt = { $lt: d };
        }

        const [rows, otherSettings] = await Promise.all([
            Message.find(query).sort({ createdAt: -1 }).limit(limit).lean(),
            ReadReceiptSettings.findOne({ userId: otherId }).lean()
        ]);
        const hideReads = otherSettings && otherSettings.readReceipts === false;
        const hasMore = rows.length === limit;
        const messages = rows.reverse().map(m => (hideReads && m.sender === me ? { ...m, readBy: [] } : m));
        res.json({ success: true, messages, hasMore });
    } catch (err) {
        console.error('Chat history error:', err);
        res.status(500).json({ error: err.message });
    }
});

router.post('/messages/read-chat', verifyUser, async (req, res) => {
    try {
        const me = req.user.userId;
        const { otherUserId } = req.body;
        if (!otherUserId || !/^[a-f\d]{24}$/i.test(otherUserId)) return res.status(400).json({ error: 'Valid otherUserId required' });

        const now = new Date();
        const result = await Message.updateMany(
            { sender: otherUserId, receiver: me, 'readBy.userId': { $ne: me } },
            { $push: { readBy: { userId: me, readAt: now } } }
        );
        const count = result.modifiedCount ?? result.nModified ?? 0;

        if (count > 0) {
            const settings = await ReadReceiptSettings.findOne({ userId: me }).lean();
            if (!settings || settings.readReceipts !== false) {
                const sids = userSocketsMap.get(otherUserId);
                if (sids) for (const sid of sids) {
                    const s = io.sockets.sockets.get(sid);
                    if (s) s.emit('chat-read', { userId: me, readAt: now });
                }
            }
        }
        res.json({ success: true, count });
    } catch (err) {
        console.error('Read chat error:', err);
        res.status(500).json({ error: err.message });
    }
});


router.get('/calls', verifyUser, async (req, res) => {
    try {
        const me = req.user.userId;
        const { Call, CallHide, Group, GroupMessage } = require('./models');
        const hidden = new Set((await CallHide.find({ userId: me }).select('callId').lean()).map(h => h.callId));

        const calls = await Call.find({ mode: '1-1', 'participants.userId': me }).sort({ startTime: -1 }).limit(150).lean();
        const otherIds = [...new Set(calls
            .map(c => (c.callerId === me ? c.receiverId : c.callerId))
            .filter(id => id && isOid(id)))];
        const users = await User.find({ _id: { $in: otherIds } }).select('fname lastname photo').lean();
        const byId = new Map(users.map(u => [u._id.toString(), u]));

        const result = calls.filter(c => !hidden.has(c.callId)).map((c) => {
            const outgoing = c.callerId === me;
            const otherId = outgoing ? c.receiverId : c.callerId;
            const u = byId.get(otherId);
            if (!u) return null;
            return {
                callId: c.callId, callType: c.callType, direction: outgoing ? 'outgoing' : 'incoming',
                status: c.status, startTime: c.startTime, duration: c.duration || 0,
                user: { id: otherId, fname: u.fname || '', lastname: u.lastname || '', photoUrl: u.photo ? `/uploads/${u.photo}` : null }
            };
        }).filter(Boolean);

        // Simu za vikundi (kadi za simu ndani ya vikundi vyangu)
        const groups = await Group.find({ 'members.userId': me }).select('name photo').lean();
        const gById = new Map(groups.map(g => [g._id.toString(), g]));
        const gcalls = groups.length
            ? await GroupMessage.find({ groupId: { $in: [...gById.keys()] }, type: 'call' }).sort({ createdAt: -1 }).limit(150).lean()
            : [];
        for (const m of gcalls) {
            if (!m.call || hidden.has(m.call.callId)) continue;
            const g = gById.get(m.groupId);
            if (!g) continue;
            const outgoing = m.call.by === me;
            const joined = m.call.joined || [];
            let status;
            if (m.call.status === 'ongoing') status = 'ongoing';
            else if (outgoing) status = (m.call.duration > 0 || joined.length > 1) ? 'answered' : 'noanswer';
            else status = joined.includes(me) ? 'answered' : 'missed';
            result.push({
                callId: m.call.callId, callType: m.call.kind === 'video' ? 'video' : 'voice',
                direction: outgoing ? 'outgoing' : 'incoming', status, startTime: m.createdAt,
                duration: m.call.duration || 0, isGroup: true,
                group: { id: m.groupId, name: g.name, photoUrl: g.photo ? `/uploads/${encodeURIComponent(g.photo)}` : null }
            });
        }

                await privacy.applyPrivacy(me, result.filter((r) => r.user).map((r) => ({ id: r.user.id, dto: r.user })));

        result.sort((a, b) => new Date(b.startTime) - new Date(a.startTime));
        res.json({ success: true, calls: result.slice(0, 200) });
    } catch (err) {
        console.error('Calls list error:', err);
        res.status(500).json({ error: err.message });
    }
});

// Kufuta simu kutoka historia yangu tu
router.post('/calls/delete', verifyUser, async (req, res) => {
    try {
        const me = req.user.userId;
        const { CallHide } = require('./models');
        const ids = [...new Set((Array.isArray(req.body.callIds) ? req.body.callIds : [])
            .filter(x => typeof x === 'string' && x.length > 0 && x.length <= 80))].slice(0, 200);
        if (!ids.length) return res.status(400).json({ error: 'No calls selected' });
        await CallHide.bulkWrite(ids.map(callId => ({
            updateOne: {
                filter: { userId: me, callId },
                update: { $setOnInsert: { userId: me, callId, createdAt: new Date() } },
                upsert: true
            }
        })));
        res.json({ success: true });
    } catch (err) {
        console.error('Calls delete error:', err);
        res.status(500).json({ error: err.message });
    }
});


// ================= STATUS (stories za saa 24) =================
const mongooseLib = require('mongoose');
const StatusShare = mongooseLib.models.StatusShare || mongooseLib.model('StatusShare', new mongooseLib.Schema({
    statusId: { type: String, index: true },
    audience: [String],
    mentions: [{ _id: false, id: String, name: String }],
    createdAt: { type: Date, default: Date.now, expires: 86400 }
}));
const idList = (raw, max) => {
    try { return [...new Set(JSON.parse(raw || '[]'))].filter(isOid).slice(0, max); } catch { return []; }
};
async function sharesFor(list) {
    const rows = await StatusShare.find({ statusId: { $in: list.map((s) => String(s._id)) } }).lean();
    return new Map(rows.map((r) => [r.statusId, r]));
}
const canSee = (share, me) => !share || !share.audience.length || share.audience.includes(me);

async function saveShare(req, s) {
    try {
        const me = req.user.userId;
        const picked = idList(req.body.audience, 200);
        const wanted = idList(req.body.mentions, 10).filter((id) => id !== me);
        if (!picked.length && !wanted.length) return;
        const users = await User.find({ _id: { $in: wanted }, isBlocked: false, 'blockedUsers.userId': { $ne: me } }).select('fname').lean();
        const mentions = users.map((u) => ({ id: String(u._id), name: u.fname || 'Friend' }));
        const audience = picked.length ? [...new Set([...picked, ...mentions.map((m) => m.id)])] : [];
        await StatusShare.create({ statusId: String(s._id), audience, mentions });
        for (const m of mentions) {
            const text = '📣 I mentioned you in my status';
            const message = await Message.create({ sender: me, receiver: m.id, text, originalText: text, readBy: [], deliveredTo: [], createdAt: new Date() });
            await sendMessageNotification(me, m.id, message, message._id);
            push.notifyMessage(me, m.id, message).catch(() => {});
        }
    } catch (e) { console.error('Status share error:', e); }
}

const { StatusUpdate, ContactSync } = require('./models');
const STATUS_TTL_MS = 24 * 60 * 60 * 1000;
const STATUS_COLORS = ['#0B1F4B', '#2563eb', '#1e40af', '#0e7490', '#7c3aed', '#be185d', '#b45309', '#15803d'];
const isOid = (v) => typeof v === 'string' && /^[a-f\d]{24}$/i.test(v);
const safeName = (n) => typeof n === 'string' && n && !n.includes('/') && !n.includes('\\');

function statusDto(s, me) {
    return {
        id: s._id.toString(),
        type: s.type,
        text: s.text || '',
        bgColor: s.bgColor,
        mediaUrl: s.mediaFilename ? `/uploads/${encodeURIComponent(s.mediaFilename)}` : null,
        createdAt: s.createdAt,
        expiresAt: s.expiresAt,
        seen: (s.viewers || []).some(v => v.userId === me),

        seen: (s.viewers || []).some(v => v.userId === me),
liked: (s.viewers || []).some(v => v.userId === me && v.liked)
    };
}

const userDto = (u) => ({
    id: u._id.toString(),
    fname: u.fname || '',
    lastname: u.lastname || '',
    photoUrl: u.photo ? `/uploads/${u.photo}` : null
});




const multerLib = require('multer');
const STATUS_MIME = {
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
    'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov'
};
const statusUpload = multerLib({
    storage: require('./cloud')(STATUS_MIME),
    limits: { fileSize: 30 * 1024 * 1024 },
    fileFilter: (req, file, cb) => (STATUS_MIME[file.mimetype] ? cb(null, true) : cb(new Error('Choose a photo or a video')))
});



router.post('/status', verifyUser, (req, res, next) => {
    statusUpload.single('media')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'File must be under 30 MB' : err.message });
    next();
});
}, async (req, res) => {
    const file = req.file;
    const drop = () => { if (file) fs.unlink(file.path, () => {}); };
    try {
        const me = req.user.userId;
       const type = ['image', 'video'].includes(req.body.type) ? req.body.type : 'text';
        const text = (req.body.text || '').toString().trim().slice(0, type === 'text' ? 700 : 300);
        const bgColor = STATUS_COLORS.includes(req.body.bgColor) ? req.body.bgColor : STATUS_COLORS[0];

        if (type === 'text' && !text) { drop(); return res.status(400).json({ error: 'Write something first' }); }
        if (type === 'image' && (!file || !file.mimetype.startsWith('image/'))) {

if (type === 'video' && (!file || !file.mimetype.startsWith('video/'))) {
    drop();
    return res.status(400).json({ error: 'Please choose a video' });
}


            drop();
            return res.status(400).json({ error: 'Please choose an image' });
        }

        const user = await User.findById(me).select('temporaryRestriction').lean();
        const tr = user?.temporaryRestriction;
        if (tr?.isRestricted && tr.restrictedUntil && new Date() < new Date(tr.restrictedUntil)) {
            drop();
            return res.status(403).json({ error: 'Account is temporarily restricted' });
        }

        if (text) {
            const mod = analyzeMessageContent(text);
            if (mod && mod.some(r => r.score >= 70)) {
                drop();
                return res.status(403).json({ error: 'Status blocked by moderation system' });
            }
        }

        const active = await StatusUpdate.countDocuments({ userId: me, expiresAt: { $gt: new Date() } });
        if (active >= 30) { drop(); return res.status(429).json({ error: 'Too many status updates today' }); }

        const s = await StatusUpdate.create({
            userId: me, type, text, bgColor,
            mediaFilename: type !== 'text' ? file.filename : null,
            expiresAt: new Date(Date.now() + STATUS_TTL_MS)
        });
        await saveShare(req, s);
        res.json({ success: true, status: statusDto(s, me) });
    } catch (err) {
        drop();
        console.error('Post status error:', err);
        res.status(500).json({ error: err.message });
    }
});

router.get('/status/feed', verifyUser, async (req, res) => {
    try {
        const me = req.user.userId;
        const [owners, sentTo, receivedFrom, meUser] = await Promise.all([
            ContactSync.distinct('ownerId', { matchedUserId: me }),
            Message.distinct('receiver', { sender: me }),
            Message.distinct('sender', { receiver: me, isShadowHidden: { $ne: true } }),
            User.findById(me).select('blockedUsers').lean()
        ]);
        const received = new Set(receivedFrom);
        const mutual = sentTo.filter(id => received.has(id));
        const iBlocked = new Set((meUser?.blockedUsers || []).map(b => b.userId));
        const tagged = await StatusShare.find({ 'mentions.id': me }).select('statusId').lean();
        const taggers = await StatusUpdate.distinct('userId', { _id: { $in: tagged.map((t) => t.statusId) } });
        const candidates = [...new Set([...owners, ...mutual, ...taggers])].filter(id => id !== me && isOid(id) && !iBlocked.has(id));
        if (!candidates.length) return res.json({ success: true, groups: [] });

        const posters = await User.find({
            _id: { $in: candidates }, isBlocked: false, isShadowBanned: { $ne: true }, 'blockedUsers.userId': { $ne: me }
        }).select('fname lastname photo').lean();
        const ids = posters.map(u => u._id.toString());
        const all = await StatusUpdate.find({ userId: { $in: ids }, expiresAt: { $gt: new Date() } }).sort({ createdAt: 1 }).lean();
        const shares = await sharesFor(all);
        const updates = all.filter((s) => canSee(shares.get(String(s._id)), me));

        const byUser = new Map();
        for (const s of updates) {
            if (!byUser.has(s.userId)) byUser.set(s.userId, []);
            byUser.get(s.userId).push({ ...statusDto(s, me), mentions: shares.get(String(s._id))?.mentions || [] });
        }
        const groups = posters
            .filter(u => byUser.has(u._id.toString()))
            .map(u => {
                const list = byUser.get(u._id.toString());
                return {
                    user: userDto(u),
                    updates: list,
                    unseen: list.filter(x => !x.seen).length,
                    latestAt: list[list.length - 1].createdAt
                };
            });
        groups.sort((a, b) => ((b.unseen > 0) - (a.unseen > 0)) || (new Date(b.latestAt) - new Date(a.latestAt)));
        res.json({ success: true, groups });
    } catch (err) {
        console.error('Status feed error:', err);
        res.status(500).json({ error: err.message });
    }
});

router.get('/status/mine', verifyUser, async (req, res) => {
    try {
        const me = req.user.userId;
        const list = await StatusUpdate.find({ userId: me, expiresAt: { $gt: new Date() } }).sort({ createdAt: 1 }).lean();
        const shares = await sharesFor(list);
        const viewerIds = [...new Set(list.flatMap(s => (s.viewers || []).map(v => v.userId)))].filter(isOid);
        const users = await User.find({ _id: { $in: viewerIds } }).select('fname lastname photo').lean();
        const byId = new Map(users.map(u => [u._id.toString(), u]));

        const updates = list.map((s) => {
            const viewers = (s.viewers || [])
                .map(v => { const u = byId.get(v.userId); return u ? { viewedAt: v.viewedAt, liked: !!v.liked, user: userDto(u) } : null;  })
                .filter(Boolean)
                .sort((a, b) => new Date(b.viewedAt) - new Date(a.viewedAt));
            return { ...statusDto(s, me), mentions: shares.get(String(s._id))?.mentions || [], viewers, viewCount: viewers.length };
        });
        res.json({ success: true, updates });
    } catch (err) {
        console.error('My status error:', err);
        res.status(500).json({ error: err.message });
    }
});

router.post('/status/:id/view', verifyUser, async (req, res) => {
    try {
        const me = req.user.userId;
        const { id } = req.params;
        if (!isOid(id)) return res.status(400).json({ error: 'Invalid id' });
        const s = await StatusUpdate.findOne({ _id: id, expiresAt: { $gt: new Date() } }).select('userId').lean();
        if (!s || s.userId === me) return res.json({ success: true });
        const owner = await User.findById(s.userId).select('blockedUsers isShadowBanned').lean();
        if (!owner || owner.isShadowBanned || (owner.blockedUsers || []).some(b => b.userId === me)) {
            return res.json({ success: true });
        }
        await StatusUpdate.updateOne(
            { _id: id, 'viewers.userId': { $ne: me } },
            { $push: { viewers: { userId: me, viewedAt: new Date() } } }
        );
        res.json({ success: true });
    } catch (err) {
        console.error('View status error:', err);
        res.status(500).json({ error: err.message });
    }
});




router.post('/status/:id/like', verifyUser, async (req, res) => {
    try {
        const me = req.user.userId;
        const { id } = req.params;
        if (!isOid(id)) return res.status(400).json({ error: 'Invalid id' });
        const liked = req.body.liked !== false;
        const s = await StatusUpdate.findOne({ _id: id, expiresAt: { $gt: new Date() } }).select('userId').lean();
        if (!s || s.userId === me) return res.json({ success: true, liked: false });
        const owner = await User.findById(s.userId).select('blockedUsers isShadowBanned').lean();
        if (!owner || owner.isShadowBanned || (owner.blockedUsers || []).some(b => b.userId === me)) {
            return res.json({ success: true, liked });
        }
        await StatusUpdate.updateOne(
            { _id: id, 'viewers.userId': { $ne: me } },
            { $push: { viewers: { userId: me, viewedAt: new Date() } } }
        );
        await StatusUpdate.updateOne({ _id: id, 'viewers.userId': me }, { $set: { 'viewers.$.liked': liked } });
        if (liked) io.to(`user:${s.userId}`).emit('status-liked', { statusId: id, by: me });
        res.json({ success: true, liked });
    } catch (err) {
        console.error('Like status error:', err);
        res.status(500).json({ error: err.message });
    }
});





router.delete('/status/:id', verifyUser, async (req, res) => {
    try {
        const me = req.user.userId;
        const { id } = req.params;
        if (!isOid(id)) return res.status(400).json({ error: 'Invalid id' });
        const s = await StatusUpdate.findOneAndDelete({ _id: id, userId: me }).lean();
        if (!s) return res.status(404).json({ error: 'Status not found' });
        if (safeName(s.mediaFilename)) fs.unlink(`uploads/${s.mediaFilename}`, () => {});
        res.json({ success: true });
    } catch (err) {
        console.error('Delete status error:', err);
        res.status(500).json({ error: err.message });
    }
});

// Futa status zilizoisha (na picha zake) kila dakika 30
setInterval(async () => {
    try {
        const expired = await StatusUpdate.find({ expiresAt: { $lt: new Date() } }).select('mediaFilename').lean();
        if (!expired.length) return;
        for (const s of expired) {
            if (safeName(s.mediaFilename)) fs.unlink(`uploads/${s.mediaFilename}`, () => {});
        }
        await StatusUpdate.deleteMany({ _id: { $in: expired.map(s => s._id) } });
    } catch (err) {
        console.error('Status cleanup error:', err);
    }
}, 30 * 60 * 1000);


// ================= DISAPPEARING: MAKUBALIANO YA PANDE MBILI =================
const { ChatSetting } = require('./models');
const TTL_CHOICES = [0, 5, 10, 30, 60, 300, 3600, 86400, 604800];
const pairKey = (a, b) => [a, b].sort().join(':');
const loadChatSetting = (a, b) => ChatSetting.findOne({ pair: pairKey(a, b) });
const settingDto = (s) => ({
    ttl: s?.ttl || 0,
    pending: s?.pending?.by ? { by: s.pending.by, ttl: s.pending.ttl, requestedAt: s.pending.requestedAt } : null
});
function emitTtl(a, b, s, extra) {
    const dto = settingDto(s);
    io.to(`user:${a}`).emit('chat-ttl', { withUser: b, ...dto, ...extra });
    io.to(`user:${b}`).emit('chat-ttl', { withUser: a, ...dto, ...extra });
}

router.get('/chat-settings/:otherId', verifyUser, async (req, res) => {
    try {
        const { otherId } = req.params;
        if (!isOid(otherId)) return res.status(400).json({ error: 'Invalid user' });
        const s = await loadChatSetting(req.user.userId, otherId);
        res.json({ success: true, ...settingDto(s) });
    } catch (err) {
        console.error('Chat settings error:', err);
        res.status(500).json({ error: err.message });
    }
});

// Mtu mmoja anapendekeza muda (0 = kuzima). Hautumiki hadi mwenzake akubali.
router.post('/chat-settings/:otherId/ttl-request', verifyUser, async (req, res) => {
    try {
        const me = req.user.userId;
        const { otherId } = req.params;
        const ttl = Number(req.body.ttl);
        if (!isOid(otherId) || otherId === me) return res.status(400).json({ error: 'Invalid user' });
        if (!TTL_CHOICES.includes(ttl)) return res.status(400).json({ error: 'Invalid time' });

        const other = await User.findById(otherId).select('isBlocked blockedUsers').lean();
        if (!other || other.isBlocked || (other.blockedUsers || []).some(b => b.userId === me)) {
            return res.status(404).json({ error: 'User not found' });
        }
        const cur = await loadChatSetting(me, otherId);
        if ((cur?.ttl || 0) === ttl) return res.status(400).json({ error: 'That is already the current setting' });

        const s = await ChatSetting.findOneAndUpdate(
            { pair: pairKey(me, otherId) },
            {
                $setOnInsert: { users: [me, otherId].sort() },
                $set: { pending: { by: me, ttl, requestedAt: new Date() }, updatedAt: new Date() }
            },
            { upsert: true, returnDocument: 'after' }
        );
        emitTtl(me, otherId, s, {});
        res.json({ success: true, ...settingDto(s) });
    } catch (err) {
        console.error('TTL request error:', err);
        res.status(500).json({ error: err.message });
    }
});

// Mwenzake anakubali au anakataa. Aliyeomba akibonyeza hapa, ombi linaghairiwa.
router.post('/chat-settings/:otherId/ttl-respond', verifyUser, async (req, res) => {
    try {
        const me = req.user.userId;
        const { otherId } = req.params;
        if (!isOid(otherId) || otherId === me) return res.status(400).json({ error: 'Invalid user' });

        const s = await loadChatSetting(me, otherId);
        if (!s || !s.pending || !s.pending.by) return res.status(404).json({ error: 'There is no pending request' });

        let result;
        if (s.pending.by === me) result = 'cancelled';
        else if (req.body.accept === true) { s.ttl = s.pending.ttl; result = 'accepted'; }
        else result = 'declined';

        s.pending = { by: null, ttl: null, requestedAt: null };
        s.updatedAt = new Date();
        await s.save();
        emitTtl(me, otherId, s, { result, by: me });
        res.json({ success: true, ...settingDto(s), result });
    } catch (err) {
        console.error('TTL respond error:', err);
        res.status(500).json({ error: err.message });
    }
});



// ================= TRANSLATE: LUGHA YA KILA RAFIKI + MTAFSIRI =================
const { FriendLang } = require('./models');
const rateLimit = require('express-rate-limit');
const LANG_CODES = config.TRACKED_LANGUAGES;
const translateLimiter = rateLimit({ windowMs: 60 * 1000, max: 40, message: { error: 'Too many translations. Please wait a minute.' } });

// Lugha ya mpokeaji mwenyewe ikiwa imewashwa; la sivyo lugha uliyomwekea
async function pickTargetLang(senderId, receiverId, rcv) {
    if (rcv?.appSettings?.translationEnabled) return rcv.appSettings.language || 'en';
    const pref = await FriendLang.findOne({ ownerId: senderId, friendId: receiverId }).select('language').lean();
    return pref?.language || null;
}

router.get('/translate/friends', verifyUser, async (req, res) => {
    try {
        const prefs = await FriendLang.find({ ownerId: req.user.userId }).select('friendId language').lean();
        res.json({ success: true, prefs: prefs.map(p => ({ friendId: p.friendId, language: p.language })) });
    } catch (err) {
        console.error('Friend langs error:', err);
        res.status(500).json({ error: err.message });
    }
});

router.put('/translate/friends/:friendId', verifyUser, async (req, res) => {
    try {
        const me = req.user.userId;
        const { friendId } = req.params;
        const language = req.body.language;
        if (!isOid(friendId) || friendId === me) return res.status(400).json({ error: 'Invalid user' });
        if (language === null || language === '' || language === undefined) {
            await FriendLang.deleteOne({ ownerId: me, friendId });
            return res.json({ success: true, language: null });
        }
        if (!LANG_CODES.includes(language)) return res.status(400).json({ error: 'Unsupported language' });
        await FriendLang.findOneAndUpdate({ ownerId: me, friendId }, { language, updatedAt: new Date() }, { upsert: true });
        res.json({ success: true, language });
    } catch (err) {
        console.error('Set friend lang error:', err);
        res.status(500).json({ error: err.message });
    }
});

// Mtafsiri wa haraka. back: true = rudisha pia tafsiri ya kurudi kwa lugha yako (hakiki maana)
router.post('/translate', verifyUser, translateLimiter, async (req, res) => {
    try {
        const to = (req.body.to || '').toString();
        if (!LANG_CODES.includes(to)) return res.status(400).json({ error: 'Unsupported language' });

        let texts = Array.isArray(req.body.texts) ? req.body.texts : [req.body.text];
        texts = texts.map(t => (typeof t === 'string' ? t.trim() : '')).filter(Boolean);
        if (!texts.length) return res.status(400).json({ error: 'Nothing to translate' });
        if (texts.length > 30) return res.status(400).json({ error: 'Too many items' });
        if (texts.some(t => t.length > 1000) || texts.join('').length > 6000) return res.status(400).json({ error: 'Text is too long' });

        const from = LANG_CODES.includes(req.body.from) ? req.body.from : 'auto';
        let backTo = null;
        if (req.body.back) {
            const me = await User.findById(req.user.userId).select('appSettings.language').lean();
            backTo = from !== 'auto' ? from : (me?.appSettings?.language || 'en');
            if (backTo === to) backTo = null;
        }

        const results = [];
        for (let i = 0; i < texts.length; i += 6) {
            const part = await Promise.all(texts.slice(i, i + 6).map(async (t) => {
                const r = await translateText(t, to, from);
                if (!r.success) return { text: t, translated: null, back: null };
                let back = null;
                if (backTo) {
                    const b = await translateText(r.translatedText, backTo, to);
                    if (b.success) back = b.translatedText;
                }
                return { text: t, translated: r.translatedText, back };
            }));
            results.push(...part);
        }
        if (results.every(r => r.translated === null)) {
            return res.status(502).json({ error: 'The translator is busy. Please try again in a moment.' });
        }
        res.json({ success: true, results, backLanguage: backTo });
    } catch (err) {
        console.error('Translate error:', err);
        res.status(500).json({ error: err.message });
    }
});


// ================= GROUPS (vikundi) =================
const { Group, GroupMessage } = require('./models');
const multer = require('multer');
const MAX_GROUP = 50;
const GROUP_DELETE_WINDOW = 48 * 60 * 60 * 1000;
const TTL_LABEL = { 5: '5 seconds', 10: '10 seconds', 30: '30 seconds', 60: '1 minute', 300: '5 minutes', 3600: '1 hour', 86400: '24 hours', 604800: '7 days' };
const MIME_EXT = {
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp',
    'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
    'application/pdf': 'pdf', 'text/plain': 'txt', 'text/csv': 'csv', 'application/rtf': 'rtf', 'text/rtf': 'rtf',
    'application/zip': 'zip', 'application/x-zip-compressed': 'zip', 'application/x-rar-compressed': 'rar',
    'application/vnd.rar': 'rar', 'application/msword': 'doc',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/vnd.ms-excel': 'xls',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'application/vnd.ms-powerpoint': 'ppt',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx'
};

const gPhotoUrl = (g) => (g.photo ? `/uploads/${encodeURIComponent(g.photo)}` : null);
const gUserDto = (u) => ({
    id: u._id.toString(),
    fname: u.fname || '',
    lastname: u.lastname || '',
    photoUrl: u.photo ? `/uploads/${encodeURIComponent(u.photo)}` : null,
    isOnline: !!u.isOnline
});
const nameOf = (u) => (u && (u.fname || u.phoneNumber)) || 'Someone';

async function getLangs(ids) {
    const us = await User.find({ _id: { $in: ids.filter(isOid) } }).select('appSettings.language').lean();
    return new Map(us.map(u => [u._id.toString(), u.appSettings?.language || 'en']));
}
async function getNames(ids) {
    const us = await User.find({ _id: { $in: ids.filter(isOid) } }).select('fname phoneNumber').lean();
    return new Map(us.map(u => [u._id.toString(), nameOf(u)]));
}
async function readOff(ids) {
    const rows = await ReadReceiptSettings.find({ userId: { $in: ids }, readReceipts: false }).select('userId').lean();
    return new Set(rows.map(r => r.userId));
}
function viewFor(g, userId, langs) {
    const m = g.members.find(x => x.userId === userId);
    return { userId, translate: m ? m.translate !== false : false, lang: langs.get(userId) || 'en' };
}

// Ujumbe ninaoruhusiwa kuuona: sheria ya disappearing, muda, shadow-ban, "delete for me"
function visFilter(me) {
    return [
        { $or: [{ private: { $ne: true } }, { visibleTo: me }] },
        { $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] },
        { $or: [{ shadowHidden: { $ne: true } }, { sender: me }] },
        { hiddenFor: { $ne: me } }
    ];
}

const attLabel = (a) => (a.kind === 'image' ? '📷 Photo' : a.kind === 'video' ? '🎬 Video' : `📄 ${a.name || 'Document'}`);
function previewOfMsg(m) {
    if (m.attachment && m.attachment.url) return m.text ? `${attLabel(m.attachment)} ${m.text}` : attLabel(m.attachment);
    return m.text || '';
}

function gmsgDto(m, view, off, names) {
    const mine = m.sender === view.userId;
    const recalled = !!m.isRecalled;
    let translatedText = null;
    if (!recalled && m.type === 'text' && !mine && view.translate && m.text) {
        const t = (m.translations || []).find(x => x.lang === view.lang);
        if (t) translatedText = t.text;
    }
    const a = m.attachment;
    const rt = m.replyTo;
    return {
        id: m._id.toString(),
        groupId: m.groupId,
        type: m.type,
        sender: m.sender || null,
        senderName: m.sender && names ? (names.get(m.sender) || '') : '',
        text: recalled ? '' : m.text,
        translatedText,
        attachment: !recalled && a && a.url ? { kind: a.kind, name: a.name, size: a.size, mime: a.mime, url: a.url } : null,
        replyTo: !recalled && rt && rt.messageId ? { messageId: rt.messageId, sender: rt.sender, text: rt.text, kind: rt.kind } : null,
        forwarded: !!m.forwarded && !recalled,
        isRecalled: recalled,
        starred: (m.starredBy || []).includes(view.userId),
        expiresAt: m.expiresAt || null,
        createdAt: m.createdAt,
        readBy: (m.readBy || []).map(r => r.userId).filter(id => !off.has(id)),
        call: m.type === 'call' && m.call ? {
            callId: m.call.callId, kind: m.call.kind, by: m.call.by, status: m.call.status,
            duration: m.call.duration || 0, joined: m.call.joined || [], ringed: m.call.ringed || 0
        } : null
    };
}

async function myGroup(req, res) {
    const { id } = req.params;
    if (!isOid(id)) { res.status(400).json({ error: 'Invalid group' }); return null; }
    const g = await Group.findOne({ _id: id, 'members.userId': req.user.userId });
    if (!g) { res.status(404).json({ error: 'Group not found' }); return null; }
    return g;
}
const memberOf = (g, uid) => g.members.find(m => m.userId === uid);
const isAdminRole = (m) => !!m && (m.role === 'owner' || m.role === 'admin');

// Nani ataona ujumbe huu? Mode ikiwa imewashwa: waliokubali wanaona wa waliokubali (unapotea);
// wasiokubali (walikataa au bado) wanaona wa wasiokubali (wa kawaida).
function audienceFor(g, senderId) {
    const ttl = (g.disappear && g.disappear.ttl) || 0;
    if (!ttl) return { private: false, visibleTo: [], expiresAt: null };
    const sm = memberOf(g, senderId);
    const inD = !!sm && sm.dmode === 'accepted';
    const ids = g.members.filter(m => (m.dmode === 'accepted') === inD).map(m => m.userId);
    return { private: true, visibleTo: ids, expiresAt: inD ? new Date(Date.now() + ttl * 1000) : null };
}

async function createSystem(g, text) {
    const msg = await GroupMessage.create({ groupId: g._id.toString(), sender: null, type: 'system', text });
    await Group.updateOne({ _id: g._id }, { lastMessageAt: msg.createdAt });
    return msg;
}
function emitGroupUpdated(g, action, extra) {
    for (const m of g.members) {
        io.to(`user:${m.userId}`).emit('group-updated', { groupId: g._id.toString(), action, ...(extra || {}) });
    }
}


async function emitGroupMessage(g, msg, exceptUser) {
    const ids = g.members.map(m => m.userId);
    const [langs, off, names] = await Promise.all([getLangs(ids), readOff(ids), getNames(msg.sender ? [msg.sender] : [])]);
    for (const m of g.members) {
        if (m.userId === exceptUser) continue;
        if (msg.shadowHidden && m.userId !== msg.sender) continue;
        if (msg.private && !(msg.visibleTo || []).includes(m.userId)) continue;
        const dto = gmsgDto(msg, viewFor(g, m.userId, langs), off, names);
        io.to(`user:${m.userId}`).emit('group-message', { groupId: g._id.toString(), message: dto });
        if (msg.type === 'text' && !m.muted) {
            const body = dto.isRecalled ? '' : (dto.translatedText || dto.text || (dto.attachment ? '📎 Attachment' : ''));
            push.notifyGroup(m.userId, g, dto.senderName, body, !!msg.private).catch(() => {});
        }
    }
}

async function pinnedDto(g, me) {
    if (!g.pinnedMessageId || !isOid(g.pinnedMessageId)) return null;
    const m = await GroupMessage.findOne({ _id: g.pinnedMessageId, groupId: g._id.toString(), $and: visFilter(me) }).lean();
    if (!m || m.isRecalled) return null;
    const langs = await getLangs([me]);
    return gmsgDto(m, viewFor(g, me, langs), new Set(), new Map());
}

async function groupSummaries(me, groups) {
    if (!groups.length) return [];
    const ids = groups.map(g => g._id.toString());
    const [lastRows, unreadRows, meUser] = await Promise.all([
        GroupMessage.aggregate([
            { $match: { groupId: { $in: ids }, $and: visFilter(me) } },
            { $sort: { createdAt: -1 } },
            { $group: { _id: '$groupId', last: { $first: '$$ROOT' } } }
        ]),
        GroupMessage.aggregate([
            { $match: { groupId: { $in: ids }, $and: visFilter(me), type: 'text', isRecalled: { $ne: true }, sender: { $ne: me }, 'readBy.userId': { $ne: me } } },
            { $group: { _id: '$groupId', n: { $sum: 1 } } }
        ]),
        User.findById(me).select('appSettings.language').lean()
    ]);
    const lastBy = new Map(lastRows.map(r => [r._id, r.last]));
    const unreadBy = new Map(unreadRows.map(r => [r._id, r.n]));
    const lang = meUser?.appSettings?.language || 'en';
    const names = await getNames([...new Set(lastRows.map(r => r.last.sender).filter(Boolean))]);

    return groups.map((g) => {
        const gid = g._id.toString();
        const mine = g.members.find(m => m.userId === me);
        const l = lastBy.get(gid);
        let lastMessage = null;
        if (l) {
            let text;
            let type = l.type;
            if (l.isRecalled) text = 'Message deleted';
            else if (l.type === 'call') { type = 'system'; text = `${l.call && l.call.kind === 'video' ? 'Video' : 'Voice'} call`; }
            else if (l.type === 'system') text = l.text;
            else {
                const tr = l.sender !== me && mine?.translate !== false && l.text ? (l.translations || []).find(x => x.lang === lang) : null;
                text = previewOfMsg(tr ? { ...l, text: tr.text } : l);
            }
            lastMessage = { type, text, senderName: names.get(l.sender) || '', mine: l.sender === me, createdAt: l.createdAt };
        }
        return {
            id: gid, name: g.name, photoUrl: gPhotoUrl(g), memberCount: g.members.length,
            muted: !!mine?.muted, unread: unreadBy.get(gid) || 0,
            lastMessage, lastMessageAt: l ? l.createdAt : g.lastMessageAt
        };
    });
}

function groupUpload(req, res, next) {
    config.upload.single('photo')(req, res, (err) => {
        if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Image must be under 5 MB' : err.message });
        if (req.file && !req.file.mimetype.startsWith('image/')) {
            fs.unlink(req.file.path, () => {});
            return res.status(400).json({ error: 'Please choose an image' });
        }
        next();
    });
}

// Viambatisho: aina chache zinazoruhusiwa; jina la faili linatengenezwa na server (kuzuia XSS)
const groupFileUpload = multer({
    storage: require('./cloud')(MIME_EXT),
    limits: { fileSize: 25 * 1024 * 1024 },
    fileFilter: (req, file, cb) => (MIME_EXT[file.mimetype] ? cb(null, true) : cb(new Error('This file type is not allowed')))
});
function groupFile(req, res, next) {
    groupFileUpload.single('file')(req, res, (err) => {
        if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'File is too large (max 25 MB)' : err.message });
        next();
    });
}

// Njia moja ya kutuma ujumbe (maandishi au kiambatisho): reply, forward, tafsiri, sheria ya disappearing
async function createGroupMsg(req, res, g, { text, attachment, replyToId, forwarded }) {
    const me = req.user.userId;
    const gid = g._id.toString();
    const senderUser = await User.findById(me).select('isShadowBanned temporaryRestriction').lean();
    const tr = senderUser?.temporaryRestriction;
    if (tr?.isRestricted && tr.restrictedUntil && new Date() < new Date(tr.restrictedUntil)) {
        res.status(403).json({ error: 'Account is temporarily restricted' });
        return false;
    }
    if (text) {
        const mod = analyzeMessageContent(text);
        if (mod && mod.some(r => r.score >= 70)) {
            res.status(403).json({ error: 'Message blocked by moderation system' });
            return false;
        }
    }

    let replyTo;
    if (replyToId && isOid(String(replyToId))) {
        const src = await GroupMessage.findOne({ _id: replyToId, groupId: gid, $and: visFilter(me) }).lean();
        if (src && !src.isRecalled && src.type === 'text') {
            replyTo = {
                messageId: src._id.toString(), sender: src.sender, text: previewOfMsg(src).slice(0, 120),
                kind: src.attachment && src.attachment.url ? src.attachment.kind : 'text'
            };
        }
    }

    const aud = audienceFor(g, me);
    const hidden = !!senderUser?.isShadowBanned;
    let translations = [];
    if (!hidden && text) {
        const rcpt = g.members.filter(m => m.userId !== me && (!aud.private || aud.visibleTo.includes(m.userId)));
        const langs = await getLangs(rcpt.map(m => m.userId));
        const wanted = [...new Set(rcpt.filter(m => m.translate !== false).map(m => langs.get(m.userId) || 'en'))].slice(0, 10);
        const results = await Promise.all(wanted.map(async (lang) => {
            const r = await translateText(text, lang);
            return r.success && r.translatedText.trim().toLowerCase() !== text.toLowerCase() ? { lang, text: r.translatedText } : null;
        }));
        translations = results.filter(Boolean);
    }

    const msg = await GroupMessage.create({
        groupId: gid, sender: me, type: 'text', text: text || '', translations,
        attachment: attachment || undefined, replyTo, forwarded: !!forwarded,
        shadowHidden: hidden, private: aud.private, visibleTo: aud.visibleTo, expiresAt: aud.expiresAt, readBy: []
    });
    await Group.updateOne({ _id: g._id }, { lastMessageAt: msg.createdAt });
    if (!hidden) await emitGroupMessage(g, msg, me);
    res.json({ success: true, message: gmsgDto(msg, { userId: me, translate: false, lang: 'en' }, new Set(), new Map()) });
    return true;
}

// ----- Orodha ya vikundi vyangu -----
router.get('/groups', verifyUser, async (req, res) => {
    try {
        const me = req.user.userId;
        const groups = await Group.find({ 'members.userId': me }).sort({ lastMessageAt: -1 }).limit(100).lean();
        res.json({ success: true, groups: await groupSummaries(me, groups) });
    } catch (err) {
        console.error('Groups list error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ----- Kuunda kundi -----
router.post('/groups', verifyUser, groupUpload, async (req, res) => {
    const file = req.file;
    const drop = () => { if (file) fs.unlink(file.path, () => {}); };
    try {
        const me = req.user.userId;
        const name = (req.body.name || '').toString().trim().slice(0, 60);
        const description = (req.body.description || '').toString().trim().slice(0, 300);
        let ids = [];
        try { ids = JSON.parse(req.body.members || '[]'); } catch { ids = []; }
        ids = [...new Set((Array.isArray(ids) ? ids : []).filter(isOid))].filter(id => id !== me);
        if (!name) { drop(); return res.status(400).json({ error: 'Group name is required' }); }
        if (!ids.length) { drop(); return res.status(400).json({ error: 'Add at least one member' }); }
        if (ids.length > MAX_GROUP - 1) { drop(); return res.status(400).json({ error: `A group can have up to ${MAX_GROUP} members` }); }

        const meUser = await User.findById(me).select('fname phoneNumber appSettings.translationEnabled temporaryRestriction').lean();
        const tr = meUser?.temporaryRestriction;
        if (tr?.isRestricted && tr.restrictedUntil && new Date() < new Date(tr.restrictedUntil)) {
            drop();
            return res.status(403).json({ error: 'Account is temporarily restricted' });
        }
        let users = await User.find({ _id: { $in: ids }, isBlocked: false, 'blockedUsers.userId': { $ne: me } })
            .select('appSettings.translationEnabled').lean();
        if (!users.length) { drop(); return res.status(400).json({ error: 'None of these people can be added' }); }

        const g = await Group.create({
            name, description, photo: file ? file.filename : '', createdBy: me,
            members: [
                { userId: me, role: 'owner', translate: !!meUser?.appSettings?.translationEnabled },
                ...users.map(u => ({
                    userId: u._id.toString(), role: 'member', addedBy: me,
                    translate: !!u.appSettings?.translationEnabled
                }))
            ]
        });
        const sys = await createSystem(g, `${nameOf(meUser)} created the group “${name}”`);
        emitGroupUpdated(g, 'created');
        await emitGroupMessage(g, sys);
        const [summary] = await groupSummaries(me, [g.toObject()]);
        res.json({ success: true, group: summary });
    } catch (err) {
        drop();
        console.error('Create group error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ----- Taarifa za kundi (Group Info) -----
router.get('/groups/:id', verifyUser, async (req, res) => {
    try {
        const g = await myGroup(req, res);
        if (!g) return;
        const me = req.user.userId;
        const ids = g.members.map(m => m.userId);
        const ttl = (g.disappear && g.disappear.ttl) || 0;
        const by = g.disappear && g.disappear.by;
        const [users, creator, langs, pinned, byNames] = await Promise.all([
            User.find({ _id: { $in: ids.filter(isOid) } }).select('fname lastname photo isOnline').lean(),
            isOid(g.createdBy) ? User.findById(g.createdBy).select('fname phoneNumber').lean() : null,
            getLangs([me]),
            pinnedDto(g, me),
            getNames(by ? [by] : [])
        ]);
        const byId = new Map(users.map(u => [u._id.toString(), u]));
        const mine = memberOf(g, me);
        const admin = isAdminRole(mine);
        const stats = { accepted: 0, rejected: 0, pending: 0 };
        g.members.forEach(m => { stats[m.dmode === 'accepted' ? 'accepted' : m.dmode === 'rejected' ? 'rejected' : 'pending'] += 1; });

                const memberDtos = g.members
            .filter(m => byId.has(m.userId))
            .map(m => ({ ...gUserDto(byId.get(m.userId)), role: m.role, ...(admin ? { dmode: m.dmode || 'pending' } : {}) }));
        await privacy.applyPrivacy(me, memberDtos.map((m) => ({ id: m.id, dto: m })));

        res.json({
            success: true,
            group: {
                id: g._id.toString(), name: g.name, description: g.description || '', photoUrl: gPhotoUrl(g),
                createdAt: g.createdAt, createdByName: nameOf(creator),
                disappear: { ttl, by: by || null, byName: by ? (byNames.get(by) || '') : '' }
            },
              members: memberDtos,
            me: {
                id: me, role: mine.role, translate: mine.translate !== false, muted: !!mine.muted,
                lang: langs.get(me) || 'en', dmode: mine.dmode || 'pending'
            },
            pinned,
            disappearStats: admin && ttl ? stats : null
        });
    } catch (err) {
        console.error('Group info error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ----- Kubadilisha jina, maelezo, picha (admin pekee) -----
router.patch('/groups/:id', verifyUser, groupUpload, async (req, res) => {
    const file = req.file;
    const drop = () => { if (file) fs.unlink(file.path, () => {}); };
    try {
        const g = await myGroup(req, res);
        if (!g) { drop(); return; }
        const me = req.user.userId;
        if (!isAdminRole(memberOf(g, me))) { drop(); return res.status(403).json({ error: 'Only admins can edit the group' }); }

        let renamed = false;
        if (typeof req.body.name === 'string') {
            const n = req.body.name.trim().slice(0, 60);
            if (!n) { drop(); return res.status(400).json({ error: 'Group name is required' }); }
            if (n !== g.name) { g.name = n; renamed = true; }
        }
        if (typeof req.body.description === 'string') g.description = req.body.description.trim().slice(0, 300);
        const oldPhoto = g.photo;
        if (file) g.photo = file.filename;
        else if (req.body.removePhoto === 'true') g.photo = '';
        await g.save();
        if ((file || req.body.removePhoto === 'true') && safeName(oldPhoto)) fs.unlink(`uploads/${oldPhoto}`, () => {});

        if (renamed) {
            const meUser = await User.findById(me).select('fname phoneNumber').lean();
            const sys = await createSystem(g, `${nameOf(meUser)} changed the group name to “${g.name}”`);
            await emitGroupMessage(g, sys);
        }
        emitGroupUpdated(g, 'updated');
        res.json({ success: true });
    } catch (err) {
        drop();
        console.error('Update group error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ----- Kuongeza wanachama (admin) -----
router.post('/groups/:id/members', verifyUser, async (req, res) => {
    try {
        const g = await myGroup(req, res);
        if (!g) return;
        const me = req.user.userId;
        if (!isAdminRole(memberOf(g, me))) return res.status(403).json({ error: 'Only admins can add members' });

        let ids = Array.isArray(req.body.userIds) ? req.body.userIds : [];
        ids = [...new Set(ids.filter(isOid))].filter(id => !memberOf(g, id));
        if (!ids.length) return res.status(400).json({ error: 'Nobody to add' });
        if (g.members.length + ids.length > MAX_GROUP) return res.status(400).json({ error: `A group can have up to ${MAX_GROUP} members` });

        let users = await User.find({ _id: { $in: ids }, isBlocked: false, 'blockedUsers.userId': { $ne: me } })
            .select('fname phoneNumber appSettings.translationEnabled').lean();
                    users = await privacy.addableUsers(me, users);
        if (!users.length) return res.status(400).json({ error: 'None of these people can be added' });

        users.forEach(u => g.members.push({
            userId: u._id.toString(), role: 'member', addedBy: me, translate: !!u.appSettings?.translationEnabled
        }));
        await g.save();
        const meUser = await User.findById(me).select('fname phoneNumber').lean();
        const sys = await createSystem(g, `${nameOf(meUser)} added ${users.map(nameOf).join(', ')}`);
        emitGroupUpdated(g, 'members');
        await emitGroupMessage(g, sys);
        res.json({ success: true, added: users.length });
    } catch (err) {
        console.error('Add members error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ----- Kumwondoa mwanachama (admin) -----
router.delete('/groups/:id/members/:userId', verifyUser, async (req, res) => {
    try {
        const g = await myGroup(req, res);
        if (!g) return;
        const me = req.user.userId;
        const actor = memberOf(g, me);
        const target = memberOf(g, req.params.userId);
        if (!target) return res.status(404).json({ error: 'Member not found' });
        if (!isAdminRole(actor)) return res.status(403).json({ error: 'Only admins can remove members' });
        if (target.userId === me) return res.status(400).json({ error: 'Use leave instead' });
        if (target.role === 'owner') return res.status(403).json({ error: 'The owner cannot be removed' });
        if (target.role === 'admin' && actor.role !== 'owner') return res.status(403).json({ error: 'Only the owner can remove an admin' });

        const targetId = target.userId;
        g.members.pull(target._id);
        await g.save();
        const names = await getNames([me, targetId]);
        const sys = await createSystem(g, `${names.get(me) || 'An admin'} removed ${names.get(targetId) || 'a member'}`);
        io.to(`user:${targetId}`).emit('group-updated', { groupId: g._id.toString(), action: 'removed', userId: targetId });
        emitGroupUpdated(g, 'members');
        await emitGroupMessage(g, sys);
        res.json({ success: true });
    } catch (err) {
        console.error('Remove member error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ----- Kutoka kwenye kundi -----
router.post('/groups/:id/leave', verifyUser, async (req, res) => {
    try {
        const g = await myGroup(req, res);
        if (!g) return;
        const me = req.user.userId;
        const mine = memberOf(g, me);
        const rest = g.members.filter(m => m.userId !== me);

        if (!rest.length) {
            const photo = g.photo;
            await GroupMessage.deleteMany({ groupId: g._id.toString() });
            await Group.deleteOne({ _id: g._id });
            if (safeName(photo)) fs.unlink(`uploads/${photo}`, () => {});
            return res.json({ success: true, deleted: true });
        }
        if (mine.role === 'owner') {
            const next = rest.find(m => m.role === 'admin') || rest[0];
            next.role = 'owner';
        }
        g.members.pull(mine._id);
        await g.save();
        const names = await getNames([me]);
        const sys = await createSystem(g, `${names.get(me) || 'Someone'} left`);
        emitGroupUpdated(g, 'members');
        await emitGroupMessage(g, sys);
        res.json({ success: true });
    } catch (err) {
        console.error('Leave group error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ----- Kumfanya admin / kumrudisha kuwa mwanachama -----
router.post('/groups/:id/role', verifyUser, async (req, res) => {
    try {
        const g = await myGroup(req, res);
        if (!g) return;
        const me = req.user.userId;
        const actor = memberOf(g, me);
        const { userId, role } = req.body;
        if (!['admin', 'member'].includes(role)) return res.status(400).json({ error: 'Invalid role' });
        if (!isAdminRole(actor)) return res.status(403).json({ error: 'Only admins can change roles' });
        const target = isOid(userId) ? memberOf(g, userId) : null;
        if (!target) return res.status(404).json({ error: 'Member not found' });
        if (target.role === 'owner') return res.status(403).json({ error: 'The owner role cannot be changed' });
        if (role === 'member' && actor.role !== 'owner') return res.status(403).json({ error: 'Only the owner can remove an admin' });
        target.role = role;
        await g.save();
        emitGroupUpdated(g, 'members');
        res.json({ success: true });
    } catch (err) {
        console.error('Group role error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ----- Mipangilio yangu ya kundi (tafsiri, mute) -----
router.put('/groups/:id/me', verifyUser, async (req, res) => {
    try {
        const g = await myGroup(req, res);
        if (!g) return;
        const mine = memberOf(g, req.user.userId);
        if (typeof req.body.translate === 'boolean') mine.translate = req.body.translate;
        if (typeof req.body.muted === 'boolean') mine.muted = req.body.muted;
        await g.save();
        res.json({ success: true, translate: mine.translate, muted: mine.muted });
    } catch (err) {
        console.error('Group me error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ----- Historia ya ujumbe (ninaouona tu, kwa lugha yangu) -----
router.get('/groups/:id/messages', verifyUser, async (req, res) => {
    try {
        const g = await myGroup(req, res);
        if (!g) return;
        const me = req.user.userId;
        const limit = Math.min(parseInt(req.query.limit) || 40, 100);
        const query = { groupId: g._id.toString(), $and: visFilter(me) };
        if (req.query.before) {
            const d = new Date(req.query.before);
            if (!isNaN(d)) query.createdAt = { $lt: d };
        }
        const rows = await GroupMessage.find(query).sort({ createdAt: -1 }).limit(limit).lean();
        const [langs, off, names] = await Promise.all([
            getLangs([me]), readOff(g.members.map(m => m.userId)),
            getNames([...new Set(rows.map(r => r.sender).filter(Boolean))])
        ]);
        const view = viewFor(g, me, langs);
        res.json({
            success: true,
            messages: rows.reverse().map(m => gmsgDto(m, view, off, names)),
            hasMore: rows.length === limit
        });
    } catch (err) {
        console.error('Group history error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ----- Kutuma ujumbe wa maandishi -----
router.post('/groups/:id/messages', verifyUser, async (req, res) => {
    try {
        const g = await myGroup(req, res);
        if (!g) return;
        const text = (req.body.text || '').toString().trim().slice(0, 4000);
        if (!text) return res.status(400).json({ error: 'Text required' });
        await createGroupMsg(req, res, g, { text, replyToId: req.body.replyTo, forwarded: req.body.forwarded === true });
    } catch (err) {
        console.error('Send group message error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ----- Kutuma kiambatisho (picha, video, document) -----
router.post('/groups/:id/attachments', verifyUser, groupFile, async (req, res) => {
    const file = req.file;
    const drop = () => { if (file) fs.unlink(file.path, () => {}); };
    try {
        const g = await myGroup(req, res);
        if (!g) { drop(); return; }
        if (!file) return res.status(400).json({ error: 'File required' });
        const attachment = {
            kind: file.mimetype.startsWith('image/') ? 'image' : file.mimetype.startsWith('video/') ? 'video' : 'document',
            name: (file.originalname || 'file').slice(0, 120),
            size: file.size,
            mime: file.mimetype,
            url: `/uploads/${file.filename}`
        };
        const ok = await createGroupMsg(req, res, g, {
            text: (req.body.text || '').toString().trim().slice(0, 1000),
            attachment, replyToId: req.body.replyTo, forwarded: req.body.forwarded === 'true'
        });
        if (!ok) drop();
    } catch (err) {
        drop();
        console.error('Group attachment error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ----- Kuweka alama kwamba nimesoma (ujumbe ninaouona tu) -----
router.post('/groups/:id/read', verifyUser, async (req, res) => {
    try {
        const g = await myGroup(req, res);
        if (!g) return;
        const me = req.user.userId;
        const r = await GroupMessage.updateMany(
            { groupId: g._id.toString(), $and: visFilter(me), type: 'text', sender: { $ne: me }, 'readBy.userId': { $ne: me } },
            { $push: { readBy: { userId: me, readAt: new Date() } } }
        );
        const count = r.modifiedCount ?? r.nModified ?? 0;
        if (count > 0) {
            const s = await ReadReceiptSettings.findOne({ userId: me }).lean();
            if (!s || s.readReceipts !== false) {
                for (const m of g.members) {
                    if (m.userId !== me) io.to(`user:${m.userId}`).emit('group-read', { groupId: g._id.toString(), userId: me });
                }
            }
        }
        res.json({ success: true, count });
    } catch (err) {
        console.error('Group read error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ----- Hali ya simu ya kundi -----
router.get('/groups/:id/call', verifyUser, async (req, res) => {
    try {
        const g = await myGroup(req, res);
        if (!g) return;
        res.json({ success: true, call: require('./groupcalls').getActive(g._id.toString()) });
    } catch (err) {
        console.error('Group call state error:', err);
        res.status(500).json({ error: err.message });
    }
});



// ----- Kufuta ujumbe wote wa kundi kwangu tu -----
router.post('/groups/:id/clear', verifyUser, async (req, res) => {
    try {
        const g = await myGroup(req, res);
        if (!g) return;
        const me = req.user.userId;
        await GroupMessage.updateMany(
            { groupId: g._id.toString(), $and: visFilter(me) },
            { $addToSet: { hiddenFor: me } }
        );
        res.json({ success: true });
    } catch (err) {
        console.error('Group clear error:', err);
        res.status(500).json({ error: err.message });
    }
});



// ----- Kufuta ujumbe: kwangu tu, au kwa wote (mwenyewe ndani ya masaa 48, au admin) -----
router.post('/groups/:id/messages/delete', verifyUser, async (req, res) => {
    try {
        const g = await myGroup(req, res);
        if (!g) return;
        const me = req.user.userId;
        const gid = g._id.toString();
        const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).filter(isOid).slice(0, 100);
        const mode = req.body.mode === 'everyone' ? 'everyone' : 'me';
        if (!ids.length) return res.status(400).json({ error: 'No messages selected' });

        const msgs = await GroupMessage.find({ _id: { $in: ids }, groupId: gid, type: 'text', $and: visFilter(me) });
        if (mode === 'me') {
            await GroupMessage.updateMany({ _id: { $in: msgs.map(m => m._id) } }, { $addToSet: { hiddenFor: me } });
            return res.json({ success: true });
        }

        const admin = isAdminRole(memberOf(g, me));
        const deleted = [];
        let skipped = 0;
        for (const m of msgs) {
            const own = m.sender === me && Date.now() - new Date(m.createdAt).getTime() < GROUP_DELETE_WINDOW;
            if (m.isRecalled || !(own || admin)) { skipped += 1; continue; }
            const u = m.attachment && m.attachment.url;
            if (u && u.startsWith('/uploads/')) {
                const f = decodeURIComponent(u.slice(9));
                if (safeName(f)) fs.unlink(`uploads/${f}`, () => {});
            }
            m.set({ text: '', translations: [], attachment: {}, replyTo: {}, isRecalled: true });
            await m.save();
            const mid = m._id.toString();
            deleted.push(mid);
            const aud = m.private ? (m.visibleTo || []) : g.members.map(x => x.userId);
            aud.forEach(uid => io.to(`user:${uid}`).emit('group-message-recalled', { groupId: gid, messageId: mid }));
        }
        if (g.pinnedMessageId && deleted.includes(g.pinnedMessageId)) {
            g.pinnedMessageId = null;
            await g.save();
            emitGroupUpdated(g, 'pin');
        }
        res.json({ success: true, deleted, skipped });
    } catch (err) {
        console.error('Group delete error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ----- Star (yangu tu) -----
router.post('/groups/:id/messages/star', verifyUser, async (req, res) => {
    try {
        const g = await myGroup(req, res);
        if (!g) return;
        const me = req.user.userId;
        const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).filter(isOid).slice(0, 100);
        const filter = { _id: { $in: ids }, groupId: g._id.toString(), $and: visFilter(me) };
        await GroupMessage.updateMany(filter, req.body.starred === false ? { $pull: { starredBy: me } } : { $addToSet: { starredBy: me } });
        res.json({ success: true });
    } catch (err) {
        console.error('Group star error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ----- Pin (admin pekee) -----
router.post('/groups/:id/pin', verifyUser, async (req, res) => {
    try {
        const g = await myGroup(req, res);
        if (!g) return;
        const me = req.user.userId;
        if (!isAdminRole(memberOf(g, me))) return res.status(403).json({ error: 'Only admins can pin messages' });

        if (req.body.pinned === false) {
            g.pinnedMessageId = null;
            await g.save();
            emitGroupUpdated(g, 'pin');
            return res.json({ success: true });
        }
        const { messageId } = req.body;
        if (!isOid(messageId)) return res.status(400).json({ error: 'Invalid message' });
        const m = await GroupMessage.findOne({ _id: messageId, groupId: g._id.toString(), type: 'text', $and: visFilter(me) }).lean();
        if (!m || m.isRecalled) return res.status(404).json({ error: 'Message not found' });
        if (m.private || m.expiresAt) return res.status(400).json({ error: 'Disappearing messages cannot be pinned' });
        g.pinnedMessageId = messageId;
        await g.save();
        const meUser = await User.findById(me).select('fname phoneNumber').lean();
        const sys = await createSystem(g, `${nameOf(meUser)} pinned a message`);
        emitGroupUpdated(g, 'pin');
        await emitGroupMessage(g, sys);
        res.json({ success: true });
    } catch (err) {
        console.error('Group pin error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ----- Disappearing: admin anatuma request (au kuzima) -----
router.post('/groups/:id/disappear', verifyUser, async (req, res) => {
    try {
        const g = await myGroup(req, res);
        if (!g) return;
        const me = req.user.userId;
        if (!isAdminRole(memberOf(g, me))) return res.status(403).json({ error: 'Only admins can change disappearing messages' });
        const ttl = parseInt(req.body.ttl, 10) || 0;
        if (ttl !== 0 && !TTL_LABEL[ttl]) return res.status(400).json({ error: 'Invalid time' });
        if (ttl === ((g.disappear && g.disappear.ttl) || 0)) return res.status(400).json({ error: 'Already set to this time' });

        g.disappear = { ttl, by: ttl ? me : null, requestedAt: ttl ? new Date() : null };
        g.members.forEach(m => { m.dmode = ttl && m.userId === me ? 'accepted' : 'pending'; });
        await g.save();

        const meUser = await User.findById(me).select('fname phoneNumber').lean();
        const sys = await createSystem(g, ttl
            ? `${nameOf(meUser)} asked for disappearing messages (${TTL_LABEL[ttl]}). Each member can accept or reject.`
            : `${nameOf(meUser)} turned off disappearing messages`);
        emitGroupUpdated(g, 'disappear');
        await emitGroupMessage(g, sys);
        res.json({ success: true });
    } catch (err) {
        console.error('Group disappear error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ----- Disappearing: mwanachama anakubali au anakataa (anaweza kubadilisha baadaye) -----
router.post('/groups/:id/disappear/respond', verifyUser, async (req, res) => {
    try {
        const g = await myGroup(req, res);
        if (!g) return;
        const me = req.user.userId;
        if (!(g.disappear && g.disappear.ttl)) return res.status(409).json({ error: 'Disappearing messages are off' });
        const accept = req.body.accept === true;
        if (!accept && g.disappear.by === me) return res.status(400).json({ error: 'Turn it off instead of rejecting your own request' });
        const mine = memberOf(g, me);
        mine.dmode = accept ? 'accepted' : 'rejected';
        await g.save();
        const notify = new Set([me, ...g.members.filter(isAdminRole).map(m => m.userId)]);
        notify.forEach(uid => io.to(`user:${uid}`).emit('group-updated', { groupId: g._id.toString(), action: 'disappear' }));
        res.json({ success: true, dmode: mine.dmode });
    } catch (err) {
        console.error('Group disappear respond error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ----- Kusafisha ujumbe uliopotea (na faili zake) -----
setInterval(async () => {
    try {
        const old = await GroupMessage.find({ expiresAt: { $lt: new Date(Date.now() - 5 * 60 * 1000) } }).select('attachment').lean();
        if (!old.length) return;
        for (const m of old) {
            const u = m.attachment && m.attachment.url;
            if (u && u.startsWith('/uploads/')) {
                const f = decodeURIComponent(u.slice(9));
                if (safeName(f)) fs.unlink(`uploads/${f}`, () => {});
            }
        }
        await GroupMessage.deleteMany({ _id: { $in: old.map(m => m._id) } });
    } catch (err) {
        console.error('Group ephemeral sweep error:', err);
    }
}, 10 * 60 * 1000);










router.put('/settings/translation', verifyUser, async (req, res) => {
    try {
        const userId = req.user.userId;
        const { enabled, targetLanguage } = req.body;
        const update = { 'appSettings.translationEnabled': enabled === true };
        if (targetLanguage) update['appSettings.language'] = targetLanguage;
        const user = await User.findByIdAndUpdate(userId, update, { new: true });
        if (!user) return res.status(404).json({ error: 'User not found' });
        res.json({ success: true, translationEnabled: user.appSettings.translationEnabled, language: user.appSettings.language });
    } catch (err) {
        console.error('Translation settings error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ================= POLLS =================
router.post('/polls/create', verifyAdmin, async (req, res) => {
    try {
        let { chatId, createdBy, question, options, allowMultiple, expiresAt } = req.body;
        if (!chatId || !createdBy || !question || !options || options.length < 2) return res.status(400).json({ error: 'Missing fields or not enough options' });
        question = sanitizeInput(question);
        options = options.map(o => sanitizeInput(o));
        const poll = await Poll.create({ chatId, createdBy, question, options: options.map(opt => ({ text: opt, votes: [] })), allowMultiple: allowMultiple || false, expiresAt: expiresAt || null, createdAt: new Date() });
        io.to(chatId).emit('poll-created', { pollId: poll._id, question: poll.question, options: poll.options, createdBy, createdAt: poll.createdAt });
        res.json({ success: true, poll });
    } catch (error) {
        console.error('Create poll error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.post('/polls/vote', verifyAdmin, async (req, res) => {
    try {
        const { pollId, userId, optionIndex } = req.body;
        if (!pollId || !userId || optionIndex === undefined) return res.status(400).json({ error: 'Missing fields' });
        const poll = await Poll.findById(pollId);
        if (!poll) return res.status(404).json({ error: 'Poll not found' });
        if (!poll.isActive) return res.status(400).json({ error: 'Poll is no longer active' });
        if (poll.expiresAt && new Date() > poll.expiresAt) return res.status(400).json({ error: 'Poll has expired' });
        
        let hasVoted = false;
        for (const opt of poll.options) { if (opt.votes.includes(userId)) { hasVoted = true; break; } }
        if (hasVoted && !poll.allowMultiple) return res.status(400).json({ error: 'Already voted' });
        
        if (!poll.allowMultiple) {
            for (const opt of poll.options) {
                const index = opt.votes.indexOf(userId);
                if (index > -1) opt.votes.splice(index, 1);
            }
        }
        poll.options[optionIndex].votes.push(userId);
        poll.totalVotes = poll.options.reduce((sum, opt) => sum + opt.votes.length, 0);
        await poll.save();
        io.to(poll.chatId).emit('poll-updated', { pollId: poll._id, options: poll.options, totalVotes: poll.totalVotes });
        res.json({ success: true, poll, votedOption: optionIndex, totalVotes: poll.totalVotes });
    } catch (error) {
        console.error('Vote poll error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/polls/:pollId/results', verifyAdmin, async (req, res) => {
    try {
        const { pollId } = req.params;
        const poll = await Poll.findById(pollId);
        if (!poll) return res.status(404).json({ error: 'Poll not found' });
        const results = poll.options.map((opt, index) => ({ index, text: opt.text, votes: opt.votes.length, percentage: poll.totalVotes > 0 ? (opt.votes.length / poll.totalVotes) * 100 : 0 }));
        res.json({ success: true, pollId, question: poll.question, totalVotes: poll.totalVotes, results, isActive: poll.isActive, expiresAt: poll.expiresAt });
    } catch (error) {
        console.error('Get poll results error:', error);
        res.status(500).json({ error: error.message });
    }
});

// ================= EVENTS =================
router.post('/events/create', verifyAdmin, async (req, res) => {
    try {
        let { chatId, createdBy, title, description, location, startTime, endTime, isAllDay, attendees } = req.body;
        if (!chatId || !createdBy || !title || !startTime) return res.status(400).json({ error: 'Missing fields' });
        title = sanitizeInput(title);
        description = sanitizeInput(description || '');
        location = sanitizeInput(location || '');
        const event = await Event.create({ chatId, createdBy, title, description, location, startTime: new Date(startTime), endTime: endTime ? new Date(endTime) : null, isAllDay: isAllDay || false, attendees: attendees || [], reminders: [{ time: new Date(new Date(startTime).getTime() - 15 * 60 * 1000), sent: false }], status: 'upcoming', createdAt: new Date() });
        io.to(chatId).emit('event-created', event);
        res.json({ success: true, event });
    } catch (error) {
        console.error('Create event error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/events/:chatId', verifyAdmin, async (req, res) => {
    try {
        const { chatId } = req.params;
        const now = new Date();
        const events = await Event.find({ chatId, status: { $ne: 'cancelled' } }).sort({ startTime: 1 }).lean();
        for (const event of events) {
            if (event.status === 'upcoming' && new Date(event.startTime) <= now) await Event.findByIdAndUpdate(event._id, { status: 'ongoing' });
            if (event.status === 'ongoing' && event.endTime && new Date(event.endTime) <= now) await Event.findByIdAndUpdate(event._id, { status: 'completed' });
        }
        res.json({ success: true, events });
    } catch (error) {
        console.error('Get events error:', error);
        res.status(500).json({ error: error.message });
    }
});

// ================= LOCATION =================
router.post('/location/start', verifyAdmin, async (req, res) => {
    try {
        const { chatId, sharedBy, latitude, longitude, accuracy, duration } = req.body;
        if (!chatId || !sharedBy || latitude === undefined || longitude === undefined) return res.status(400).json({ error: 'Missing fields' });
        await LocationShare.findOneAndUpdate({ chatId, sharedBy, isActive: true }, { isActive: false, endTime: new Date() });
        const share = await LocationShare.create({ chatId, sharedBy, latitude, longitude, accuracy: accuracy || 0, duration: duration || 900, startTime: new Date(), endTime: new Date(Date.now() + (duration || 900) * 1000), isActive: true, locationHistory: [{ latitude, longitude, timestamp: new Date() }] });
        io.to(chatId).emit('location-share-started', { shareId: share._id, sharedBy, latitude, longitude, accuracy, endTime: share.endTime });
        res.json({ success: true, share });
    } catch (error) {
        console.error('Start location share error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.post('/location/update', verifyAdmin, async (req, res) => {
    try {
        const { shareId, latitude, longitude, accuracy } = req.body;
        if (!shareId || latitude === undefined || longitude === undefined) return res.status(400).json({ error: 'Missing fields' });
        const share = await LocationShare.findById(shareId);
        if (!share || !share.isActive) return res.status(404).json({ error: 'No active location share' });
        share.latitude = latitude; share.longitude = longitude; share.accuracy = accuracy || 0;
        share.locationHistory.push({ latitude, longitude, timestamp: new Date() });
        await share.save();
        io.to(share.chatId).emit('location-updated', { shareId: share._id, sharedBy: share.sharedBy, latitude, longitude, accuracy, timestamp: new Date() });
        res.json({ success: true });
    } catch (error) {
        console.error('Update location error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.post('/location/end', verifyAdmin, async (req, res) => {
    try {
        const { shareId } = req.body;
        if (!shareId) return res.status(400).json({ error: 'Share ID required' });
        const share = await LocationShare.findById(shareId);
        if (!share) return res.status(404).json({ error: 'Share not found' });
        share.isActive = false; share.endTime = new Date();
        await share.save();
        io.to(share.chatId).emit('location-share-ended', { shareId: share._id, sharedBy: share.sharedBy });
        res.json({ success: true, share });
    } catch (error) {
        console.error('End location share error:', error);
        res.status(500).json({ error: error.message });
    }
});




router.post('/ephemeral/media', verifyUser, (req, res, next) => {
    config.upload.single('media')(req, res, (err) => {
        if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Image must be under 5 MB' : err.message });
        next();
    });
}, (req, res) => {
    const f = req.file;
    if (!f || !f.mimetype.startsWith('image/')) {
        if (f) fs.unlink(f.path, () => {});
        return res.status(400).json({ error: 'Please choose an image' });
    }
    res.json({ success: true, url: `/uploads/${encodeURIComponent(f.filename)}` });
});












// ================= EPHEMERAL MESSAGES =================
router.post('/ephemeral/send', verifyUser, async (req, res) => {
    try {
        const sender = req.user.userId;
        const { receiver, mediaUrl, mediaType, burnAfterReading, maxViews } = req.body;
        const text = (req.body.text || '').toString().trim().slice(0, 4000);
        if (!isOid(receiver)) return res.status(400).json({ error: 'Invalid receiver' });
        if (sender === receiver) return res.status(400).json({ error: 'Cannot send to yourself' });
        if (!text && !mediaUrl) return res.status(400).json({ error: 'Text or media is required' });
        if (mediaUrl && !/^\/uploads\/[^/\\]+$/.test(mediaUrl)) return res.status(400).json({ error: 'Invalid media' });

        const [senderUser, rcv, setting] = await Promise.all([
            User.findById(sender).select('isShadowBanned temporaryRestriction').lean(),
            User.findById(receiver).select('isBlocked blockedUsers appSettings.translationEnabled appSettings.language').lean(),
            loadChatSetting(sender, receiver)
        ]);
        if (!senderUser) return res.status(404).json({ error: 'Sender not found' });
        if (!rcv || rcv.isBlocked || (rcv.blockedUsers || []).some(b => b.userId === sender)) {
            return res.status(404).json({ error: 'Receiver not found' });
        }
        const tr = senderUser.temporaryRestriction;
        if (tr?.isRestricted && tr.restrictedUntil && new Date() < new Date(tr.restrictedUntil)) {
            return res.status(403).json({ error: 'Account is temporarily restricted' });
        }

        // Muda unatoka kwenye makubaliano ya pande mbili, si kwa mtumaji peke yake
        const ttlSeconds = setting?.ttl || 0;
        if (!ttlSeconds) {
            return res.status(409).json({ error: 'Disappearing messages are off for this chat. Agree on a time first.' });
        }

        if (text) {
            const mod = analyzeMessageContent(text);
            if (mod && mod.some(r => r.score >= 70)) return res.status(403).json({ error: 'Message blocked by moderation system' });
        }

        const expiresAt = new Date(Date.now() + ttlSeconds * 1000);
        const base = {
            sender, receiver, text,
            mediaUrl: mediaUrl || null,
            mediaType: ['image', 'video', 'audio'].includes(mediaType) ? mediaType : 'text',
            ttl: ttlSeconds, expiresAt,
            burnAfterReading: !!burnAfterReading,
            maxViews: Math.min(Math.max(parseInt(maxViews) || 1, 1), 10),
            viewCount: 0
        };

        if (senderUser.isShadowBanned) {
            const fake = await EphemeralMessage.create({ ...base, isRead: false, isDestroyed: true, destroyedAt: new Date() });
            return res.json({ success: true, messageId: fake._id, expiresAt, ttl: ttlSeconds });
        }

              let translatedText = null;
        const target = text ? await pickTargetLang(sender, receiver, rcv) : null;
        if (target) {
            const t = await translateText(text, target);
            if (t.success) translatedText = t.translatedText;
        }

        const msg = await EphemeralMessage.create({ ...base, translatedText, isRead: false, isDestroyed: false });

        const receiverSockets = userSocketsMap.get(receiver);
        if (receiverSockets) {
            for (const socketId of receiverSockets) {
                const socket = io.sockets.sockets.get(socketId);
                if (socket) {
                    socket.emit('ephemeral-message', {
                        id: msg._id, sender, text: msg.text, translatedText: msg.translatedText,
                        mediaUrl: msg.mediaUrl, mediaType: msg.mediaType, createdAt: msg.createdAt,
                        expiresAt: msg.expiresAt, ttl: ttlSeconds,
                        burnAfterReading: msg.burnAfterReading, maxViews: msg.maxViews
                    });
                }
            }
        }

        setTimeout(async () => {
            try {
                const m = await EphemeralMessage.findById(msg._id);
                if (m && !m.isDestroyed) {
                    m.isDestroyed = true; m.destroyedAt = new Date();
                    await m.save();
                    await notifyEphemeralDestroyed(sender, receiver, msg._id);
                }
            } catch (err) { console.error('Ephemeral destroy error:', err); }
        }, (ttlSeconds * 1000) + 5000);

        res.json({ success: true, messageId: msg._id, expiresAt: msg.expiresAt, ttl: ttlSeconds, burnAfterReading: msg.burnAfterReading });
    } catch (error) {
        console.error('Ephemeral message error:', error);
        res.status(500).json({ error: error.message });
    }
});




router.get('/ephemeral/messages/:userId', verifyUser, async (req, res) => {
    try {
        const { userId } = req.params;
        if (req.user.userId !== userId) return res.status(403).json({ error: 'Unauthorized' });
        const now = new Date();
        const messages = await EphemeralMessage.find({ $or: [{ sender: userId }, { receiver: userId }], isDestroyed: false, expiresAt: { $gt: now } }).sort({ createdAt: -1 }).limit(50);
        const messagesWithTimeLeft = messages.map(msg => {
            const timeLeft = Math.max(0, Math.floor((new Date(msg.expiresAt) - now) / 1000));
            return { ...msg.toObject(), timeLeft, isExpired: timeLeft === 0 };
        });
        res.json({ success: true, messages: messagesWithTimeLeft, count: messagesWithTimeLeft.length });
    } catch (error) {
        console.error('Get ephemeral messages error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.post('/ephemeral/read/:messageId', verifyUser, async (req, res) => {
    try {
        const { messageId } = req.params;
        const readerId = req.user.userId;
        const message = await EphemeralMessage.findById(messageId);
        if (!message) return res.status(404).json({ error: 'Message not found' });
        if (message.isDestroyed) return res.status(410).json({ error: 'Message has been destroyed' });
        if (new Date() > message.expiresAt) return res.status(410).json({ error: 'Message has expired' });
        if (message.receiver !== readerId && message.sender !== readerId) return res.status(403).json({ error: 'Not authorized' });
        
        message.isRead = true; message.readAt = new Date(); message.viewCount = (message.viewCount || 0) + 1;
        await message.save();
        
        if (message.burnAfterReading && message.viewCount >= message.maxViews) {
            message.isDestroyed = true; message.destroyedAt = new Date();
            await message.save();
            await notifyEphemeralDestroyed(message.sender, message.receiver, messageId);
            return res.json({ success: true, message: 'Message read and destroyed (burn-after-reading)', burned: true, viewCount: message.viewCount });
        }
        res.json({ success: true, message: 'Message marked as read', viewCount: message.viewCount, maxViews: message.maxViews, remainingViews: message.maxViews - message.viewCount });
    } catch (error) {
        console.error('Read ephemeral message error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.delete('/ephemeral/destroy/:messageId', verifyUser, async (req, res) => {
    try {
        const { messageId } = req.params;
        const userId = req.user.userId;
        const message = await EphemeralMessage.findById(messageId);
        if (!message) return res.status(404).json({ error: 'Message not found' });
        if (message.sender !== userId && message.receiver !== userId) return res.status(403).json({ error: 'Not authorized' });
        if (message.isDestroyed) return res.status(400).json({ error: 'Message already destroyed' });
        
        message.isDestroyed = true; message.destroyedAt = new Date();
        await message.save();
        await notifyEphemeralDestroyed(message.sender, message.receiver, messageId);
        res.json({ success: true, message: 'Message destroyed successfully' });
    } catch (error) {
        console.error('Destroy ephemeral message error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/ephemeral/stats', verifyAdmin, async (req, res) => {
    try {
        const now = new Date();
        const [totalSent, totalRead, totalDestroyed, active] = await Promise.all([
            EphemeralMessage.countDocuments(),
            EphemeralMessage.countDocuments({ isRead: true }),
            EphemeralMessage.countDocuments({ isDestroyed: true }),
            EphemeralMessage.countDocuments({ isDestroyed: false, expiresAt: { $gt: now } })
        ]);
        res.json({ success: true, stats: { totalSent, totalRead, totalDestroyed, active, readRate: totalSent > 0 ? ((totalRead / totalSent) * 100).toFixed(2) : 0 } });
    } catch (error) {
        console.error('Ephemeral stats error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/ephemeral/flagged', verifyAdmin, async (req, res) => {
    try {
        const reports = await EphemeralReport.find({ status: 'pending' }).sort({ createdAt: -1 }).limit(100).populate('messageId').lean();
        res.json({ success: true, reports });
    } catch (err) {
        console.error('Get flagged ephemeral error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

router.post('/ephemeral/flagged/:reportId/resolve', verifyAdmin, async (req, res) => {
    try {
        const { reportId } = req.params;
        const { action } = req.body;
        const token = req.headers.authorization?.split(' ')[1];
        const report = await EphemeralReport.findById(reportId);
        if (!report) return res.status(404).json({ success: false, error: 'Report not found' });

        if (action === 'destroy') {
            const msg = await EphemeralMessage.findById(report.messageId);
            if (msg && !msg.isDestroyed) {
                msg.isDestroyed = true; msg.destroyedAt = new Date();
                await msg.save();
                await notifyEphemeralDestroyed(msg.sender, msg.receiver, msg._id);
            }
            report.status = 'destroyed';
        } else {
            report.status = 'reviewed';
        }
        report.reviewedBy = 'Admin'; report.reviewedAt = new Date();
        await report.save();
        logAdminActivity(token, `Ephemeral report ${action}`, { reportId, messageId: report.messageId });
        res.json({ success: true, report });
    } catch (err) {
        console.error('Resolve flagged ephemeral error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});















// ================= SECURE STEGANOGRAPHY =================
// ---- Kusimba ujumbe wa siri kwa password (AES-256-GCM) kabla ya kuuficha kwenye picha ----
function sealSecret(plain, password) {
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const key = crypto.scryptSync(password, salt, 32);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return Buffer.concat([salt, iv, cipher.getAuthTag(), enc]).toString('base64');
}
function openSecret(b64, password) {
    const buf = Buffer.from(b64, 'base64');
    const key = crypto.scryptSync(password, buf.subarray(0, 16), 32);
    const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(16, 28));
    d.setAuthTag(buf.subarray(28, 44));
    return Buffer.concat([d.update(buf.subarray(44)), d.final()]).toString('utf8');
}

router.post('/secure-stego/send', verifyUser, secureStegoUpload.single('image'), async (req, res) => {
    const imageFile = req.file;
    const cleanup = () => { try { if (imageFile) fs.unlinkSync(imageFile.path); } catch (e) { /* tayari imefutwa */ } };
    try {
        const sender = req.user.userId;
        const { receiver } = req.body;
        const password = (req.body.password || '').toString();
        const secretMessage = (req.body.secretMessage || '').toString().trim();

        if (!imageFile) return res.status(400).json({ error: 'Picha inahitajika' });
        if (!secretMessage) { cleanup(); return res.status(400).json({ error: 'Ujumbe wa siri unahitajika' }); }
        if (!/^\d{4,6}$/.test(password)) { cleanup(); return res.status(400).json({ error: 'Password iwe tarakimu 4 hadi 6' }); }
        if (!isOid(receiver) || receiver === sender) { cleanup(); return res.status(400).json({ error: 'Receiver si sahihi' }); }

        const wordCount = countWords(secretMessage);
        if (wordCount > 20) { cleanup(); return res.status(400).json({ error: `Ujumbe una maneno ${wordCount}, kikomo ni maneno 20` }); }

               const receiverUser = await User.findById(receiver).select('isBlocked blockedUsers').lean();
        if (!receiverUser || receiverUser.isBlocked || (receiverUser.blockedUsers || []).some(b => b.userId === sender)) {
            cleanup();
            return res.status(404).json({ error: 'Receiver hapatikani' });
        }

        // Punguza picha (kasi na kumbukumbu), kisha ficha ujumbe uliosimbwa
        const Jimp = require('jimp');
        const img = await Jimp.read(fs.readFileSync(imageFile.path));
        img.scaleToFit(1280, 1280);
        const base = await img.getBufferAsync(Jimp.MIME_PNG);
        const encoded = await Steganography.encodeMessage(base, sealSecret(secretMessage, password) + '#');
        const outName = imageFile.filename.replace(/\.[^.]+$/, '') + '.png';
        fs.writeFileSync(`secure_stego_uploads/${outName}`, encoded);
        if (outName !== imageFile.filename) cleanup();

        const passwordHash = await bcrypt.hash(password, 10);
        const isReceiverOnline = userSocketsMap.has(receiver);
        const secureMsg = await SecureStegoMessage.create({
            sender, receiver, imageFilename: outName, passwordHash, wordCount,
            status: isReceiverOnline ? 'delivered_waiting_open' : 'pending_delivery'
        });

    

        if (isReceiverOnline) {
            for (const socketId of userSocketsMap.get(receiver)) {
                const socket = io.sockets.sockets.get(socketId);
                if (socket) socket.emit('secure-stego-incoming', { messageId: secureMsg._id, sender, imageUrl: `/secure_stego_uploads/${outName}`, timestamp: secureMsg.createdAt });
            }
        }
        addLog(`🔒 Secure stego ${secureMsg._id} imetumwa (${sender} -> ${receiver}), online: ${isReceiverOnline}`, 'info');
        res.json({ success: true, messageId: secureMsg._id, status: secureMsg.status });
    } catch (error) {
        cleanup();
        console.error('Secure stego send error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.post('/secure-stego/unlock/:messageId', verifyUser, async (req, res) => {
    try {
        const { messageId } = req.params;
        const userId = req.user.userId;
        const password = (req.body.password || '').toString();
        if (!isOid(messageId)) return res.status(400).json({ error: 'Ujumbe si sahihi' });
        if (!/^\d{4,6}$/.test(password)) return res.status(400).json({ error: 'Password iwe tarakimu 4 hadi 6' });

        const msg = await SecureStegoMessage.findById(messageId).select('+passwordHash');
        if (!msg) return res.status(404).json({ error: 'Ujumbe haupatikani' });
        if (msg.isDestroyed) return res.status(410).json({ error: 'Ujumbe huu tayari umefutwa' });
        if (msg.receiver !== userId) return res.status(403).json({ error: 'Huruhusiwi kufungua ujumbe huu' });
        if (msg.status === 'unlocked') return res.status(400).json({ error: 'Ujumbe tayari umefunguliwa' });

        const ok = await bcrypt.compare(password, msg.passwordHash);
        if (!ok) {
            msg.attemptCount += 1;
            if (msg.attemptCount >= msg.maxAttempts) {
                await msg.save();
                await destroySecureStego(messageId, 'destroyed_wrong_password');
                return res.status(403).json({ error: 'Password zimekosewa mara 3, ujumbe umefutwa', destroyed: true });
            }
            await msg.save();
            // 400 (si 401): 401 ingemtoa user kwenye akaunti yake
            return res.status(400).json({ error: 'Password si sahihi', attemptsLeft: msg.maxAttempts - msg.attemptCount });
        }

        const hidden = await Steganography.decodeMessage(fs.readFileSync(`secure_stego_uploads/${msg.imageFilename}`));
        let secret = null;
        try { secret = hidden ? openSecret(hidden.replace(/#$/, ''), password) : null; } catch (e) { secret = null; }
        if (secret === null) return res.status(500).json({ error: 'Could not read the hidden message' });

        msg.status = 'unlocked'; msg.viewedAt = new Date(); msg.destroyAt = new Date(Date.now() + 15000);
        await msg.save();

        const senderSockets = userSocketsMap.get(msg.sender);
        if (senderSockets) {
            for (const socketId of senderSockets) {
                const socket = io.sockets.sockets.get(socketId);
                if (socket) socket.emit('secure-stego-viewed', { messageId: msg._id, viewedAt: msg.viewedAt });
            }
        }
        setTimeout(async () => { await destroySecureStego(messageId, 'destroyed_after_view'); }, 15000);
        res.json({ success: true, message: secret, expiresInSeconds: 15 });
    } catch (error) {
        console.error('Secure stego unlock error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/secure-stego/pending/:userId', verifyUser, async (req, res) => {
    try {
        const { userId } = req.params;
        if (req.user.userId !== userId) return res.status(403).json({ error: 'Unauthorized' });
        const pending = await SecureStegoMessage.find({
            receiver: userId, status: { $in: ['pending_delivery', 'delivered_waiting_open'] }, isDestroyed: false
        }).select('-passwordHash').sort({ createdAt: -1 }).lean();
        res.json({
            success: true,
            messages: pending.map(m => ({
                messageId: m._id, sender: m.sender, imageUrl: `/secure_stego_uploads/${m.imageFilename}`,
                attemptsLeft: m.maxAttempts - m.attemptCount, createdAt: m.createdAt
            }))
        });
    } catch (error) {
        console.error('Secure stego pending error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.post('/secure-stego/report/:messageId', verifyUser, async (req, res) => {
    try {
        const { messageId } = req.params;
        const reportedBy = req.user.userId;
        if (!isOid(messageId)) return res.status(400).json({ error: 'Invalid message.' });
        const msg = await SecureStegoMessage.findById(messageId);
        if (!msg) return res.status(404).json({ error: 'Message not found.' });
        if (msg.sender !== reportedBy && msg.receiver !== reportedBy) return res.status(403).json({ error: 'Not authorized.' });
        const report = await SecureStegoReport.create({ messageId, reportedBy, reason: sanitizeInput(req.body.reason) || 'No reason provided.' });
        res.json({ success: true, report });
    } catch (error) {
        console.error('Secure stego report error:', error);
        res.status(500).json({ error: error.message });
    }
});



router.get('/secure-stego/stats', verifyAdmin, async (req, res) => {
    try {
        const [totalSent, unlocked, destroyedWrongPwd, destroyedAfterView, pendingDelivery, totalReports] = await Promise.all([
            SecureStegoMessage.countDocuments(),
            SecureStegoMessage.countDocuments({ status: 'unlocked' }),
            SecureStegoMessage.countDocuments({ status: 'destroyed_wrong_password' }),
            SecureStegoMessage.countDocuments({ status: 'destroyed_after_view' }),
            SecureStegoMessage.countDocuments({ status: { $in: ['pending_delivery', 'delivered_waiting_open'] } }),
            SecureStegoReport.countDocuments({ status: 'pending' })
        ]);
        res.json({ success: true, stats: { totalSent, unlocked, destroyedWrongPwd, destroyedAfterView, pendingDelivery, pendingReports: totalReports, unlockRate: totalSent > 0 ? ((unlocked / totalSent) * 100).toFixed(1) : 0 } });
    } catch (error) {
        console.error('Secure stego stats error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/secure-stego/flagged', verifyAdmin, async (req, res) => {
    try {
        const reports = await SecureStegoReport.find({ status: 'pending' }).sort({ createdAt: -1 }).limit(100).populate({ path: 'messageId', select: '-passwordHash' }).lean();
        res.json({ success: true, reports });
    } catch (err) {
        console.error('Get flagged secure-stego error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

router.post('/secure-stego/flagged/:reportId/resolve', verifyAdmin, async (req, res) => {
    try {
        const { reportId } = req.params;
        const { action } = req.body;
        const token = req.headers.authorization?.split(' ')[1];
        const report = await SecureStegoReport.findById(reportId);
        if (!report) return res.status(404).json({ success: false, error: 'Report not found' });

        if (action === 'destroy') {
            await destroySecureStego(report.messageId, 'destroyed_after_view');
            report.status = 'destroyed';
        } else {
            report.status = 'reviewed';
        }
        report.reviewedBy = 'Admin'; report.reviewedAt = new Date();
        await report.save();
        logAdminActivity(token, `Secure-stego report ${action}`, { reportId, messageId: report.messageId });
        res.json({ success: true, report });
    } catch (err) {
        console.error('Resolve flagged secure-stego error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ================= SPACES (EPHEMERAL CHAT ROOMS) =================
const SPACE_MAX_MEMBERS = 20;

router.post('/spaces/create', verifyAdmin, async (req, res) => {
    try {
        const { createdBy, memberId, durationSeconds } = req.body;
        if (!createdBy || !memberId || !durationSeconds) return res.status(400).json({ success: false, message: 'Missing fields' });
        if (createdBy === memberId) return res.status(400).json({ success: false, message: 'Cannot create space with yourself' });

        const creator = await User.findById(createdBy).select('blockedUsers fname phoneNumber').lean();
        if (!creator) return res.status(404).json({ success: false, message: 'Creator not found' });

        const isBlockedByCreator = (creator.blockedUsers || []).some(b => b.userId === memberId);
        if (isBlockedByCreator) return res.status(400).json({ success: false, message: 'You have blocked this user. Please unblock them first..' });

        const target = await User.findById(memberId).select('isBlocked fname phoneNumber').lean();
        if (!target) return res.status(404).json({ success: false, message: 'Member not found' });

        const isOnline = userSocketsMap.has(memberId);
        if (target.isBlocked || !isOnline) return res.status(200).json({ success: false, status: 'offline', message: 'User is not online' });

        const now = new Date();
        const space = await Space.create({
            createdBy, members: [{ userId: createdBy, status: 'active' }, { userId: memberId, status: 'active' }],
            duration: durationSeconds, startTime: now, expiresAt: new Date(now.getTime() + durationSeconds * 1000), isActive: true
        });

        const socketIds = userSocketsMap.get(memberId);
        if (socketIds) {
            for (const socketId of socketIds) {
                const socket = io.sockets.sockets.get(socketId);
                if (socket) socket.emit('space-invite', { spaceId: space._id, from: createdBy, expiresAt: space.expiresAt });
            }
        }
        res.json({ success: true, status: 'online', space });
    } catch (err) {
        console.error('Create space error:', err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

router.post('/spaces/:spaceId/add-member', verifyAdmin, async (req, res) => {
    try {
        const { spaceId } = req.params;
        const { requesterId, memberId } = req.body;
        const space = await Space.findById(spaceId);
        if (!space || !space.isActive) return res.status(404).json({ success: false, message: 'Space haipo au imefungwa' });
        if (space.createdBy !== requesterId) return res.status(403).json({ success: false, message: 'Ni creator tu' });
        if (space.members.filter(m => m.status === 'active').length >= SPACE_MAX_MEMBERS) return res.status(400).json({ success: false, message: `Kikomo ni ${SPACE_MAX_MEMBERS}` });
        
        const already = space.members.find(m => m.userId === memberId && m.status === 'active');
        if (already) return res.status(400).json({ success: false, message: 'Tayari yupo kwenye space' });

        const target = await User.findById(memberId).select('isBlocked').lean();
        if (!target) return res.status(404).json({ success: false, message: 'Member not found' });
        if (target.isBlocked || !userSocketsMap.has(memberId)) return res.json({ success: false, status: 'offline' });

        space.members.push({ userId: memberId, status: 'active' });
        await space.save();
        for (const m of space.members) {
            const socketIds = userSocketsMap.get(m.userId);
            if (socketIds) for (const sid of socketIds) {
                const socket = io.sockets.sockets.get(sid);
                if (socket) socket.emit('space-member-added', { spaceId: space._id, memberId });
            }
        }
        res.json({ success: true, space });
    } catch (err) {
        console.error('Add member error:', err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

router.post('/spaces/:spaceId/cancel', verifyAdmin, async (req, res) => {
    try {
        const { spaceId } = req.params;
        const { userId } = req.body;
        const space = await Space.findById(spaceId);
        if (!space || !space.isActive) return res.status(404).json({ success: false, message: 'Space imefungwa' });

        const activeMembers = space.members.filter(m => m.status === 'active');
        const isCreator = space.createdBy === userId;

        if (isCreator) {
          const closed = await closeSpace(spaceId, 'creator_closed');
            return res.json({ success: true, closed: true, space: closed });
        }
        if (activeMembers.length === 2) {
           const closed = await closeSpace(spaceId, 'member_cancelled_2p');
            return res.json({ success: true, closed: true, space: closed });
        }

        const member = space.members.find(m => m.userId === userId && m.status === 'active');
        if (!member) return res.status(404).json({ success: false, message: 'Wewe si sehemu ya space' });
        member.status = 'left'; member.leftAt = new Date();
        await space.save();
        for (const m of space.members.filter(m => m.status === 'active')) {
            const sids = userSocketsMap.get(m.userId);
            if (sids) for (const sid of sids) {
                const socket = io.sockets.sockets.get(sid);
                if (socket) socket.emit('space-member-left', { spaceId: space._id, userId });
            }
        }
        res.json({ success: true, closed: false, space });
    } catch (err) {
        console.error('Cancel space error:', err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

router.post('/spaces/:spaceId/request-extend', verifyAdmin, async (req, res) => {
    try {
        const { spaceId } = req.params;
        const { userId, additionalSeconds } = req.body;
        const space = await Space.findById(spaceId);
        if (!space || !space.isActive) return res.status(404).json({ success: false, message: 'Space imefungwa' });
        if (space.createdBy !== userId) return res.status(403).json({ success: false, message: 'Ni creator tu' });
        if (!additionalSeconds || additionalSeconds <= 0) return res.status(400).json({ success: false, message: 'Seconds required' });

        const activeMembers = space.members.filter(m => m.status === 'active');
        if (activeMembers.length >= 3) {
            space.expiresAt = new Date(space.expiresAt.getTime() + additionalSeconds * 1000);
            await space.save();
            for (const m of activeMembers) {
                const sids = userSocketsMap.get(m.userId);
                if (sids) for (const sid of sids) {
                    const socket = io.sockets.sockets.get(sid);
                    if (socket) socket.emit('space-extended', { spaceId: space._id, expiresAt: space.expiresAt });
                }
            }
            return res.json({ success: true, applied: true, space });
        }

        space.extendRequest = { additionalSeconds, status: 'pending', requestedAt: new Date(), confirmedBy: [userId] };
        await space.save();
        const otherMember = activeMembers.find(m => m.userId !== userId);
        if (otherMember) {
            const sids = userSocketsMap.get(otherMember.userId);
            if (sids) for (const sid of sids) {
                const socket = io.sockets.sockets.get(sid);
                if (socket) socket.emit('space-extend-request', { spaceId: space._id, additionalSeconds, requestedBy: userId });
            }
        }
        res.json({ success: true, applied: false, message: 'Ombi limetumwa' });
    } catch (err) {
        console.error('Request extend error:', err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

router.post('/spaces/:spaceId/confirm-extend', verifyAdmin, async (req, res) => {
    try {
        const { spaceId } = req.params;
        const { userId, accept } = req.body;
        const space = await Space.findById(spaceId);
        if (!space || !space.isActive) return res.status(404).json({ success: false, message: 'Space imefungwa' });
        if (space.extendRequest?.status !== 'pending') return res.status(400).json({ success: false, message: 'Hakuna ombi' });

        const activeMembers = space.members.filter(m => m.status === 'active');
        const isMember = activeMembers.some(m => m.userId === userId);
        if (!isMember) return res.status(403).json({ success: false, message: 'Wewe si sehemu' });

        if (!accept) {
            space.extendRequest = { additionalSeconds: null, status: 'none', requestedAt: null, confirmedBy: [] };
            await space.save();
            for (const m of activeMembers) {
                const sids = userSocketsMap.get(m.userId);
                if (sids) for (const sid of sids) {
                    const socket = io.sockets.sockets.get(sid);
                    if (socket) socket.emit('space-extend-declined', { spaceId: space._id });
                }
            }
            return res.json({ success: true, applied: false, message: 'Ombi limekataliwa' });
        }

        if (!space.extendRequest.confirmedBy.includes(userId)) space.extendRequest.confirmedBy.push(userId);
        if (space.extendRequest.confirmedBy.length >= activeMembers.length) {
            space.expiresAt = new Date(space.expiresAt.getTime() + space.extendRequest.additionalSeconds * 1000);
            space.extendRequest = { additionalSeconds: null, status: 'none', requestedAt: null, confirmedBy: [] };
            await space.save();
            for (const m of activeMembers) {
                const sids = userSocketsMap.get(m.userId);
                if (sids) for (const sid of sids) {
                    const socket = io.sockets.sockets.get(sid);
                    if (socket) socket.emit('space-extended', { spaceId: space._id, expiresAt: space.expiresAt });
                }
            }
            return res.json({ success: true, applied: true, space });
        }
        await space.save();
        res.json({ success: true, applied: false, message: 'Unasubiri wa pili' });
    } catch (err) {
        console.error('Confirm extend error:', err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

router.post('/spaces/:spaceId/send-message', verifyAdmin, async (req, res) => {
    try {
        const { spaceId } = req.params;
        const { sender, text } = req.body;
        if (!text || !text.trim()) return res.status(400).json({ success: false, message: 'Andika ujumbe' });

        const space = await Space.findById(spaceId);
        if (!space || !space.isActive) return res.status(404).json({ success: false, message: 'Space imefungwa' });

        const senderMember = space.members.find(m => m.userId === sender && m.status === 'active');
        if (!senderMember) return res.status(403).json({ success: false, message: 'Wewe si sehemu' });

        const senderUser = await User.findById(sender).select('appSettings.language').lean();
        const senderLang = senderUser?.appSettings?.language || 'en';
        const otherMembers = space.members.filter(m => m.status === 'active' && m.userId !== sender);
        const translations = [];

        for (const m of otherMembers) {
            const targetUser = await User.findById(m.userId).select('appSettings.language').lean();
            const targetLang = targetUser?.appSettings?.language || 'en';
            let translatedText = text;
            if (targetLang !== senderLang) {
                try {
                    const { translate } = require('google-translate-api-x');
                    const result = await translate(text, { to: targetLang });
                    translatedText = result.text;
                } catch (e) { console.error('Translation error:', e.message); }
            }
            translations.push({ userId: m.userId, language: targetLang, translatedText });
        }

        const message = await SpaceMessage.create({ spaceId: space._id, sender, originalText: text, originalLanguage: senderLang, translations });
        for (const m of otherMembers) {
            const t = translations.find(x => x.userId === m.userId);
            const sids = userSocketsMap.get(m.userId);
            if (sids) for (const sid of sids) {
                const socket = io.sockets.sockets.get(sid);
                if (socket) socket.emit('space-message', { spaceId: space._id, messageId: message._id, sender, originalText: text, translatedText: t?.translatedText, language: t?.language });
            }
        }
        res.json({ success: true, message });
    } catch (err) {
        console.error('Send space message error:', err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});


// ================= SPACE: CLEANUP YA TTL ILIYOISHA =================
setInterval(async () => {
    try {
        const expired = await Space.find({ isActive: true, expiresAt: { $lt: new Date() } }).select('_id').lean();
        for (const s of expired) {
            await closeSpace(s._id, 'expired');
        }
        if (expired.length > 0) addLog(`🧹 Spaces ${expired.length} have been closed(TTL expired)`, 'info');
    } catch (err) {
        console.error('Space cleanup error:', err);
    }
}, 60 * 1000);

// ================= PREFS (muonekano wa app) + SUPPORT =================
const { UserPref, SupportReport } = require('./models');
const PREF_ENUM = {
    theme: ['system', 'light', 'dark'],
    fontSize: ['small', 'default', 'large', 'xlarge'],
    appFontSize: ['small', 'default', 'large', 'xlarge'],
    bubbleStyle: ['rounded', 'soft', 'classic', 'flat', 'outline'],
      timeFormat: ['auto', '12', '24'],
        appLang: ['en', 'sw', 'fr', 'ar', 'es', 'pt', 'de', 'zh', 'hi', 'ru'],
};
const HEX6 = /^#[0-9a-f]{6}$/i;

// Inakubali funguo na thamani zinazojulikana tu (hakuna kitu kingine kinachohifadhiwa)
function cleanPrefs(raw) {
    const p = raw && typeof raw === 'object' ? raw : {};
    const out = {};
    for (const [k, allowed] of Object.entries(PREF_ENUM)) {
        if (allowed.includes(p[k])) out[k] = p[k];
    }
    ['sentColor', 'recvColor'].forEach((k) => {
        if (p[k] === '' || (typeof p[k] === 'string' && HEX6.test(p[k]))) out[k] = p[k];
    });
    ['enterSends', 'reduceMotion', 'highContrast'].forEach((k) => {
        if (typeof p[k] === 'boolean') out[k] = p[k];
    });
      const w = p.wallpaper;
    if (w && typeof w === 'object' && ['none', 'color', 'gradient', 'pattern', 'image'].includes(w.type)) {
        const v = typeof w.value === 'string' ? w.value : '';
        out.wallpaper = { type: w.type, value: /^(#[0-9a-f]{6}|[a-z0-9_-]{1,20})?$/i.test(v) ? v : '' };
    }
    const cw = p.chatWallpapers;
    if (cw && typeof cw === 'object') {
        const map = {};
        for (const [k, v] of Object.entries(cw).slice(0, 200)) {
            if (!/^[ug]:[a-f\d]{24}$/i.test(k) || !v || typeof v !== 'object') continue;
            if (!['none', 'color', 'gradient', 'pattern'].includes(v.type)) continue;
            const val = typeof v.value === 'string' ? v.value : '';
            map[k] = { type: v.type, value: /^(#[0-9a-f]{6}|[a-z0-9_-]{1,20})?$/i.test(val) ? val : '' };
        }
        out.chatWallpapers = map;
    }
    return out;
}

router.get('/me/prefs', verifyUser, async (req, res) => {
    try {
        const doc = await UserPref.findOne({ userId: req.user.userId }).lean();
        res.json({ success: true, prefs: doc ? doc.prefs : null });
    } catch (err) {
        console.error('Get prefs error:', err);
        res.status(500).json({ error: err.message });
    }
});

router.put('/me/prefs', verifyUser, async (req, res) => {
    try {
        const prefs = cleanPrefs(req.body.prefs);
        await UserPref.updateOne(
            { userId: req.user.userId },
            { $set: { prefs, updatedAt: new Date() } },
            { upsert: true }
        );
        res.json({ success: true, prefs });
    } catch (err) {
        console.error('Save prefs error:', err);
        res.status(500).json({ error: err.message });
    }
});

// "Report a problem" (ripoti 5 kwa saa kwa kila mtumiaji)
const reportHits = new Map();
router.post('/support/report', verifyUser, async (req, res) => {
    try {
        const me = req.user.userId;
        const now = Date.now();
        const hits = (reportHits.get(me) || []).filter((t) => now - t < 3600000);
        if (hits.length >= 5) return res.status(429).json({ error: 'Too many reports. Please try again later.' });
        const text = (req.body.text || '').toString().trim().slice(0, 2000);
        if (text.length < 5) return res.status(400).json({ error: 'Please describe the problem.' });
        const a = req.body.app && typeof req.body.app === 'object' ? req.body.app : {};
        await SupportReport.create({
            userId: me, text,
            app: { version: String(a.version || '').slice(0, 20), ua: String(a.ua || '').slice(0, 300) }
        });
        hits.push(now);
        reportHits.set(me, hits);
        console.log(`📝 Support report from ${me}: ${text.slice(0, 80)}`);
        res.json({ success: true });
    } catch (err) {
        console.error('Support report error:', err);
        res.status(500).json({ error: err.message });
    }
});




// ================= PRIVACY, BLOCKED, DEVICES, ACCOUNT =================
const { PrivacySetting, Session, ActionOtp } = require('./models');
const privacy = require('./privacy');
const sessions = require('./sessions');

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const maskIp = (ip) => {
    if (!ip) return '';
    if (ip.includes(':')) return `${ip.split(':').slice(0, 2).join(':')}:…`;
    const p = ip.replace(/^::ffff:/, '').split('.');
    return p.length === 4 ? `${p[0]}.${p[1]}.${p[2]}.x` : ip;
};
const hitsMap = new Map();
function rateOk(key, max, windowMs) {
    const now = Date.now();
    const hits = (hitsMap.get(key) || []).filter((t) => now - t < windowMs);
    if (hits.length >= max) return false;
    hits.push(now);
    hitsMap.set(key, hits);
    return true;
}
const tokenOf = (req) => (req.headers.authorization || '').split(' ')[1] || '';

// ----- Faragha -----
router.get('/me/privacy', verifyUser, async (req, res) => {
    try {
        const me = req.user.userId;
        const [p, rr] = await Promise.all([privacy.getPrivacy(me), ReadReceiptSettings.findOne({ userId: me }).lean()]);
        res.json({
            success: true,
            privacy: { presence: p.presence, photo: p.photo, groupsAdd: p.groupsAdd, typing: p.typing !== false, readReceipts: !rr || rr.readReceipts !== false }
        });
    } catch (err) {
        console.error('Get privacy error:', err);
        res.status(500).json({ error: err.message });
    }
});

router.put('/me/privacy', verifyUser, async (req, res) => {
    try {
        const me = req.user.userId;
        const b = req.body || {};
        const set = {};
        ['presence', 'photo', 'groupsAdd'].forEach((k) => {
            if (['everyone', 'contacts', 'nobody'].includes(b[k])) set[k] = b[k];
        });
        if (typeof b.typing === 'boolean') set.typing = b.typing;
        if (Object.keys(set).length) {
            set.updatedAt = new Date();
            const doc = await PrivacySetting.findOneAndUpdate(
                { userId: me }, { $set: set },
                { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
            ).lean();
            privacy.invalidate(me, doc);
        }
        if (typeof b.readReceipts === 'boolean') {
            await ReadReceiptSettings.updateOne({ userId: me }, { $set: { readReceipts: b.readReceipts } }, { upsert: true });
        }
        res.json({ success: true });
    } catch (err) {
        console.error('Save privacy error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ----- Waliozuiliwa -----
router.get('/me/blocked', verifyUser, async (req, res) => {
    try {
        const u = await User.findById(req.user.userId).select('blockedUsers').lean();
        const ids = (u && u.blockedUsers ? u.blockedUsers : []).map((b) => b.userId).filter(isOid);
        const users = await User.find({ _id: { $in: ids } }).select('fname lastname photo').lean();
        res.json({
            success: true,
            users: users.map((x) => ({ id: x._id.toString(), fname: x.fname || '', lastname: x.lastname || '', photoUrl: x.photo ? `/uploads/${encodeURIComponent(x.photo)}` : null }))
        });
    } catch (err) {
        console.error('Blocked list error:', err);
        res.status(500).json({ error: err.message });
    }
});

router.post('/me/blocked', verifyUser, async (req, res) => {
    try {
        const me = req.user.userId;
        const target = req.body.userId;
        if (!isOid(target) || target === me) return res.status(400).json({ error: 'Invalid user' });
        const exists = await User.exists({ _id: target });
        if (!exists) return res.status(404).json({ error: 'User not found' });
        await User.updateOne({ _id: me, 'blockedUsers.userId': { $ne: target } }, { $push: { blockedUsers: { userId: target } } });
        res.json({ success: true });
    } catch (err) {
        console.error('Block error:', err);
        res.status(500).json({ error: err.message });
    }
});

router.delete('/me/blocked/:userId', verifyUser, async (req, res) => {
    try {
        await User.updateOne({ _id: req.user.userId }, { $pull: { blockedUsers: { userId: req.params.userId } } });
        res.json({ success: true });
    } catch (err) {
        console.error('Unblock error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ----- Vifaa vilivyoingia -----
router.get('/me/sessions', verifyUser, async (req, res) => {
    try {
        const me = req.user.userId;
        const cur = sessions.hashOf(tokenOf(req));
        const rows = await Session.find({ userId: me, revoked: false }).sort({ lastActive: -1 }).limit(30).lean();
        res.json({
            success: true,
            sessions: rows.map((s) => ({
                id: s._id.toString(), device: s.device, ip: maskIp(s.ip),
                createdAt: s.createdAt, lastActive: s.lastActive, current: s.hash === cur
            }))
        });
    } catch (err) {
        console.error('Sessions error:', err);
        res.status(500).json({ error: err.message });
    }
});

router.post('/me/sessions/revoke-others', verifyUser, async (req, res) => {
    try {
        const cur = sessions.hashOf(tokenOf(req));
        const rows = await Session.find({ userId: req.user.userId, revoked: false, hash: { $ne: cur } });
        for (const s of rows) await sessions.revoke(io, s);
        res.json({ success: true, count: rows.length });
    } catch (err) {
        console.error('Revoke others error:', err);
        res.status(500).json({ error: err.message });
    }
});

router.post('/me/sessions/:id/revoke', verifyUser, async (req, res) => {
    try {
        if (!isOid(req.params.id)) return res.status(400).json({ error: 'Invalid device' });
        const s = await Session.findOne({ _id: req.params.id, userId: req.user.userId });
        if (!s) return res.status(404).json({ error: 'Device not found' });
        if (s.hash === sessions.hashOf(tokenOf(req))) return res.status(400).json({ error: 'Use Log out for this device' });
        await sessions.revoke(io, s);
        res.json({ success: true });
    } catch (err) {
        console.error('Revoke session error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ----- Kubadilisha namba -----
async function checkActionOtp(me, purpose, code) {
    const doc = await ActionOtp.findOne({ userId: me, purpose });
    if (!doc || doc.expiresAt < new Date()) return { error: 'The code has expired. Request a new one.' };
    if (doc.attempts >= 5) { await doc.deleteOne(); return { error: 'Too many wrong attempts. Request a new code.' }; }
    if (sha(String(code || '').trim()) !== doc.codeHash) { doc.attempts += 1; await doc.save(); return { error: 'Wrong code.' }; }
    return { doc };
}
async function issueActionOtp(me, purpose, payload) {
    const otp = String(crypto.randomInt(10000000, 100000000));
    await ActionOtp.deleteMany({ userId: me, purpose });
    await ActionOtp.create({ userId: me, purpose, payload, codeHash: sha(otp), expiresAt: new Date(Date.now() + 5 * 60 * 1000) });
    return otp;
}

router.post('/me/change-number/request', verifyUser, async (req, res) => {
    try {
        const me = req.user.userId;
        const phone = String(req.body.phoneNumber || '').replace(/\D/g, '');
        if (phone.length < 9 || phone.length > 15) return res.status(400).json({ error: 'Enter a valid phone number with the country code' });
        const meUser = await User.findById(me).select('phoneNumber').lean();
        if (meUser && meUser.phoneNumber === phone) return res.status(400).json({ error: 'This is already your number' });
        if (await User.exists({ phoneNumber: phone })) return res.status(409).json({ error: 'This number is already registered' });
        if (!rateOk(`cn:${me}`, 3, 10 * 60 * 1000)) return res.status(429).json({ error: 'Too many requests. Try again in a few minutes.' });
        const otp = await issueActionOtp(me, 'change-number', phone);
        console.log(`📱 Change-number code for ${phone}: ${otp}`);
        res.json({ success: true, expiresIn: 300 });
    } catch (err) {
        console.error('Change number request error:', err);
        res.status(500).json({ error: err.message });
    }
});

router.post('/me/change-number/verify', verifyUser, async (req, res) => {
    try {
        const me = req.user.userId;
        const r = await checkActionOtp(me, 'change-number', req.body.code);
        if (r.error) return res.status(400).json({ error: r.error });
        const phone = r.doc.payload;
        if (await User.exists({ phoneNumber: phone })) return res.status(409).json({ error: 'This number is already registered' });
        await User.updateOne({ _id: me }, { $set: { phoneNumber: phone } });
        await r.doc.deleteOne();
        res.json({ success: true, phoneNumber: phone });
    } catch (err) {
        console.error('Change number verify error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ----- Kufuta akaunti -----
router.post('/me/delete/request', verifyUser, async (req, res) => {
    try {
        const me = req.user.userId;
        if (!rateOk(`del:${me}`, 3, 10 * 60 * 1000)) return res.status(429).json({ error: 'Too many requests. Try again in a few minutes.' });
        const u = await User.findById(me).select('phoneNumber').lean();
        const otp = await issueActionOtp(me, 'delete-account', '');
        console.log(`🗑️  Delete-account code for ${u && u.phoneNumber}: ${otp}`);
        res.json({ success: true, expiresIn: 300 });
    } catch (err) {
        console.error('Delete request error:', err);
        res.status(500).json({ error: err.message });
    }
});

router.post('/me/delete/confirm', verifyUser, async (req, res) => {
    try {
        const me = req.user.userId;
        const r = await checkActionOtp(me, 'delete-account', req.body.code);
        if (r.error) return res.status(400).json({ error: r.error });

        // Vikundi: ondoka kwenye vyote (mmiliki anakabidhiwa mwingine; kundi tupu linafutwa)
        const groups = await Group.find({ 'members.userId': me });
        for (const g of groups) {
            const mine = memberOf(g, me);
            const rest = g.members.filter((m) => m.userId !== me);
            if (!rest.length) {
                await GroupMessage.deleteMany({ groupId: g._id.toString() });
                await Group.deleteOne({ _id: g._id });
                continue;
            }
            if (mine.role === 'owner') (rest.find((m) => m.role === 'admin') || rest[0]).role = 'owner';
            g.members.pull(mine._id);
            await g.save();
            const sys = await createSystem(g, 'A member deleted their account and left');
            emitGroupUpdated(g, 'members');
            await emitGroupMessage(g, sys);
        }

        const old = await User.findById(me).select('photo').lean();
        await Promise.all([
            UserPref.deleteOne({ userId: me }),
            PrivacySetting.deleteOne({ userId: me }),
            ActionOtp.deleteMany({ userId: me }),
            Session.updateMany({ userId: me }, { $set: { revoked: true } })
        ]);
        await User.updateOne({ _id: me }, { $set: {
            fname: 'Deleted account', lastname: '', email: '', photo: '',
            phoneNumber: `deleted-${me}-${Date.now()}`, isBlocked: true, isOnline: false
        } });
        if (old && old.photo && safeName(old.photo)) fs.unlink(`uploads/${old.photo}`, () => {});

        const socks = await io.in(`user:${me}`).fetchSockets();
        socks.forEach((s) => { s.emit('force-logout', { reason: 'account-deleted' }); s.disconnect(true); });
        res.json({ success: true });
    } catch (err) {
        console.error('Delete account error:', err);
        res.status(500).json({ error: err.message });
    }
});


// ================= NOTIFICATIONS (web push) =================
const { PushSub, NotifSetting } = require('./models');
const push = require('./push');

router.get('/push/key', verifyUser, (req, res) => res.json({ success: true, key: push.publicKey() }));

router.post('/push/subscribe', verifyUser, async (req, res) => {
    try {
        const me = req.user.userId;
        const s = req.body.subscription || {};
        const ok = typeof s.endpoint === 'string' && s.endpoint.startsWith('https://') && s.endpoint.length <= 600
            && s.keys && typeof s.keys.p256dh === 'string' && typeof s.keys.auth === 'string';
        if (!ok) return res.status(400).json({ error: 'Invalid subscription' });
        await PushSub.updateOne(
            { endpoint: s.endpoint },
            {
                $set: { userId: me, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth }, ua: String(req.headers['user-agent'] || '').slice(0, 200) },
                $setOnInsert: { createdAt: new Date() }
            },
            { upsert: true }
        );
        const all = await PushSub.find({ userId: me }).sort({ createdAt: -1 }).select('_id').lean();
        if (all.length > 10) await PushSub.deleteMany({ _id: { $in: all.slice(10).map((x) => x._id) } });
        res.json({ success: true });
    } catch (err) {
        console.error('Push subscribe error:', err);
        res.status(500).json({ error: err.message });
    }
});

router.post('/push/unsubscribe', verifyUser, async (req, res) => {
    try {
        await PushSub.deleteOne({ endpoint: String(req.body.endpoint || ''), userId: req.user.userId });
        res.json({ success: true });
    } catch (err) {
        console.error('Push unsubscribe error:', err);
        res.status(500).json({ error: err.message });
    }
});

const notifDto = (s) => ({
    messages: !s || s.messages !== false, groups: !s || s.groups !== false, calls: !s || s.calls !== false,
    preview: !s || s.preview !== false, mutedUntil: s && s.mutedUntil ? s.mutedUntil : null
});

router.get('/me/notifications', verifyUser, async (req, res) => {
    try {
        const s = await NotifSetting.findOne({ userId: req.user.userId }).lean();
        res.json({ success: true, settings: notifDto(s) });
    } catch (err) {
        console.error('Get notif settings error:', err);
        res.status(500).json({ error: err.message });
    }
});

router.put('/me/notifications', verifyUser, async (req, res) => {
    try {
        const me = req.user.userId;
        const b = req.body || {};
        const set = {};
        ['messages', 'groups', 'calls', 'preview'].forEach((k) => { if (typeof b[k] === 'boolean') set[k] = b[k]; });
        if (typeof b.muteMinutes === 'number' && b.muteMinutes >= 0 && b.muteMinutes <= 60 * 24 * 7) {
            set.mutedUntil = b.muteMinutes > 0 ? new Date(Date.now() + b.muteMinutes * 60000) : null;
        }
        const doc = await NotifSetting.findOneAndUpdate(
            { userId: me }, { $set: set }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
        ).lean();
        res.json({ success: true, settings: notifDto(doc) });
    } catch (err) {
        console.error('Save notif settings error:', err);
        res.status(500).json({ error: err.message });
    }
});

// Jaribio: arifa inatumwa baada ya sekunde 5 ili uwe umehamia tab nyingine (ukiwa mbele ya app haionyeshwi)
router.post('/push/test', verifyUser, async (req, res) => {
    try {
        if (!push.enabled) return res.status(503).json({ error: 'Push is not set up on the server yet' });
        const me = req.user.userId;
        const n = await PushSub.countDocuments({ userId: me });
        setTimeout(() => push.sendTest(me).catch(() => {}), 5000);
        res.json({ success: true, sent: n });
    } catch (err) {
        console.error('Push test error:', err);
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;