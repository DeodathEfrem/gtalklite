// ============================================================
//  groupcalls.js — Simu za vikundi (WebRTC mesh): ishara, orodha ya washiriki, kuita, vikomo
// ============================================================
const crypto = require('crypto');
const { getRestriction } = require('./restriction');

const VIDEO_MAX = 6;   // watu wa video
const VOICE_MAX = 12;  // watu wote kwenye simu (mesh haiwezi zaidi ya hapa kwa uhakika)
const RING_MS = 45000;

const calls = new Map();  // groupId -> call
const byUser = new Map(); // userId -> groupId (simu anayoshiriki)

const room = (id) => `user:${id}`;
const isOid = (v) => typeof v === 'string' && /^[a-f\d]{24}$/i.test(v);
const logErr = (e) => console.error('group call error:', e);
const emitTo = (io, ids, event, payload) => { for (const id of ids) io.to(room(id)).emit(event, payload); };

const stateOf = (c) => ({
    groupId: c.groupId, callId: c.id, type: c.type, startedBy: c.by, startedAt: c.startedAt,
    count: c.participants.size, participantIds: [...c.participants.keys()].slice(0, 6)
});
const rosterOf = (c) => ({
    groupId: c.groupId, callId: c.id,
    participants: [...c.participants].map(([userId, p]) => ({ userId, mode: p.mode, muted: !!p.muted, camOff: !!p.camOff })),
    ringing: [...c.ringing], declined: [...c.declined]
});
const fullInfo = (c, reason) => ({
    groupId: c.groupId, callId: c.id, type: c.type, reason, videoMax: VIDEO_MAX, voiceMax: VOICE_MAX,
    videoIds: [...c.participants].filter(([, p]) => p.mode === 'video').map(([id]) => id),
    voiceIds: [...c.participants].filter(([, p]) => p.mode !== 'video').map(([id]) => id)
});

async function briefs(ids) {
    const { User } = require('./models');
    const list = [...new Set(ids)].filter(isOid);
    if (!list.length) return [];
    const us = await User.find({ _id: { $in: list } }).select('fname lastname photo').lean();
    return us.map(u => ({
        id: u._id.toString(), fname: u.fname || '', lastname: u.lastname || '',
        photoUrl: u.photo ? `/uploads/${encodeURIComponent(u.photo)}` : null
    }));
}

function cardDto(m, byBrief) {
    return {
        id: m._id.toString(), groupId: m.groupId, type: 'call', sender: m.sender,
        senderName: (byBrief && byBrief.fname) || '', text: '', translatedText: null,
        createdAt: m.createdAt, readBy: [],
        call: {
            callId: m.call.callId, kind: m.call.kind, by: m.call.by, status: m.call.status,
            duration: m.call.duration || 0, joined: m.call.joined || [], ringed: m.call.ringed || 0
        }
    };
}

function broadcastState(io, c) { emitTo(io, c.memberIds, 'gcall-state', stateOf(c)); }
function broadcastRoster(io, c) { emitTo(io, [...c.participants.keys()], 'gcall-roster', rosterOf(c)); }

async function incomingPayload(c, byBrief) {
    return {
        groupId: c.groupId, callId: c.id, type: c.type, by: byBrief, group: c.group,
        people: await briefs([...c.participants.keys()]), memberCount: c.memberIds.length, ...rosterOf(c)
    };
}

function ringUsers(io, c, ids, payload) {
    const fresh = ids.filter(id => !c.participants.has(id) && !c.ringing.has(id));
    fresh.forEach(id => { c.ringing.add(id); c.declined.delete(id); });
    c.ringed += fresh.length;
    emitTo(io, fresh, 'gcall-incoming', { ...payload, ...rosterOf(c) });
    const t = setTimeout(() => {
        if (calls.get(c.groupId) !== c) return;
        fresh.forEach(id => c.ringing.delete(id));
        if (c.participants.size <= 1 && c.ringing.size === 0) endCall(io, c, 'missed');
        else broadcastRoster(io, c);
    }, RING_MS);
    c.timers.push(t);
    return fresh;
}

async function endCall(io, c, status) {
    if (calls.get(c.groupId) !== c) return;
    c.timers.forEach(clearTimeout);
    calls.delete(c.groupId);
    for (const uid of c.participants.keys()) byUser.delete(uid);
    const duration = c.connectedAt ? Math.round((Date.now() - c.connectedAt) / 1000) : 0;
    const joined = [...c.everJoined];
    try {
        const { GroupMessage } = require('./models');
        await GroupMessage.updateOne({ _id: c.msgId }, {
            $set: { 'call.status': status, 'call.endedAt': new Date(), 'call.duration': duration, 'call.joined': joined }
        });
    } catch (e) { logErr(e); }
    if (status === 'missed') io.to(room(c.by)).emit('gcall-noanswer', { groupId: c.groupId, callId: c.id, type: c.type, ringed: c.ringed });
    emitTo(io, c.memberIds, 'gcall-ended', { groupId: c.groupId, callId: c.id, status, duration, joined });
    emitTo(io, c.memberIds, 'gcall-state', { groupId: c.groupId, callId: null });
}

