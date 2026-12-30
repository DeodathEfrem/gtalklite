// ============================================================
//  utils.js  —  Helper Functions & Shared Utilities
//  Inatoa: sanitize, phone hashing, geo location, logging, moderation
// ============================================================

const crypto = require('crypto');
const validator = require('validator');
const geoip = require('geoip-lite');
const jwt = require('jsonwebtoken');
const { parsePhoneNumberFromString } = require('libphonenumber-js');

// ================= STATE VARIABLES =================


let recentLogs = [];
let adminActivityLogs = [];
let messageRateLimit = new Map();
const rateLimitState = { totalViolations: 0 };
let locationCache = new Map();
const CACHE_TTL = 24 * 60 * 60 * 1000; // 24 hours

// ================= CONFIG (moja kwa moja, bila injection) =================
const { io, JWT_SECRET, CONTACT_HASH_SECRET } = require('./config');
// ================= INPUT VALIDATION & SANITIZATION =================
const sanitizeInput = (input) => {
    if (!input) return '';
    return validator.escape(validator.trim(input));
};

const escapeRegex = (str) => {
    if (!str) return '';
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
};

const validatePhoneNumber = (phone) => {
    if (!phone) return false;
    const cleanPhone = phone.toString().replace(/\D/g, '');
    return cleanPhone.length >= 10 && cleanPhone.length <= 15;
};

// ================= CONTACT SYNC: HMAC PHONE HASHING =================
function normalizePhoneNumber(phoneNumber, defaultCountry = null) {
    if (!phoneNumber) return null;
    try {
        const phone = parsePhoneNumberFromString(phoneNumber.toString(), defaultCountry || undefined);
        if (!phone || !phone.isValid()) return null;
        return phone.number; // Format: E.164 (mfano +255710104104)
    } catch (err) {
        return null;
    }
}

function hmacPhoneHash(normalizedPhoneNumber) {
    if (!normalizedPhoneNumber || !CONTACT_HASH_SECRET) return null;
    return crypto.createHmac('sha256', CONTACT_HASH_SECRET).update(normalizedPhoneNumber).digest('hex');
}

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

// ================= MODERATION WORD LISTS =================
const toxicKeywords = ['stupid', 'idiot', 'dumb', 'loser', 'useless', 'moron', 'nobody likes you', 'mjinga', 'pumbavu', 'mpumbavu'];
const scamKeywords = ['invest now', 'verify your account', 'security alert', 'claim your prize', 'crypto opportunity', 'send money', 'tuma pesa', 'tuma hela', 'namba ya siri'];
const hateKeywords = ['kill all', 'death to', 'wipe out', 'subhuman'];
const nsfwKeywords = ['nude', 'sex', 'porn', 'xxx', 'nsfw'];
const spamKeywords = ['free money', 'click here', 'win big', 'limited offer', 'act now', 'buy followers', 'bure kabisa', 'bonyeza hapa', 'zawadi bure'];
function analyzeMessageContent(text) {
    if (!text) return null;
    const lower = text.toLowerCase();
    const results = [];

    let spamScore = 0, spamMatches = [];
    spamKeywords.forEach(k => { if (lower.includes(k)) { spamScore += 20; spamMatches.push(k); } });
    if (/[A-Z]{5,}/.test(text)) spamScore += 10;
    if (spamScore >= 20) results.push({ type: 'spam', score: Math.min(100, spamScore), matched: spamMatches });

    let toxicScore = 0, toxicMatches = [];
    toxicKeywords.forEach(k => { if (lower.includes(k)) { toxicScore += 20; toxicMatches.push(k); } });
    if (toxicScore >= 20) results.push({ type: 'toxic', score: Math.min(100, toxicScore), matched: toxicMatches });

    let hateScore = 0, hateMatches = [];
    hateKeywords.forEach(k => { if (lower.includes(k)) { hateScore += 40; hateMatches.push(k); } });
    if (hateScore >= 20) results.push({ type: 'hate', score: Math.min(100, hateScore), matched: hateMatches });

    let scamScore = 0, scamMatches = [];
    scamKeywords.forEach(k => { if (lower.includes(k)) { scamScore += 20; scamMatches.push(k); } });
    if (scamScore >= 20) results.push({ type: 'scam', score: Math.min(100, scamScore), matched: scamMatches });

    let nsfwScore = 0, nsfwMatches = [];
    nsfwKeywords.forEach(k => { if (lower.includes(k)) { nsfwScore += 20; nsfwMatches.push(k); } });
    if (nsfwScore >= 20) results.push({ type: 'nsfw', score: Math.min(100, nsfwScore), matched: nsfwMatches });



    return results.length > 0 ? results : null;
}

