// ============================================================
//  config.js  —  Usanidi wa Mazingira yote ya GtalkLite
//  Inashikilia: DB, Redis, Firebase, JWT, CORS, Helmet, Multer, Rate Limiters
//  Inatoa: app, server, io, redisClient, mongoose, vitu vya usanidi
// ============================================================

require('dotenv').config();
const path = require('path');
const fs = require('fs');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const mongoose = require('mongoose');
const http = require('http');
const { Server } = require('socket.io');
const rateLimit = require('express-rate-limit');
const cookieParser = require('cookie-parser');
const multer = require('multer');

const { createClient } = require('redis');

// ================= PORT & APP INITIALIZATION =================
const app = express();
app.get('/logo.jpeg', (req, res) => {
    res.sendFile(require('path').join(__dirname, 'logo.jpeg'));
});
app.set('trust proxy', 1);
const server = http.createServer(app);

const PORT = process.env.PORT || 4091;

// ================= ALLOWED ORIGINS =================
const ALLOWED_ORIGINS = [...new Set([
    'https://gtalklite.app',
    'https://www.gtalklite.app',
    'https://gtalklite.ngongonaledeodath.workers.dev',
    ...(process.env.ALLOWED_ORIGINS || 'http://localhost:3000,http://localhost:4091').split(',')
].map(o => o.trim().replace(/\/$/, '')).filter(Boolean))];
// ================= SOCKET.IO INITIALIZATION =================
const io = new Server(server, {
    cors: { origin: ALLOWED_ORIGINS, credentials: true },
    transports: ['websocket', 'polling']
});

// ================= REDIS CONNECTION =================
const redisClient = createClient({
    url: process.env.REDIS_URL || 'redis://127.0.0.1:6379'
});

redisClient.on('error', err => {
    console.error('Redis Error:', err.message);
});

if (process.env.REDIS_URL) {
    redisClient.connect()
        .then(() => console.log('✅ Redis Connected'))
        .catch(e => console.error('Redis connect failed:', e.message));
} else {
    console.warn('⚠️ REDIS_URL not set. Running without Redis.');
}

// ================= MONGODB CONNECTION =================
mongoose.connect(process.env.MONGODB_URI || process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/gtalklite', {
    maxPoolSize: 100,
    minPoolSize: 10,
    socketTimeoutMS: 45000,
    serverSelectionTimeoutMS: 5000,
    connectTimeoutMS: 10000,
    family: 4
})
.then(() => {
    console.log("✅ MongoDB connected successfully");
})
.catch(err => {
    console.error("❌ Database connection error:", err);
    process.exit(1);
});

mongoose.connection.on('connected', () => {
    console.log('✅ Mongoose connected to MongoDB');
});

mongoose.connection.on('error', (err) => {
    console.error('❌ Mongoose connection error:', err);
});

mongoose.connection.on('disconnected', () => {
    console.log('⚠️ Mongoose disconnected from MongoDB');
});

// ================= DATABASE QUERY-TIME TRACKING (global plugin) =================
// LAZIMA isajiliwe KABLA models.js haijafanya mongoose.model() yoyote
const dbQueryState = {
    samples: [],       // { ts, duration }
    slowQueryCount: 0
};
const SLOW_QUERY_THRESHOLD_MS = 100;
const QUERY_HOOKS = ['find', 'findOne', 'findOneAndUpdate', 'findOneAndDelete', 'updateOne', 'updateMany', 'deleteOne', 'deleteMany', 'countDocuments', 'aggregate'];

