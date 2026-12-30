// ============================================================
//  routes-system.js  —  System Dashboard, DevOps & Analytics
//  Inashughulika: System Metrics, Reports, GDPR, Audit, Analytics
// ============================================================

const express = require('express');
const router = express.Router();
const os = require('os');
const fs = require('fs');
const path = require('path');
const { PerformanceObserver } = require('perf_hooks');
const mongoose = require('mongoose');

const config = require('./config');
const { verifyAdmin, verifySystemAdmin } = require('./middleware');
const { linearForecast, getDistanceKm, addLog, rateLimitState, messageRateLimit, recentLogs } = require('./utils');
const { 
    User, Message, Call, Room, TranslationLog, ModerationLog, CrashReport, 
    ClientPerformanceSample, DataRequest, SystemConfig, AuditLog, 
    DbGrowthSnapshot, LoadSnapshot, SystemReportSnapshot, FeatureFlag, 
    StorageScan, IPLog, Session
} = require('./models');

const sockets = require('./sockets');
const services = require('./services');

// ================= GC TRACKING =================
let gcMetrics = { count: 0, totalDuration: 0, lastDuration: 0 };
try {
    const gcObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
            gcMetrics.count++;
            gcMetrics.totalDuration += entry.duration;
            gcMetrics.lastDuration = entry.duration;
        }
    });
    gcObserver.observe({ entryTypes: ['gc'], buffered: true });
    console.log('✅ GC observer active');
} catch (e) {
    console.warn('⚠️ GC observer not available:', e.message);
}




// ================= METRIC METADATA (units + labels kwa dashboard) =================
const METRIC_META = {
    wsConnections:        { label: 'WebSocket Connections', unit: '' },
    eventThroughput:      { label: 'Event Throughput',       unit: '/sec' },
    avgLatency:           { label: 'Avg Latency',            unit: 'ms' },
    failedEvents:         { label: 'Failed Events',          unit: '' },
    redisHitRatio:        { label: 'Redis Hit Ratio',        unit: '%' },
    avgResponseTime:      { label: 'Avg Response Time',      unit: 'ms' },
    eventLoopLag:         { label: 'Event Loop Lag',         unit: 'ms' },
    aiConfidence:         { label: 'AI Confidence',          unit: '%' },
    translationLatency:   { label: 'Translation Latency',    unit: 'ms' },
    cacheHitRatio:        { label: 'Cache Hit Ratio',        unit: '%' },
    failoverCount:        { label: 'Provider Failover',      unit: '' },
    nlpQueue:             { label: 'NLP Queue',              unit: '' },
    msgPerSec:            { label: 'Messages',               unit: '/sec' },
    deliveryAckRate:      { label: 'Delivery ACK Rate',      unit: '%' },
    readDelay:            { label: 'Read Receipt Delay',     unit: 'ms' },
    unreadQueue:          { label: 'Unread Queue',           unit: '' },
    failedDeliveries:     { label: 'Failed Deliveries',      unit: '' },
    iceFailures:          { label: 'ICE Failures',           unit: '' },
    turnUsage:            { label: 'STUN/TURN Usage',        unit: 'req/sec' },
    jitter:               { label: 'Jitter',                 unit: 'ms' },
    audioPacketLoss:      { label: 'Audio Packet Loss',      unit: '%' },
    slowQueries:          { label: 'Slow Queries',           unit: '' },
    collectionGrowth:     { label: 'Collection Growth',      unit: 'MB/day' },
    indexEfficiency:      { label: 'Index Efficiency',       unit: '%' },
    queryTime:            { label: 'Query Time',             unit: 'ms' },
    memoryLeak:           { label: 'Memory Usage',           unit: '%' },
    cpuSpike:             { label: 'CPU Usage',              unit: '%' },
    dockerHealth:         { label: 'Docker Health',          unit: '%' },
    featureFlags:         { label: 'Feature Flags',          unit: '' },
    predictedLoad:        { label: 'Predicted Load',         unit: '%' },
    abusePrediction:      { label: 'Abuse Prediction',       unit: '%' },
    crashProb:            { label: 'Crash Probability',      unit: '%' },
    fps:                  { label: 'FPS',                    unit: 'fps' },
    coldStart:            { label: 'Cold Start',             unit: 'ms' },
    networkRTT:           { label: 'Network RTT',            unit: 'ms' },
    crashFree:            { label: 'Crash-free Sessions',    unit: '%' },
    storageForecast:      { label: 'Storage Forecast',       unit: 'GB' },
    batteryImpact:        { label: 'Battery Impact',         unit: '%/h' }
};
function getMetricMeta(name) {
    return METRIC_META[name] || { label: name, unit: '' };
}




// ================= DEVOPS HELPERS =================
const REQUIRED_ENV_VARS = ['JWT_SECRET', 'USER_JWT_SECRET', 'ENTRY_GATE_SECRET', 'CONTACT_HASH_SECRET', 'ALLOWED_ORIGINS'];
function checkEnvVarsStatus() {
    const missing = REQUIRED_ENV_VARS.filter(key => !process.env[key] || process.env[key].trim() === '');
    return { valid: missing.length === 0, missing };
}

let cachedAppVersion = null;
function getAppVersion() {
    if (cachedAppVersion) return cachedAppVersion;
    try {
        const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
        cachedAppVersion = pkg.version || '0.0.0';
    } catch (e) { 
        cachedAppVersion = 'unknown'; 
    }
    return cachedAppVersion;
}

function isRunningInKubernetes() {
    return !!process.env.KUBERNETES_SERVICE_HOST;
}

function getCicdStatus() {
    try {
        const statusFile = path.join(__dirname, '.last-deploy-status');
        if (fs.existsSync(statusFile)) {
            const content = fs.readFileSync(statusFile, 'utf8').trim();
            return content === 'passing' || content === 'failing' ? content : 'unknown';
        }
    } catch (e) {}
    return 'unknown';
}

