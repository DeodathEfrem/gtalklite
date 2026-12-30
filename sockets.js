// ============================================================
//  sockets.js  —  WebSocket Connection Handler & Events
//  Inashughulika: Auth, Online/Offline, RTT, Calls, Typing, WebRTC Stats
// ============================================================

const jwt = require('jsonwebtoken');
const config = require('./config');
const { addLog } = require('./utils');
const { getRestriction } = require('./restriction');

// ================= STATE VARIABLES (Zina-exportiwa kwa ajili ya routes) =================
const userSocketsMap = new Map();
const onlineUsersMap = new Map();
const typingUsers = new Map();

const activeCalls = new Map(); // callId -> { members: Set<userId>, at }
setInterval(() => {
    const cutoff = Date.now() - 6 * 60 * 60 * 1000;
    for (const [id, c] of activeCalls) if (c.at < cutoff) activeCalls.delete(id);
}, 30 * 60 * 1000);

// ================= WEBSOCKET REAL METRICS TRACKING =================
const wsMetrics = {
    eventCount: 0,
    failedEvents: 0,
    reconnections: [],
    lastEventCount: 0,
    currentThroughput: 0,
    recentLatencies: []
};

// ================= WEBRTC REAL METRICS TRACKING =================
const webrtcMetrics = {
    iceFailures: 0,
    turnRequestTimestamps: [],
    callSetupTimestamps: new Map(),
    callSetupDurations: [],
    jitterSamples: [],
    bitrateSamples: [],
    audioPacketLossSamples: [],
    callDropReasons: {},
    peerStateTimestamps: []
};

// ================= MESSAGING METRICS =================
const messagingMetrics = {
    typingEventTimestamps: []
};