mongoose.plugin(function(schema) {
    schema.pre(QUERY_HOOKS, function(next) {
        this._queryStartTime = Date.now();
        if (typeof next === 'function') next();
    });
    schema.post(QUERY_HOOKS, function(result, next) {
        if (this._queryStartTime) {
            const duration = Date.now() - this._queryStartTime;
            dbQueryState.samples.push({ ts: Date.now(), duration });
            if (dbQueryState.samples.length > 3000) dbQueryState.samples.shift();
            if (duration > SLOW_QUERY_THRESHOLD_MS) {
    dbQueryState.slowQueryCount++;
    console.warn(`🐢 Slow query: ${this.model?.modelName || this._model?.modelName || '?'}.${this.op || 'aggregate'} ${duration}ms`);
}
        }
        if (typeof next === 'function') next();
    });
});

// Safisha sample za zamani zaidi ya siku 7
setInterval(() => {
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    dbQueryState.samples = dbQueryState.samples.filter(s => s.ts > cutoff);
}, 60 * 60 * 1000);

process.on('SIGINT', async () => {
    try {
        await mongoose.connection.close();
        console.log('✅ MongoDB connection closed through app termination');
        process.exit(0);
    } catch (err) {
        console.error('❌ Error closing MongoDB connection:', err);
        process.exit(1);
    }
});

// ================= FIREBASE ADMIN INITIALIZATION =================
let fcmInitialized = false;
let fcmMessaging = null;

const { initializeApp, cert, getApps } = require('firebase-admin/app');
const { getMessaging } = require('firebase-admin/messaging');

try {
    const filePath = path.join(__dirname, 'firebase-service-account.json');
    console.log('📁 Looking for Firebase file at:', filePath);

    if (fs.existsSync(filePath)) {
        console.log('✅ Firebase file found!');
        const serviceAccount = JSON.parse(fs.readFileSync(filePath, 'utf8'));

        if (getApps().length === 0) {
            initializeApp({ credential: cert(serviceAccount) });
            console.log('✅ Firebase Admin initialized successfully');
        } else {
            console.log('✅ Firebase Admin already initialized');
        }

        fcmInitialized = true;

        try {
            fcmMessaging = getMessaging();
            console.log('✅ FCM Messaging ready');
        } catch (e) {
            console.warn('⚠️ FCM Messaging error:', e.message);
            fcmMessaging = null;
            fcmInitialized = false;
        }
    } else {
        console.warn('⚠️ Firebase file NOT FOUND at:', filePath);
        console.warn('⚠️ Firebase service account not found. Push notifications will be disabled.');
        fcmInitialized = false;
    }
} catch (error) {
    console.warn('⚠️ Firebase error:', error.message);
    fcmInitialized = false;
}

// ================= JWT SECRETS =================
const JWT_SECRET = process.env.JWT_SECRET || 'gtalklite_super_secret_key_change_this_to_something_strong';
const USER_JWT_SECRET = process.env.USER_JWT_SECRET;

if (!USER_JWT_SECRET) {
    console.error('❌ FATAL: USER_JWT_SECRET haijawekwa kwenye .env. Server haiwezi kuanza bila secret tofauti na admin.');
    process.exit(1);
}
if (USER_JWT_SECRET === JWT_SECRET) {
    console.error('❌ FATAL: USER_JWT_SECRET na JWT_SECRET haziruhusiwi kuwa sawa. Weka secrets tofauti kwenye .env.');
    process.exit(1);
}

// Token blacklist (in-memory fallback)
let tokenBlacklist = new Set();

// ================= ADMIN & SYSTEM PASSWORDS =================
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const SYSTEM_PASSWORD = process.env.SYSTEM_PASSWORD;

if (!ADMIN_PASSWORD || !SYSTEM_PASSWORD) {
    console.error('❌ FATAL: ADMIN_PASSWORD na SYSTEM_PASSWORD zinahitajika kwenye .env');
    process.exit(1);
}

// ================= ENTRY GATE SECRET =================
const ENTRY_GATE_SECRET = process.env.ENTRY_GATE_SECRET || 'replace_this_with_a_long_secure_secret';
const ENTRY_COOKIE = 'gtl_entry';
const ENTRY_TTL_MS = 30 * 60 * 1000; // 30 minutes

