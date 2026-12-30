// ============================================================
//  routes-auth-users.js  —  Auth, Profile & User Management
//  Inashughulika: OTP, Profile, Block/Ban/Restrict, FCM, Admin Login
// ============================================================

const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const mongoose = require('mongoose');
const sessions = require('./sessions');

const config = require('./config');
const { verifyUser, verifyAdmin, strictLimiter } = require('./middleware');
const { sanitizeInput, validatePhoneNumber, addLog, recordUserIP, logAdminActivity, escapeRegex } = require('./utils');
const { User, OtpRequest, DeletedUserBackup, AuditLog, ContactSync, IPLog, Session } = require('./models');
const { userSocketsMap, onlineUsersMap } = require('./sockets');
const { registerFCMToken, removeFCMToken, getUserNotificationSettings, updateNotificationSettings } = require('./services');

const { sendWelcome } = require('./notices');

const { io, upload, JWT_SECRET, ADMIN_PASSWORD, SYSTEM_PASSWORD, USER_JWT_SECRET, tokenBlacklist, redisClient } = config;




// ================= USER ACTION LOCK (action moja tu kwa user mmoja) =================
const memLocks = new Map();

async function acquireUserLock(userId, seconds = 15) {
    const key = `lock:user:${userId}`;
    try {
        if (redisClient && redisClient.isOpen) {
            const ok = await redisClient.set(key, '1', { NX: true, EX: seconds });
            if (!ok) return null;
            return async () => { try { await redisClient.del(key); } catch (e) { /* inaisha yenyewe */ } };
        }
    } catch (e) { console.error('Lock redis error:', e.message); }
    const now = Date.now();
    const until = memLocks.get(key);
    if (until && until > now) return null;
    memLocks.set(key, now + seconds * 1000);
    return async () => { memLocks.delete(key); };
}

function userLock(req, res, next) {
    acquireUserLock(req.params.userId).then((release) => {
        if (!release) {
            return res.status(409).json({ success: false, error: 'Another action is already running for this user. Please wait a few seconds.' });
        }
        res.on('finish', release);
        next();
    }).catch(next);
}



// ================= FUNCTIONS =================
function signUserToken(user) {
    return jwt.sign(
        { role: 'user', userId: user._id.toString(), phoneNumber: user.phoneNumber },
        USER_JWT_SECRET,
        { expiresIn: '30d' }
    );
}

// ================= ADMIN LOGIN & LOGOUT =================
router.post('/admin/login', strictLimiter, async (req, res) => {
    const { password, dashboard } = req.body;
    const targetDashboard = dashboard || 'admin';
    let isValid = false;
    let dashboardType = targetDashboard;
    
    if (targetDashboard === 'admin') isValid = (password === ADMIN_PASSWORD);
    else if (targetDashboard === 'system') isValid = (password === SYSTEM_PASSWORD);
    
    if (isValid) {
        const token = jwt.sign(
            { 
                role: dashboardType === 'admin' ? 'admin' : 'system_admin',
                dashboard: dashboardType,
                username: dashboardType === 'admin' ? 'Admin' : 'System Admin',
                ip: req.ip, timestamp: Date.now()
            },
            JWT_SECRET,
            { expiresIn: '24h' }
        );
        logAdminActivity('jwt', `${dashboardType} dashboard logged in`, { ip: req.ip, dashboard: dashboardType });
        res.json({ success: true, token: token, dashboard: dashboardType, expiresIn: 86400 });
    } else {
        logAdminActivity('unknown', `Failed login attempt to ${targetDashboard} dashboard`, { ip: req.ip });
        res.status(401).json({ success: false, message: 'Invalid password' });
    }
});

router.post('/admin/logout', async (req, res) => {
    const token = req.headers.authorization?.split(' ')[1];
    if (token) {
        try {
            await redisClient.setEx(`blacklist:${token}`, 86400, "1");
        } catch (err) { console.error('Redis blacklist error:', err); }
        tokenBlacklist.add(token);
        addLog(`Admin logged out`, 'info');
    }
    res.json({ success: true });
});





