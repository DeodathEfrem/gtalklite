// ============================================================
//  server.js  —  GtalkLite entry point
//  Connects config, models, sockets, and routes
// ============================================================

const path = require('path');
const config = require('./config');
const { app, server, io, PORT } = config;

// 1. Register all models (including the query-tracking plugin)
require('./models');

// 2. Register all middlewares
const { requireEntryGate, signEntryToken } = require('./middleware');

// 3. Register Socket.io event handlers
const socketHandler = require('./sockets');
socketHandler.initSockets(io);

// 4. Load all routes
const authUserRoutes = require('./routes-auth-users');
const messagingRoutes = require('./routes-messaging');
const attachmentRoutes = require('./routes-attachments');
const messageActionRoutes = require('./routes-message-actions');
const adminRoutes = require('./routes-admin');
const systemRoutes = require('./routes-system');

// 5. Entry gate & dashboard HTML routes
app.get('/', (req, res) => {
    const acceptHeader = req.headers.accept || '';
    if (acceptHeader.includes('text/html')) {
        res.cookie(config.ENTRY_COOKIE, signEntryToken(), {
            httpOnly: true, sameSite: 'lax', maxAge: config.ENTRY_TTL_MS
        });
        res.sendFile(path.join(__dirname, 'dashboard-login.html'));
    } else {
        res.json({ status: "ONLINE", message: "GtalkLite Server", docs: "/api-docs" });
    }
});

app.get('/dashboard', requireEntryGate, (req, res) => res.sendFile(path.join(__dirname, 'dashboard-login.html')));
app.get('/dashboard/main', requireEntryGate, (req, res) => res.sendFile(path.join(__dirname, 'dashboard.html')));
app.get('/system-dashboard', requireEntryGate, (req, res) => res.sendFile(path.join(__dirname, 'system-dashboard.html')));

// 6. Mount API routes
app.use('/api', authUserRoutes);
app.use('/api', messagingRoutes);
app.use('/api', attachmentRoutes);
app.use('/api', messageActionRoutes);
app.use('/api', adminRoutes);
app.use('/api', systemRoutes);

// 7. Global error handler (must be last)
app.use((err, req, res, next) => {
    console.error('❌ Unhandled Express error:', err);
    if (res.headersSent) return next(err);
    res.status(500).json({ success: false, error: 'Server error', message: err.message });
});


// Register all services (push notifications, translation, steganography, ClamAV, background jobs)
require('./services');


// 8. Start server
server.listen(PORT, () => {
    console.log(`\n========================================`);
    console.log(`🚀 GtalkLite Server is Running!`);
    console.log(`========================================`);
    console.log(`📡 Local: http://localhost:${PORT}`);
    console.log(`📊 Admin Dashboard: http://localhost:${PORT}/dashboard`);
    console.log(`🔧 System Dashboard: http://localhost:${PORT}/system-dashboard`);
    console.log(`========================================`);
    console.log(`⚡ ARCHITECTURE: Modular Structure`);
    console.log(`   ├─ config.js (Environment)`);
    console.log(`   ├─ models.js (43 schemas)`);
    console.log(`   ├─ sockets.js (WebSocket)`);
    console.log(`   ├─ routes-*.js (APIs)`);
    console.log(`========================================\n`);
});