// ================= HAVERSINE DISTANCE (km) =================
function getDistanceKm(lat1, lon1, lat2, lon2) {
    if (!lat1 || !lon1 || !lat2 || !lon2) return 0;
    const R = 6371;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) ** 2 +
        Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
}

// ================= GEO LOCATION DETECTION =================
async function getLocationFromIP(ip) {
    if (locationCache.has(ip)) {
        const cached = locationCache.get(ip);
        if (Date.now() - cached.timestamp < CACHE_TTL) {
            return cached.location;
        }
        locationCache.delete(ip);
    }
    
    // Local IPs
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
    
    // Fallback to external API
    try {
        const response = await fetch(`http://ip-api.com/json/${ip}?fields=status,country,countryCode,city,lat,lon,regionName,isp`);
        const data = await response.json();
        
        if (data.status === 'success') {
            const location = {
                country: data.countryCode,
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


async function checkProxy(ip) {
    try {
        const r = await fetch(`http://ip-api.com/json/${ip}?fields=status,proxy,hosting`, { signal: AbortSignal.timeout(3000) });
        const d = await r.json();
        return d.status === 'success' && !!(d.proxy || d.hosting);
    } catch (e) { return false; }
}

// ================= RECORD USER IP (LOGIN/OTP HISTORY) =================
async function recordUserIP(userId, req, action = 'login') {
    // Lazy load models to prevent circular dependency
    const { User, IPLog } = require('./models');
    
    try {
        const ip = (req.headers['x-forwarded-for']?.split(',')[0].trim()) || req.ip;
        const location = { ...(await getLocationFromIP(ip)), proxy: await checkProxy(ip) };
        const userAgent = req.headers['user-agent'] || '';
        const device = /mobile/i.test(userAgent) ? 'mobile' 
                     : /tablet/i.test(userAgent) ? 'tablet' 
                     : 'desktop';

        let platform = 'web';
        if (/android/i.test(userAgent)) platform = 'android';
        else if (/iphone|ipad|ipod/i.test(userAgent)) platform = 'ios';

        await IPLog.create({ userId, ip, location, device, userAgent, action });
        await User.findByIdAndUpdate(userId, {
            location,
            deviceInfo: { platform, lastDevice: device, userAgent: userAgent.substring(0, 200) }
        });
        return { ip, location, device };
    } catch (err) {
        console.error('recordUserIP error:', err);
        return null;
    }
}

// ================= LOGGING SYSTEM =================
function addLog(message, type = 'info') {
    recentLogs.unshift({ message, type, timestamp: new Date() });
    if (recentLogs.length > 100) recentLogs.pop();
    console.log(`[${type.toUpperCase()}] ${message}`);
}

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
    
   if (io) {
        io.emit('admin-activity-alert', logEntry);
    }
}

// ================= MESSAGE RATE LIMITING =================
function checkMessageSpam(userId) {
    const now = Date.now();
    const userLimit = messageRateLimit.get(userId);
    
    if (!userLimit || now > userLimit.resetTime) {
        messageRateLimit.set(userId, { count: 1, resetTime: now + 60000 });
        return false;
    }
    
 userLimit.count++;
    if (userLimit.count > 30) {
        rateLimitState.totalViolations++;
        return true;
    }
    return false; 
}

// ================= FORECASTING (Linear Regression) =================
function linearForecast(values) {
    const n = values.length;
    if (n < 2) return values[n - 1] || 0;
    const xs = values.map((_, i) => i);
    const xMean = xs.reduce((a, b) => a + b, 0) / n;
    const yMean = values.reduce((a, b) => a + b, 0) / n;
    let num = 0, den = 0;
    for (let i = 0; i < n; i++) {
        num += (xs[i] - xMean) * (values[i] - yMean);
        den += (xs[i] - xMean) ** 2;
    }
    const slope = den === 0 ? 0 : num / den;
    return yMean + slope * (n - xMean);
}

// ================= EXPORTS =================
module.exports = {
 
    
    // Input & Validation
    sanitizeInput,
    escapeRegex,
    validatePhoneNumber,
    
    // Phone Hashing
    normalizePhoneNumber,
    hmacPhoneHash,
    
    // Content Moderation
    containsBadWords,
    censorText,
    analyzeMessageContent,
    
    // Geo Location
    getDistanceKm,
    getLocationFromIP,
    getLocationSync,
    recordUserIP,
    
    // Logging
    addLog,
    logAdminActivity,
    recentLogs,
    adminActivityLogs,
    
    // Rate Limiting
   checkMessageSpam,
    messageRateLimit,
    rateLimitState,
    
    // Forecasting
    linearForecast,
    
    // Shared State
    locationCache
};