async function sendSms(phone, text) {
    const body = new URLSearchParams({ username: process.env.AT_USERNAME, to: '+' + phone, message: text });
    if (process.env.AT_SENDER) body.append('from', process.env.AT_SENDER);
    const r = await fetch('https://api.africastalking.com/version1/messaging', {
        method: 'POST',
        headers: { apiKey: process.env.AT_API_KEY, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body
    });
    if (!r.ok) throw new Error('SMS failed: ' + r.status);
}



// ================= OTP ROUTES =================
router.post('/request-otp', async (req, res) => {
    const { phoneNumber } = req.body;
    if (!phoneNumber || !validatePhoneNumber(phoneNumber)) {
        return res.status(400).json({ success: false, message: 'Valid phone number required' });
    }
    const cleanPhone = phoneNumber.toString().replace(/\D/g, '');
    try {
        let user = await User.findOne({ phoneNumber: cleanPhone });
        const now = new Date();
        if (user && user.otpVerifyBlockedUntil && now < user.otpVerifyBlockedUntil) {
            const hoursLeft = Math.ceil((user.otpVerifyBlockedUntil - now) / (60 * 60 * 1000));
            return res.status(429).json({ success: false, message: `Too many failed OTP attempts. Please try again in ${hoursLeft} hour(s).`, retryAfter: user.otpVerifyBlockedUntil });
        }
        if (user && user.otpRequestBlockedUntil && now < user.otpRequestBlockedUntil) {
            const hoursLeft = Math.ceil((user.otpRequestBlockedUntil - now) / (60 * 60 * 1000));
            return res.status(429).json({ success: false, message: `You've reached the OTP request limit. Please try again in ${hoursLeft} hour(s).`, retryAfter: user.otpRequestBlockedUntil });
        }
        let requestCount = user?.otpRequestCount || 0;
        if (user && user.otpRequestBlockedUntil && now >= user.otpRequestBlockedUntil) requestCount = 0;
        requestCount += 1;
        
        const otp = crypto.randomInt(10000000, 100000000).toString();
        const expires = new Date(Date.now() + 3 * 60 * 1000);
        const updateData = { otp, otpExpires: expires, otpRequestCount: requestCount, otpVerifyAttempts: 0, otpVerifyBlockedUntil: null };
        if (requestCount >= 2) updateData.otpRequestBlockedUntil = new Date(Date.now() + 24 * 60 * 60 * 1000);
        
        await User.findOneAndUpdate({ phoneNumber: cleanPhone }, updateData, { upsert: true });
        await OtpRequest.create({ phoneNumber: cleanPhone, otp });
       


if (process.env.AT_API_KEY) {
    try {
        await sendSms(cleanPhone, `GtalkLite code: ${otp}. Expires in 3 minutes.`);
    } catch (e) {
        console.error('SMS error:', e.message);
        return res.status(502).json({ success: false, message: 'Could not send OTP. Try again.' });
    }
} else {
    console.log('DEV OTP for', cleanPhone, ':', otp);
}

        res.json({ success: true, message: "OTP sent successfully", expiresIn: 180, attemptsLeft: Math.max(0, 2 - requestCount) });
    } catch (err) {
        console.error('OTP request error:', err);
        res.status(500).json({ success: false, message: "OTP error" });
    }
});

router.post('/verify-otp', async (req, res) => {
    const { phoneNumber, otp } = req.body;
    if (!phoneNumber || !otp) return res.status(400).json({ message: "Phone number and OTP are required" });
    const cleanPhone = phoneNumber.toString().replace(/\D/g, '');
    try {
        const user = await User.findOne({ phoneNumber: cleanPhone }).select('+otp');
        if (!user) return res.status(404).json({ message: "User not found" });
        if (user.isBlocked) return res.status(403).json({ message: "User is blocked" });
        
        const now = new Date();
        if (user.otpVerifyBlockedUntil && now < user.otpVerifyBlockedUntil) {
            const hoursLeft = Math.ceil((user.otpVerifyBlockedUntil - now) / (60 * 60 * 1000));
            return res.status(429).json({ message: `Too many failed OTP attempts. Please try again in ${hoursLeft} hour(s).`, retryAfter: user.otpVerifyBlockedUntil });
        }
        if (!user.otp || !user.otpExpires) return res.status(400).json({ message: "Please request an OTP first" });
        if (now > user.otpExpires) return res.status(400).json({ message: "OTP expired" });
        
        if (user.otp !== otp) {
            let attempts = (user.otpVerifyAttempts || 0) + 1;
            const updateData = { otpVerifyAttempts: attempts };
            if (attempts >= 3) {
                updateData.otpVerifyBlockedUntil = new Date(Date.now() + 24 * 60 * 60 * 1000);
                updateData.otp = null; updateData.otpExpires = null;
                await User.findOneAndUpdate({ phoneNumber: cleanPhone }, updateData);
                return res.status(429).json({ message: "You've entered the wrong OTP 3 times. Please try again in 24 hours." });
            }
            await User.findOneAndUpdate({ phoneNumber: cleanPhone }, updateData);
            return res.status(400).json({ message: "Invalid OTP", attemptsLeft: 3 - attempts });
        }
        
        await User.findOneAndUpdate({ phoneNumber: cleanPhone }, { isVerified: true, otp: null, otpExpires: null, otpVerifyAttempts: 0, otpVerifyBlockedUntil: null, otpRequestCount: 0, otpRequestBlockedUntil: null });
        const verifiedUser = await User.findOne({ phoneNumber: cleanPhone });
        if (verifiedUser) await recordUserIP(verifiedUser._id, req, 'login');
        
        const userToken = verifiedUser ? signUserToken(verifiedUser) : null;
        res.json({ success: true, message: "Verified successfully", token: userToken, hasProfile: !!(verifiedUser && verifiedUser.fname) });
    } catch (err) {
        console.error('OTP verify error:', err);
        res.status(500).json({ message: "Server error" });
    }
});


router.post('/logout', verifyUser, async (req, res) => {
    try {
        const token = req.headers.authorization?.split(' ')[1];
        if (token) {
            const ttl = Math.max(1, (req.user.exp || 0) - Math.floor(Date.now() / 1000));
            try { await redisClient.setEx(`blacklist:${token}`, ttl, '1'); } catch (e) { console.error('Redis blacklist error:', e); }
            tokenBlacklist.add(token);
        }
        res.json({ success: true });
    } catch (err) {
        console.error('Logout error:', err);
        res.status(500).json({ error: err.message });
    }
});




// ================= PROFILE & RECOVERY =================
router.post('/save-profile', verifyUser, upload.single('photo'), async (req, res) => {
    try {
       const { fname, middleName, lastname, email, password, gender } = req.body;
const user = await User.findOne({ _id: req.user.userId, isVerified: true });
        if (!user) return res.status(400).json({ success: false, message: 'Verify OTP first' });
        
                const firstTime = !user.fname;
        if (fname) user.fname = sanitizeInput(fname);
        if (middleName) user.middleName = sanitizeInput(middleName);
        if (lastname) user.lastname = sanitizeInput(lastname);
        if (email) user.email = email.toLowerCase();
        if (password) user.password = await bcrypt.hash(password, 10);
        if (gender && ['Male', 'Female', 'Other'].includes(gender)) user.gender = gender;
        if (req.file) user.photo = req.file.filename;
        
        await user.save();
        if (firstTime && user.fname) sendWelcome(user).catch((e) => console.error('Welcome error:', e.message));
        res.json({ success: true, message: 'Profile saved successfully', photo: user.photo, token: signUserToken(user) });
    } catch (err) {
        console.error('Save profile error:', err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

router.post('/complete-profile', verifyUser, async (req, res) => {
   const { fname, middleName, lastname, email, password, gender } = req.body;
const cleanPhone = req.user.phoneNumber;
    let validGender = null;
    if (gender && ['Male', 'Female', 'Other'].includes(gender)) validGender = gender;
    try {
        let hashedPassword = null;
        if (password) hashedPassword = await bcrypt.hash(password, 10);
        const updateData = { fname: sanitizeInput(fname) || sanitizeInput(cleanPhone), middleName: sanitizeInput(middleName), lastname: sanitizeInput(lastname), email: email?.toLowerCase(), gender: validGender };
        if (hashedPassword) updateData.password = hashedPassword;
        const user = await User.findOneAndUpdate({ phoneNumber: cleanPhone, isVerified: true, isBlocked: false }, updateData, { new: true });
        if (!user) return res.status(400).json({ message: "Verify OTP first or user is blocked" });
        io.emit('new-user-registered', { username: fname || cleanPhone, phoneNumber: cleanPhone, gender: validGender, timestamp: new Date() });
        res.json({ success: true, message: "Profile completed", user });
    } catch (err) {
        console.error('Complete profile error:', err);
        res.status(500).json({ message: "Server error" });
    }
});

router.post('/recovery/verify-email', async (req, res) => {
    const { phoneNumber, email } = req.body;
    if (!phoneNumber || !email) return res.status(400).json({ success: false, message: 'Phone number and email are required' });
    const cleanPhone = phoneNumber.toString().replace(/\D/g, '');
    try {
        const user = await User.findOne({ phoneNumber: cleanPhone });
        if (!user) return res.status(404).json({ success: false, message: 'Account not found' });
        if (!user.isVerified) return res.status(400).json({ success: false, message: 'Please verify the OTP first' });
        if (user.isBlocked) return res.status(403).json({ success: false, message: 'This account is blocked' });
        if (!user.email) return res.status(400).json({ success: false, message: 'No recovery email on file.' });

        const now = new Date();
        if (user.emailRecoveryBlockedUntil && now < user.emailRecoveryBlockedUntil) {
            const hoursLeft = Math.ceil((user.emailRecoveryBlockedUntil - now) / (60 * 60 * 1000));
            return res.status(429).json({ success: false, message: `Too many failed attempts. Try again in ${hoursLeft} hour(s).` });
        }

        if (email.toString().trim().toLowerCase() !== user.email.trim().toLowerCase()) {
            const attempts = (user.emailRecoveryAttempts || 0) + 1;
            const update = { emailRecoveryAttempts: attempts };
            if (attempts >= 3) update.emailRecoveryBlockedUntil = new Date(Date.now() + 24 * 60 * 60 * 1000);
            await User.findOneAndUpdate({ phoneNumber: cleanPhone }, update);
            return res.status(400).json({ success: false, message: 'Email does not match', attemptsLeft: Math.max(0, 3 - attempts) });
        }

        await User.findOneAndUpdate({ phoneNumber: cleanPhone }, { emailRecoveryAttempts: 0, emailRecoveryBlockedUntil: null });
        await recordUserIP(user._id, req, 'recovery');
        res.json({ success: true, message: 'Account recovered successfully.', user: { id: user._id, phoneNumber: user.phoneNumber, fname: user.fname, email: user.email } });
    } catch (err) {
        console.error('Recovery error:', err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// ================= USER MANAGEMENT (ADMIN) =================
router.get('/users', verifyAdmin, async (req, res) => {
    try {
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 20;
        const search = escapeRegex((req.query.search || '').slice(0, 100));
        const filter = req.query.filter || 'all';
        let query = {};
        if (search) {
            query.$or = [{ fname: { $regex: search, $options: 'i' } }, { phoneNumber: { $regex: search, $options: 'i' } }, { email: { $regex: search, $options: 'i' } }];
        }
        switch(filter) {
            case 'verified': query.isVerified = true; break;
            case 'unverified': query.isVerified = false; break;
            case 'blocked': query.isBlocked = true; break;
            case 'online': query.isOnline = true; break;
            case 'otp_blocked':
                query.isVerified = false;
                query.$and = [{ $or: [{ otpRequestBlockedUntil: { $gt: new Date() } }, { otpVerifyBlockedUntil: { $gt: new Date() } }] }];
                break;
            case 'temp_restricted':
                query['temporaryRestriction.isRestricted'] = true;
                query['temporaryRestriction.restrictedUntil'] = { $gt: new Date() };
                break;
        }
        const skip = (page - 1) * limit;
        const [users, total] = await Promise.all([
            User.find(query).select('-otp -password').sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
            User.countDocuments(query)
        ]);
        const usersWithOnline = users.map(user => ({ ...user, isOnline: onlineUsersMap.has(user._id.toString()) || user.isOnline }));
        res.json({ success: true, users: usersWithOnline, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
    } catch (err) {
        console.error('Users error:', err);
        res.status(500).json({ error: err.message });
    }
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
        const uniqueIps = [...new Set(logs.map(l => l.ip))];
        res.json({ success: true, history: logs, uniqueIps, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
    } catch (err) {
        console.error('Get IP history error:', err);
        res.status(500).json({ error: err.message });
    }
});




// /users/:userId ipokee ID halisi (24 hex) au namba ya simu tu; majina kama deleted-list yaendelee kwenye routes zao
const RESERVED_USER_PATHS = ['deleted-list', 'shadow-banned-list', 'temp-restricted-list', 'locations'];
const isUserKey = (req, res, next) =>
    RESERVED_USER_PATHS.includes(req.params.userId) ? next('route') : next();

router.get('/users/:userId', isUserKey, verifyAdmin, async (req, res) => {
    try {
        const { userId } = req.params;
        let user;
        if (mongoose.Types.ObjectId.isValid(userId)) user = await User.findById(userId).select('-otp -password -__v').lean();
        else user = await User.findOne({ phoneNumber: userId }).select('-otp -password -__v').lean();
        if (!user) return res.status(404).json({ success: false, error: 'User not found' });
        res.json({ success: true, user: { ...user, photoUrl: user.photo ? `/uploads/${user.photo}` : null } });
    } catch (err) {
        console.error('Error fetching user:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

router.post('/users/:userId/block', verifyAdmin, userLock, async (req, res) => {
    try {
        const { userId } = req.params;
        const { block } = req.body;
        const reason = sanitizeInput(req.body.reason);
        const token = req.headers.authorization?.split(' ')[1];
        const user = await User.findById(userId);
        if (!user) return res.status(404).json({ error: 'User not found' });

                if (user.isBlocked === (block === true)) {
            return res.status(409).json({ success: false, error: block ? 'User is already blocked.' : 'User is not blocked.' });
        }
        user.isBlocked = block === true;
        user.blockedReason = block ? (reason || 'No reason provided') : '';
        user.blockedAt = block ? new Date() : null;
        await user.save();
        logAdminActivity(token, block ? 'User blocked' : 'User unblocked', { userId, userPhone: user.phoneNumber, userName: user.fname, reason });
        await AuditLog.create({ action: block ? 'BLOCK_USER' : 'UNBLOCK_USER', adminId: req.admin?.id, adminName: req.admin?.username || 'Admin', targetUserId: userId, targetUserName: user.fname || user.phoneNumber, details: { reason }, ip: req.ip });
        if (block) {
            const socketIds = userSocketsMap.get(user._id.toString());
            if (socketIds) {
                for (const socketId of socketIds) {
                    const socket = io.sockets.sockets.get(socketId);
                    if (socket) { socket.emit('force-logout', { message: 'Your account has been blocked' }); socket.disconnect(true); }
                }
                userSocketsMap.delete(user._id.toString());
                onlineUsersMap.delete(user._id.toString());
            }
        }
        io.emit('user-status-change', { action: block ? 'blocked' : 'unblocked', userId });
        res.json({ success: true, message: block ? 'User blocked' : 'User unblocked', user });
    } catch (err) {
        console.error('Block user error:', err);
        res.status(500).json({ error: err.message });
    }
});

router.post('/users/:userId/shadow-ban', verifyAdmin, userLock, async (req, res) => {
    try {
        const { userId } = req.params;
        const { shadowBan } = req.body;
        const reason = sanitizeInput(req.body.reason);
        const token = req.headers.authorization?.split(' ')[1];
        let user = await User.findById(userId);
        if (!user) return res.status(404).json({ error: 'User not found' });
        user.isShadowBanned = shadowBan === true;
        user.shadowBanReason = shadowBan ? (reason || 'No reason provided') : '';
        user.shadowBannedAt = shadowBan ? new Date() : null;
        user.shadowBannedBy = shadowBan ? (req.admin?.username || 'Admin') : '';
        await user.save();
        logAdminActivity(token, shadowBan ? 'User shadow banned' : 'Shadow ban removed', { userId, userPhone: user.phoneNumber, userName: user.fname, reason });
        await AuditLog.create({ action: shadowBan ? 'SHADOW_BAN_USER' : 'REMOVE_SHADOW_BAN', adminId: req.admin?.id, adminName: req.admin?.username || 'Admin', targetUserId: userId, targetUserName: user.fname || user.phoneNumber, details: { reason }, ip: req.ip });
        res.json({ success: true, isShadowBanned: user.isShadowBanned });
    } catch (err) {
        console.error('Shadow ban error:', err);
        res.status(500).json({ error: err.message });
    }
});

router.post('/users/:userId/temp-restrict', verifyAdmin, userLock, async (req, res) => {
    try {
        const { userId } = req.params;
        const { restrict, durationHours } = req.body;
        const reason = sanitizeInput(req.body.reason);
        const token = req.headers.authorization?.split(' ')[1];
        let user = await User.findById(userId);
        if (!user) return res.status(404).json({ error: 'User not found' });
        const rs = user.temporaryRestriction || {};
        const activeNow = rs.isRestricted && rs.restrictedUntil && new Date(rs.restrictedUntil) > new Date();
        if (restrict && activeNow) return res.status(409).json({ success: false, error: 'User is already restricted.' });
        if (!restrict && !rs.isRestricted) return res.status(409).json({ success: false, error: 'User is not restricted.' });

        if (restrict) {
            const hours = parseInt(durationHours) || 24;
            user.temporaryRestriction = { isRestricted: true, reason: reason || 'No reason provided', restrictedAt: new Date(), restrictedUntil: new Date(Date.now() + hours * 60 * 60 * 1000), restrictedBy: req.admin?.username || 'Admin' };
        } else {
            user.temporaryRestriction = { isRestricted: false, reason: '', restrictedAt: null, restrictedUntil: null, restrictedBy: '' };
        }
        await user.save();
        logAdminActivity(token, restrict ? 'User temp restricted' : 'Temp restriction removed', { userId, userPhone: user.phoneNumber, userName: user.fname, reason });
        await AuditLog.create({ action: restrict ? 'TEMP_RESTRICT_USER' : 'REMOVE_TEMP_RESTRICT', adminId: req.admin?.id, adminName: req.admin?.username || 'Admin', targetUserId: userId, targetUserName: user.fname || user.phoneNumber, details: { reason, durationHours }, ip: req.ip });
        res.json({ success: true, temporaryRestriction: user.temporaryRestriction });
    } catch (err) {
        console.error('Temp restrict error:', err);
        res.status(500).json({ error: err.message });
    }
});









router.delete('/users/:userId', verifyAdmin, userLock, async (req, res) => {
    try {
        const { userId } = req.params;
        const token = req.headers.authorization?.split(' ')[1];
        const user = await User.findById(userId).lean();
        if (!user) return res.status(404).json({ error: 'User not found' });
        await DeletedUserBackup.create({ originalUserId: userId, userData: user, deletedBy: req.admin?.username || 'Admin' });
        
        const socketIds = userSocketsMap.get(user._id.toString());
        if (socketIds) {
            for (const socketId of socketIds) {
                const socket = io.sockets.sockets.get(socketId);
                if (socket) socket.disconnect(true);
            }
            userSocketsMap.delete(user._id.toString());
            onlineUsersMap.delete(user._id.toString());
        }
        await User.findByIdAndDelete(userId);
        logAdminActivity(token, 'User deleted', { userId, userPhone: user.phoneNumber, userName: user.fname });
        await AuditLog.create({ action: 'DELETE_USER', adminId: req.admin?.id, adminName: req.admin?.username || 'Admin', targetUserId: userId, targetUserName: user.fname || user.phoneNumber, details: {}, ip: req.ip });
        io.emit('user-status-change', { action: 'deleted', userId });
        res.json({ success: true, message: 'User deleted' });
    } catch (err) {
        console.error('Delete user error:', err);
        res.status(500).json({ error: err.message });
    }
});




router.get('/users/shadow-banned-list', verifyAdmin, async (req, res) => {
    try {
        const users = await User.find({ isShadowBanned: true })
            .select('fname phoneNumber shadowBanReason shadowBannedAt shadowBannedBy')
            .sort({ shadowBannedAt: -1 }).lean();
        res.json({ success: true, users });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/users/temp-restricted-list', verifyAdmin, async (req, res) => {
    try {
        const now = new Date();
        const users = await User.find({
            'temporaryRestriction.isRestricted': true,
            'temporaryRestriction.restrictedUntil': { $gt: now }
        }).select('fname phoneNumber temporaryRestriction').sort({ 'temporaryRestriction.restrictedAt': -1 }).lean();
        res.json({ success: true, users });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/admin/logout-user/:userId', verifyAdmin, userLock, async (req, res) => {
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
                if (socket) {
                    socket.emit('force-logout', { message: 'You have been logged out by admin' });
                    socket.disconnect(true);
                    disconnected++;
                }
            }
            userSocketsMap.delete(user._id.toString());
            onlineUsersMap.delete(user._id.toString());
        }

const active = await Session.find({ userId: user._id.toString(), revoked: false });
for (const s of active) await sessions.revoke(io, s);

        user.isOnline = false;
        user.lastSeen = new Date();
        await user.save();
        logAdminActivity(token, 'Force logout user', { userId: user._id, userPhone: user.phoneNumber, disconnectedSockets: disconnected });
        res.json({ success: true, message: `User ${user.fname || user.phoneNumber} has been logged out`, disconnectedSockets: disconnected });
                await AuditLog.create({ action: 'FORCE_LOGOUT', adminId: req.admin?.id, adminName: req.admin?.username || 'Admin', targetUserId: user._id.toString(), targetUserName: user.fname || user.phoneNumber, details: { disconnectedSockets: disconnected }, ip: req.ip });

    } catch (err) {
        console.error('Force logout error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ================= DELETED USERS: LIST & RESTORE =================
router.get('/users/deleted-list', verifyAdmin, async (req, res) => {
    try {
        const backups = await DeletedUserBackup.find({ isRestored: false }).sort({ deletedAt: -1 }).limit(100).lean();
        res.json({ success: true, backups });
    } catch (err) {
        console.error('Get deleted users list error:', err);
        res.status(500).json({ error: err.message });
    }
});

router.post('/users/deleted/:backupId/restore', verifyAdmin, async (req, res) => {
    try {
        const { backupId } = req.params;
        const token = req.headers.authorization?.split(' ')[1];
        const backup = await DeletedUserBackup.findById(backupId);
        if (!backup) return res.status(404).json({ error: 'Backup not found' });
        if (backup.isRestored) return res.status(400).json({ error: 'User already restored' });

        const existing = await User.findOne({ phoneNumber: backup.userData.phoneNumber });
        if (existing) return res.status(409).json({ error: 'Phone number already in use.' });

        const restoredData = { ...backup.userData };
        delete restoredData._id; delete restoredData.__v;
        const restoredUser = await User.create(restoredData);
        backup.isRestored = true; backup.restoredAt = new Date();
        await backup.save();
        logAdminActivity(token, 'User restored from backup', { userId: restoredUser._id, userPhone: restoredUser.phoneNumber });
        await AuditLog.create({ action: 'RESTORE_USER', adminId: req.admin?.id, adminName: req.admin?.username || 'Admin', targetUserId: restoredUser._id.toString(), targetUserName: restoredUser.fname, details: { fromBackupId: backupId }, ip: req.ip });
        res.json({ success: true, message: 'User restored successfully', user: restoredUser });
    } catch (err) {
        console.error('Restore user error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ================= EXPORT USERS (CSV) =================
router.get('/export/users', verifyAdmin, async (req, res) => {
    try {
        const users = await User.find().select('-otp -password').lean();
        const csvRows = [['Phone Number', 'First Name', 'Last Name', 'Email', 'Gender', 'Verified', 'Blocked', 'Created At', 'Country'].join(',')];
        users.forEach(user => {
            const escapeCsv = (str) => `"${(str || '').replace(/"/g, '""')}"`;
            csvRows.push([escapeCsv(user.phoneNumber), escapeCsv(user.fname || ''), escapeCsv(user.lastname || ''), escapeCsv(user.email || ''), escapeCsv(user.gender || 'Not set'), user.isVerified, user.isBlocked, user.createdAt, escapeCsv(user.location?.country || 'Unknown')].join(','));
        });
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', 'attachment; filename=users_export.csv');
        res.send(csvRows.join('\n'));
    } catch (err) {
        console.error('Export error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ================= CONTACT SYNC =================
router.post('/contacts/sync', verifyUser, async (req, res) => {
    try {
        const userId = req.user.userId;
        const { contacts } = req.body;
        if (!Array.isArray(contacts) || contacts.length === 0) return res.status(400).json({ success: false, error: 'contacts (array) is required.' });
        
        const MAX_CONTACTS = 3000;
        const contactsToProcess = contacts.slice(0, MAX_CONTACTS);
        const ownerUser = await User.findById(userId).select('location.country').lean();
        const countryHint = ownerUser?.location?.country || null;
        
        const { normalizePhoneNumber, hmacPhoneHash } = require('./utils');
        const hashedContacts = contactsToProcess.map(c => {
            const normalized = normalizePhoneNumber(c.phoneNumber, countryHint);
            if (!normalized) return null;
            return { hash: hmacPhoneHash(normalized), normalized, localName: sanitizeInput(c.localName || '') };
        }).filter(Boolean);

        if (hashedContacts.length === 0) return res.status(400).json({ success: false, error: 'Hakuna namba sahihi' });
        
        const allHashes = hashedContacts.map(c => c.hash);
        const matchedUsers = await User.find({ phoneHash: { $in: allHashes } }).select('phoneHash fname lastname photo isOnline isVerified gender').lean();
        const matchedByHash = {};
        matchedUsers.forEach(u => { matchedByHash[u.phoneHash] = u; });
        
        const bulkOps = hashedContacts.map(c => {
            const matched = matchedByHash[c.hash];
            return { updateOne: { filter: { ownerId: userId, contactPhoneHash: c.hash }, update: { $set: { contactPhoneNormalized: c.normalized, localName: c.localName, matchedUserId: matched ? matched._id.toString() : null, isRegistered: !!matched, lastSyncedAt: new Date() } }, upsert: true } };
        });
        if (bulkOps.length > 0) await ContactSync.bulkWrite(bulkOps);
        
        const registeredCount = hashedContacts.filter(c => matchedByHash[c.hash]).length;
        res.json({ success: true, totalSynced: hashedContacts.length, totalRegistered: registeredCount, totalNotRegistered: hashedContacts.length - registeredCount });
    } catch (err) {
        console.error('Contact sync error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

router.get('/contacts/list/:userId', verifyUser, async (req, res) => {
    try {
        const { userId } = req.params;
        if (req.user.userId !== userId) return res.status(403).json({ success: false, error: 'Unauthorized' });
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 50;
        
        const contacts = await ContactSync.find({ ownerId: userId }).sort({ isRegistered: -1, localName: 1 }).skip((page - 1) * limit).limit(limit).lean();
        const total = await ContactSync.countDocuments({ ownerId: userId });
        
        const registeredIds = contacts.filter(c => c.isRegistered && c.matchedUserId).map(c => c.matchedUserId);
        const registeredUsers = registeredIds.length > 0 ? await User.find({ _id: { $in: registeredIds } }).select('fname lastname photo isOnline isVerified gender').lean() : [];
        const userMap = {};
        registeredUsers.forEach(u => { userMap[u._id.toString()] = u; });
        
        const result = contacts.map(c => {
            if (c.isRegistered && c.matchedUserId && userMap[c.matchedUserId]) {
                const u = userMap[c.matchedUserId];
                return { localName: c.localName, isRegistered: true, userId: c.matchedUserId, displayName: u.fname || c.localName, lastname: u.lastname || '', photo: u.photo ? `/uploads/${u.photo}` : null, isOnline: u.isOnline || false, isVerified: u.isVerified || false, gender: u.gender || null };
            }
            return { localName: c.localName, isRegistered: false, phoneNumber: c.contactPhoneNormalized, displayName: c.localName || c.contactPhoneNormalized };
        });
        res.json({ success: true, contacts: result, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
    } catch (err) {
        console.error('Get contacts list error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ================= FCM NOTIFICATION ROUTES =================
router.post('/fcm/register', verifyUser, async (req, res) => {
    try {
        const userId = req.user.userId;
const { token, deviceInfo } = req.body;
        if (!userId || !token) return res.status(400).json({ error: 'userId and token are required' });
        const user = await User.findById(userId);
        if (!user) return res.status(404).json({ error: 'User not found' });
        const result = await registerFCMToken(userId, token, deviceInfo);
        if (result.success) res.json({ success: true, message: 'Token registered successfully' });
        else res.status(500).json({ error: result.error });
    } catch (error) {
        console.error('Register FCM token error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.post('/fcm/logout', verifyUser, async (req, res) => {
    try {
        const { token } = req.body;
        if (!token) return res.status(400).json({ error: 'token is required' });
        const result = await removeFCMToken(token);
        if (result.success) res.json({ success: true, message: 'Token removed successfully' });
        else res.status(500).json({ error: result.error });
    } catch (error) {
        console.error('Remove FCM token error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/fcm/settings/:userId', verifyUser, async (req, res) => {
    try {
        const { userId } = req.params;
        if (req.user.userId !== userId) return res.status(403).json({ error: 'Unauthorized' });
        const result = await getUserNotificationSettings(userId);
        if (result.success) res.json({ success: true, settings: result.settings });
        else res.status(500).json({ error: result.error });
    } catch (error) {
        console.error('Get notification settings error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.put('/fcm/settings/:userId', verifyUser, async (req, res) => {
    try {
        const { userId } = req.params;
        if (req.user.userId !== userId) return res.status(403).json({ error: 'Unauthorized' });
        const result = await updateNotificationSettings(userId, req.body);
        if (result.success) res.json({ success: true, settings: result.settings });
        else res.status(500).json({ error: result.error });
    } catch (error) {
        console.error('Update notification settings error:', error);
        res.status(500).json({ error: error.message });
    }
});

// ================= HEALTH & PING =================
router.get('/health', (req, res) => {
    res.json({ status: 'online', timestamp: new Date(), uptime: process.uptime(), mongoConnected: mongoose.connection.readyState === 1 });
});

router.get('/ping', (req, res) => {
    res.json({ pong: true, timestamp: Date.now() });
});

module.exports = router;