// ================= CONTACT HASH SECRET =================
const CONTACT_HASH_SECRET = process.env.CONTACT_HASH_SECRET || 'badilisha_hii_kuwa_siri_ndefu_kwa_ajili_ya_contact_hashing_2026';

// ================= TRACKED LANGUAGES =================
const TRACKED_LANGUAGES = ['en', 'sw', 'fr', 'ar', 'es', 'pt', 'de', 'zh', 'hi', 'ru'];

// ================= CACHE CONSTANTS =================
const CACHE_KEY = 'dashboard:stats';
const CACHE_DURATION = 15000; // 15 seconds
const CACHE_TTL = 24 * 60 * 60 * 1000; // 24 hours for location cache
const TRANSLATION_CACHE_TTL = 10 * 60 * 1000; // 10 minutes

// ================= UPLOAD FOLDERS CREATION =================
const uploadDirs = [
    './uploads',
    './broadcast_uploads',
    './secure_stego_uploads',
    './uploads/backups'
];

uploadDirs.forEach(dir => {
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
        console.log(`✅ ${dir} folder created`);
    }
});

// ================= MULTER SETUP =================
// General upload
const cloudinary = require('cloudinary').v2;
cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET
});

const cloudStorage = {
    _handleFile(req, file, cb) {
        const publicId = Date.now() + '-' + Math.round(Math.random() * 1E9);
        const stream = cloudinary.uploader.upload_stream(
            { public_id: publicId, resource_type: 'auto', folder: 'gtalklite' },
            (err, result) => {
                if (err) return cb(err);
                cb(null, { filename: `${publicId}.${result.format || 'jpg'}`, size: result.bytes });
            }
        );
        file.stream.pipe(stream);
    },
    _removeFile(req, file, cb) { cb(null); }
};
const upload = multer({ storage: cloudStorage, limits: { fileSize: 10 * 1024 * 1024 } });








// Broadcast upload
const broadcastStorage = multer.diskStorage({
    destination: function(req, file, cb) { cb(null, 'broadcast_uploads/'); },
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
        if (allowedTypes.includes(file.mimetype)) cb(null, true);
        else cb(new Error('Only images and videos allowed!'));
    }
});

// Secure Stego upload
const secureStegoStorage = multer.diskStorage({
    destination: function(req, file, cb) { cb(null, 'secure_stego_uploads/'); },
    filename: function(req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        cb(null, 'sstego-' + uniqueSuffix + '-' + file.originalname);
    }
});
const secureStegoUpload = multer({
    storage: secureStegoStorage,
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: function(req, file, cb) {
        const allowed = ['image/jpeg', 'image/png', 'image/webp'];
        if (allowed.includes(file.mimetype)) cb(null, true);
        else cb(new Error('ONLY IMAGES ONLY (jpg/png/webp) ALLOWED'));
    }
});

// ================= SECURITY MIDDLEWARE =================
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", "'unsafe-inline'", "https://cdn.jsdelivr.net", "https://cdnjs.cloudflare.com"],
            scriptSrcAttr: ["'unsafe-inline'"],
            styleSrc: ["'self'", "'unsafe-inline'", "https://cdnjs.cloudflare.com"],
           imgSrc: ["'self'", "data:", "blob:", "https://res.cloudinary.com"],
mediaSrc: ["'self'", "blob:", "https://res.cloudinary.com"],
            connectSrc: ["'self'"],
            fontSrc: ["'self'", "https://cdnjs.cloudflare.com"],
            objectSrc: ["'none'"],
            frameAncestors: ["'none'"]
        }
    },
    crossOriginResourcePolicy: { policy: "cross-origin" }
}));

app.use(cors({
    origin: ALLOWED_ORIGINS,
    credentials: true,
   methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']
}));

app.use(express.json({ limit: '50mb' }));
app.use(cookieParser());