// ================= INITIALIZER =================
function initSockets(io) {

    // ================= SOCKET AUTHENTICATION (JWT) =================
    io.use(async (socket, next) => {
        try {
            const token = socket.handshake.auth?.token || socket.handshake.query?.token;
            if (!token) {
                return next(new Error('Authentication required'));
            }
            const decoded = jwt.verify(token, config.USER_JWT_SECRET);
            if (decoded.role !== 'user') {
                return next(new Error('Invalid token role'));
            }

const { User } = require('./models');
const account = await User.findById(decoded.userId).select('isBlocked').lean();
if (!account || account.isBlocked) return next(new Error('Account blocked'));



const sess = await require('./sessions').touchSession(decoded.userId, token, { headers: socket.handshake.headers, ip: socket.handshake.address });
if (sess.revoked) return next(new Error('Session ended'));

            socket.userId = decoded.userId;
            socket.userPhone = decoded.phoneNumber;
            next();
        } catch (err) {
            next(new Error('Authentication failed: ' + err.message));
        }
    });

    // ================= CONNECTION HANDLER =================
    io.on('connection', (socket) => {

        // Socket.IO v4.6+ reconnection detection
        if (socket.recovered) {
            wsMetrics.reconnections.push(Date.now());
        }

        // ================= USER SOCKET REGISTRATION =================
        (async () => {
            try {
                const userId = socket.userId;
                if (!userId) return;

                if (!userSocketsMap.has(userId)) {
                    userSocketsMap.set(userId, new Set());
                }
                userSocketsMap.get(userId).add(socket.id);

                socket.join(`user:${userId}`);

                const { User } = require('./models');
                const userRecord = await User.findByIdAndUpdate(
                    userId,
                    { isOnline: true, lastSeen: new Date() },
                    { new: true }
                ).select('isVerified').lean();

                onlineUsersMap.set(userId, {
                    joinedAt: Date.now(),
                    phoneNumber: socket.userPhone,
                    isVerified: userRecord?.isVerified || false
                });

                io.emit('user-status-change', { action: 'online', userId });
                addLog(`🟢 User ${userId} connected (socket: ${socket.id})`, 'info');

                // Mpeleka secure-stego zilizosubiri kama ipo
                const { deliverPendingSecureStego } = require('./services');
                if (typeof deliverPendingSecureStego === 'function') {
                    await deliverPendingSecureStego(userId);
                }
            } catch (err) {
                console.error('Socket registration error:', err);
            }
        })();

        // Hesabu kila event inayopita
        socket.onAny(() => {
            wsMetrics.eventCount++;
        });

        socket.on('connect_error', () => { wsMetrics.failedEvents++; });
        socket.on('error', () => { wsMetrics.failedEvents++; });

        // ===== RTT TRACKING (Engine.IO ping/pong) =====
        let lastPingSentAt = null;
        socket.conn.on('packet', (packet) => {
            if (packet.type === 'ping') lastPingSentAt = Date.now();
            if (packet.type === 'pong' && lastPingSentAt) {
                const rtt = Date.now() - lastPingSentAt;
                wsMetrics.recentLatencies.push(rtt);
                if (wsMetrics.recentLatencies.length > 200) wsMetrics.recentLatencies.shift();
                lastPingSentAt = null;
            }
        });

        socket.conn.on('packetCreate', (packet) => {
            if (packet.type === 'ping') lastPingSentAt = Date.now();
        });

        // ================= TYPING EVENT =================
        socket.on('typing', async (data) => {
            messagingMetrics.typingEventTimestamps.push(Date.now());
            if (messagingMetrics.typingEventTimestamps.length > 1000) messagingMetrics.typingEventTimestamps.shift();

            const { receiverId, isTyping } = data || {};
            if (!receiverId) return;
            const userId = socket.userId;
            const { ReadReceiptSettings } = require('./models');

            const settings = await ReadReceiptSettings.findOne({ userId });
            if (settings && !settings.typingIndicator) return;

            const receiverSettings = await ReadReceiptSettings.findOne({ userId: receiverId });
            if (receiverSettings && !receiverSettings.typingIndicator) return;

            const receiverSockets = userSocketsMap.get(receiverId);
            if (receiverSockets) {
                for (const socketId of receiverSockets) {
                    const s = io.sockets.sockets.get(socketId);
                    if (s) s.emit('typing', { userId, isTyping, timestamp: new Date() });
                }
            }
        });





        // ================= GROUP TYPING =================
                   socket.on('group-typing', async (data) => {
            try {
                const { groupId, isTyping } = data || {};
                if (!groupId || !/^[a-f\d]{24}$/i.test(groupId)) return;
                const { Group } = require('./models');
                const g = await Group.findOne({ _id: groupId, 'members.userId': socket.userId })
                    .select('members.userId members.dmode disappear.ttl').lean();
                if (!g) return;
                const ttl = (g.disappear && g.disappear.ttl) || 0;
                const mine = g.members.find(m => m.userId === socket.userId);
                const inD = !!mine && mine.dmode === 'accepted';
                for (const m of g.members) {
                    if (m.userId === socket.userId) continue;
                    if (ttl && (m.dmode === 'accepted') !== inD) continue; // makundi mawili hayaonani
                    io.to(`user:${m.userId}`).emit('group-typing', { groupId, userId: socket.userId, isTyping: !!isTyping });
                }
            } catch (err) {
                console.error('group-typing error:', err);
            }
        });



        // ================= SIMU ZA VIKUNDI =================
        require('./groupcalls').attach(io, socket);
                require('./captions').attach(io, socket);




        // ================= WEBRTC REAL METRICS SOCKET EVENTS =================
        socket.on('call-initiate', async (data) => {
            try {
                const { callId, callType, receiverId } = data || {};
                if (!callId || typeof callId !== 'string' || !['voice', 'video'].includes(callType)) return;
                if (!receiverId || !/^[a-f\d]{24}$/i.test(receiverId) || receiverId === socket.userId) return;

                const r = await getRestriction(socket.userId);
if (r) {
    socket.emit('call-ended-notice', { callId, endedBy: 'system', reason: 'restricted', ...r });
    return;
}

                const { User, Call } = require('./models');
                const [callerUser, receiverUser] = await Promise.all([
                    User.findById(socket.userId).select('fname lastname phoneNumber photo').lean(),
                    User.findById(receiverId).select('fname phoneNumber isBlocked blockedUsers').lean()
                ]);
                const blockedByReceiver = (receiverUser?.blockedUsers || []).some(b => b.userId === socket.userId);
                if (!receiverUser || receiverUser.isBlocked || blockedByReceiver) {
                    socket.emit('call-ended-notice', { callId, endedBy: 'system', reason: 'unavailable' });
                    return;
                }

                webrtcMetrics.callSetupTimestamps.set(callId, Date.now());
                activeCalls.set(callId, { members: new Set([socket.userId, receiverId]), at: Date.now() });

                await Call.create({
                    callId, callType, mode: '1-1',
                    callerId: socket.userId, receiverId,
                    participants: [
                        { userId: socket.userId, phoneNumber: callerUser?.phoneNumber || socket.userPhone || '', name: callerUser?.fname || callerUser?.phoneNumber || 'Unknown', joinedAt: new Date(), participantStatus: 'connected' },
                        { userId: receiverId, phoneNumber: receiverUser.phoneNumber || '', name: receiverUser.fname || receiverUser.phoneNumber || 'Unknown', joinedAt: null, participantStatus: 'ringing' }
                    ],
                    status: 'ringing',
                    startTime: new Date()
                });

                const sids = userSocketsMap.get(receiverId);
                      if (!sids || sids.size === 0) {
                    await Call.updateOne({ callId }, { status: 'missed', endTime: new Date() });
                    activeCalls.delete(callId);
                    socket.emit('call-ended-notice', { callId, endedBy: 'system', reason: 'offline' });
                    require('./push').notifyMissedCall(receiverId, callerUser?.fname || callerUser?.phoneNumber || 'Someone', callType).catch(() => {});
                    return;
                }


                
                const from = {
                    id: socket.userId,
                    fname: callerUser?.fname || '',
                    lastname: callerUser?.lastname || '',
                    photoUrl: callerUser?.photo ? `/uploads/${callerUser.photo}` : null
                };
                for (const sid of sids) {
                    const s = io.sockets.sockets.get(sid);
                    if (s) s.emit('incoming-call', { callId, callType, from });
                }
            } catch (err) {
                console.error('call-initiate error:', err);
            }
        });

        // Kupitisha ishara za WebRTC (offer, answer, candidate) kati ya washiriki wa simu
        socket.on('call-signal', (data) => {
            const { callId, to, data: payload } = data || {};
            const entry = activeCalls.get(callId);
            if (!entry || !entry.members.has(socket.userId) || !entry.members.has(to) || to === socket.userId) return;
            const sids = userSocketsMap.get(to);
            if (!sids) return;
            for (const sid of sids) {
                const s = io.sockets.sockets.get(sid);
                if (s) s.emit('call-signal', { callId, from: socket.userId, data: payload });
            }
        });


        socket.on('call-join', async (data) => {
            try {
                const { callId } = data;
                const { Call, User } = require('./models');
                const call = await Call.findOne({ callId });
                if (!call) return;

                const p = call.participants.find(x => x.userId === socket.userId);
                if (p) {
                    p.joinedAt = new Date();
                    p.participantStatus = 'connected';
                } else {
                    const u = await User.findById(socket.userId).select('fname phoneNumber').lean();
                    call.participants.push({
                        userId: socket.userId,
                        phoneNumber: u?.phoneNumber || socket.userPhone || '',
                        name: u?.fname || u?.phoneNumber || 'Unknown',
                        joinedAt: new Date(),
                        participantStatus: 'connected'
                    });
                }
                if (call.status === 'ringing') call.status = 'active';
                await call.save();
            } catch (err) {
                console.error('call-join error:', err);
            }
        });

        socket.on('call-connected', (data) => {
            const { callId } = data;
            if (callId && webrtcMetrics.callSetupTimestamps.has(callId)) {
                const setupTime = Date.now() - webrtcMetrics.callSetupTimestamps.get(callId);
                webrtcMetrics.callSetupDurations.push(setupTime);
                if (webrtcMetrics.callSetupDurations.length > 200) webrtcMetrics.callSetupDurations.shift();
                webrtcMetrics.callSetupTimestamps.delete(callId);
            }
            webrtcMetrics.peerStateTimestamps.push(Date.now());
            if (webrtcMetrics.peerStateTimestamps.length > 2000) webrtcMetrics.peerStateTimestamps.shift();
        });













            socket.on('call-leave', async (data) => {
            try {
                const { callId, reason } = data || {};
                const { Call } = require('./models');
                const call = await Call.findOne({ callId });
                if (!call || ['answered', 'missed', 'rejected', 'failed'].includes(call.status)) return;

                const wasAnswered = call.status === 'active';
                const p = call.participants.find(x => x.userId === socket.userId);
                if (p) {
                    p.leftAt = new Date();
                    p.participantStatus = reason === 'rejected' ? 'rejected' : (reason === 'missed' ? 'missed' : 'left');
                }

                const connectedCount = call.participants.filter(x => x.participantStatus === 'connected').length;
                const stillActive = call.participants.filter(x => x.participantStatus === 'connected' || x.participantStatus === 'ringing');

                if (call.mode === '1-1' || (connectedCount < 2 && stillActive.length < 2)) {
                    call.endTime = new Date();
                    if (call.mode === '1-1') {
                        const answeredAt = call.participants.find(x => x.userId !== call.callerId)?.joinedAt;
                        call.duration = wasAnswered && answeredAt ? Math.round((call.endTime - answeredAt) / 1000) : 0;
                        call.status = wasAnswered ? 'answered' : (reason === 'rejected' ? 'rejected' : 'missed');
                    } else {
                        call.duration = Math.round((call.endTime - call.startTime) / 1000);
                        call.status = connectedCount === 0 && !wasAnswered
                            ? (reason === 'rejected' ? 'rejected' : 'missed')
                            : (connectedCount > 0 ? 'answered' : 'failed');
                    }
                    call.endedBy = { type: 'participant', userId: socket.userId, reason: reason || '' };

                    for (const part of call.participants) {
                        const sids = userSocketsMap.get(part.userId);
                        if (sids) for (const sid of sids) {
                            const s = io.sockets.sockets.get(sid);
                            if (s) s.emit('call-ended-notice', { callId, endedBy: 'participant', reason: reason || '' });
                        }
                    }
                    activeCalls.delete(callId);
                }
                await call.save();
            } catch (err) {
                console.error('call-leave error:', err);
            }
        });


        
        socket.on('ice-failure', () => { webrtcMetrics.iceFailures++; });

        socket.on('turn-server-used', () => {
            webrtcMetrics.turnRequestTimestamps.push(Date.now());
            if (webrtcMetrics.turnRequestTimestamps.length > 5000) webrtcMetrics.turnRequestTimestamps.shift();
        });

        socket.on('webrtc-stats-report', (data) => {
            const { jitterMs, bitrateKbps, audioPacketLossPercent } = data;
            if (typeof jitterMs === 'number') {
                webrtcMetrics.jitterSamples.push(jitterMs);
                if (webrtcMetrics.jitterSamples.length > 300) webrtcMetrics.jitterSamples.shift();
            }
            if (typeof bitrateKbps === 'number') {
                webrtcMetrics.bitrateSamples.push(bitrateKbps);
                if (webrtcMetrics.bitrateSamples.length > 300) webrtcMetrics.bitrateSamples.shift();
            }
            if (typeof audioPacketLossPercent === 'number') {
                webrtcMetrics.audioPacketLossSamples.push(audioPacketLossPercent);
                if (webrtcMetrics.audioPacketLossSamples.length > 300) webrtcMetrics.audioPacketLossSamples.shift();
            }
        });

        socket.on('client-performance-report', async (data) => {
            try {
                const { ClientPerformanceSample } = require('./models');
                await ClientPerformanceSample.create({
                    userId: data.userId,
                    platform: data.platform || 'web',
                    fps: typeof data.fps === 'number' ? data.fps : undefined,
                    coldStartMs: typeof data.coldStartMs === 'number' ? data.coldStartMs : undefined,
                    rttMs: typeof data.rttMs === 'number' ? data.rttMs : undefined,
                    batteryPercentPerHour: typeof data.batteryPercentPerHour === 'number' ? data.batteryPercentPerHour : undefined,
                    backgroundSyncSuccess: typeof data.backgroundSyncSuccess === 'boolean' ? data.backgroundSyncSuccess : undefined,
                    anrDetected: data.anrDetected === true,
                    crashed: data.crashed === true
                });
            } catch (e) {
                console.error('client-performance-report error:', e);
            }
        });

        socket.on('call-ended', (data) => {
            const reason = data?.reason || 'unknown';
            webrtcMetrics.callDropReasons[reason] = (webrtcMetrics.callDropReasons[reason] || 0) + 1;
        });

        // ================= DISCONNECT HANDLER =================
        socket.on('disconnect', async () => {
            const disconnectedUserId = socket.userId;
            if (!disconnectedUserId) return;

            try {
                const socketSet = userSocketsMap.get(disconnectedUserId);
                if (socketSet) {
                    socketSet.delete(socket.id);
                    if (socketSet.size === 0) {
                        userSocketsMap.delete(disconnectedUserId);
                        onlineUsersMap.delete(disconnectedUserId);

                        const { User, Space } = require('./models');
                        await User.findByIdAndUpdate(disconnectedUserId, { isOnline: false, lastSeen: new Date() });
                        io.emit('user-status-change', { action: 'offline', userId: disconnectedUserId });
                        addLog(`🔴 User ${disconnectedUserId} disconnected`, 'info');

                        // Funga spaces alizounda kama hayupo online
                        const { closeSpace } = require('./services');
                        if (typeof closeSpace === 'function') {
                            const spacesAsCreator = await Space.find({ createdBy: disconnectedUserId, isActive: true }).select('_id').lean();
                            for (const s of spacesAsCreator) {
                                await closeSpace(s._id, 'creator_offline');
                            }
                        }
                    }
                }
            } catch (err) {
                console.error('Disconnect cleanup error:', err);
            }
        });
    });

    // ================= INTERVALS FOR METRICS =================
    // Throughput halisi kwa sekunde
    setInterval(() => {
        wsMetrics.currentThroughput = wsMetrics.eventCount - wsMetrics.lastEventCount;
        wsMetrics.lastEventCount = wsMetrics.eventCount;
    }, 1000);

    // Safisha reconnections za zamani zaidi ya masaa 24
    setInterval(() => {
        const cutoff = Date.now() - 24 * 60 * 60 * 1000;
        const filtered = wsMetrics.reconnections.filter(t => t > cutoff);
        wsMetrics.reconnections.length = 0;
        wsMetrics.reconnections.push(...filtered);
    }, 60 * 60 * 1000);
}

// ================= EXPORTS =================
module.exports = {
    initSockets,

    // State Maps
    userSocketsMap,
    onlineUsersMap,
    typingUsers,

    // Metrics (grouped state objects — safe live references)
    wsMetrics,
    webrtcMetrics,
    messagingMetrics
};