function leaveCall(io, uid, groupId, socketId) {
    const c = calls.get(groupId);
    const p = c && c.participants.get(uid);
    if (!p) return;
    if (socketId && p.socketId !== socketId) return;
    c.participants.delete(uid);
    byUser.delete(uid);
    if (c.participants.size === 0) {
        endCall(io, c, c.connectedAt ? 'ended' : 'missed');
        return;
    }
    broadcastRoster(io, c);
    broadcastState(io, c);
    if (p.mode === 'video') {
        for (const w of c.waiters) io.to(room(w)).emit('gcall-spot', { groupId, callId: c.id });
        c.waiters.clear();
    }
}

async function startCall(io, socket, data) {
    const { Group, GroupMessage } = require('./models');
    const { groupId, type, ring, ringIds, muted } = data || {};
    const uid = socket.userId;
    const fail = (code, extra) => socket.emit('gcall-error', { groupId, code, ...(extra || {}) });
    if (!isOid(groupId) || !['voice', 'video'].includes(type)) return fail('invalid');
    if (byUser.has(uid)) return fail('busy');

    const r = await getRestriction(uid);
if (r) return fail('restricted', r);

    const g = await Group.findOne({ _id: groupId, 'members.userId': uid }).select('name photo members.userId').lean();
    if (!g) return fail('forbidden');
    if (calls.has(groupId)) { const cur = calls.get(groupId); return fail('active', { callId: cur.id, type: cur.type }); }

    const memberIds = g.members.map(m => m.userId);
    const pool = memberIds.filter(x => x !== uid);
    let list = [];
    if (ring !== false) {
        list = type === 'video' && Array.isArray(ringIds) ? ringIds.filter(x => pool.includes(x)).slice(0, VIDEO_MAX - 1) : pool;
    }

    const c = {
        id: crypto.randomUUID(), groupId, type, by: uid, startedAt: Date.now(), connectedAt: null, msgId: null,
        group: { name: g.name, photoUrl: g.photo ? `/uploads/${encodeURIComponent(g.photo)}` : null },
        memberIds, participants: new Map(), ringing: new Set(), declined: new Set(), waiters: new Set(),
        everJoined: new Set([uid]), ringed: 0, timers: []
    };
    c.participants.set(uid, { mode: type, muted: !!muted, camOff: false, socketId: socket.id });
    byUser.set(uid, groupId);
    calls.set(groupId, c);

    const msg = await GroupMessage.create({
        groupId, sender: uid, type: 'call', text: '',
        call: { callId: c.id, kind: type, by: uid, status: 'ongoing', duration: 0, joined: [uid], ringed: list.length }
    });
    c.msgId = msg._id.toString();
    await Group.updateOne({ _id: groupId }, { lastMessageAt: msg.createdAt });

    const [byBrief] = await briefs([uid]);
    emitTo(io, memberIds, 'group-message', { groupId, message: cardDto(msg, byBrief) });
    socket.emit('gcall-started', { groupId, callId: c.id, type, elapsed: 0, ringing: list });
    ringUsers(io, c, list, await incomingPayload(c, byBrief));
    broadcastState(io, c);
}

