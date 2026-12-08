// ============================================================
//  routes-admin.js  —  Admin Tools, Broadcasts, Moderation, Analytics
//  Inashughulika: Dashboard Stats, Broadcasts, Calls, Moderation, GDPR
// ============================================================

const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');

const config = require('./config');
const { verifyAdmin, dashboardLimiter } = require('./middleware');
const { sanitizeInput, escapeRegex, addLog, logAdminActivity, recentLogs, adminActivityLogs } = require('./utils');
const { 
    User, Message, Broadcast, BroadcastMedia, Room, Call, ModerationLog, 
    SpamLog, SuspiciousLog, DeletedMessage, FeatureFlag, AuditLog, 
    DataRequest, SystemConfig, IPLog, OtpRequest
} = require('./models');
const { userSocketsMap, onlineUsersMap, typingUsers } = require('./sockets');
const { sendPushNotification, sendBroadcastNotification, dashboardCacheState, invalidateDashboardCache } = require('./services');

const { io, broadcastUpload, redisClient, CACHE_KEY, CACHE_DURATION } = config;

// ================= DASHBOARD STATS =================
router.get('/dashboard/stats', verifyAdmin, dashboardLimiter, async (req, res) => {
    try {
        if (Date.now() - dashboardCacheState.time < CACHE_DURATION && dashboardCacheState.stats) {
            return res.json(dashboardCacheState.stats);
        }

        let cached = null;
        try {
            if (redisClient && redisClient.isOpen) {
                cached = await redisClient.get(CACHE_KEY);
            }
        } catch (e) {
            console.error('Redis get error:', e.message);
        }

        if (cached) {
            return res.json(JSON.parse(cached));
        }

        const now = new Date();
        const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const weekStart = new Date(now);
        weekStart.setDate(now.getDate() - now.getDay());
        const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
        const hourStart = new Date(now.getTime() - (60 * 60 * 1000));

        const [totalUsers, onlineUsers, verifiedUsers, blockedUsers, otpRequests,
            activeMessages, blockedMessages, usersHour, usersToday, usersWeek, usersMonth,
            messagesHour, messagesToday, messagesWeek, messagesMonth, recentUsers] = await Promise.all([
            User.countDocuments(),
            User.countDocuments({ isOnline: true }),
            User.countDocuments({ isVerified: true }),
            User.countDocuments({ isBlocked: true }),
            OtpRequest.countDocuments(),
            Message.countDocuments({ createdAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } }),
            Message.countDocuments({ isBlocked: true }),
            User.countDocuments({ createdAt: { $gte: hourStart } }),
            User.countDocuments({ createdAt: { $gte: today } }),
            User.countDocuments({ createdAt: { $gte: weekStart } }),
            User.countDocuments({ createdAt: { $gte: monthStart } }),
            Message.countDocuments({ createdAt: { $gte: hourStart } }),
            Message.countDocuments({ createdAt: { $gte: today } }),
            Message.countDocuments({ createdAt: { $gte: weekStart } }),
            Message.countDocuments({ createdAt: { $gte: monthStart } }),
            User.find().sort({ createdAt: -1 }).limit(10).select('fname phoneNumber email createdAt isVerified isBlocked location photo gender').lean()
        ]);

        const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
        const signedUpBeforeD7 = await User.countDocuments({ createdAt: { $lte: sevenDaysAgo } });
        const stillActiveD7 = await User.countDocuments({ createdAt: { $lte: sevenDaysAgo }, lastSeen: { $gte: sevenDaysAgo } });
        const realRetentionRate = signedUpBeforeD7 > 0 ? Math.round((stillActiveD7 / signedUpBeforeD7) * 100) : 0;

        const otpBlockedUsers = await User.countDocuments({
            isVerified: false,
            $or: [{ otpRequestBlockedUntil: { $gt: new Date() } }, { otpVerifyBlockedUntil: { $gt: new Date() } }]
        });

        const tempRestrictedUsers = await User.countDocuments({
            'temporaryRestriction.isRestricted': true,
            'temporaryRestriction.restrictedUntil': { $gt: new Date() }
        });

        dashboardCacheState.stats = {
            totalUsers, onlineUsers, verifiedUsers, blockedUsers, otpRequests,
            activeMessages, blockedMessages, typingCount: typingUsers.size,
            connectedSockets: onlineUsersMap.size,
            serverStatus: true, mongoStatus: mongoose.connection.readyState === 1,
            apiRequests: 0,
            retentionRate: realRetentionRate,
            otpBlockedUsers, tempRestrictedUsers,
            dateRangeStats: {
                hour: { users: usersHour, messages: messagesHour },
                today: { users: usersToday, messages: messagesToday },
                week: { users: usersWeek, messages: messagesWeek },
                month: { users: usersMonth, messages: messagesMonth }
            },
            recentRegistrations: recentUsers.map(u => ({
                id: u._id, username: u.fname || u.phoneNumber, email: u.email, phoneNumber: u.phoneNumber,
                createdAt: u.createdAt, isVerified: u.isVerified, isBlocked: u.isBlocked,
                location: u.location?.country || 'Unknown', photo: u.photo, gender: u.gender || 'Not set'
            })),
            recentLogs: recentLogs.slice(0, 20),
            adminActivities: adminActivityLogs.slice(0, 10)
        };

        dashboardCacheState.time = Date.now();

        try {
            if (redisClient && redisClient.isOpen) {
                await redisClient.setEx(CACHE_KEY, 15, JSON.stringify(dashboardCacheState.stats));
            }
        } catch (e) {
            console.error('Redis set error:', e.message);
        }

        res.json(dashboardCacheState.stats);
    } catch (error) {
        console.error('Dashboard stats error:', error);
        res.status(500).json({ error: 'Failed to fetch stats' });
    }
});

