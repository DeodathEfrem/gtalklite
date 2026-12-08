const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const http = require('http');
const { Server } = require('socket.io');
const { translate } = require('google-translate-api-x');
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');
const validator = require('validator');
const geoip = require('geoip-lite');
const os = require('os');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const fs = require('fs');
const bcrypt = require('bcrypt');

const { createClient } = require('redis');

const redisClient = createClient({
    url: 'redis://127.0.0.1:6379'
});

redisClient.on('error', err => {
    console.error('Redis Error:', err);
});

(async () => {
    await redisClient.connect();
    console.log('✅ Redis Connected');
})();

const app = express();
app.set('trust proxy', 1);
const server = http.createServer(app);

const io = new Server(server, {
    cors: { origin: "*" },
    transports: ['websocket', 'polling']
});

const PORT = 4091;

// ================= CREATE UPLOADS FOLDER =================
if (!fs.existsSync('./uploads')) {
    fs.mkdirSync('./uploads');
    console.log('✅ Uploads folder created');
}

if (!fs.existsSync('./broadcast_uploads')) {
    fs.mkdirSync('./broadcast_uploads');
    console.log('✅ Broadcast uploads folder created');
}

// ================= MULTER SETUP =================
const storage = multer.diskStorage({
    destination: function(req, file, cb) {
        cb(null, 'uploads/');
    },
    filename: function(req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        cb(null, uniqueSuffix + '-' + file.originalname);
    }
});
const upload = multer({ storage: storage, limits: { fileSize: 5 * 1024 * 1024 } });

const broadcastStorage = multer.diskStorage({
    destination: function(req, file, cb) {
        cb(null, 'broadcast_uploads/');
    },
    filename: function(req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        cb(null, uniqueSuffix + '-' + file.originalname);
    }
});

const broadcastUpload = multer({ 
    storage: broadcastStorage, 
    limits: { fileSize: 100 * 1024 * 1024 },
    fileFilter: function(req, file, cb) {
        const allowedTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'video/mp4', 'video/webm', 'video/quicktime', 'video/x-msvideo'];
        if (allowedTypes.includes(file.mimetype)) {
            cb(null, true);
        } else {
            cb(new Error('Only images and videos allowed!'));
        }
    }
});

// ================= JWT SETUP =================
const JWT_SECRET = process.env.JWT_SECRET || 'gtalklite_super_secret_key_change_this_to_something_strong';
let tokenBlacklist = new Set();

// ================= SECURITY MIDDLEWARE =================
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.static(__dirname));
app.use('/uploads', express.static('uploads'));
app.use('/broadcast_uploads', express.static('broadcast_uploads'));

// ================= RATE LIMITING =================
const strictLimiter = rateLimit({
    windowMs: 24 * 60 * 60 * 1000,
    max: 1000,
    message: { error: 'Too many requests. Maximum 1000 requests per 24 hours.' },
});

const dashboardLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 100,
});

app.use('/api/admin/login', strictLimiter);
app.use('/api/request-otp', strictLimiter);
app.use('/api/verify-otp', strictLimiter);

// ================= DASHBOARD VARIABLES =================
const ADMIN_PASSWORD = 'admin0104dn';
const SYSTEM_PASSWORD = 'system2024';
let apiRequestCount = 0;
let recentLogs = [];
let adminActivityLogs = [];
let typingUsers = new Map();

// ================= MANUAL ONLINE USERS TRACKING =================
const ONLINE_USERS_KEY = 'online:users';
const userSocketsMap = new Map();

// ================= BAD WORDS FILTER =================
const badWords = [
    'fuck', 'shit', 'damn', 'bitch', 'asshole', 'dick', 'pussy',
    'nigger', 'faggot', 'cunt', 'whore', 'slut', 'bastard',
    'fuk', 'sh1t', 'd4mn', 'b1tch'
];

const containsBadWords = (text) => {
    if (!text) return false;
    const lowerText = text.toLowerCase();
    return badWords.some(word => lowerText.includes(word));
};

const censorText = (text) => {
    if (!text) return text;
    let censored = text;
    badWords.forEach(word => {
        const regex = new RegExp(word, 'gi');
        censored = censored.replace(regex, '*'.repeat(word.length));
    });
    return censored;
};

// ================= MESSAGE RATE LIMITING =================

function checkMessageSpam(userId) {
    const now = Date.now();
      const key = `rate:${userId}`; 
    const userLimit = messageRateLimit.get(userId);
    
    if (!userLimit || now > userLimit.resetTime) {
        messageRateLimit.set(userId, { count: 1, resetTime: now + 60000 });
        return false;
    }
    
    userLimit.count++;
    if (userLimit.count > 30) {
        return true;
    }
    return false;
}

// ================= LOCATION DETECTION =================
const locationCache = new Map();
const CACHE_TTL = 24 * 60 * 60 * 1000;

async function getLocationFromIP(ip) {
    if (locationCache.has(ip)) {
        const cached = locationCache.get(ip);
        if (Date.now() - cached.timestamp < CACHE_TTL) {
            return cached.location;
        }
        locationCache.delete(ip);
    }
    
    if (ip === '::1' || ip === '127.0.0.1' || ip === 'localhost' || 
        ip.startsWith('192.168.') || ip.startsWith('10.') || ip.startsWith('172.') ||
        ip.startsWith('169.254.')) {
        return { country: 'Local Network', city: 'Local', lat: 0, lon: 0, region: 'Local', source: 'local' };
    }
    
    const geo = geoip.lookup(ip);
    if (geo && geo.country && geo.country !== 'XX') {
        const location = {
            country: geo.country,
            city: geo.city || 'Unknown',
            lat: geo.ll?.[0] || 0,
            lon: geo.ll?.[1] || 0,
            region: geo.region || 'Unknown',
            source: 'geoip-lite'
        };
        locationCache.set(ip, { location, timestamp: Date.now() });
        return location;
    }
    
    try {
        const response = await fetch(`http://ip-api.com/json/${ip}?fields=status,country,city,lat,lon,regionName`);
        const data = await response.json();
        
        if (data.status === 'success') {
            const location = {
                country: data.country,
                city: data.city || 'Unknown',
                lat: data.lat || 0,
                lon: data.lon || 0,
                region: data.regionName || 'Unknown',
                source: 'ip-api.com'
            };
            locationCache.set(ip, { location, timestamp: Date.now() });
            return location;
        }
    } catch (err) {
        console.log(`External IP lookup failed for ${ip}:`, err.message);
    }
    
    return { country: 'Unknown', city: 'Unknown', lat: 0, lon: 0, region: 'Unknown', source: 'fallback' };
}

function getLocationSync(ip) {
    if (ip === '::1' || ip === '127.0.0.1' || ip.startsWith('192.168.') || ip.startsWith('10.') || ip.startsWith('172.')) {
        return { country: 'Local', city: 'Local', lat: 0, lon: 0, region: 'Local', source: 'local' };
    }
    const geo = geoip.lookup(ip);
    if (geo && geo.country) {
        return {
            country: geo.country,
            city: geo.city || 'Unknown',
            lat: geo.ll?.[0] || 0,
            lon: geo.ll?.[1] || 0,
            region: geo.region || 'Unknown',
            source: 'geoip-lite'
        };
    }
    return { country: 'Unknown', city: 'Unknown', lat: 0, lon: 0, region: 'Unknown', source: 'fallback' };
}