async function joinCall(io, socket, data) {
    const { Group, GroupMessage } = require('./models');
    const { groupId, callId, mode, muted } = data || {};
    const uid = socket.userId;
    const c = calls.get(groupId);
    const fail = (code) => socket.emit('gcall-error', { groupId, code });
    if (!c || c.id !== callId) return fail('gone');
    if (byUser.has(uid) && byUser.get(uid) !== groupId) return fail('busy');
    const member = await Group.findOne({ _id: groupId, 'members.userId': uid }).select('_id').lean();
    if (!member) return fail('forbidden');

    if (!c.ringing.has(uid) && !c.participants.has(uid)) {
    const r = await getRestriction(uid);
    if (r) { socket.emit('gcall-error', { groupId, code: 'restricted', ...r }); return; }
    if (calls.get(groupId) !== c) return fail('gone');
}

    const already = c.participants.has(uid);
    const m = mode === 'video' && c.type === 'video' ? 'video' : 'voice';
    const videoCount = [...c.participants].filter(([id, p]) => id !== uid && p.mode === 'video').length;
    if (!already && c.participants.size >= VOICE_MAX) { socket.emit('gcall-full', fullInfo(c, 'voice')); return; }
    if (m === 'video' && videoCount >= VIDEO_MAX) { socket.emit('gcall-full', fullInfo(c, 'video')); return; }

    const existing = [...c.participants].filter(([id]) => id !== uid);
    c.participants.set(uid, { mode: m, muted: !!muted, camOff: false, socketId: socket.id });
    c.ringing.delete(uid); c.declined.delete(uid); c.waiters.delete(uid);
    c.everJoined.add(uid);
    byUser.set(uid, groupId);
    if (!c.connectedAt && c.participants.size >= 2) c.connectedAt = Date.now();
    GroupMessage.updateOne({ _id: c.msgId }, { $addToSet: { 'call.joined': uid } }).catch(logErr);

    socket.emit('gcall-joined', {
        groupId, callId, type: c.type, mode: m, elapsed: Date.now() - c.startedAt,
        peers: existing.map(([id, p]) => ({ userId: id, mode: p.mode, muted: !!p.muted, camOff: !!p.camOff }))
    });
    broadcastRoster(io, c);
    broadcastState(io, c);
}

function signal(io, socket, data) {
    const { groupId, callId, to, data: payload } = data || {};
    const c = calls.get(groupId);
    if (!c || c.id !== callId) return;
    const me = c.participants.get(socket.userId);
    const peer = c.participants.get(to);
    if (!me || !peer || to === socket.userId) return;
    io.to(peer.socketId).emit('gcall-signal', { groupId, callId, from: socket.userId, data: payload });
}

function media(io, socket, data) {
    const { groupId, callId, muted, camOff } = data || {};
    const c = calls.get(groupId);
    const p = c && c.id === callId && c.participants.get(socket.userId);
    if (!p) return;
    p.muted = !!muted;
    p.camOff = !!camOff;
    broadcastRoster(io, c);
}

function decline(io, socket, data) {
    const { groupId, callId } = data || {};
    const c = calls.get(groupId);
    if (!c || c.id !== callId || !c.ringing.has(socket.userId)) return;
    c.ringing.delete(socket.userId);
    c.declined.add(socket.userId);
    if (c.participants.size <= 1 && c.ringing.size === 0) endCall(io, c, 'missed');
    else broadcastRoster(io, c);
}

async function ringMore(io, socket, data) {
    const { groupId, callId, userIds } = data || {};
    const c = calls.get(groupId);
    if (!c || c.id !== callId || !c.participants.has(socket.userId) || !Array.isArray(userIds)) return;

    const r = await getRestriction(socket.userId);
if (r) { socket.emit('gcall-error', { groupId, code: 'restricted', ...r }); return; }
    const ids = userIds.filter(id => c.memberIds.includes(id)).slice(0, 20);
    const [byBrief] = await briefs([c.by]);
    const fresh = ringUsers(io, c, ids, await incomingPayload(c, byBrief));
    if (fresh.length) broadcastRoster(io, c);
}

function notifyMe(socket, data) {
    const { groupId, callId } = data || {};
    const c = calls.get(groupId);
    if (c && c.id === callId) c.waiters.add(socket.userId);
}

function attach(io, socket) {
    const uid = socket.userId;
    socket.on('gcall-start', (d) => startCall(io, socket, d).catch(logErr));
    socket.on('gcall-join', (d) => joinCall(io, socket, d).catch(logErr));
    socket.on('gcall-leave', (d) => { if (d && d.groupId) leaveCall(io, uid, d.groupId, socket.id); });
    socket.on('gcall-decline', (d) => decline(io, socket, d));
    socket.on('gcall-signal', (d) => signal(io, socket, d));
    socket.on('gcall-media', (d) => media(io, socket, d));
    socket.on('gcall-ring', (d) => ringMore(io, socket, d).catch(logErr));
    socket.on('gcall-notify', (d) => notifyMe(socket, d));
    socket.on('disconnect', () => {
        const gid = byUser.get(uid);
        if (gid) leaveCall(io, uid, gid, socket.id);
    });
}

const getActive = (groupId) => { const c = calls.get(groupId); return c ? stateOf(c) : null; };

// Baada ya server kuwashwa upya, simu zilizokuwa "ongoing" haziwezi kuendelea
setTimeout(async () => {
    try {
        const { GroupMessage } = require('./models');
        await GroupMessage.updateMany({ type: 'call', 'call.status': 'ongoing' }, { $set: { 'call.status': 'ended' } });
    } catch (e) { logErr(e); }
}, 8000);

module.exports = { attach, getActive, VIDEO_MAX, VOICE_MAX };