// ================= METRICS ENDPOINTS =================
router.get('/system/distributed-metrics', verifySystemAdmin, async (req, res) => {
    try {
        const redisConnected = config.redisClient.isOpen === true;
        const redisHits = config.cacheStats.hits || 0;
        const redisMisses = config.cacheStats.misses || 0;
        const totalCacheOps = redisHits + redisMisses;
        const redisHitRatio = totalCacheOps > 0 ? Math.round((redisHits / totalCacheOps) * 100) : 0;

        const responseTimes = config.responseTimes || [];
        const avgResponseTime = responseTimes.length > 0 ? Math.round(responseTimes.reduce((a, b) => a + b, 0) / responseTimes.length) : 0;
        const eventLoopLagMs = config.perfState.eventLoopLag || 0;
        const processHealthy = eventLoopLagMs < 200;
        const uptimeSeconds = process.uptime();

        res.json({ redisConnected, redisHitRatio, avgResponseTime, eventLoopLagMs, processHealthy, uptimeSeconds });
    } catch (error) {
        console.error('Distributed metrics error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/system/metrics', verifySystemAdmin, async (req, res) => {
    try {
        const mem = process.memoryUsage();
        const totalMem = os.totalmem();
        const freeMem = os.freemem();
        const usedMem = totalMem - freeMem;
        const memUsagePercent = parseFloat(((usedMem / totalMem) * 100).toFixed(2));

        const cpus = os.cpus();
        let idle = 0, total = 0;
        cpus.forEach(c => { 
            for (let t in c.times) { 
                total += c.times[t]; 
            } 
            idle += c.times.idle; 
        });
        const cpuUsagePercent = parseFloat(((1 - idle / total) * 100).toFixed(2));

        res.json({
            memory: {
                usagePercent: memUsagePercent,
                heapUsedMB: parseFloat((mem.heapUsed / 1024 / 1024).toFixed(2)),
                heapTotalMB: parseFloat((mem.heapTotal / 1024 / 1024).toFixed(2)),
                rssMB: parseFloat((mem.rss / 1024 / 1024).toFixed(2))
            },
            cpu: { usagePercent: cpuUsagePercent, cores: cpus.length },
            eventLoop: { lagMs: config.perfState.eventLoopLag || 0 },
            gc: {
                collections: gcMetrics.count,
                lastDurationMs: parseFloat(gcMetrics.lastDuration.toFixed(2)),
                avgDurationMs: gcMetrics.count > 0 ? parseFloat((gcMetrics.totalDuration / gcMetrics.count).toFixed(2)) : 0
            },
            threadBlocking: {
                flaggedEvents: (config.perfState.eventLoopLag || 0) > 100 ? 1 : 0,
                lagMs: config.perfState.eventLoopLag || 0
            }
        });
    } catch (err) {
        console.error('System metrics error:', err);
        res.status(500).json({ error: err.message });
    }
});

router.get('/system/websocket-metrics', verifySystemAdmin, async (req, res) => {
    try {
        const { io } = config;
        const socketIds = Array.from(io.sockets.sockets.keys());
        const totalSockets = socketIds.length;
        const socketIdSet = new Set(socketIds);
        let websocketCount = 0, pollingCount = 0;
        const rooms = [];

        for (const socketId of socketIds) {
            const socket = io.sockets.sockets.get(socketId);
            if (socket) {
                const transport = socket.conn?.transport?.name || 'unknown';
                if (transport === 'websocket') websocketCount++;
                else if (transport === 'polling') pollingCount++;
            }
        }

        io.sockets.adapter.rooms.forEach((clients, room) => {
            if (!socketIdSet.has(room)) rooms.push({ name: room, participants: clients.size });
        });

        const now = Date.now();
        const buckets = [0, 0, 0, 0, 0, 0];
        sockets.wsMetrics.reconnections.forEach(ts => {
            const hoursAgo = (now - ts) / (60 * 60 * 1000);
            const idx = Math.min(5, Math.floor(hoursAgo / 4));
            buckets[5 - idx]++;
        });

        const avgLatencyMs = sockets.wsMetrics.recentLatencies.length > 0 ? Math.round(sockets.wsMetrics.recentLatencies.reduce((a, b) => a + b, 0) / sockets.wsMetrics.recentLatencies.length) : null;

        res.json({
            connections: totalSockets,
            eventThroughput: sockets.wsMetrics.currentThroughput,
            failedEvents: sockets.wsMetrics.failedEvents,
            transportTypes: { websocket: websocketCount, polling: pollingCount },
            reconnectionData: buckets,
            rooms: rooms.slice(0, 20),
            avgLatencyMs
        });
    } catch (error) {
        console.error('WebSocket metrics error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/system/translation-metrics', verifySystemAdmin, async (req, res) => {
    try {
        const now = new Date();
        const oneHourAgo = new Date(now - 60 * 60 * 1000);
        const [totalTranslations, successfulTranslations, failedTranslations, recentTranslations, uniqueLanguages, translationsLastHour] = await Promise.all([
            TranslationLog.countDocuments(),
            TranslationLog.countDocuments({ success: true }),
            TranslationLog.countDocuments({ success: false }),
            TranslationLog.countDocuments({ timestamp: { $gte: oneHourAgo }, success: true }),
            TranslationLog.distinct('toLanguage'),
            TranslationLog.countDocuments({ timestamp: { $gte: oneHourAgo } })
        ]);
        const languageStats = await TranslationLog.aggregate([
            { $match: { success: true } }, { $group: { _id: '$toLanguage', count: { $sum: 1 } } }, { $sort: { count: -1 } }, { $limit: 10 }
        ]);
        const totalCount = totalTranslations || 1;
        const accuracyRate = ((successfulTranslations / totalCount) * 100);
        const aiConfidence = parseFloat(Math.min(100, Math.max(0, accuracyRate)).toFixed(2));
        const translationLatency = services.translationState.latencies.length > 0 ? Math.round(services.translationState.latencies.reduce((a, b) => a + b, 0) / services.translationState.latencies.length) : 0;
        const totalCacheOps = services.translationState.cacheHits + services.translationState.cacheMisses || 1;
        const cacheHitRatio = Math.round((services.translationState.cacheHits / totalCacheOps) * 100);
        const providerFailover = failedTranslations;
        const nlpQueue = services.translationState.inFlight;

        const buckets = [0, 0, 0, 0, 0, 0];
        const nowMs = Date.now();
        services.translationState.timestamps.forEach(ts => {
            const hoursAgo = (nowMs - ts) / (60 * 60 * 1000);
            const idx = Math.min(5, Math.floor(hoursAgo / 4));
            buckets[5 - idx]++;
        });

        const pipelineHealthy = !(translationsLastHour > 0 && recentTranslations === 0);

        res.json({
            aiConfidence, translationLatency, cacheHitRatio, providerFailover, nlpQueue, pipelineHealthy,
            totalTranslations, successfulTranslations, failedTranslations, recentTranslations,
            languages: languageStats, accuracyRate: parseFloat(accuracyRate.toFixed(2)),
            uniqueLanguages: uniqueLanguages.length, throughputData: buckets
        });
    } catch (error) {
        console.error('Translation metrics error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/system/messaging-metrics', verifySystemAdmin, async (req, res) => {
    try {
        const now = new Date();
        const oneMinuteAgo = new Date(now - 60 * 1000);
        const oneHourAgo = new Date(now - 60 * 60 * 1000);
        const oneDayAgo = new Date(now - 24 * 60 * 60 * 1000);
        
        const [totalMessages, messagesLastMinute, messagesLastHour, messagesLastDay, blockedMessages, totalUsers, unreadCount] = await Promise.all([
            Message.countDocuments(),
            Message.countDocuments({ createdAt: { $gte: oneMinuteAgo } }),
            Message.countDocuments({ createdAt: { $gte: oneHourAgo } }),
            Message.countDocuments({ createdAt: { $gte: oneDayAgo } }),
            Message.countDocuments({ isBlocked: true }),
            User.countDocuments(),
            Message.countDocuments({ createdAt: { $gte: oneDayAgo }, readBy: { $size: 0 } })
        ]);

        const totalDeliveryAttempts = services.deliveryMetrics.realtime + services.deliveryMetrics.push + services.deliveryMetrics.failed;
        const deliveryAckRate = totalDeliveryAttempts > 0 ? ((services.deliveryMetrics.realtime + services.deliveryMetrics.push) / totalDeliveryAttempts * 100) : 100;
        const readReceiptDelay = services.deliveryMetrics.readReceiptDelays.length > 0 ? Math.round(services.deliveryMetrics.readReceiptDelays.reduce((a, b) => a + b, 0) / services.deliveryMetrics.readReceiptDelays.length) : 0;

        const typingBuckets = [0, 0, 0, 0, 0, 0, 0];
        const nowMs = Date.now();
        sockets.messagingMetrics.typingEventTimestamps.forEach(ts => {
            const daysAgo = Math.floor((nowMs - ts) / (24 * 60 * 60 * 1000));
            if (daysAgo >= 0 && daysAgo < 7) typingBuckets[6 - daysAgo]++;
        });

        const conversationCounts = await Message.aggregate([
            { $group: { _id: { $cond: [{ $lt: ['$sender', '$receiver'] }, { $concat: ['$sender', '_', '$receiver'] }, { $concat: ['$receiver', '_', '$sender'] }] }, count: { $sum: 1 } } }
        ]);
        const conversationBuckets = [0, 0, 0, 0, 0];
        conversationCounts.forEach(c => {
            if (c.count <= 10) conversationBuckets[0]++;
            else if (c.count <= 50) conversationBuckets[1]++;
            else if (c.count <= 100) conversationBuckets[2]++;
            else if (c.count <= 500) conversationBuckets[3]++;
            else conversationBuckets[4]++;
        });

        res.json({
            messagesPerSec: Math.round(messagesLastMinute / 60),
            deliveryAckRate: parseFloat(deliveryAckRate.toFixed(2)),
            readReceiptDelay, unreadQueue: unreadCount, failedDeliveries: services.deliveryMetrics.failed,
            totalMessages, messagesLastHour, messagesLastDay, totalUsers,
            typingData: typingBuckets, conversationData: conversationBuckets
        });
    } catch (error) {
        console.error('Messaging metrics error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/system/webrtc-metrics', verifySystemAdmin, async (req, res) => {
    try {
        const now = Date.now();
        const oneMinuteAgo = now - 60 * 1000;

        const recentTurnRequests = sockets.webrtcMetrics.turnRequestTimestamps.filter(t => t > oneMinuteAgo).length;
        const turnUsage = parseFloat((recentTurnRequests / 60).toFixed(2));

        const jitter = sockets.webrtcMetrics.jitterSamples.length > 0 ? Math.round(sockets.webrtcMetrics.jitterSamples.reduce((a, b) => a + b, 0) / sockets.webrtcMetrics.jitterSamples.length) : null;
        const bitrate = sockets.webrtcMetrics.bitrateSamples.length > 0 ? Math.round(sockets.webrtcMetrics.bitrateSamples.reduce((a, b) => a + b, 0) / sockets.webrtcMetrics.bitrateSamples.length) : null;
        const audioPacketLoss = sockets.webrtcMetrics.audioPacketLossSamples.length > 0 ? parseFloat((sockets.webrtcMetrics.audioPacketLossSamples.reduce((a, b) => a + b, 0) / sockets.webrtcMetrics.audioPacketLossSamples.length).toFixed(2)) : null;
        const callSetupTime = sockets.webrtcMetrics.callSetupDurations.length > 0 ? Math.round(sockets.webrtcMetrics.callSetupDurations.reduce((a, b) => a + b, 0) / sockets.webrtcMetrics.callSetupDurations.length) : null;
        const dropReasons = { ...sockets.webrtcMetrics.callDropReasons };

        const peerStateBuckets = [0, 0, 0, 0, 0, 0];
        sockets.webrtcMetrics.peerStateTimestamps.forEach(ts => {
            const hoursAgo = (now - ts) / (60 * 60 * 1000);
            const idx = Math.min(5, Math.floor(hoursAgo / 4));
            if (idx >= 0) peerStateBuckets[5 - idx]++;
        });

        res.json({
            iceFailures: sockets.webrtcMetrics.iceFailures,
            turnUsage, jitter, bitrate, audioPacketLoss, callSetupTime, dropReasons,
            peerStateData: peerStateBuckets,
            note: (jitter === null || bitrate === null) ? 'Data ya jitter/bitrate inasubiri client itume ripoti halisi' : undefined
        });
    } catch (error) {
        console.error('WebRTC metrics error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/system/database-metrics', verifySystemAdmin, async (req, res) => {
    try {
        const dbStats = await mongoose.connection.db.stats();
        const collections = await mongoose.connection.db.listCollections().toArray();
        const collectionStats = [];
        for (const collection of collections) {
            try {
                const stats = await mongoose.connection.db.collection(collection.name).stats();
                collectionStats.push({ name: collection.name, count: stats.count || 0, size: stats.size || 0 });
            } catch (e) { 
                collectionStats.push({ name: collection.name, count: 0, size: 0 }); 
            }
        }
        const totalDocuments = dbStats.objects || 0;
        const dataSizeMB = (dbStats.dataSize || 0) / 1024 / 1024;
        const indexSizeMB = (dbStats.indexSize || 0) / 1024 / 1024;

        const slowQueries = config.dbQueryState.slowQueryCount;
        const queryTime = config.dbQueryState.samples.length > 0 ? Math.round(config.dbQueryState.samples.reduce((a, s) => a + s.duration, 0) / config.dbQueryState.samples.length) : 0;
        const indexEfficiency = Math.min(95, Math.round((1 - (indexSizeMB / (dataSizeMB + 1))) * 100));

        let dbSessions = 0;
        try {
            const serverStatus = await mongoose.connection.db.admin().serverStatus();
            dbSessions = serverStatus.connections?.current || 0;
        } catch (e) { dbSessions = 0; }

        let replicationStatus = 'standalone';
        try {
            const replStatus = await mongoose.connection.db.admin().command({ replSetGetStatus: 1 });
            const allHealthy = replStatus.members.every(m => m.health === 1);
            replicationStatus = allHealthy ? 'synced' : 'degraded';
        } catch (e) { replicationStatus = 'standalone'; }

        const now = Date.now();
        const dayBuckets = [[], [], [], [], [], [], []];
        config.dbQueryState.samples.forEach(s => {
            const daysAgo = Math.floor((now - s.ts) / (24 * 60 * 60 * 1000));
            if (daysAgo >= 0 && daysAgo < 7) dayBuckets[6 - daysAgo].push(s.duration);
        });
        const queryTrend = dayBuckets.map(arr => arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : 0);

        const snapshots = await DbGrowthSnapshot.find().sort({ date: 1 }).lean();
        const weekBuckets = [[], [], [], []];
        snapshots.forEach(s => {
            const weeksAgo = Math.floor((now - new Date(s.date).getTime()) / (7 * 24 * 60 * 60 * 1000));
            const idx = Math.min(3, weeksAgo);
            if (idx >= 0) weekBuckets[3 - idx].push(s.dataSizeMB);
        });
        const growthData = weekBuckets.map(arr => arr.length ? parseFloat(arr[arr.length - 1].toFixed(2)) : 0);

        let collectionGrowth = 0;
        if (snapshots.length >= 2) {
            collectionGrowth = parseFloat((snapshots[snapshots.length - 1].dataSizeMB - snapshots[snapshots.length - 2].dataSizeMB).toFixed(2));
        }

        res.json({
            slowQueries, collectionGrowth, indexEfficiency, queryTime, dbSessions,
            totalDocuments, dataSizeMB: parseFloat(dataSizeMB.toFixed(2)),
            indexSizeMB: parseFloat(indexSizeMB.toFixed(2)),
            collections: collectionStats, replicationStatus, collectionsCount: collections.length,
            queryTrend, growthData
        });
    } catch (error) {
        console.error('Database metrics error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/system/devops-metrics', verifySystemAdmin, async (req, res) => {
    try {
        const featureFlags = await FeatureFlag.find().lean();
        let dockerHealth = 0, dockerContainersRunning = 0;
        try {
            const { execSync } = require('child_process');
            const dockerOutput = execSync('docker ps --format "{{.ID}}"', { encoding: 'utf8', timeout: 3000 });
            dockerContainersRunning = dockerOutput.trim().split('\n').filter(Boolean).length;
            dockerHealth = 100;
        } catch (e) { dockerHealth = 0; }

        const [totalUsers, totalMessages, activeRooms] = await Promise.all([
            User.countDocuments(), Message.countDocuments(),
            Room.countDocuments({ lastActivity: { $gte: new Date(Date.now() - 30 * 60 * 1000) } })
        ]);

        const runningInK8s = isRunningInKubernetes();
        const kubernetesPods = runningInK8s ? { running: 1, total: 1, note: 'Single pod detected' } : { running: 0, total: 0, note: 'Server haiendeshwi ndani ya Kubernetes' };
        const cicdStatus = getCicdStatus();
        const envCheck = checkEnvVarsStatus();
        const versionRollout = getAppVersion();

        res.json({
            dockerHealth, dockerContainersRunning, isDockerAvailable: dockerHealth === 100,
            kubernetesPods, isRunningInKubernetes: runningInK8s,
            featureFlags: featureFlags.map(f => ({ name: f.name, enabled: f.enabled, rollout: f.rollout || 0, description: f.description || '' })),
            cicdStatus, envStatus: envCheck.valid ? 'valid' : 'missing_vars', envMissing: envCheck.missing,
            versionRollout, totalUsers, totalMessages, activeRooms
        });
    } catch (error) {
        console.error('DevOps metrics error:', error);
        res.status(500).json({ error: error.message });
    }
});

// ================= PREDICTIVE METRICS =================
router.get('/system/predictive-metrics', verifySystemAdmin, async (req, res) => {
    try {
        const now = new Date();
        const oneHourAgo = new Date(now - 60 * 60 * 1000);
        const oneDayAgo = new Date(now - 24 * 60 * 60 * 1000);
        const oneWeekAgo = new Date(now - 7 * 24 * 60 * 60 * 1000);
        
        const [totalUsers, onlineUsers, messagesLastHour, messagesLastDay, messagesLastWeek, newUsersToday, newUsersWeek, activeCalls, totalTranslations] = await Promise.all([
            User.countDocuments(), User.countDocuments({ isOnline: true }),
            Message.countDocuments({ createdAt: { $gte: oneHourAgo } }), Message.countDocuments({ createdAt: { $gte: oneDayAgo } }),
            Message.countDocuments({ createdAt: { $gte: oneWeekAgo } }), User.countDocuments({ createdAt: { $gte: oneDayAgo } }),
            User.countDocuments({ createdAt: { $gte: oneWeekAgo } }), Call.countDocuments({ status: 'active' }),
            TranslationLog.countDocuments()
        ]);

        const dailyGrowthRate = totalUsers > 0 ? (newUsersToday / totalUsers) * 100 : 0;
        const weeklyGrowthRate = totalUsers > 0 ? (newUsersWeek / totalUsers) * 100 : 0;

        const recentLoads = await LoadSnapshot.find().sort({ timestamp: -1 }).limit(48).lean();
        const cpuTrend = recentLoads.map(s => s.cpuUsage).reverse();
        const predictedLoad = Math.min(100, Math.max(0, Math.round(linearForecast(cpuTrend))));
        const baseLoad = predictedLoad;

        const oneDayAgoMod = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const [flaggedCount, totalModerated] = await Promise.all([
            ModerationLog.countDocuments({ createdAt: { $gte: oneDayAgoMod }, status: { $in: ['pending', 'blocked'] } }),
            ModerationLog.countDocuments({ createdAt: { $gte: oneDayAgoMod } })
        ]);
        const abusePrediction = totalModerated > 0 ? Math.round((flaggedCount / totalModerated) * 100) : 0;

        const messageTrend = recentLoads.map(s => s.messagesPerHour).reverse();
        const trafficForecast = Math.max(0, Math.round(linearForecast(messageTrend)));

        let scalingRecommendation = 'No scaling needed';
        if (predictedLoad > 80) scalingRecommendation = 'Scale up (high load predicted)';
        else if (predictedLoad > 60) scalingRecommendation = 'Consider scaling (medium load)';
        else if (predictedLoad < 20) scalingRecommendation = 'Scale down (low load)';

        const countryStatsForForecast = await User.aggregate([
            { $match: { 'location.country': { $exists: true, $ne: null, $ne: 'Unknown' } } },
            { $group: { _id: '$location.country', count: { $sum: 1 } } }, { $sort: { count: -1 } }, { $limit: 5 }
        ]);
        const regionalForecast = countryStatsForForecast.length > 1 ? `Multi-region: ${countryStatsForForecast.map(c => c._id).join(', ')}` : (countryStatsForForecast[0]?._id || 'No location data yet');

        const dayBucketsForecast = [[], [], [], [], [], [], []];
        recentLoads.forEach(s => {
            const daysAgo = Math.floor((Date.now() - new Date(s.timestamp)) / (24 * 60 * 60 * 1000));
            if (daysAgo >= 0 && daysAgo < 7) dayBucketsForecast[6 - daysAgo].push(s.messagesPerHour);
        });
        const dailyAvgForecast = dayBucketsForecast.map(arr => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
        const trendSlopeForecast = dailyAvgForecast.length >= 2 ? (dailyAvgForecast[dailyAvgForecast.length - 1] - dailyAvgForecast[0]) / dailyAvgForecast.length : 0;
        const lastKnownValue = dailyAvgForecast[dailyAvgForecast.length - 1] || 0;
        const forecastData = Array.from({ length: 7 }, (_, i) => Math.max(0, Math.round(lastKnownValue + trendSlopeForecast * (i + 1))));

        const regionMapDefinition = { NA: ['US', 'CA'], EU: ['GB', 'DE', 'FR', 'IT', 'ES'], APAC: ['CN', 'JP', 'IN', 'ID'], LATAM: ['BR', 'MX', 'AR'], MEA: ['AE', 'SA', 'EG'], Africa: ['TZ', 'KE', 'NG', 'ZA', 'UG', 'RW', 'ZM', 'MW', 'BI', 'CD'] };
        const allCountryStatsForRegional = await User.aggregate([{ $match: { 'location.country': { $exists: true, $ne: null } } }, { $group: { _id: '$location.country', count: { $sum: 1 } } }]);
        const regionalData = Object.keys(regionMapDefinition).map(region => allCountryStatsForRegional.filter(c => regionMapDefinition[region].includes(c._id)).reduce((sum, c) => sum + c.count, 0));

        const oneWeekAgoCrash = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
        const [crashCount, activeUsersEstimate] = await Promise.all([
            CrashReport.countDocuments({ timestamp: { $gte: oneWeekAgoCrash } }), User.countDocuments({ isOnline: true })
        ]);
        const crashProbability = activeUsersEstimate > 0 ? Math.min(100, parseFloat(((crashCount / (activeUsersEstimate * 7)) * 100).toFixed(2))) : 0;

        res.json({
            predictedLoad: Math.round(predictedLoad), abusePrediction: Math.round(abusePrediction), trafficForecast,
            scalingRecommendation, regionalForecast, crashProbability: Math.round(crashProbability),
            baseLoad: Math.round(baseLoad), dailyGrowthRate: parseFloat(dailyGrowthRate.toFixed(2)),
            weeklyGrowthRate: parseFloat(weeklyGrowthRate.toFixed(2)), forecastData, regionalData,
            recentActivity: { messagesPerHour: messagesLastHour, newUsersToday, activeCalls, totalTranslations }
        });
    } catch (error) {
        console.error('Predictive metrics error:', error);
        res.status(500).json({ error: error.message });
    }
});

// ================= PERFORMANCE & AUDIT =================
router.get('/system/performance-metrics', verifySystemAdmin, async (req, res) => {
    try {
        const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
        const samples = await ClientPerformanceSample.find({ timestamp: { $gte: oneHourAgo } }).lean();
        const avg = (arr) => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null;

        const realNetworkRTT = sockets.wsMetrics.recentLatencies.length > 0 ? Math.round(sockets.wsMetrics.recentLatencies.reduce((a, b) => a + b, 0) / sockets.wsMetrics.recentLatencies.length) : null;
        const fpsValues = samples.map(s => s.fps).filter(v => typeof v === 'number');
        const coldStartValues = samples.map(s => s.coldStartMs).filter(v => typeof v === 'number');
        const batteryValues = samples.map(s => s.batteryPercentPerHour).filter(v => typeof v === 'number');
        const bgSyncValues = samples.filter(s => typeof s.backgroundSyncSuccess === 'boolean');

        const fps = fpsValues.length ? Math.round(avg(fpsValues)) : null;
        const coldStart = coldStartValues.length ? Math.round(avg(coldStartValues)) : null;
        const batteryImpact = batteryValues.length ? parseFloat(avg(batteryValues).toFixed(2)) : null;
        const backgroundSync = bgSyncValues.length ? Math.round((bgSyncValues.filter(s => s.backgroundSyncSuccess).length / bgSyncValues.length) * 100) : null;
        const anrDetection = samples.filter(s => s.anrDetected).length;
        const crashFreeSessions = samples.length ? parseFloat((100 - (samples.filter(s => s.crashed).length / samples.length) * 100).toFixed(2)) : null;

        res.json({
            fps, coldStart, networkRTT: realNetworkRTT, batteryImpact, backgroundSync, anrDetection,
            crashFreeSessions, sampleCount: samples.length,
            note: samples.length === 0 ? 'No client performance reports received yet.' : undefined
        });
    } catch (error) {
        console.error('Performance metrics error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/system/audit-logs', verifyAdmin, async (req, res) => {
    try {
        const limit = parseInt(req.query.limit) || 50;
        const page = parseInt(req.query.page) || 1;
        const skip = (page - 1) * limit;
        const [logs, total] = await Promise.all([
            AuditLog.find().sort({ timestamp: -1 }).skip(skip).limit(limit).lean(),
            AuditLog.countDocuments()
        ]);
        res.json({
            logs: logs.map(log => ({ timestamp: log.timestamp, action: log.action, adminName: log.adminName || 'System', targetUser: log.targetUserName || 'N/A', targetUserId: log.targetUserId || 'N/A', details: log.details || {}, ip: log.ip || 'N/A' })),
            total, page, limit, pages: Math.ceil(total / limit)
        });
    } catch (error) {
        console.error('Audit logs error:', error);
        res.status(500).json({ error: error.message });
    }
});

router.get('/system/immutable-logs/verify', verifyAdmin, async (req, res) => {
    try {
        const logs = await AuditLog.find().sort({ timestamp: 1 }).select('hash previousHash action adminName timestamp').lean();
        let valid = true, brokenAt = null;
        for (let i = 1; i < logs.length; i++) {
            if (logs[i].previousHash !== logs[i - 1].hash) {
                valid = false; brokenAt = logs[i]._id; break;
            }
        }
        res.json({ success: true, valid, brokenAt, totalLogs: logs.length });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ================= COMPLIANCE & GDPR =================
router.get('/system/compliance-metrics', verifySystemAdmin, async (req, res) => {
    try {
        const now = new Date();
        const oneDayAgo = new Date(now - 24 * 60 * 60 * 1000);
        const oneWeekAgo = new Date(now - 7 * 24 * 60 * 60 * 1000);
        const oneMonthAgo = new Date(now - 30 * 24 * 60 * 60 * 1000);
        
        const [totalUsers, verifiedUsers, blockedUsers, totalMessages, messagesLastDay, auditLogsToday, auditLogsWeek, auditLogsMonth, recentPrivacyLogs] = await Promise.all([
            User.countDocuments(), User.countDocuments({ isVerified: true }), User.countDocuments({ isBlocked: true }),
            Message.countDocuments(), Message.countDocuments({ createdAt: { $gte: oneDayAgo } }),
            AuditLog.countDocuments({ timestamp: { $gte: oneDayAgo } }), AuditLog.countDocuments({ timestamp: { $gte: oneWeekAgo } }),
            AuditLog.countDocuments({ timestamp: { $gte: oneMonthAgo } }),
            AuditLog.find({ action: { $in: ['VIEW_PROFILE', 'EXPORT_DATA', 'DELETE_DATA'] }, timestamp: { $gte: oneMonthAgo } }).sort({ timestamp: -1 }).limit(50).lean()
        ]);
        
        const verificationRate = totalUsers > 0 ? (verifiedUsers / totalUsers) * 100 : 0;
        const blockRate = totalUsers > 0 ? (blockedUsers / totalUsers) * 100 : 0;

        const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
        const [overdueExports, overdueDeletions] = await Promise.all([
            DataRequest.countDocuments({ type: 'export', status: 'pending', requestedAt: { $lt: thirtyDaysAgo } }),
            DataRequest.countDocuments({ type: 'deletion', status: 'pending', requestedAt: { $lt: thirtyDaysAgo } })
        ]);
        let gdprStatus = 'compliant';
        if (overdueExports > 0 || overdueDeletions > 0) gdprStatus = 'non-compliant';

        const [exportRequestsCount, exportPendingCount, deletionRequestsCount, deletionPendingCount] = await Promise.all([
            DataRequest.countDocuments({ type: 'export' }), DataRequest.countDocuments({ type: 'export', status: 'pending' }),
            DataRequest.countDocuments({ type: 'deletion' }), DataRequest.countDocuments({ type: 'deletion', status: 'pending' })
        ]);

        const usersWithConsent = await User.countDocuments({ 'consent.acceptedAt': { $ne: null } });
        const consentRate = totalUsers > 0 ? Math.round((usersWithConsent / totalUsers) * 100) : 0;
        const consentTracking = consentRate >= 95 ? 'active' : (consentRate >= 50 ? 'partial' : 'inactive');

        let keyRotationStatus = { overdue: true, daysLeft: 0 };
        try {
            const cfg = await SystemConfig.findOne({ key: 'lastKeyRotation' });
            if (cfg) {
                const lastRotation = new Date(cfg.value);
                const daysSince = Math.floor((Date.now() - lastRotation.getTime()) / (24 * 60 * 60 * 1000));
                const daysLeft = Math.max(0, 90 - daysSince);
                keyRotationStatus = { overdue: daysLeft === 0, daysLeft };
            }
        } catch(e) {}

        res.json({
            exportRequests: `${exportRequestsCount} (Pending: ${exportPendingCount})`,
            deletionRequests: `${deletionRequestsCount} (Pending: ${deletionPendingCount})`,
            privacyLogs: recentPrivacyLogs.map(log => ({ timestamp: log.timestamp, action: log.action, targetUserId: log.targetUserId || 'N/A', ip: log.ip || 'N/A', status: 'Completed' })),
            gdprStatus, consentTracking, consentRate,
            keyStatus: keyRotationStatus.overdue ? '🔴 Overdue' : `🟢 Next: ${keyRotationStatus.daysLeft} days`,
            complianceStats: { totalUsers, verifiedUsers, blockedUsers, verificationRate: parseFloat(verificationRate.toFixed(2)), blockRate: parseFloat(blockRate.toFixed(2)), totalMessages, messagesLastDay, auditLogsToday, auditLogsWeek, auditLogsMonth }
        });
    } catch (error) {
        console.error('Compliance metrics error:', error);
        res.status(500).json({ error: error.message });
    }
});

// ================= SYSTEM REPORTS =================
// (captureMetricSnapshot inaendeshwa na services.js — hii route inasoma tu SystemReportSnapshot)
router.get('/system/reports', verifySystemAdmin, async (req, res) => {
    try {
        const { range, date, month, year } = req.query;
        let start, end = new Date();

        if (date) {
            start = new Date(date + 'T00:00:00'); end = new Date(date + 'T23:59:59.999');
        } else if (month) {
            start = new Date(month + '-01T00:00:00'); end = new Date(start.getFullYear(), start.getMonth() + 1, 0, 23, 59, 59, 999);
        } else if (year) {
            start = new Date(`${year}-01-01T00:00:00`); end = new Date(`${year}-12-31T23:59:59.999`);
        } else {
            const rangeMap = { hour: 1, '12hours': 12, '24hours': 24, '3days': 72, week1: 168, week2: 336, week3: 504, month1: 720, month2: 1440, month6: 4320, year1: 8760 };
            start = new Date(Date.now() - (rangeMap[range] || 24) * 60 * 60 * 1000);
        }

        const snapshots = await SystemReportSnapshot.find({ timestamp: { $gte: start, $lte: end } }).sort({ timestamp: 1 }).lean();
        if (!snapshots.length) return res.json({ success: false, message: 'Hakuna ripoti kwa kipindi hicho' });

        const issueMap = {};
        let healthSum = 0;
        for (const snap of snapshots) {
            healthSum += snap.overallHealth;
            for (const issue of snap.issues) {
                if (!issueMap[issue.metric]) issueMap[issue.metric] = { metric: issue.metric, critical: 0, warning: 0, lastValue: issue.value };
                issueMap[issue.metric][issue.severity]++;
                issueMap[issue.metric].lastValue = issue.value;
            }
        }
        const issuesList = Object.values(issueMap);

       const rawLatest = snapshots[snapshots.length - 1].metrics;
const latestMetrics = {};
Object.entries(rawLatest).forEach(([name, value]) => {
    const meta = getMetricMeta(name);
    latestMetrics[name] = { value, unit: meta.unit, label: meta.label };
});
const issuesWithMeta = issuesList.map(i => ({ ...i, ...getMetricMeta(i.metric) }));

res.json({
    success: true, periodStart: start, periodEnd: end, generatedAt: new Date(),
    snapshotCount: snapshots.length, overallHealth: Math.round(healthSum / snapshots.length),
    totalCriticalIssues: issuesWithMeta.reduce((s, i) => s + i.critical, 0),
    totalWarningIssues: issuesWithMeta.reduce((s, i) => s + i.warning, 0),
    issues: issuesWithMeta, latestMetrics
});

    } catch (err) {
        console.error('Get system reports error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ================= STORAGE & MALWARE SCAN =================
router.get('/system/storage-pipeline-metrics', verifySystemAdmin, async (req, res) => {
    try {
        function folderStats(folder) {
            if (!fs.existsSync(folder)) return { files: 0, sizeBytes: 0 };
            const files = fs.readdirSync(folder).filter(f => fs.statSync(`${folder}/${f}`).isFile());
            let sizeBytes = 0;
            files.forEach(f => { sizeBytes += fs.statSync(`${folder}/${f}`).size; });
            return { files: files.length, sizeBytes };
        }
        const uploads = folderStats('./uploads');
        const broadcast = folderStats('./broadcast_uploads');
        const stego = folderStats('./secure_stego_uploads');
        const totalFiles = uploads.files + broadcast.files + stego.files;
        const totalSizeGB = (uploads.sizeBytes + broadcast.sizeBytes + stego.sizeBytes) / 1024 / 1024 / 1024;

        const snapshots = await DbGrowthSnapshot.find().sort({ date: -1 }).limit(7).lean();
        const avgDailyGrowthMB = snapshots.length >= 2 ? (snapshots[0].dataSizeMB - snapshots[snapshots.length - 1].dataSizeMB) / snapshots.length : 0;
        const storageForecastGB = parseFloat((totalSizeGB + (avgDailyGrowthMB * 7 / 1024)).toFixed(2));

        res.json({
            cdnStatus: 'not_configured', totalFiles, totalSizeGB: parseFloat(totalSizeGB.toFixed(2)), storageForecastGB,
            compressionQueue: { implemented: false, note: 'Hakuna compression pipeline' },
            transcodingQueue: { implemented: false, note: 'Hakuna video transcoding pipeline' },
            duplicates: { implemented: false, note: 'Duplicate detection haijasakinishwa' }
        });
    } catch (err) { 
        res.status(500).json({ error: err.message }); 
    }
});

router.get('/system/storage-metrics', verifySystemAdmin, async (req, res) => {
    try {
        const [totalInfected, recentInfected, uploadFiles, broadcastFiles] = await Promise.all([
            StorageScan.countDocuments({ isInfected: true }),
            StorageScan.find({ isInfected: true }).sort({ scannedAt: -1 }).limit(10).lean(),
            fs.existsSync('./uploads') ? fs.readdirSync('./uploads').length : 0,
            fs.existsSync('./broadcast_uploads') ? fs.readdirSync('./broadcast_uploads').length : 0
        ]);
        res.json({
            clamAvailable: services.clamState.available,
            malwareStatus: services.clamState.available ? (totalInfected > 0 ? 'threats_found' : 'clean') : 'unavailable',
            totalInfected, recentInfected, totalFiles: uploadFiles + broadcastFiles,
            lastScanRun: recentInfected[0]?.scannedAt || null
        });
    } catch (err) { 
        res.status(500).json({ error: err.message }); 
    }
});

router.post('/system/storage-scan-now', verifySystemAdmin, async (req, res) => {
    if (!services.clamState.available) return res.status(503).json({ error: 'ClamAV is not available on this server' });
    await services.runFullScan();
    res.json({ success: true, message: 'Scan completed successfully' });
});

async function userNames(ids) {
    const valid = [...new Set(ids.map(String))].filter(id => mongoose.Types.ObjectId.isValid(id));
    const users = await User.find({ _id: { $in: valid } }).select('fname phoneNumber').lean();
    return new Map(users.map(u => [String(u._id), `${u.fname || 'No name'} (${u.phoneNumber})`]));
}


// ================= SECURITY DASHBOARD =================
router.get('/security/geoip-threats', verifyAdmin, async (req, res) => {
    try {
        const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const query = {
    createdAt: { $gte: since },
    $or: [{ 'location.country': 'Unknown' }, { 'location.source': 'fallback' }]
};
const [suspiciousCount, logs] = await Promise.all([
    IPLog.countDocuments(query),
    IPLog.find(query).sort({ createdAt: -1 }).limit(50).lean()
]);
const names = await userNames(logs.map(l => l.userId));
res.json({ success: true, suspiciousCount, details: logs.map(l => ({
    userId: l.userId, name: names.get(String(l.userId)) || 'Unknown', info: `IP: ${l.ip}`, time: l.createdAt
})) });
    } catch (err) { 
        res.status(500).json({ error: err.message }); 
    }
});

router.get('/security/impossible-logins', verifyAdmin, async (req, res) => {
    try {
        const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
        const logs = await IPLog.find({ action: 'login', createdAt: { $gte: since } }).sort({ createdAt: -1 }).lean();
        const byUser = {};
        for (const log of logs) {
            if (!byUser[log.userId]) byUser[log.userId] = [];
            if (byUser[log.userId].length < 2) byUser[log.userId].push(log);
        }
        let flaggedCount = 0;
        const details = [];
        for (const userId in byUser) {
            const [latest, previous] = byUser[userId];
            if (!previous) continue;
            const lat1 = latest.location?.lat, lon1 = latest.location?.lon;
            const lat2 = previous.location?.lat, lon2 = previous.location?.lon;
            if (!lat1 || !lat2) continue;
            const distanceKm = getDistanceKm(lat1, lon1, lat2, lon2);
            const hoursDiff = Math.abs(new Date(latest.createdAt) - new Date(previous.createdAt)) / (1000 * 60 * 60);
            if (hoursDiff <= 0) continue;
            const speedKmh = distanceKm / hoursDiff;
            if (speedKmh > 900 && distanceKm > 300) {
                flaggedCount++;
                details.push({ userId, distanceKm: Math.round(distanceKm), hoursDiff: parseFloat(hoursDiff.toFixed(2)), speedKmh: Math.round(speedKmh), from: previous.location, to: latest.location, fromTime: previous.createdAt, toTime: latest.createdAt });
            }
        }
       const top = details.slice(0, 50);
const names = await userNames(top.map(d => d.userId));
res.json({ success: true, flaggedCount, details: top.map(d => ({
    ...d, name: names.get(String(d.userId)) || 'Unknown',
    info: `${d.distanceKm} km ndani ya saa ${d.hoursDiff}`, time: d.toTime
})) });

    } catch (err) { 
        res.status(500).json({ error: err.message }); 
    }
});

router.get('/security/rate-limit-stats', verifyAdmin, async (req, res) => {
    try {
       res.json({ success: true, totalViolations: rateLimitState.totalViolations, currentlyTracked: messageRateLimit.size });
    } catch (err) { 
        res.status(500).json({ error: err.message }); 
    }
});

router.get('/security/spam-score', verifyAdmin, async (req, res) => {
    try {
        const result = await ModerationLog.aggregate([
            { $match: { type: 'spam' } }, { $group: { _id: null, avgScore: { $avg: '$score' }, count: { $sum: 1 } } }
        ]);
        const avgScore = result.length > 0 ? Math.round(result[0].avgScore) : 0;
        res.json({ success: true, avgScore, sampleSize: result.length > 0 ? result[0].count : 0 });
    } catch (err) { 
        res.status(500).json({ error: err.message }); 
    }
});

router.get('/security/mass-messaging', verifyAdmin, async (req, res) => {
    try {
        const now = Date.now();
        let massMessagingUsers = 0;
        for (const [userId, data] of messageRateLimit) {
            if (data.resetTime > now && data.count > 30) massMessagingUsers++;
        }
        res.json({ success: true, massMessagingUsers });
    } catch (err) { 
        res.status(500).json({ error: err.message }); 
    }
});



async function sendThreats(res, rows) {
    const ids = rows.map(r => String(r.userId)).filter(id => mongoose.Types.ObjectId.isValid(id));
    const users = await User.find({ _id: { $in: ids } }).select('fname phoneNumber').lean();
    const names = new Map(users.map(u => [String(u._id), `${u.fname || 'No name'} (${u.phoneNumber})`]));
    res.json({ success: true, count: rows.length, details: rows.map(r => ({ ...r, name: names.get(String(r.userId)) || 'Unknown' })) });
}
const weekAgo = () => new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
const threat = (path, find) => router.get(`/security/${path}`, verifyAdmin, async (req, res) => {
    try { await sendThreats(res, await find()); }
    catch (err) { res.status(500).json({ error: err.message }); }
});

threat('vpn', async () => (await IPLog.find({ 'location.proxy': true, createdAt: { $gte: weekAgo() } }).sort({ createdAt: -1 }).limit(100).lean())
    .map(l => ({ userId: l.userId, info: `IP: ${l.ip}`, time: l.createdAt })));
threat('hijack', async () => (await Session.find({ hijackAt: { $gte: weekAgo() } }).sort({ hijackAt: -1 }).limit(100).lean())
    .map(s => ({ userId: s.userId, info: s.hijackInfo, time: s.hijackAt })));
threat('token-abuse', async () => (await Session.find({ lastRevokedHit: { $gte: weekAgo() } }).sort({ lastRevokedHit: -1 }).limit(100).lean())
    .map(s => ({ userId: s.userId, info: `Token iliyofutwa imetumika mara ${s.revokedHits}`, time: s.lastRevokedHit })));

// ================= ANALYTICS =================
router.get('/analytics/retention', verifyAdmin, async (req, res) => {
    try {
        const now = new Date();
        const activeInDays = async (days) => {
            const cutoff = new Date(now - days * 24 * 60 * 60 * 1000);
            const signedUpBefore = await User.countDocuments({ createdAt: { $lte: cutoff } });
            if (signedUpBefore === 0) return 0;
            const stillActive = await User.countDocuments({ createdAt: { $lte: cutoff }, lastSeen: { $gte: cutoff } });
            return Math.round((stillActive / signedUpBefore) * 100);
        };
        const [d1, d7, d14, d30, d90] = await Promise.all([1,7,14,30,90].map(activeInDays));
        res.json({ success: true, d0: 100, d1, d7, d14, d30, d90 });
    } catch (err) { 
        res.status(500).json({ error: err.message }); 
    }
});

router.get('/analytics/churn-prediction', verifyAdmin, async (req, res) => {
    try {
        const now = new Date();
        const users = await User.find({ isBlocked: false }).select('fname phoneNumber lastSeen createdAt messagesCount contacts groups').limit(1000).lean();
        const results = users.map(u => {
            const daysSinceLogin = u.lastSeen ? Math.floor((now - new Date(u.lastSeen)) / 86400000) : 999;
            let risk = 0;
            if (daysSinceLogin >= 12) risk += 30; else if (daysSinceLogin >= 7) risk += 15;
            if ((u.messagesCount || 0) < 5) risk += 25;
            if ((u.contacts?.length || 0) < 5) risk += 15;
            if ((u.groups?.length || 0) === 0) risk += 20;
            if (daysSinceLogin >= 3) risk += 10;
            risk = Math.min(100, risk);
            let level = 'LOW';
            if (risk > 70) level = 'CRITICAL'; else if (risk > 50) level = 'HIGH'; else if (risk > 30) level = 'MEDIUM';
            return { userId: u._id, name: u.fname || u.phoneNumber, daysSinceLogin, risk, level };
        }).sort((a, b) => b.risk - a.risk);
        const atRisk = results.filter(r => r.risk > 50);
        res.json({
            success: true,
            predictedChurnPercent: users.length ? Math.round((atRisk.length / users.length) * 100) : 0,
            atRiskUsers: atRisk.slice(0, 50), totalAnalyzed: users.length
        });
    } catch (err) { 
        res.status(500).json({ error: err.message }); 
    }
});

router.get('/analytics/devices', verifyAdmin, async (req, res) => {
    try {
        const stats = await User.aggregate([
            { $match: { 'deviceInfo.platform': { $exists: true, $ne: null, $ne: '' } } },
            { $group: { _id: '$deviceInfo.platform', count: { $sum: 1 } } }
        ]);
        const total = stats.reduce((s, i) => s + i.count, 0);
        const devices = stats.map(s => ({ platform: s._id, count: s.count, percent: total ? Math.round((s.count / total) * 100) : 0 }));
        res.json({ success: true, devices, total });
    } catch (err) { 
        res.status(500).json({ error: err.message }); 
    }
});

router.get('/analytics/engagement', verifyAdmin, async (req, res) => {
    try {
        const now = new Date();
        const users = await User.find({ isBlocked: false }).select('fname phoneNumber lastSeen createdAt messagesCount contacts groups').limit(1000).lean();
        let totalScore = 0;
        const scored = users.map(u => {
            const daysSinceLogin = u.lastSeen ? Math.floor((now - new Date(u.lastSeen)) / 86400000) : 999;
            const activityScore = Math.max(0, 30 - daysSinceLogin * 3);
            const msgScore = Math.min(20, Math.round((u.messagesCount || 0) / 5));
            const friendsScore = Math.min(15, (u.contacts?.length || 0));
            const groupsScore = Math.min(10, (u.groups?.length || 0) * 3);
            const ageDays = Math.floor((now - new Date(u.createdAt)) / 86400000);
            const ageScore = Math.min(10, Math.round(ageDays / 30) * 2);
            const score = Math.min(100, activityScore + msgScore + friendsScore + groupsScore + ageScore);
            totalScore += score;
            let level = 'INACTIVE';
            if (score > 80) level = 'SUPER_USER'; else if (score > 60) level = 'HIGH'; else if (score > 40) level = 'MEDIUM'; else if (score > 20) level = 'LOW';
            return { userId: u._id, name: u.fname || u.phoneNumber, score, level };
        });
        res.json({
            success: true,
            avgScore: users.length ? Math.round(totalScore / users.length) : 0,
            powerUsers: scored.filter(s => s.score > 80).length,
            atRisk: scored.filter(s => s.score < 40).length,
            users: scored.sort((a, b) => b.score - a.score).slice(0, 50)
        });
    } catch (err) { 
        res.status(500).json({ error: err.message }); 
    }
});

router.get('/analytics/isp-quality', verifyAdmin, async (req, res) => {
    try {
        const stats = await IPLog.aggregate([
            { $match: { 'location.isp': { $exists: true, $ne: null, $ne: 'Unknown' } } },
            { $group: { _id: '$location.isp', count: { $sum: 1 } } }, { $sort: { count: -1 } }, { $limit: 15 }
        ]);
        res.json({ success: true, isps: stats });
    } catch (err) { 
        res.status(500).json({ error: err.message }); 
    }
});

// ================= APP CRASH REPORTS =================
router.post('/app/crash-report', async (req, res) => {
    try {
        const { userId, platform, errorMessage, stackTrace, appVersion } = req.body;
        if (!errorMessage) return res.status(400).json({ error: 'errorMessage inahitajika' });
        await CrashReport.create({
            userId: userId || 'unknown',
            platform: platform || 'web',
            errorMessage: String(errorMessage).slice(0, 2000),
            stackTrace: stackTrace ? String(stackTrace).slice(0, 5000) : '',
            appVersion: appVersion || 'unknown'
        });
        res.json({ success: true });
    } catch (err) {
        console.error('Crash report error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ================= REALTIME DASHBOARD =================
router.get('/system/realtime-dashboard', verifySystemAdmin, async (req, res) => {
    try {
        const now = new Date();
        const oneMinuteAgo = new Date(Date.now() - 60 * 1000);
        const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
        const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const oneWeekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

        const [totalUsers, onlineUsers, newUsersToday, totalMessages, messagesLastMinute, messagesLastHour, failedMessages, activeCalls, completedCalls, totalTranslations, successfulTranslations] = await Promise.all([
            User.countDocuments(), sockets.onlineUsersMap.size, User.countDocuments({ createdAt: { $gte: oneDayAgo } }),
            Message.countDocuments(), Message.countDocuments({ createdAt: { $gte: oneMinuteAgo } }), Message.countDocuments({ createdAt: { $gte: oneHourAgo } }),
            Message.countDocuments({ isBlocked: true, createdAt: { $gte: oneHourAgo } }), Call.countDocuments({ status: 'active' }),
            Call.countDocuments({ status: 'ended' }), TranslationLog.countDocuments(), TranslationLog.countDocuments({ success: true })
        ]);

        const deliveryRate = totalMessages > 0 ? (((totalMessages - failedMessages) / totalMessages) * 100).toFixed(2) : 100;
        const translationAccuracy = totalTranslations > 0 ? ((successfulTranslations / totalTranslations) * 100).toFixed(2) : 100;

        const dbStats = await mongoose.connection.db.stats();
        const dbPingStart = Date.now();
        await mongoose.connection.db.command({ ping: 1 });
        const dbLatency = Date.now() - dbPingStart;

        const memory = process.memoryUsage();
        const totalMemory = os.totalmem(), freeMemory = os.freemem(), usedMemory = totalMemory - freeMemory;
        const cpus = os.cpus();
        let idle = 0, total = 0;
        cpus.forEach(cpu => { 
            for (let type in cpu.times) { 
                total += cpu.times[type]; 
            } 
            idle += cpu.times.idle; 
        });
        const cpuUsage = Number(((1 - idle / total) * 100).toFixed(2));

        let uploadFiles = 0, uploadSize = 0;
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

        const errorsToday = recentLogs.filter(log => log.type === 'error' && new Date(log.timestamp) >= oneDayAgo).length;
        const totalSockets = config.io.sockets.sockets.size;
        const rooms = [];
        config.io.sockets.adapter.rooms.forEach((clients, room) => { 
            if (!config.io.sockets.sockets.get(room)) rooms.push({ room, participants: clients.size }); 
        });

        const weeklyStats = [];
        for (let i = 6; i >= 0; i--) {
            const start = new Date(); start.setDate(start.getDate() - i); start.setHours(0, 0, 0, 0);
            const end = new Date(); end.setDate(end.getDate() - i); end.setHours(23, 59, 59, 999);
            const count = await Message.countDocuments({ createdAt: { $gte: start, $lte: end } });
            weeklyStats.push({ day: start.toLocaleDateString('en-US', { weekday: 'short' }), messages: count });
        }
        
        let systemHealth = 100;
        if (cpuUsage > 80) systemHealth -= 20;
        if ((usedMemory / totalMemory) * 100 > 85) systemHealth -= 20;
        if (dbLatency > 300) systemHealth -= 20;
        if (failedMessages > 100) systemHealth -= 15;
        if (errorsToday > 20) systemHealth -= 15;

        res.json({
            success: true, timestamp: now,
            health: { overall: systemHealth, status: systemHealth >= 80 ? 'healthy' : systemHealth >= 50 ? 'warning' : 'critical' },
            users: { total: totalUsers, online: onlineUsers, newToday: newUsersToday },
            messaging: { totalMessages, messagesLastMinute, messagesLastHour, failedMessages, deliveryRate: Number(deliveryRate) },
            calls: { activeCalls, completedCalls },
            translations: { totalTranslations, successfulTranslations, accuracy: Number(translationAccuracy) },
            websocket: { sockets: totalSockets, rooms },
            database: { connected: mongoose.connection.readyState === 1, latency: dbLatency, collections: dbStats.collections, documents: dbStats.objects, dataSizeMB: (dbStats.dataSize / 1024 / 1024).toFixed(2) },
            server: { 
                uptimeHours: (process.uptime() / 3600).toFixed(2), 
                platform: os.platform(), 
                nodeVersion: process.version, 
                cpuUsage, 
                cpuCores: cpus.length, 
                totalMemoryGB: (totalMemory / 1024 / 1024 / 1024).toFixed(2), 
                usedMemoryGB: (usedMemory / 1024 / 1024 / 1024).toFixed(2), 
                freeMemoryGB: (freeMemory / 1024 / 1024 / 1024).toFixed(2), 
                heapUsedMB: (memory.heapUsed / 1024 / 1024).toFixed(2), 
                rssMB: (memory.rss / 1024 / 1024).toFixed(2) 
            },
            storage: { files: uploadFiles, totalStorageGB: (uploadSize / 1024 / 1024 / 1024).toFixed(2) },
            logs: { totalLogs: recentLogs.length, errorsToday },
            analytics: { weeklyStats }
        });
    } catch (err) {
        console.error('Realtime dashboard error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ============================================================
//  EXPORTS
// ============================================================
module.exports = router;