app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', (req, res) => {
    const ext = path.extname(req.path).slice(1).toLowerCase();
    const type = ['jpg', 'jpeg', 'png', 'gif', 'webp'].includes(ext) ? 'image'
        : ['mp4', 'webm', 'mov'].includes(ext) ? 'video' : 'raw';
    res.redirect(302, `https://res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME}/${type}/upload/gtalklite${req.path}`);
});
app.use('/broadcast_uploads', express.static('broadcast_uploads'));
app.use('/secure_stego_uploads', express.static('secure_stego_uploads'))



// ================= REAL RESPONSE TIME TRACKING =================
const responseTimes = []; // array — reference itabaki sahihi popote itakapotumika
app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
        const duration = Date.now() - start;
        responseTimes.push(duration);
        if (responseTimes.length > 500) responseTimes.shift();
    });
    next();
});

// ================= REAL REDIS HIT/MISS TRACKING =================
// MUHIMU: SIYO let redisHits=0 (primitive) — hiyo haitabadilika ikitumika faili lingine.
// Object ndiyo inayoshikilia "reference" sahihi kupitia require() nyingi.
const cacheStats = { hits: 0, misses: 0 };
// routes-admin.js itafanya: cacheStats.hits++ / cacheStats.misses++
// routes-system.js itasoma: cacheStats.hits, cacheStats.misses



// ================= EVENT LOOP LAG =================
const perfState = { eventLoopLag: 0 };
setInterval(() => {
    const start = Date.now();
    setImmediate(() => { perfState.eventLoopLag = Date.now() - start; });
}, 2000);




// ================= RATE LIMITERS =================
const strictLimiter = rateLimit({
    windowMs: 24 * 60 * 60 * 1000,
    max: 1000,
    message: { error: 'Too many requests. Maximum 1000 requests per 24 hours.' },
});

const dashboardLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    max: 1000,
});

app.use('/api/admin/login', strictLimiter);
app.use('/api/request-otp', strictLimiter);
app.use('/api/verify-otp', strictLimiter);
app.use('/api/recovery/verify-email', strictLimiter);

// ================= REQUIRED ENV VARS CHECKER =================
const REQUIRED_ENV_VARS = [
    'JWT_SECRET',
    'USER_JWT_SECRET',
    'ENTRY_GATE_SECRET',
    'CONTACT_HASH_SECRET',
    'ALLOWED_ORIGINS',
    'ADMIN_PASSWORD',
    'SYSTEM_PASSWORD'
];

function checkEnvVarsStatus() {
    const missing = REQUIRED_ENV_VARS.filter(key => !process.env[key] || process.env[key].trim() === '');
    return { valid: missing.length === 0, missing };
}




// ================= EXPORTS =================
module.exports = {
    // Core instances
    app,
    server,
    io,
    redisClient,
    mongoose,
    
    // Config values
    PORT,
    ALLOWED_ORIGINS,
    JWT_SECRET,
    USER_JWT_SECRET,
    tokenBlacklist,
    ADMIN_PASSWORD,
    SYSTEM_PASSWORD,
    ENTRY_GATE_SECRET,
    ENTRY_COOKIE,
    ENTRY_TTL_MS,
    CONTACT_HASH_SECRET,
    TRACKED_LANGUAGES,
    
    // Cache configs
    CACHE_KEY,
    CACHE_DURATION,
    CACHE_TTL,
    TRANSLATION_CACHE_TTL,


      // Shared runtime state (mutable references — tumia object/array, si primitive)
    responseTimes,
    cacheStats,
    perfState,
    
responseTimes,
    cacheStats,
    perfState,
    dbQueryState,


    // Firebase
    fcmInitialized,
    fcmMessaging,
    
    // Multer uploads
    upload,
    broadcastUpload,
    secureStegoUpload,
    
    // Rate limiters
    strictLimiter,
    dashboardLimiter,
    
    // Env checker
    REQUIRED_ENV_VARS,
    checkEnvVarsStatus,
    

};