// ================= TEXT BROADCAST =================
router.post('/admin/broadcast', verifyAdmin, async (req, res) => {
    try {
        let { message, type, target } = req.body;
        message = sanitizeInput(message);
        const token = req.headers.authorization?.split(' ')[1];
        if (!message || !message.trim()) return res.status(400).json({ success: false, error: 'Message is required' });

        let recipients = 0;
        const broadcastData = { message, type: type || 'announcement', timestamp: new Date() };
        const onlineUserIds = Array.from(onlineUsersMap.keys());

        for (const userId of onlineUserIds) {
            if (target === 'verified') {
                const userData = onlineUsersMap.get(userId);
                if (!userData?.isVerified) continue;
            }
            const socketIds = userSocketsMap.get(userId);
            if (socketIds) {
                for (const socketId of socketIds) {
                    const socket = io.sockets.sockets.get(socketId);
                    if (socket) socket.emit('admin-broadcast', broadcastData);
                }
                recipients++;
            }
        }

        if (target === 'all' || target === 'verified') {
            const offlineUsers = await User.find({ isVerified: true, _id: { $nin: onlineUserIds } }).select('_id').lean();
            const offlineUserIds = offlineUsers.map(u => u._id.toString());
            if (offlineUserIds.length > 0) {
                await sendBroadcastNotification(offlineUserIds, message, null);
                recipients += offlineUserIds.length;
            }
        }

        await Broadcast.create({ message, type, target, sentBy: 'Admin', recipients });
        logAdminActivity(token, 'Broadcast sent', { message: message?.substring(0, 50), target, recipients });
        res.json({ success: true, recipients, notificationSent: true });
    } catch (err) {
        console.error('Broadcast error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ================= MEDIA BROADCAST =================
router.post('/admin/broadcast-media', verifyAdmin, broadcastUpload.single('media'), async (req, res) => {
    try {
        let { message, type, target } = req.body;
        message = sanitizeInput(message);
        const token = req.headers.authorization?.split(' ')[1];
        const mediaFile = req.file;
        let mediaType = 'text', mediaUrl = null, mediaFilename = null, mediaSize = 0;

        if (mediaFile) {
            mediaFilename = mediaFile.filename;
            mediaUrl = `/broadcast_uploads/${mediaFile.filename}`;
            mediaSize = mediaFile.size;
            if (mediaFile.mimetype.startsWith('image/')) mediaType = 'image';
            else if (mediaFile.mimetype.startsWith('video/')) mediaType = 'video';
        }

        if ((!message || !message.trim()) && !mediaFile) return res.status(400).json({ success: false, error: 'Message or media is required' });

        let recipients = 0;
        const broadcastData = { message: message || '', mediaType, mediaUrl, mediaFilename, type: type || 'announcement', timestamp: new Date(), hasMedia: !!mediaFile };

        for (const [userId, userData] of onlineUsersMap) {
            if (target === 'verified' && !userData.isVerified) continue;
            const socketIds = userSocketsMap.get(userId);
            if (socketIds) {
                for (const socketId of socketIds) {
                    const socket = io.sockets.sockets.get(socketId);
                    if (socket) socket.emit('admin-broadcast-media', broadcastData);
                }
                recipients++;
            }
        }

        await BroadcastMedia.create({ message: message || '', mediaType, mediaUrl, mediaFilename, mediaSize, type: type || 'announcement', target: target || 'all', sentBy: 'Admin', recipients });
        logAdminActivity(token, 'Media Broadcast sent', { message: message?.substring(0, 50), mediaType, target, recipients });
        res.json({ success: true, recipients, mediaType, mediaUrl });
    } catch (err) {
        console.error('Broadcast media error:', err);
        res.status(500).json({ error: err.message });
    }
});

router.get('/admin/broadcast-history', verifyAdmin, async (req, res) => {
    try {
        const [media, text] = await Promise.all([
            BroadcastMedia.find().sort({ _id: -1 }).limit(50).lean(),
            Broadcast.find().sort({ _id: -1 }).limit(50).lean()
        ]);
        const history = [...media, ...text]
            .map(x => ({ ...x, sentAt: x.sentAt || x.timestamp || x.createdAt }))
            .sort((a, b) => new Date(b.sentAt) - new Date(a.sentAt))
            .slice(0, 50);
        res.json({ success: true, history });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ================= EMERGENCY ALERT =================
router.post('/admin/emergency-alert', verifyAdmin, async (req, res) => {
    try {
        let { message } = req.body;
        message = sanitizeInput(message);
        if (!message || !message.trim()) return res.status(400).json({ success: false, error: 'Message is required' });
        const token = req.headers.authorization?.split(' ')[1];
        const broadcastData = { message, type: 'emergency', priority: 'emergency', timestamp: new Date() };

        let recipients = 0;
        const onlineUserIds = Array.from(onlineUsersMap.keys());
        for (const userId of onlineUserIds) {
            const socketIds = userSocketsMap.get(userId);
            if (socketIds) {
                for (const socketId of socketIds) {
                    const socket = io.sockets.sockets.get(socketId);
                    if (socket) socket.emit('emergency-alert', broadcastData);
                }
                recipients++;
            }
        }

        const offlineUsers = await User.find({ _id: { $nin: onlineUserIds } }).select('_id').lean();
        const offlineUserIds = offlineUsers.map(u => u._id.toString());
        for (const uid of offlineUserIds) {
            await sendPushNotification(uid, { title: '🚨 EMERGENCY ALERT', body: message, type: 'system', data: { type: 'emergency' } });
        }
        recipients += offlineUserIds.length;

        await Broadcast.create({ message, type: 'emergency', target: 'all', sentBy: 'Admin', recipients, priority: 'emergency' });
        logAdminActivity(token, 'Emergency alert sent', { message: message.substring(0, 50), recipients });
        res.json({ success: true, recipients });
    } catch (err) {
        console.error('Emergency alert error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ================= TARGETED BROADCAST =================
router.post('/admin/broadcast-targeted', verifyAdmin, async (req, res) => {
    try {
        let { message, type, gender, country, onlineOnly } = req.body;
        message = sanitizeInput(message);
        const token = req.headers.authorization?.split(' ')[1];
        if (!message || !message.trim()) return res.status(400).json({ success: false, error: 'Message is required' });
        if (!gender && !country) return res.status(400).json({ success: false, error: 'Chagua angalau gender au country' });

        const query = {};
        if (gender && gender !== 'all') query.gender = gender;
        if (country && country !== 'all') query['location.country'] = country;

        const matchedUsers = await User.find(query).select('_id').lean();
        if (matchedUsers.length === 0) return res.json({ success: true, recipients: 0, message: 'Hakuna mtumiaji anayelingana' });

        const matchedUserIds = matchedUsers.map(u => u._id.toString());
        const broadcastData = { message, type: type || 'announcement', timestamp: new Date() };
        let onlineRecipients = 0, offlineRecipients = 0;
        const offlineMatchedIds = [];

        for (const userId of matchedUserIds) {
            const socketIds = userSocketsMap.get(userId);
            if (socketIds) {
                for (const socketId of socketIds) {
                    const socket = io.sockets.sockets.get(socketId);
                    if (socket) socket.emit('admin-broadcast', broadcastData);
                }
                onlineRecipients++;
            } else {
                offlineMatchedIds.push(userId);
            }
        }

        if (!onlineOnly && offlineMatchedIds.length > 0) {
            await sendBroadcastNotification(offlineMatchedIds, message, null);
            offlineRecipients = offlineMatchedIds.length;
        }

        const totalRecipients = onlineRecipients + offlineRecipients;
        await Broadcast.create({ message, type, target: `targeted:gender=${gender || 'all'},country=${country || 'all'}`, sentBy: 'Admin', recipients: totalRecipients });
        logAdminActivity(token, 'Targeted broadcast sent', { message: message.substring(0, 50), gender, country, recipients: totalRecipients });
        res.json({ success: true, recipients: totalRecipients, onlineRecipients, offlineRecipients });
    } catch (err) {
        console.error('Targeted broadcast error:', err);
        res.status(500).json({ error: err.message });
    }
});

router.post('/admin/broadcast-targeted-media', verifyAdmin, broadcastUpload.single('media'), async (req, res) => {
    try {
        let { message, type, gender, country, onlineOnly } = req.body;
        message = sanitizeInput(message);
        onlineOnly = onlineOnly === 'true' || onlineOnly === true;
        const token = req.headers.authorization?.split(' ')[1];
        const mediaFile = req.file;
        let mediaType = 'text', mediaUrl = null, mediaFilename = null, mediaSize = 0;

        if (mediaFile) {
            mediaFilename = mediaFile.filename; mediaUrl = `/broadcast_uploads/${mediaFile.filename}`; mediaSize = mediaFile.size;
            if (mediaFile.mimetype.startsWith('image/')) mediaType = 'image';
            else if (mediaFile.mimetype.startsWith('video/')) mediaType = 'video';
        }
        if ((!message || !message.trim()) && !mediaFile) return res.status(400).json({ success: false, error: 'Message or media is required' });
        if ((!gender || gender === 'all') && (!country || country === 'all')) return res.status(400).json({ success: false, error: 'Chagua angalau gender au country' });

        const query = {};
        if (gender && gender !== 'all') query.gender = gender;
        if (country && country !== 'all') query['location.country'] = country;

        const matchedUsers = await User.find(query).select('_id').lean();
        if (matchedUsers.length === 0) return res.json({ success: true, recipients: 0, message: 'Hakuna mtumiaji anayelingana' });

        const matchedUserIds = matchedUsers.map(u => u._id.toString());
        const broadcastData = { message: message || '', mediaType, mediaUrl, mediaFilename, type: type || 'announcement', timestamp: new Date(), hasMedia: !!mediaFile };
        let onlineRecipients = 0, offlineRecipients = 0;
        const offlineMatchedIds = [];

        for (const userId of matchedUserIds) {
            const socketIds = userSocketsMap.get(userId);
            if (socketIds) {
                for (const socketId of socketIds) {
                    const socket = io.sockets.sockets.get(socketId);
                    if (socket) socket.emit('admin-broadcast-media', broadcastData);
                }
                onlineRecipients++;
            } else {
                offlineMatchedIds.push(userId);
            }
        }

        if (!onlineOnly && offlineMatchedIds.length > 0) {
            await sendBroadcastNotification(offlineMatchedIds, message || `📎 ${mediaType.toUpperCase()} broadcast`, null);
            offlineRecipients = offlineMatchedIds.length;
        }

        const totalRecipients = onlineRecipients + offlineRecipients;
        await BroadcastMedia.create({ message: message || '', mediaType, mediaUrl, mediaFilename, mediaSize, type: type || 'announcement', target: `targeted:gender=${gender || 'all'},country=${country || 'all'}`, sentBy: 'Admin', recipients: totalRecipients });
        logAdminActivity(token, 'Targeted media broadcast sent', { mediaType, gender, country, recipients: totalRecipients });
        res.json({ success: true, recipients: totalRecipients, onlineRecipients, offlineRecipients });
    } catch (err) {
        console.error('Targeted media broadcast error:', err);
        res.status(500).json({ error: err.message });
    }
});

router.get('/admin/broadcast-countries', verifyAdmin, async (req, res) => {
    try {
        const countries = await User.distinct('location.country', { 'location.country': { $exists: true, $ne: null, $ne: 'Unknown', $ne: '' } });
        res.json({ success: true, countries: countries.sort() });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ================= ADMIN TOOLS =================
router.post('/admin/targeted-notification', verifyAdmin, async (req, res) => {
    try {
        const { userIds, message, type } = req.body;
        const token = req.headers.authorization?.split(' ')[1];
        let recipients = 0;
        for (const userId of userIds) {
            const socketIds = userSocketsMap.get(userId);
            if (socketIds) {
                for (const socketId of socketIds) {
                    const socket = io.sockets.sockets.get(socketId);
                    if (socket) { socket.emit('targeted-notification', { message, type: type || 'personal', timestamp: new Date() }); recipients++; }
                }
            }
        }
        logAdminActivity(token, 'Targeted notification sent', { recipients, type });
        res.json({ success: true, recipients });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/admin/internal-alert', verifyAdmin, async (req, res) => {
    try {
        const { title, message, priority } = req.body;
        if (!message || !message.trim()) return res.status(400).json({ error: 'Message inahitajika' });
        const token = req.headers.authorization?.split(' ')[1];
        const alertData = { title: title || 'Internal Alert', message: message.trim(), priority: priority || 'info', timestamp: new Date() };
        io.emit('internal-admin-alert', alertData);
        logAdminActivity(token, 'Internal alert sent', alertData);
        res.json({ success: true, alert: alertData });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/admin/chat-messages', verifyAdmin, async (req, res) => {
    try {
        const { user1, user2 } = req.query;
        if (!user1 || !user2) return res.status(400).json({ error: 'user1 na user2 zinahitajika' });
        const messages = await Message.find({ $or: [{ sender: user1, receiver: user2 }, { sender: user2, receiver: user1 }] }).sort({ createdAt: 1 }).limit(200).lean();
        res.json({ success: true, messages });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/admin/logout-user/:userId', verifyAdmin, async (req, res) => {
    try {
        const { userId } = req.params;
        const token = req.headers.authorization?.split(' ')[1];
        let user = await User.findById(userId);
        if (!user && /^\d+$/.test(userId)) user = await User.findOne({ phoneNumber: userId });
        if (!user) return res.status(404).json({ success: false, message: 'User not found' });

        let disconnected = 0;
        const socketIds = userSocketsMap.get(user._id.toString());
        if (socketIds) {
            for (const socketId of socketIds) {
                const socket = io.sockets.sockets.get(socketId);
                if (socket) { socket.emit('force-logout', { message: 'You have been logged out by admin' }); socket.disconnect(true); disconnected++; }
            }
            userSocketsMap.delete(user._id.toString());
            onlineUsersMap.delete(user._id.toString());
        }
        user.isOnline = false; user.lastSeen = new Date();
        await user.save();
        logAdminActivity(token, 'Force logout user', { userId: user._id, disconnectedSockets: disconnected });
        await AuditLog.create({ action: 'FORCE_LOGOUT', adminId: req.admin?.id, adminName: req.admin?.username || 'Admin', targetUserId: user._id.toString(), targetUserName: user.fname || user.phoneNumber, details: { disconnectedSockets: disconnected }, ip: req.ip });
        res.json({ success: true, message: `User ${user.fname || user.phoneNumber} has been logged out`, disconnectedSockets: disconnected });
    } catch (err) {
        console.error('Force logout error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ================= MODERATION =================
router.get('/moderation/stats', verifyAdmin, async (req, res) => {
    try {
        const [spam, toxic, hate, scam, pending] = await Promise.all([
            ModerationLog.countDocuments({ type: 'spam' }), ModerationLog.countDocuments({ type: 'toxic' }),
            ModerationLog.countDocuments({ type: 'hate' }), ModerationLog.countDocuments({ type: 'scam' }),
            ModerationLog.countDocuments({ status: 'pending' })
        ]);
        res.json({ success: true, spam, toxic, hate, scam, pending });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/moderation/queue', verifyAdmin, async (req, res) => {
    try {
        const queue = await ModerationLog.find({ status: 'pending' }).sort({ createdAt: -1 }).limit(50).lean();
        res.json({ success: true, queue });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/moderation/:id/action', verifyAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { action } = req.body;
        const token = req.headers.authorization?.split(' ')[1];
        const item = await ModerationLog.findById(id);
        if (!item) return res.status(404).json({ error: 'Item not found' });
        item.status = action === 'approve' ? 'approved' : (action === 'block' ? 'blocked' : 'removed');
        item.reviewedBy = 'Admin'; item.reviewedAt = new Date();
        await item.save();
        logAdminActivity(token, `Moderation ${action}`, { type: item.type, userId: item.userId });
        res.json({ success: true, item });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ================= CALL MANAGEMENT =================
router.get('/admin/calls/live', verifyAdmin, async (req, res) => {
    try {
        const calls = await Call.find({ status: { $in: ['ringing', 'active'] } }).sort({ startTime: -1 }).lean();
        const formatted = calls.map(call => ({
            callId: call.callId, callType: call.callType, mode: call.mode, callerId: call.callerId, receiverId: call.receiverId, status: call.status, startTime: call.startTime,
            durationSoFar: Math.floor((Date.now() - new Date(call.startTime)) / 1000),
            participants: call.participants.map(p => ({ userId: p.userId, name: p.name, phoneNumber: p.phoneNumber, status: p.participantStatus, joinedAt: p.joinedAt }))
        }));
        res.json({ success: true, calls: formatted, count: formatted.length });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/admin/calls/history', verifyAdmin, async (req, res) => {
    try {
        const { callType, mode, status, participant, dateFrom, dateTo, page = 1, limit = 20 } = req.query;
        const query = { status: { $in: ['answered', 'missed', 'rejected', 'failed'] } };
        if (callType) query.callType = callType;
        if (mode) query.mode = mode;
        if (status) query.status = status;
        if (participant) {
            const term = escapeRegex(participant);
            query.$or = [{ 'participants.name': { $regex: term, $options: 'i' } }, { 'participants.phoneNumber': { $regex: term, $options: 'i' } }];
        }
        if (dateFrom || dateTo) {
            query.startTime = {};
            if (dateFrom) query.startTime.$gte = new Date(dateFrom + 'T00:00:00');
            if (dateTo) query.startTime.$lte = new Date(dateTo + 'T23:59:59.999');
        }
        const skip = (parseInt(page) - 1) * parseInt(limit);
        const [calls, total] = await Promise.all([
            Call.find(query).sort({ startTime: -1 }).skip(skip).limit(parseInt(limit)).lean(),
            Call.countDocuments(query)
        ]);
        res.json({ success: true, calls, pagination: { page: parseInt(page), limit: parseInt(limit), total, pages: Math.ceil(total / parseInt(limit)) } });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/admin/calls/:callId/end', verifyAdmin, async (req, res) => {
    try {
        const { callId } = req.params;
        const reason = sanitizeInput(req.body.reason || '');
        const token = req.headers.authorization?.split(' ')[1];
        const call = await Call.findOne({ callId });
        if (!call) return res.status(404).json({ success: false, error: 'Call not found' });
        if (['answered', 'missed', 'rejected', 'failed'].includes(call.status)) return res.status(400).json({ success: false, error: 'Call has already ended' });

        const connectedCount = call.participants.filter(p => p.participantStatus === 'connected').length;
        call.status = connectedCount > 0 ? 'answered' : 'failed';
        call.endTime = new Date();
        call.duration = Math.round((call.endTime - call.startTime) / 1000);
        call.endedBy = { type: 'admin', userId: req.admin?.username || 'Admin', reason: reason || '' };

        for (const p of call.participants) {
            if (p.participantStatus === 'connected' || p.participantStatus === 'ringing') {
                p.leftAt = new Date(); p.participantStatus = 'left';
            }
        }
        await call.save();

        for (const p of call.participants) {
            const socketIds = userSocketsMap.get(p.userId);
            if (socketIds) {
                for (const socketId of socketIds) {
                    const socket = io.sockets.sockets.get(socketId);
                    if (socket) socket.emit('admin-force-end-call', { callId, reason });
                }
            }
        }
        logAdminActivity(token, 'Call ended by admin', { callId, callType: call.callType, mode: call.mode, reason });
        await AuditLog.create({ action: 'END_CALL', adminId: req.admin?.id, adminName: req.admin?.username || 'Admin', targetUserId: call.callerId, details: { callId, reason, participantCount: call.participants.length }, ip: req.ip });
        res.json({ success: true, message: 'Call ended', call });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

router.get('/admin/calls/stats', verifyAdmin, async (req, res) => {
    try {
        const [liveCount, totalCalls, answeredCount, missedCount, rejectedCount, failedCount] = await Promise.all([
            Call.countDocuments({ status: { $in: ['ringing', 'active'] } }), Call.countDocuments(),
            Call.countDocuments({ status: 'answered' }), Call.countDocuments({ status: 'missed' }),
            Call.countDocuments({ status: 'rejected' }), Call.countDocuments({ status: 'failed' })
        ]);
        res.json({ success: true, liveCount, totalCalls, answeredCount, missedCount, rejectedCount, failedCount });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// ================= ANALYTICS & STATS =================
router.get('/stats/gender', verifyAdmin, async (req, res) => {
    try {
        const genderStats = await User.aggregate([{ $match: { gender: { $exists: true, $ne: null, $ne: '' } } }, { $group: { _id: '$gender', count: { $sum: 1 } } }, { $project: { gender: '$_id', count: 1, _id: 0 } }, { $sort: { count: -1 } }]);
        res.json(genderStats);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/stats/countries', verifyAdmin, async (req, res) => {
    try {
        const countryStats = await User.aggregate([{ $match: { 'location.country': { $exists: true, $ne: null, $ne: '' } } }, { $group: { _id: '$location.country', count: { $sum: 1 } } }, { $project: { country: '$_id', count: 1, _id: 0 } }, { $sort: { count: -1 } }, { $limit: 20 }]);
        res.json(countryStats);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/stats/spam-logs', verifyAdmin, async (req, res) => {
    try {
        const logs = await SpamLog.find().sort({ timestamp: -1 }).limit(100).lean();
        res.json({ logs });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/stats/suspicious-logs', verifyAdmin, async (req, res) => {
    try {
        const logs = await SuspiciousLog.find().sort({ timestamp: -1 }).limit(100).lean();
        res.json({ logs });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/stats/deleted-messages', verifyAdmin, async (req, res) => {
    try {
        const messages = await DeletedMessage.find().sort({ deletedAt: -1 }).limit(100).lean();
        res.json({ messages });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/stats/rooms', verifyAdmin, async (req, res) => {
    try {
        const rooms = await Room.find({ lastActivity: { $gte: new Date(Date.now() - 30 * 60 * 1000) } }).sort({ participants: -1 }).limit(50).lean();
        res.json({ rooms: rooms.map(room => ({ roomName: room.roomName, participants: room.participants.length, createdAt: room.createdAt })) });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/users/locations', verifyAdmin, async (req, res) => {
    try {
        const users = await User.find({ isOnline: true }).select('fname phoneNumber email isVerified isBlocked isOnline location lastSeen photo').limit(200).lean();
        const usersWithLocation = users.filter(u => u.location && u.location.country && u.location.country !== 'Unknown');
        res.json({ total: usersWithLocation.length, totalActiveSockets: onlineUsersMap.size, users: usersWithLocation.map(u => ({ _id: u._id, fname: u.fname, phoneNumber: u.phoneNumber, isVerified: u.isVerified, location: u.location, lastSeen: u.lastSeen, photo: u.photo })) });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/users/:userId/location', verifyAdmin, async (req, res) => {
    try {
        const user = await User.findById(req.params.userId).select('fname phoneNumber location isOnline photo');
        if (!user) return res.status(404).json({ error: 'User not found' });
        res.json({ user: { id: user._id, name: user.fname, phone: user.phoneNumber, isOnline: user.isOnline, photo: user.photo }, location: user.location || { country: 'Unknown', city: 'Unknown', lat: 0, lon: 0 } });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/users/:userId/ip-history', verifyAdmin, async (req, res) => {
    try {
        const { userId } = req.params;
        const limit = parseInt(req.query.limit) || 50;
        const page = parseInt(req.query.page) || 1;
        const [logs, total] = await Promise.all([
            IPLog.find({ userId }).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
            IPLog.countDocuments({ userId })
        ]);
        res.json({ success: true, history: logs, uniqueIps: [...new Set(logs.map(l => l.ip))], pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/users/shadow-banned-list', verifyAdmin, async (req, res) => {
    try {
        const users = await User.find({ isShadowBanned: true }).select('fname phoneNumber shadowBanReason shadowBannedAt shadowBannedBy').sort({ shadowBannedAt: -1 }).lean();
        res.json({ success: true, users });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/users/temp-restricted-list', verifyAdmin, async (req, res) => {
    try {
        const users = await User.find({ 'temporaryRestriction.isRestricted': true, 'temporaryRestriction.restrictedUntil': { $gt: new Date() } }).select('fname phoneNumber temporaryRestriction').sort({ 'temporaryRestriction.restrictedAt': -1 }).lean();
        res.json({ success: true, users });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ================= PRIVACY (GDPR) & FEATURE FLAGS =================
const CURRENT_PRIVACY_POLICY_VERSION = '1.0.0';

router.post('/admin/rotate-key', verifyAdmin, async (req, res) => {
    try {
        await SystemConfig.findOneAndUpdate({ key: 'lastKeyRotation' }, { value: new Date() }, { upsert: true });
        const token = req.headers.authorization?.split(' ')[1];
        logAdminActivity(token, 'Encryption key rotated', {});
        res.json({ success: true, message: 'Key rotation date imesasishwa' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/privacy/accept-consent', verifyAdmin, async (req, res) => {
    try {
        const { userId } = req.body;
        if (!userId) return res.status(400).json({ error: 'userId required' });
        const user = await User.findByIdAndUpdate(userId, { 'consent.privacyPolicyVersion': CURRENT_PRIVACY_POLICY_VERSION, 'consent.acceptedAt': new Date() }, { new: true });
        if (!user) return res.status(404).json({ error: 'User not found' });
        res.json({ success: true, consent: user.consent });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/privacy/request-export', verifyAdmin, async (req, res) => {
    try {
        const { userId } = req.body;
        if (!userId) return res.status(400).json({ error: 'userId required' });
        const request = await DataRequest.create({ userId, type: 'export' });
        await AuditLog.create({ action: 'EXPORT_DATA', targetUserId: userId, details: { requestId: request._id } });
        res.json({ success: true, request });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/privacy/request-deletion', verifyAdmin, async (req, res) => {
    try {
        const { userId } = req.body;
        if (!userId) return res.status(400).json({ error: 'userId required' });
        const request = await DataRequest.create({ userId, type: 'deletion' });
        await AuditLog.create({ action: 'DELETE_DATA', targetUserId: userId, details: { requestId: request._id } });
        res.json({ success: true, request });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

router.put('/admin/feature-flags/:name', verifyAdmin, async (req, res) => {
    try {
        const { name } = req.params;
        const { enabled, rollout } = req.body;
        const token = req.headers.authorization?.split(' ')[1];
        const update = {};
        if (enabled !== undefined) update.enabled = enabled === true;
        if (rollout !== undefined) update.rollout = Math.max(0, Math.min(100, parseInt(rollout) || 0));

        const flag = await FeatureFlag.findOneAndUpdate({ name }, update, { new: true });
        if (!flag) return res.status(404).json({ success: false, error: 'Feature flag not found' });

        logAdminActivity(token, 'Feature flag updated', { name, enabled: flag.enabled, rollout: flag.rollout });
        await AuditLog.create({ action: 'UPDATE_FEATURE_FLAG', adminId: req.admin?.id, adminName: req.admin?.username || 'Admin', targetUserId: name, details: { enabled: flag.enabled, rollout: flag.rollout }, ip: req.ip });
        res.json({ success: true, flag });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

module.exports = router;