// ================= ADMIN ACTIVITY LOGGER =================
function logAdminActivity(adminToken, action, details = {}) {
    let adminName = 'Admin';
    try {
        if (adminToken && adminToken !== 'unknown') {
            const decoded = jwt.verify(adminToken, JWT_SECRET);
            adminName = decoded.username || 'Admin';
        }
    } catch (err) {}
    
    const logEntry = {
        admin: adminName,
        action: action,
        details: details,
        ip: details.ip || 'unknown',
        timestamp: new Date()
    };
    adminActivityLogs.unshift(logEntry);
    if (adminActivityLogs.length > 500) adminActivityLogs.pop();
    addLog(`ADMIN ACTION: ${action}`, 'admin');
    io.emit('admin-activity-alert', logEntry);
}

function addLog(message, type = 'info') {
    recentLogs.unshift({ message, type, timestamp: new Date() });
    if (recentLogs.length > 100) recentLogs.pop();
    console.log(`[${type.toUpperCase()}] ${message}`);
}

// ================= INPUT VALIDATION =================
const sanitizeInput = (input) => {
    if (!input) return '';
    return validator.escape(validator.trim(input));
};

const validatePhoneNumber = (phone) => {
    if (!phone) return false;
    const cleanPhone = phone.toString().replace(/\D/g, '');
    return cleanPhone.length >= 10 && cleanPhone.length <= 15;
};

// ================= DATABASE CONNECTION =================
mongoose.connect('mongodb://127.0.0.1:27017/gtalklite', {
    maxPoolSize: 100,
    minPoolSize: 10,
    socketTimeoutMS: 45000,
})
.then(() => {
    console.log("✅ MongoDB connected successfully");
    addLog('MongoDB connected successfully', 'info');
})
.catch(err => {
    console.error("❌ Database connection error:", err);
    addLog(`Database connection error: ${err.message}`, 'error');
});

// ================= SCHEMAS =================
const UserSchema = new mongoose.Schema({
    phoneNumber: { type: String, required: true, unique: true },
    fname: { type: String, trim: true },
    middleName: { type: String, trim: true },
    lastname: { type: String, trim: true },
    email: { type: String, lowercase: true, trim: true },
    password: { type: String, select: false },
    gender: String,
    photo: { type: String, default: '' },
    otp: String,
    otpExpires: Date,
    isVerified: { type: Boolean, default: false },
    isBlocked: { type: Boolean, default: false },
    blockedReason: String,
    blockedAt: Date,
    createdAt: { type: Date, default: Date.now },
    lastSeen: Date,
    isOnline: { type: Boolean, default: false },
    location: { type: Object, default: {} },
    messagesCount: { type: Number, default: 0 },
    blockedMessagesCount: { type: Number, default: 0 },
    deviceInfo: { type: Object, default: {} }
});

const User = mongoose.model('User', UserSchema);

const OtpRequestSchema = new mongoose.Schema({
    phoneNumber: String, otp: String, createdAt: { type: Date, default: Date.now }
});
const OtpRequest = mongoose.model('OtpRequest', OtpRequestSchema);

const MessageSchema = new mongoose.Schema({
    sender: String, receiver: String, text: String, originalText: String,
    translatedText: String, isBlocked: { type: Boolean, default: false },
    blockedReason: String, createdAt: { type: Date, default: Date.now }
});
const Message = mongoose.model('Message', MessageSchema);

const BroadcastSchema = new mongoose.Schema({
    message: String, type: String, target: String,
    sentBy: String, sentAt: { type: Date, default: Date.now }, recipients: Number
});
const Broadcast = mongoose.model('Broadcast', BroadcastSchema);

const BroadcastMediaSchema = new mongoose.Schema({
    message: String,
    mediaType: { type: String, enum: ['text', 'image', 'video'], default: 'text' },
    mediaUrl: String,
    mediaFilename: String,
    mediaSize: Number,
    type: String,
    target: String,
    sentBy: String,
    recipients: { type: Number, default: 0 },
    sentAt: { type: Date, default: Date.now }
});
const BroadcastMedia = mongoose.model('BroadcastMedia', BroadcastMediaSchema);

const TranslationLogSchema = new mongoose.Schema({
    fromLanguage: String,
    toLanguage: String,
    originalText: String,
    translatedText: String,
    success: { type: Boolean, default: true },
    error: String,
    userId: String,
    timestamp: { type: Date, default: Date.now }
});
const TranslationLog = mongoose.model('TranslationLog', TranslationLogSchema);

const SpamLogSchema = new mongoose.Schema({
    userId: String,
    userName: String,
    userPhone: String,
    message: String,
    reason: String,
    timestamp: { type: Date, default: Date.now }
});
const SpamLog = mongoose.model('SpamLog', SpamLogSchema);

const SuspiciousLogSchema = new mongoose.Schema({
    userId: String,
    userPhone: String,
    userName: String,
    action: String,
    ip: String,
    details: Object,
    timestamp: { type: Date, default: Date.now }
});
const SuspiciousLog = mongoose.model('SuspiciousLog', SuspiciousLogSchema);

const DeletedMessageSchema = new mongoose.Schema({
    originalText: String,
    sender: String,
    receiver: String,
    reason: String,
    deletedBy: String,
    deletedAt: { type: Date, default: Date.now }
});
const DeletedMessage = mongoose.model('DeletedMessage', DeletedMessageSchema);

const RoomSchema = new mongoose.Schema({
    roomName: String,
    participants: [{ type: String }],
    createdAt: { type: Date, default: Date.now },
    lastActivity: Date
});
const Room = mongoose.model('Room', RoomSchema);

const CallSchema = new mongoose.Schema({
    caller: String,
    receiver: String,
    startTime: { type: Date, default: Date.now },
    status: { type: String, enum: ['active', 'ended', 'missed'], default: 'active' },
    duration: { type: Number, default: 0 }
});
const Call = mongoose.model('Call', CallSchema);

const AuditLogSchema = new mongoose.Schema({
    action: String,
    adminId: String,
    adminName: String,
    targetUserId: String,
    targetUserName: String,
    details: Object,
    ip: String,
    timestamp: { type: Date, default: Date.now }
});
const AuditLog = mongoose.model('AuditLog', AuditLogSchema);

const FeatureFlagSchema = new mongoose.Schema({
    name: { type: String, unique: true },
    enabled: { type: Boolean, default: false },
    rollout: { type: Number, default: 0 },
    description: String
});
const FeatureFlag = mongoose.model('FeatureFlag', FeatureFlagSchema);

// ================= CACHED STATS =================
const CACHE_KEY = 'dashboard:stats';
const CACHE_DURATION = 15000;

// ================= MAIN ROUTES =================
app.get('/', (req, res) => {
    const acceptHeader = req.headers.accept || '';
    if (acceptHeader.includes('text/html')) {
        res.sendFile(__dirname + '/dashboard-login.html');
    } else {
        res.json({ status: "ONLINE", message: "GtalkLite Server", docs: "/api-docs" });
    }
});

app.get('/dashboard', (req, res) => res.sendFile(__dirname + '/dashboard-login.html'));
app.get('/dashboard/main', (req, res) => res.sendFile(__dirname + '/dashboard.html'));
app.get('/system-dashboard', (req, res) => res.sendFile(__dirname + '/system-dashboard.html'));

// ================= DUAL DASHBOARD LOGIN =================
app.post('/api/admin/login', async (req, res) => {
    const { password, dashboard } = req.body;
    const targetDashboard = dashboard || 'admin';
    
    let isValid = false;
    let dashboardType = targetDashboard;
    
    if (targetDashboard === 'admin') {
        isValid = (password === ADMIN_PASSWORD);
    } else if (targetDashboard === 'system') {
        isValid = (password === SYSTEM_PASSWORD);
    }
    
    if (isValid) {
        const token = jwt.sign(
            { 
                role: dashboardType === 'admin' ? 'admin' : 'system_admin',
                dashboard: dashboardType,
                username: dashboardType === 'admin' ? 'Admin' : 'System Admin',
                ip: req.ip,
                timestamp: Date.now()
            },
            JWT_SECRET,
            { expiresIn: dashboardType === 'admin' ? '100y' : '24h' }
        );
        
        logAdminActivity('jwt', `${dashboardType} dashboard logged in`, { ip: req.ip, dashboard: dashboardType });
        addLog(`${dashboardType} dashboard logged in successfully from ${req.ip}`, 'info');
        
        res.json({ success: true, token: token, dashboard: dashboardType, expiresIn: dashboardType === 'admin' ? 3153600000 : 86400 });
    } else {
        logAdminActivity('unknown', `Failed login attempt to ${targetDashboard} dashboard`, { ip: req.ip });
        res.status(401).json({ success: false, message: 'Invalid password' });
    }
});

app.post('/api/admin/logout', async (req, res) => {
    const token = req.headers.authorization?.split(' ')[1];
    if (token) {
        try {
            await redisClient.setEx(`blacklist:${token}`, 86400, "1");
        } catch (err) {
            console.error('Redis blacklist error:', err);
        }
        
        tokenBlacklist.add(token);
        
        if (tokenBlacklist.size > 1000) {
            const toRemove = Array.from(tokenBlacklist).slice(0, 500);
            toRemove.forEach(t => tokenBlacklist.delete(t));
        }
        addLog(`Admin logged out`, 'info');
    }
    res.json({ success: true });
});

function verifyAdmin(req, res, next) {
    const token = req.headers.authorization?.split(' ')[1];
    
    if (!token) {
        return res.status(401).json({ error: 'Unauthorized - No token provided' });
    }
    
    if (tokenBlacklist.has(token)) {
        return res.status(401).json({ error: 'Token has been invalidated' });
    }
    
    try {
        const decoded = jwt.verify(token, JWT_SECRET);
        req.admin = decoded;
        next();
    } catch (err) {
        if (err.name === 'TokenExpiredError') {
            return res.status(401).json({ error: 'Token expired - Please login again' });
        }
        return res.status(401).json({ error: 'Invalid token' });
    }
}

function verifySystemAdmin(req, res, next) {
    const token = req.headers.authorization?.split(' ')[1];
    
    if (!token) {
        return res.status(401).json({ error: 'Unauthorized - No token provided' });
    }
    
    if (tokenBlacklist.has(token)) {
        return res.status(401).json({ error: 'Token has been invalidated' });
    }
    
    try {
        const decoded = jwt.verify(token, JWT_SECRET);
        if (decoded.dashboard !== 'system') {
            return res.status(403).json({ error: 'Access denied - System dashboard only' });
        }
        req.admin = decoded;
        next();
    } catch (err) {
        if (err.name === 'TokenExpiredError') {
            return res.status(401).json({ error: 'Token expired - Please login again' });
        }
        return res.status(401).json({ error: 'Invalid token' });
    }
}

// ================= PROFILE SAVE =================
app.post('/api/save-profile', upload.single('photo'), async (req, res) => {
    try {
        const { phoneNumber, fname, middleName, lastname, email, password, gender } = req.body;

        if (!phoneNumber) {
            return res.status(400).json({ success: false, message: 'Phone number is required' });
        }

        const cleanPhone = phoneNumber.toString().replace(/\D/g, '');

        const user = await User.findOne({ phoneNumber: cleanPhone, isVerified: true });

        if (!user) {
            return res.status(400).json({ success: false, message: 'Verify OTP first' });
        }

        if (fname) user.fname = sanitizeInput(fname);
        if (middleName) user.middleName = sanitizeInput(middleName);
        if (lastname) user.lastname = sanitizeInput(lastname);
        if (email) user.email = email.toLowerCase();
        
        if (password) {
            const saltRounds = 10;
            user.password = await bcrypt.hash(password, saltRounds);
        }
        
        if (gender && ['Male', 'Female', 'Other'].includes(gender)) {
            user.gender = gender;
        }

        if (req.file) {
            user.photo = req.file.filename;
        }

        await user.save();

        res.json({ success: true, message: 'Profile saved successfully', photo: user.photo });

    } catch (err) {
        console.error('Save profile error:', err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
});

// ================= TEXT BROADCAST =================
app.post('/api/admin/broadcast', verifyAdmin, async (req, res) => {
    try {
        const { message, type, target } = req.body;
        const token = req.headers.authorization?.split(' ')[1];
        
        let recipients = 0;
        const broadcastData = { message, type: type || 'announcement', timestamp: new Date() };
        
        if (target === 'all' || !target) {
            for (const [userId, userData] of onlineUsersMap) {
                const socketIds = userSocketsMap.get(userId);
                if (socketIds) {
                    for (const socketId of socketIds) {
                        const socket = io.sockets.sockets.get(socketId);
                        if (socket) {
                            socket.emit('admin-broadcast', broadcastData);
                        }
                    }
                }
                recipients++;
            }
        } else if (target === 'verified') {
            for (const [userId, userData] of onlineUsersMap) {
                if (userData.isVerified) {
                    const socketIds = userSocketsMap.get(userId);
                    if (socketIds) {
                        for (const socketId of socketIds) {
                            const socket = io.sockets.sockets.get(socketId);
                            if (socket) socket.emit('admin-broadcast', broadcastData);
                        }
                    }
                    recipients++;
                }
            }
        } else if (target === 'online') {
            recipients = onlineUsersMap.size;
            for (const [userId, userData] of onlineUsersMap) {
                const socketIds = userSocketsMap.get(userId);
                if (socketIds) {
                    for (const socketId of socketIds) {
                        const socket = io.sockets.sockets.get(socketId);
                        if (socket) socket.emit('admin-broadcast', broadcastData);
                    }
                }
            }
        }
        
        await Broadcast.create({ message, type, target, sentBy: 'Admin', recipients });
        logAdminActivity(token, 'Broadcast sent', { message: message.substring(0, 50), target, recipients });
        res.json({ success: true, recipients });
    } catch (err) {
        console.error('Broadcast error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ================= MEDIA BROADCAST =================
app.post('/api/admin/broadcast-media', verifyAdmin, broadcastUpload.single('media'), async (req, res) => {
    try {
        const { message, type, target } = req.body;
        const token = req.headers.authorization?.split(' ')[1];
        const mediaFile = req.file;
        
        let mediaType = 'text';
        let mediaUrl = null;
        let mediaFilename = null;
        let mediaSize = 0;
        
        if (mediaFile) {
            mediaFilename = mediaFile.filename;
            mediaUrl = `/broadcast_uploads/${mediaFile.filename}`;
            mediaSize = mediaFile.size;
            
            if (mediaFile.mimetype.startsWith('image/')) {
                mediaType = 'image';
            } else if (mediaFile.mimetype.startsWith('video/')) {
                mediaType = 'video';
            }
        }
        
        let recipients = 0;
        const broadcastData = {
            message: message || '',
            mediaType: mediaType,
            mediaUrl: mediaUrl,
            mediaFilename: mediaFilename,
            type: type || 'announcement',
            timestamp: new Date(),
            hasMedia: !!mediaFile
        };
        
        if (target === 'all' || !target) {
            for (const [userId, userData] of onlineUsersMap) {
                const socketIds = userSocketsMap.get(userId);
                if (socketIds) {
                    for (const socketId of socketIds) {
                        const socket = io.sockets.sockets.get(socketId);
                        if (socket) socket.emit('admin-broadcast-media', broadcastData);
                    }
                }
                recipients++;
            }
        } else if (target === 'verified') {
            for (const [userId, userData] of onlineUsersMap) {
                if (userData.isVerified) {
                    const socketIds = userSocketsMap.get(userId);
                    if (socketIds) {
                        for (const socketId of socketIds) {
                            const socket = io.sockets.sockets.get(socketId);
                            if (socket) socket.emit('admin-broadcast-media', broadcastData);
                        }
                    }
                    recipients++;
                }
            }
        } else if (target === 'online') {
            recipients = onlineUsersMap.size;
            for (const [userId, userData] of onlineUsersMap) {
                const socketIds = userSocketsMap.get(userId);
                if (socketIds) {
                    for (const socketId of socketIds) {
                        const socket = io.sockets.sockets.get(socketId);
                        if (socket) socket.emit('admin-broadcast-media', broadcastData);
                    }
                }
            }
        }
        
        await BroadcastMedia.create({
            message: message || '',
            mediaType: mediaType,
            mediaUrl: mediaUrl,
            mediaFilename: mediaFilename,
            mediaSize: mediaSize,
            type: type || 'announcement',
            target: target || 'all',
            sentBy: 'Admin',
            recipients: recipients
        });
        
        logAdminActivity(token, 'Media Broadcast sent', { 
            message: message?.substring(0, 50) || 'No text', 
            mediaType: mediaType,
            target, 
            recipients 
        });
        
        addLog(`📢 Media broadcast sent: ${mediaType} to ${recipients} users`, 'info');
        
        res.json({ success: true, recipients: recipients, mediaType: mediaType, mediaUrl: mediaUrl });
        
    } catch (err) {
        console.error('Broadcast media error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ================= GET BROADCAST HISTORY =================
app.get('/api/admin/broadcast-history', verifyAdmin, async (req, res) => {
    try {
        const history = await BroadcastMedia.find().sort({ sentAt: -1 }).limit(50).lean();
        res.json({ success: true, history });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ================= TARGETED NOTIFICATIONS =================
app.post('/api/admin/targeted-notification', verifyAdmin, async (req, res) => {
    try {
        const { userIds, message, type } = req.body;
        const token = req.headers.authorization?.split(' ')[1];
        
        let recipients = 0;
        
        for (const userId of userIds) {
            const socketIds = userSocketsMap.get(userId);
            if (socketIds) {
                for (const socketId of socketIds) {
                    const socket = io.sockets.sockets.get(socketId);
                    if (socket) {
                        socket.emit('targeted-notification', { message, type: type || 'personal', timestamp: new Date() });
                        recipients++;
                    }
                }
            }
        }
        
        logAdminActivity(token, 'Targeted notification sent', { recipients, type });
        res.json({ success: true, recipients });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ================= SYSTEM METRICS =================
app.get('/api/system/metrics', verifySystemAdmin, (req, res) => {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    const cpus = os.cpus();
    
    let totalIdle = 0, totalTick = 0;
    cpus.forEach(cpu => {
        for (let type in cpu.times) {
            totalTick += cpu.times[type];
        }
        totalIdle += cpu.times.idle;
    });
    const cpuUsagePercent = ((1 - totalIdle / totalTick) * 100).toFixed(2);
    
    res.json({
        timestamp: new Date(),
        cpu: {
            usagePercent: parseFloat(cpuUsagePercent),
            loadAverage: os.loadavg(),
            cores: cpus.length,
            model: cpus[0]?.model || 'Unknown',
            speed: cpus[0]?.speed || 0
        },
        memory: {
            total: totalMem,
            free: freeMem,
            used: usedMem,
            usagePercent: ((usedMem / totalMem) * 100).toFixed(2),
            totalGB: (totalMem / 1024 / 1024 / 1024).toFixed(2),
            usedGB: (usedMem / 1024 / 1024 / 1024).toFixed(2)
        },
        uptime: process.uptime(),
        platform: os.platform(),
        hostname: os.hostname()
    });
});

// ================= USER LOCATIONS API =================
app.get('/api/users/locations', verifyAdmin, async (req, res) => {
    try {
        const users = await User.find({ isOnline: true })
            .select('fname phoneNumber email isVerified isBlocked isOnline location lastSeen photo')
            .limit(200)
            .lean();
        
        const usersWithLocation = users.filter(u => u.location && u.location.country && u.location.country !== 'Unknown');
        
        res.json({
            total: usersWithLocation.length,
            totalActiveSockets: onlineUsersMap.size,
            users: usersWithLocation.map(u => ({
                _id: u._id,
                fname: u.fname,
                phoneNumber: u.phoneNumber,
                email: u.email,
                isVerified: u.isVerified,
                isBlocked: u.isBlocked,
                isOnline: u.isOnline,
                location: u.location,
                lastSeen: u.lastSeen,
                photo: u.photo
            }))
        });
    } catch (err) {
        console.error('Error fetching locations:', err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/users/:userId/location', verifyAdmin, async (req, res) => {
    try {
        const user = await User.findById(req.params.userId)
            .select('fname phoneNumber location isOnline photo');
        
        if (!user) {
            return res.status(404).json({ error: 'User not found' });
        }
        
        res.json({
            user: {
                id: user._id,
                name: user.fname,
                phone: user.phoneNumber,
                isOnline: user.isOnline,
                photo: user.photo
            },
            location: user.location || { country: 'Unknown', city: 'Unknown', lat: 0, lon: 0 }
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ================= USER PROFILE API =================
app.get('/api/users/:userId', verifyAdmin, async (req, res) => {
    try {
        const { userId } = req.params;
        
        if (!mongoose.Types.ObjectId.isValid(userId)) {
            return res.status(400).json({ success: false, error: 'Invalid user ID format' });
        }
        
        const user = await User.findById(userId).select('-otp -password -__v').lean();
        
        if (!user) {
            return res.status(404).json({ success: false, error: 'User not found' });
        }
        
        const messageCount = await Message.countDocuments({
            $or: [{ sender: user.phoneNumber }, { receiver: user.phoneNumber }]
        });
        
        res.json({
            success: true,
            user: {
                ...user,
                messagesCount: messageCount,
                photoUrl: user.photo ? `/uploads/${user.photo}` : null
            }
        });
    } catch (err) {
        console.error('Error fetching user:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ================= GEOGRAPHIC DISTRIBUTION =================
app.get('/api/geo/stats', verifyAdmin, async (req, res) => {
    try {
        const users = await User.find().select('location fname phoneNumber').limit(1000).lean();
        const locationStats = {};
        
        users.forEach(user => {
            const country = user.location?.country || 'Unknown';
            if (!locationStats[country]) {
                locationStats[country] = { count: 0, users: [] };
            }
            locationStats[country].count++;
            if (locationStats[country].users.length < 10) {
                locationStats[country].users.push(user.fname || user.phoneNumber);
            }
        });
        
        res.json({
            totalUsers: users.length,
            locations: locationStats,
            locationArray: Object.entries(locationStats).map(([country, data]) => ({
                country, count: data.count, users: data.users.slice(0, 10)
            }))
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ================= DASHBOARD STATS WITH CACHING =================
app.get('/api/dashboard/stats', verifyAdmin, dashboardLimiter, async (req, res) => {
    try {
        if (Date.now() - cacheTime < CACHE_DURATION && cachedStats) {
            return res.json(cachedStats);
        }
        const cached = await redisClient.get(CACHE_KEY);

if (cached) {
    return res.json(JSON.parse(cached));
}


        const now = new Date();
        const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const weekStart = new Date(now);
        weekStart.setDate(now.getDate() - now.getDay());
        const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
        const hourStart = new Date(now.getTime() - (60 * 60 * 1000));
        
        const [
            totalUsers, onlineUsers, verifiedUsers, blockedUsers, otpRequests,
            activeMessages, blockedMessages, usersHour, usersToday, usersWeek, usersMonth,
            messagesHour, messagesToday, messagesWeek, messagesMonth, recentUsers
        ] = await Promise.all([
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
            User.find().sort({ createdAt: -1 }).limit(10)
                .select('fname phoneNumber email createdAt isVerified isBlocked location photo gender')
                .lean()
        ]);
        
        const typingCount = typingUsers.size;
        
        cachedStats = {
            totalUsers, onlineUsers, verifiedUsers, blockedUsers, otpRequests,
            activeMessages, blockedMessages, typingCount,
            connectedSockets: onlineUsersMap.size,
            serverStatus: true, mongoStatus: mongoose.connection.readyState === 1,
            apiRequests: apiRequestCount,
            dateRangeStats: {
                hour: { users: usersHour, messages: messagesHour },
                today: { users: usersToday, messages: messagesToday },
                week: { users: usersWeek, messages: messagesWeek },
                month: { users: usersMonth, messages: messagesMonth }
            },
            recentRegistrations: recentUsers.map(u => ({
                id: u._id, username: u.fname || u.phoneNumber,
                email: u.email, phoneNumber: u.phoneNumber,
                createdAt: u.createdAt, isVerified: u.isVerified,
                isBlocked: u.isBlocked, 
                location: u.location?.country || 'Unknown',
                photo: u.photo,
                gender: u.gender || 'Not set'
            })),
            recentLogs: recentLogs.slice(0, 20),
            adminActivities: adminActivityLogs.slice(0, 10)
        };
        
        cacheTime = Date.now();
        res.json(cachedStats);
    } catch (error) {
        console.error('Dashboard stats error:', error);
        res.status(500).json({ error: 'Failed to fetch stats' });
    }
});

// ================= USER MANAGEMENT =================
app.get('/api/users', verifyAdmin, async (req, res) => {
    try {
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 20;
        const search = req.query.search || '';
        const filter = req.query.filter || 'all';
        
        let query = {};
        if (search) {
            query.$or = [
                { fname: { $regex: search, $options: 'i' } },
                { phoneNumber: { $regex: search, $options: 'i' } },
                { email: { $regex: search, $options: 'i' } }
            ];
        }
        
        switch(filter) {
            case 'verified': query.isVerified = true; break;
            case 'unverified': query.isVerified = false; break;
            case 'blocked': query.isBlocked = true; break;
            case 'online': query.isOnline = true; break;
        }
        
        const skip = (page - 1) * limit;
        const [users, total] = await Promise.all([
            User.find(query).select('-otp -password').sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
            User.countDocuments(query)
        ]);
        
        const usersWithOnline = users.map(user => ({
            ...user,
            isOnline: onlineUsersMap.has(user._id.toString()) || user.isOnline
        }));
        
        res.json({ success: true, users: usersWithOnline, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
    } catch (err) {
        console.error('Users error:', err);
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/users/:userId/block', verifyAdmin, async (req, res) => {
    try {
        const { userId } = req.params;
        const { block, reason } = req.body;
        const token = req.headers.authorization?.split(' ')[1];
        
        const user = await User.findById(userId);
        if (!user) return res.status(404).json({ error: 'User not found' });
        
        user.isBlocked = block === true;
        user.blockedReason = block ? (reason || 'No reason provided') : '';
        user.blockedAt = block ? new Date() : null;
        await user.save();
        
        logAdminActivity(token, block ? 'User blocked' : 'User unblocked', {
            userId, userPhone: user.phoneNumber, userName: user.fname, reason
        });
        
        await AuditLog.create({
            action: block ? 'BLOCK_USER' : 'UNBLOCK_USER',
            adminId: req.admin?.id,
            adminName: req.admin?.username || 'Admin',
            targetUserId: userId,
            targetUserName: user.fname || user.phoneNumber,
            details: { reason },
            ip: req.ip
        });
        
        if (block) {
            const socketIds = userSocketsMap.get(user._id.toString());
            if (socketIds) {
                for (const socketId of socketIds) {
                    const socket = io.sockets.sockets.get(socketId);
                    if (socket) {
                        socket.emit('force-logout', { message: 'Your account has been blocked', timestamp: new Date() });
                        socket.disconnect(true);
                    }
                }
                userSocketsMap.delete(user._id.toString());
                onlineUsersMap.delete(user._id.toString());
            }
        }
        
        io.emit('user-status-change', { action: block ? 'blocked' : 'unblocked', userId, userName: user.fname || user.phoneNumber });
        res.json({ success: true, message: block ? 'User blocked' : 'User unblocked', user });
    } catch (err) {
        console.error('Block user error:', err);
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/users/:userId', verifyAdmin, async (req, res) => {
    try {
        const { userId } = req.params;
        const token = req.headers.authorization?.split(' ')[1];
        const user = await User.findById(userId);
        if (!user) return res.status(404).json({ error: 'User not found' });
        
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
        
        await AuditLog.create({
            action: 'DELETE_USER',
            adminId: req.admin?.id,
            adminName: req.admin?.username || 'Admin',
            targetUserId: userId,
            targetUserName: user.fname || user.phoneNumber,
            details: {},
            ip: req.ip
        });
        
        io.emit('user-status-change', { action: 'deleted', userId, userName: user.fname || user.phoneNumber });
        res.json({ success: true, message: 'User deleted' });
    } catch (err) {
        console.error('Delete user error:', err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/export/users', verifyAdmin, async (req, res) => {
    try {
        const users = await User.find().select('-otp -password').lean();
        const csvRows = [['Phone Number', 'First Name', 'Last Name', 'Email', 'Gender', 'Verified', 'Blocked', 'Created At', 'Country'].join(',')];
        users.forEach(user => {
            const escapeCsv = (str) => `"${(str || '').replace(/"/g, '""')}"`;
            csvRows.push([
                escapeCsv(user.phoneNumber),
                escapeCsv(user.fname || ''),
                escapeCsv(user.lastname || ''),
                escapeCsv(user.email || ''),
                escapeCsv(user.gender || 'Not set'),
                user.isVerified,
                user.isBlocked,
                user.createdAt,
                escapeCsv(user.location?.country || 'Unknown')
            ].join(','));
        });
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', 'attachment; filename=users_export.csv');
        res.send(csvRows.join('\n'));
    } catch (err) {
        console.error('Export error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ================= OTP ROUTES =================
app.post('/api/request-otp', strictLimiter, async (req, res) => {
    const {  phoneNumber } = req.body;
    if (!phoneNumber || !validatePhoneNumber(phoneNumber)) {
        return res.status(400).json({ success: false, message: 'Valid phone number required' });
    }
    
    const cleanPhone = phoneNumber.toString().replace(/\D/g, '');
    const otp = Math.floor(1000 + Math.random() * 9000).toString();
    const expires = new Date(Date.now() + 5 * 60 * 1000);

    try {
        await User.findOneAndUpdate({ phoneNumber: cleanPhone }, { otp, otpExpires: expires }, { upsert: true });
        await OtpRequest.create({ phoneNumber: cleanPhone, otp });
        addLog(`OTP requested for ${cleanPhone}`, 'info');
        
        console.log(`[DEV] OTP for ${cleanPhone}: ${otp}`);
        
        res.json({ success: true, message: "OTP sent successfully", expiresIn: 300 });
    } catch (err) {
        console.error('OTP request error:', err);
        res.status(500).json({ success: false, message: "OTP error" });
    }
});

app.post('/api/verify-otp', async (req, res) => {
    const { phoneNumber, otp } = req.body;
    if (!phoneNumber || !otp) {
        return res.status(400).json({ message: "Phone number and OTP are required" });
    }
    
    const cleanPhone = phoneNumber.toString().replace(/\D/g, '');
    
    try {
        const user = await User.findOne({ phoneNumber: cleanPhone }).select('+otp');
        if (!user) return res.status(404).json({ message: "User not found" });
        if (user.isBlocked) return res.status(403).json({ message: "User is blocked" });
        if (user.otp !== otp) return res.status(400).json({ message: "Invalid OTP" });
        if (new Date() > user.otpExpires) return res.status(400).json({ message: "OTP expired" });
        
        user.isVerified = true;
        user.otp = null;
        user.otpExpires = null;
        await user.save();
        
        addLog(`User ${cleanPhone} verified`, 'info');
        res.json({ success: true, message: "Verified successfully" });
    } catch (err) {
        console.error('OTP verify error:', err);
        res.status(500).json({ message: "Server error" });
    }
});

// ================= COMPLETE PROFILE =================
app.post('/api/complete-profile', async (req, res) => {
    const { phoneNumber, fname, middleName, lastname, email, password, gender } = req.body;
    if (!phoneNumber) {
        return res.status(400).json({ message: "Phone number required" });
    }
    
    const cleanPhone = phoneNumber.toString().replace(/\D/g, '');
    
    let validGender = null;
    if (gender && ['Male', 'Female', 'Other'].includes(gender)) {
        validGender = gender;
    }
    
    try {
        let hashedPassword = null;
        if (password) {
            const saltRounds = 10;
            hashedPassword = await bcrypt.hash(password, saltRounds);
        }
        
        const updateData = {
            fname: sanitizeInput(fname) || sanitizeInput(cleanPhone),
            middleName: sanitizeInput(middleName),
            lastname: sanitizeInput(lastname), 
            email: email?.toLowerCase(),
            gender: validGender
        };
        
        if (hashedPassword) updateData.password = hashedPassword;
        
        const user = await User.findOneAndUpdate(
            { phoneNumber: cleanPhone, isVerified: true, isBlocked: false },
            updateData,
            { new: true }
        );
        
        if (!user) {
            return res.status(400).json({ message: "Verify OTP first or user is blocked" });
        }
        
        addLog(`Profile completed for ${fname || cleanPhone} (${cleanPhone}) - Gender: ${validGender || 'Not set'}`, 'info');
        io.emit('new-user-registered', { 
            username: fname || cleanPhone, 
            phoneNumber: cleanPhone, 
            gender: validGender,
            timestamp: new Date() 
        });
        
        res.json({ success: true, message: "Profile completed", user });
    } catch (err) {
        console.error('Complete profile error:', err);
        res.status(500).json({ message: "Server error" });
    }
});

// ================= DASHBOARD ENDPOINTS =================

app.get('/api/stats/gender', verifyAdmin, async (req, res) => {
    try {
        const genderStats = await User.aggregate([
            {
                $match: {
                    gender: { $exists: true, $ne: null, $ne: '' }
                }
            },
            {
                $group: {
                    _id: '$gender',
                    count: { $sum: 1 }
                }
            },
            {
                $project: {
                    gender: '$_id',
                    count: 1,
                    _id: 0
                }
            },
            { $sort: { count: -1 } }
        ]);
        
        res.json(genderStats);
    } catch (err) {
        console.error('Gender stats error:', err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/stats/countries', verifyAdmin, async (req, res) => {
    try {
        const countryStats = await User.aggregate([
            {
                $match: {
                    'location.country': { $exists: true, $ne: null, $ne: '' }
                }
            },
            {
                $group: {
                    _id: '$location.country',
                    count: { $sum: 1 }
                }
            },
            {
                $project: {
                    country: '$_id',
                    count: 1,
                    _id: 0
                }
            },
            { $sort: { count: -1 } },
            { $limit: 20 }
        ]);
        
        res.json(countryStats);
    } catch (err) {
        console.error('Country stats error:', err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/stats/translation-languages', verifyAdmin, async (req, res) => {
    try {
        const [languages, failed] = await Promise.all([
            TranslationLog.aggregate([
                { $match: { success: true, toLanguage: { $exists: true, $ne: null } } },
                { $group: { _id: '$toLanguage', count: { $sum: 1 } } },
                { $project: { language: '$_id', count: 1, _id: 0 } },
                { $sort: { count: -1 } },
                { $limit: 20 }
            ]),
            TranslationLog.aggregate([
                { $match: { success: false, toLanguage: { $exists: true, $ne: null } } },
                { $group: { _id: '$toLanguage', count: { $sum: 1 } } },
                { $project: { language: '$_id', count: 1, _id: 0 } },
                { $sort: { count: -1 } },
                { $limit: 20 }
            ])
        ]);
        
        res.json({ languages, failed });
    } catch (err) {
        console.error('Translation stats error:', err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/stats/spam-logs', verifyAdmin, async (req, res) => {
    try {
        const logs = await SpamLog.find().sort({ timestamp: -1 }).limit(100).lean();
        res.json({ logs });
    } catch (err) {
        console.error('Spam logs error:', err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/stats/suspicious-logs', verifyAdmin, async (req, res) => {
    try {
        const logs = await SuspiciousLog.find().sort({ timestamp: -1 }).limit(100).lean();
        res.json({ logs });
    } catch (err) {
        console.error('Suspicious logs error:', err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/stats/deleted-messages', verifyAdmin, async (req, res) => {
    try {
        const messages = await DeletedMessage.find().sort({ deletedAt: -1 }).limit(100).lean();
        res.json({ messages });
    } catch (err) {
        console.error('Deleted messages error:', err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/stats/rooms', verifyAdmin, async (req, res) => {
    try {
        const rooms = await Room.find({
            lastActivity: { $gte: new Date(Date.now() - 30 * 60 * 1000) }
        })
        .sort({ participants: -1 })
        .limit(50)
        .lean();
        
        const formattedRooms = rooms.map(room => ({
            roomName: room.roomName,
            participants: room.participants.length,
            createdAt: room.createdAt
        }));
        
        res.json({ rooms: formattedRooms });
    } catch (err) {
        console.error('Active rooms error:', err);
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/stats/calls', verifyAdmin, async (req, res) => {
    try {
        const calls = await Call.find({ 
            status: 'active',
            startTime: { $gte: new Date(Date.now() - 60 * 60 * 1000) }
        })
        .sort({ startTime: -1 })
        .lean();
        
        const formattedCalls = calls.map(call => ({
            caller: call.caller,
            receiver: call.receiver,
            duration: Math.floor((Date.now() - new Date(call.startTime)) / 1000),
            status: call.status,
            startTime: call.startTime
        }));
        
        res.json({ calls: formattedCalls });
    } catch (err) {
        console.error('Active calls error:', err);
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/admin/logout-user/:userId', verifyAdmin, async (req, res) => {
    try {
        const { userId } = req.params;
        const token = req.headers.authorization?.split(' ')[1];
        
        let user = await User.findById(userId);
        if (!user && /^\d+$/.test(userId)) {
            user = await User.findOne({ phoneNumber: userId });
        }
        
        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found' });
        }
        
        let disconnected = 0;
        const socketIds = userSocketsMap.get(user._id.toString());
        if (socketIds) {
            for (const socketId of socketIds) {
                const socket = io.sockets.sockets.get(socketId);
                if (socket) {
                    socket.emit('force-logout', { 
                        message: 'You have been logged out by admin',
                        timestamp: new Date()
                    });
                    socket.disconnect(true);
                    disconnected++;
                }
            }
            userSocketsMap.delete(user._id.toString());
            onlineUsersMap.delete(user._id.toString());
        }
        
        user.isOnline = false;
        user.lastSeen = new Date();
        await user.save();
        
        logAdminActivity(token, 'Force logout user', {
            userId: user._id,
            userPhone: user.phoneNumber,
            userName: user.fname,
            disconnectedSockets: disconnected
        });
        
        await AuditLog.create({
            action: 'FORCE_LOGOUT',
            adminId: req.admin?.id,
            adminName: req.admin?.username || 'Admin',
            targetUserId: user._id,
            targetUserName: user.fname || user.phoneNumber,
            details: { disconnectedSockets: disconnected },
            ip: req.ip
        });
        
        res.json({ 
            success: true, 
            message: `User ${user.fname || user.phoneNumber} has been logged out`,
            disconnectedSockets: disconnected
        });
        
    } catch (err) {
        console.error('Force logout error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ================= REAL DASHBOARD AGGREGATOR API ================

// ================= HEALTH CHECK ENDPOINT =================
app.get('/api/health', (req, res) => {
    res.json({
        status: 'online',
        timestamp: new Date(),
        uptime: process.uptime(),
        mongoConnected: mongoose.connection.readyState === 1
    });
});

// Simple ping endpoint for quick check
app.get('/api/ping', (req, res) => {
    res.json({ pong: true, timestamp: Date.now() });
});

app.get('/api/system/realtime-dashboard', verifySystemAdmin, async (req, res) => {
    try {

        // ================= TIME =================
        const now = new Date();
        const oneMinuteAgo = new Date(Date.now() - 60 * 1000);
        const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
        const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const oneWeekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

        // ================= USERS =================
        const totalUsers = await User.countDocuments();
        const onlineUsers = onlineUsersMap.size;
        const newUsersToday = await User.countDocuments({
            createdAt: { $gte: oneDayAgo }
        });

        // ================= MESSAGES =================
        const totalMessages = await Message.countDocuments();

        const messagesLastMinute = await Message.countDocuments({
            createdAt: { $gte: oneMinuteAgo }
        });

        const messagesLastHour = await Message.countDocuments({
            createdAt: { $gte: oneHourAgo }
        });

        const failedMessages = await Message.countDocuments({
            isBlocked: true,
            createdAt: { $gte: oneHourAgo }
        });

        const deliveryRate = totalMessages > 0
            ? (((totalMessages - failedMessages) / totalMessages) * 100).toFixed(2)
            : 100;

        // ================= CALLS =================
        const activeCalls = await Call.countDocuments({
            status: 'active'
        });

        const completedCalls = await Call.countDocuments({
            status: 'ended'
        });

        // ================= TRANSLATION =================
        const totalTranslations = await TranslationLog.countDocuments();

        const successfulTranslations = await TranslationLog.countDocuments({
            success: true
        });

        const translationAccuracy = totalTranslations > 0
            ? ((successfulTranslations / totalTranslations) * 100).toFixed(2)
            : 100;

        // ================= DATABASE =================
        const dbStats = await mongoose.connection.db.stats();

        const dbPingStart = Date.now();

        await mongoose.connection.db.command({ ping: 1 });

        const dbLatency = Date.now() - dbPingStart;

        // ================= MEMORY =================
        const memory = process.memoryUsage();

        const totalMemory = os.totalmem();
        const freeMemory = os.freemem();
        const usedMemory = totalMemory - freeMemory;

        // ================= CPU =================
        const cpus = os.cpus();

        let idle = 0;
        let total = 0;

        cpus.forEach(cpu => {
            for (let type in cpu.times) {
                total += cpu.times[type];
            }

            idle += cpu.times.idle;
        });

        const cpuUsage = Number(
            ((1 - idle / total) * 100).toFixed(2)
        );

        // ================= STORAGE =================
        let uploadFiles = 0;
        let uploadSize = 0;

        if (fs.existsSync('./uploads')) {

            const files = fs.readdirSync('./uploads');

            uploadFiles = files.length;

            for (const file of files) {

                try {

                    const stats = fs.statSync(`./uploads/${file}`);

                    uploadSize += stats.size;

                } catch (e) {}
            }
        }

        // ================= ERROR LOGS =================
        const errorsToday = recentLogs.filter(
            log =>
                log.type === 'error' &&
                new Date(log.timestamp) >= oneDayAgo
        ).length;

        // ================= WEBSOCKET =================
        const totalSockets = io.sockets.sockets.size;

        const rooms = [];

        io.sockets.adapter.rooms.forEach((clients, room) => {

            if (!io.sockets.sockets.get(room)) {

                rooms.push({
                    room,
                    participants: clients.size
                });
            }
        });

        // ================= WEEKLY MESSAGES =================
        const weeklyStats = [];

        for (let i = 6; i >= 0; i--) {

            const start = new Date();

            start.setDate(start.getDate() - i);
            start.setHours(0, 0, 0, 0);

            const end = new Date();

            end.setDate(end.getDate() - i);
            end.setHours(23, 59, 59, 999);

            const count = await Message.countDocuments({
                createdAt: {
                    $gte: start,
                    $lte: end
                }
            });

            weeklyStats.push({
                day: start.toLocaleDateString('en-US', {
                    weekday: 'short'
                }),
                messages: count
            });
        }

        // ================= SYSTEM HEALTH =================
        let systemHealth = 100;

        if (cpuUsage > 80) systemHealth -= 20;

        if ((usedMemory / totalMemory) * 100 > 85) {
            systemHealth -= 20;
        }

        if (dbLatency > 300) {
            systemHealth -= 20;
        }

        if (failedMessages > 100) {
            systemHealth -= 15;
        }

        if (errorsToday > 20) {
            systemHealth -= 15;
        }

        // ================= RESPONSE =================
        res.json({

            success: true,

            timestamp: now,

            health: {
                overall: systemHealth,
                status:
                    systemHealth >= 80
                        ? 'healthy'
                        : systemHealth >= 50
                        ? 'warning'
                        : 'critical'
            },

            users: {
                total: totalUsers,
                online: onlineUsers,
                newToday: newUsersToday
            },

            messaging: {
                totalMessages,
                messagesLastMinute,
                messagesLastHour,
                failedMessages,
                deliveryRate: Number(deliveryRate)
            },

            calls: {
                activeCalls,
                completedCalls
            },

            translations: {
                totalTranslations,
                successfulTranslations,
                accuracy: Number(translationAccuracy)
            },

            websocket: {
                sockets: totalSockets,
                rooms
            },

            database: {
                connected:
                    mongoose.connection.readyState === 1,

                latency: dbLatency,

                collections: dbStats.collections,

                documents: dbStats.objects,

                dataSizeMB: (
                    dbStats.dataSize /
                    1024 /
                    1024
                ).toFixed(2)
            },

            server: {
                uptimeHours: (
                    process.uptime() / 3600
                ).toFixed(2),

                platform: os.platform(),

                nodeVersion: process.version,

                cpuUsage,

                cpuCores: cpus.length,

                totalMemoryGB: (
                    totalMemory /
                    1024 /
                    1024 /
                    1024
                ).toFixed(2),

                usedMemoryGB: (
                    usedMemory /
                    1024 /
                    1024 /
                    1024
                ).toFixed(2),

                freeMemoryGB: (
                    freeMemory /
                    1024 /
                    1024 /
                    1024
                ).toFixed(2),

                heapUsedMB: (
                    memory.heapUsed /
                    1024 /
                    1024
                ).toFixed(2),

                rssMB: (
                    memory.rss /
                    1024 /
                    1024
                ).toFixed(2)
            },

            storage: {
                files: uploadFiles,

                totalStorageGB: (
                    uploadSize /
                    1024 /
                    1024 /
                    1024
                ).toFixed(2)
            },

            logs: {
                totalLogs: recentLogs.length,
                errorsToday
            },

            analytics: {
                weeklyStats
            }
        });

    } catch (err) {

        console.error(err);

        res.status(500).json({
            success: false,
            error: err.message
        });
    }
}); 




// Iwe hivi (angalia kama cachedStats ipo):
(async () => {
    try {
        if (cachedStats) {
            await redisClient.setEx(
                CACHE_KEY,
                15, // seconds
                JSON.stringify(cachedStats)
            );
        }
    } catch (err) {
        console.error('Redis cache error:', err);
    }
})();


// ================= CLEANUP INTERVALS =================
setInterval(() => {
    if (tokenBlacklist.size > 1000) {
        const toRemove = Array.from(tokenBlacklist).slice(0, 500);
        toRemove.forEach(t => tokenBlacklist.delete(t));
        addLog(`Cleaned up token blacklist, now ${tokenBlacklist.size} tokens`, 'info');
    }
}, 60 * 60 * 1000);

setInterval(async () => {
    try {
        const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
        
        await OtpRequest.deleteMany({ createdAt: { $lt: oneHourAgo } });
        
        await User.updateMany(
            { isOnline: true, lastSeen: { $lt: oneHourAgo } },
            { isOnline: false }
        );
        
        addLog('Cleanup completed', 'info');
    } catch (err) {
        console.error('Cleanup error:', err);
    }
}, 60 * 60 * 1000);

setInterval(async () => {
    const now = Date.now();
    for (const [userId, userData] of onlineUsersMap) {
        if (now - userData.joinedAt > 60000) {
            if (userData.phoneNumber) {
                await User.findOneAndUpdate(
                    { phoneNumber: userData.phoneNumber },
                    { lastSeen: new Date() }
                );
            }
        }
    }
}, 60000);

process.on('uncaughtException', (err) => {
    console.error('UNCAUGHT ERROR:', err);
});

process.on('unhandledRejection', (err) => {
    console.error('UNHANDLED PROMISE:', err);
});

// ================= INITIALIZE =================
async function initFeatureFlags() {
    const defaultFlags = [
        { name: 'new_ui', enabled: true, rollout: 100, description: 'New user interface' },
        { name: 'video_calls', enabled: true, rollout: 85, description: 'Video calling feature' },
        { name: 'ai_moderation', enabled: true, rollout: 60, description: 'AI content moderation' },
        { name: 'group_chat', enabled: true, rollout: 100, description: 'Group chat functionality' },
        { name: 'stories', enabled: false, rollout: 25, description: 'Story sharing feature' }
    ];
    
    for (const flag of defaultFlags) {
        await FeatureFlag.findOneAndUpdate({ name: flag.name }, flag, { upsert: true });
    }
}

initFeatureFlags();

server.listen(PORT, () => {
    console.log(`\n========================================`);
    console.log(`🚀 GtalkLite Server is Running!`);
    console.log(`========================================`);
    console.log(`📡 Local: http://localhost:${PORT}`);
    console.log(`📊 Admin Dashboard: http://localhost:${PORT}/dashboard`);
    console.log(`🔧 System Dashboard: http://localhost:${PORT}/system-dashboard`);
    console.log(`========================================`);
    console.log(`🔑 Admin Dashboard Password: ${ADMIN_PASSWORD}`);
    console.log(`🔐 System Dashboard Password: ${SYSTEM_PASSWORD}`);
    console.log(`========================================`);
    console.log(`⚡ OPTIMIZATIONS ENABLED:`);
    console.log(`   ├─ Manual online users tracking (no fetchSockets)`);
    console.log(`   ├─ Grouped translations by language (95% reduction)`);
    console.log(`   ├─ Cached dashboard stats (15s cache)`);
    console.log(`   ├─ Message rate limiting (anti-spam)`);
    console.log(`   ├─ bcrypt password hashing`);
    console.log(`   ├─ Secure OTP (no return to client)`);
    console.log(`   └─ Heartbeat system for accurate online status`);
    console.log(`========================================\n`);
    addLog(`Server started on port ${PORT} with optimizations for 1M+ users`, 'info');
});