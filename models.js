// ============================================================
//  models.js  —  Schemas ZOTE 43 za GtalkLite + Query-Tracking Plugin
//  Inatengeneza: 43 models, 1 global mongoose plugin
//  Inahitaji: mongoose, crypto  (helpers kutoka utils.js)
// ============================================================

const { mongoose } = require('./config');   // hii inahakikisha plugin ya config.js tayari imesajiliwa
const crypto = require('crypto');

// ⚠️ Helpers hizi zitakuwa imported kutoka utils.js katika project halisi
// Ila hapa nimezi-weka kama placeholder imports ili models.js iwe self-contained
const { normalizePhoneNumber, hmacPhoneHash } = require('./utils');




























// ============================================================
//  SECTION 1: USER SCHEMA (Model #1)
// ============================================================
const UserSchema = new mongoose.Schema({
    phoneNumber: { type: String, required: true, unique: true },
    phoneHash: { type: String, index: true },
    fname: { type: String, trim: true },
    middleName: { type: String, trim: true },
    lastname: { type: String, trim: true },
    email: { type: String, lowercase: true, trim: true },
    password: { type: String, select: false },
    gender: String,
    photo: { type: String, default: '' },

    otp: String,
    otpExpires: Date,
    otpRequestCount: { type: Number, default: 0 },
    otpRequestBlockedUntil: { type: Date, default: null },
    otpVerifyAttempts: { type: Number, default: 0 },
    otpVerifyBlockedUntil: { type: Date, default: null },
    emailRecoveryAttempts: { type: Number, default: 0 },
    emailRecoveryBlockedUntil: { type: Date, default: null },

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
    deviceInfo: { type: Object, default: {} },

    editHistory: [{
        messageId: { type: mongoose.Schema.Types.ObjectId, ref: 'Message' },
        oldText: String,
        newText: String,
        editedAt: { type: Date, default: Date.now }
    }],

    pinnedMessages: [{
        messageId: { type: mongoose.Schema.Types.ObjectId, ref: 'Message' },
        pinnedAt: { type: Date, default: Date.now }
    }],

    savedMessages: [{
        messageId: { type: mongoose.Schema.Types.ObjectId, ref: 'Message' },
        note: { type: String, default: '' },
        savedAt: { type: Date, default: Date.now }
    }],

    pollsCreated: [{
        pollId: { type: mongoose.Schema.Types.ObjectId, ref: 'Poll' },
        createdAt: { type: Date, default: Date.now }
    }],

    events: [{
        eventId: { type: mongoose.Schema.Types.ObjectId, ref: 'Event' },
        status: { type: String, enum: ['attending', 'maybe', 'declined', 'created'], default: 'attending' },
        addedAt: { type: Date, default: Date.now }
    }],

    activeLocationShare: {
        shareId: { type: mongoose.Schema.Types.ObjectId, ref: 'LocationShare' },
        chatId: String,
        startedAt: Date,
        expiresAt: Date
    },

    privacySettings: {
        readReceipts: { type: Boolean, default: true },
        typingIndicator: { type: Boolean, default: true },
        lastSeen: { type: Boolean, default: true },
        profilePhoto: { type: String, enum: ['everyone', 'contacts', 'nobody'], default: 'everyone' },
        onlineStatus: { type: String, enum: ['everyone', 'contacts', 'nobody'], default: 'everyone' }
    },

    consent: {
        privacyPolicyVersion: { type: String, default: null },
        acceptedAt: { type: Date, default: null }
    },

    recalledMessages: [{
        messageId: { type: mongoose.Schema.Types.ObjectId, ref: 'Message' },
        recalledAt: { type: Date, default: Date.now }
    }],

    cloudBackups: [{
        backupId: { type: mongoose.Schema.Types.ObjectId, ref: 'CloudBackup' },
        createdAt: { type: Date, default: Date.now },
        fileUrl: String,
        size: Number,
        status: { type: String, enum: ['pending', 'completed', 'failed'], default: 'pending' }
    }],

    fcmTokens: [{
        token: { type: String, required: true },
        deviceInfo: {
            platform: { type: String, enum: ['ios', 'android', 'web'], default: 'web' },
            model: String,
            appVersion: String,
            osVersion: String
        },
        isActive: { type: Boolean, default: true },
        lastUsed: { type: Date, default: Date.now },
        registeredAt: { type: Date, default: Date.now }
    }],

    savedMessagesCount: { type: Number, default: 0 },
    pinnedMessagesCount: { type: Number, default: 0 },
    messagesEdited: { type: Number, default: 0 },
    messagesRecalled: { type: Number, default: 0 },
    pollsParticipated: { type: Number, default: 0 },
    eventsAttended: { type: Number, default: 0 },
    lastLocationShare: { type: Date },

    backupPreferences: {
        autoBackup: { type: Boolean, default: false },
        backupFrequency: { type: String, enum: ['daily', 'weekly', 'monthly'], default: 'weekly' },
        lastAutoBackup: { type: Date }
    },

    notificationPreferences: {
        messages: { type: Boolean, default: true },
        calls: { type: Boolean, default: true },
        broadcasts: { type: Boolean, default: true },
        ephemeral: { type: Boolean, default: true },
        events: { type: Boolean, default: true },
        polls: { type: Boolean, default: true },
        mentions: { type: Boolean, default: true },
        sound: { type: Boolean, default: true },
        vibration: { type: Boolean, default: true }
    },

    doNotDisturb: {
        enabled: { type: Boolean, default: false },
        startTime: { type: String, default: '22:00' },
        endTime: { type: String, default: '07:00' },
        days: { type: [String], default: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] }
    },

    security: {
        twoFactorEnabled: { type: Boolean, default: false },
        twoFactorSecret: { type: String },
        backupCodes: { type: [String] },
        lastPasswordChange: { type: Date },
        loginHistory: [{
            ip: String,
            location: String,
            device: String,
            timestamp: { type: Date, default: Date.now },
            success: { type: Boolean, default: true }
        }]
    },

    appSettings: {
        language: { type: String, default: 'en' },
        theme: { type: String, enum: ['light', 'dark', 'system'], default: 'system' },
        fontSize: { type: Number, default: 16 },
        enterToSend: { type: Boolean, default: true },
        translationEnabled: { type: Boolean, default: false }
    },

    blockedUsers: [{
        userId: { type: String },
        blockedAt: { type: Date, default: Date.now },
        reason: { type: String, default: '' }
    }],

    contacts: [{
        userId: { type: String },
        name: { type: String },
        phoneNumber: { type: String },
        addedAt: { type: Date, default: Date.now },
        isStarred: { type: Boolean, default: false },
        lastInteraction: { type: Date }
    }],

    groups: [{
        groupId: { type: String },
        groupName: { type: String },
        joinedAt: { type: Date, default: Date.now },
        role: { type: String, enum: ['member', 'admin', 'owner'], default: 'member' },
        isMuted: { type: Boolean, default: false }
    }],

    status: {
        text: { type: String, default: '' },
          
        emoji: { type: String, default: '' },
        updatedAt: { type: Date },
        expiresAt: { type: Date }
    },

        referralCode: { type: String, default: undefined, index: { unique: true, partialFilterExpression: { referralCode: { $type: 'string' } } } },
    referredBy: { type: String },
    referrals: { type: Number, default: 0 },

    accountStatus: {
        type: { type: String, enum: ['active', 'suspended', 'deleted', 'deactivated'], default: 'active' },
        deactivatedAt: { type: Date }
    },

    isShadowBanned: { type: Boolean, default: false },
    shadowBanReason: { type: String, default: '' },
    shadowBannedAt: { type: Date, default: null },
    shadowBannedBy: { type: String, default: '' },

    temporaryRestriction: {
        isRestricted: { type: Boolean, default: false },
        reason: { type: String, default: '' },
        restrictedAt: { type: Date, default: null },
        restrictedUntil: { type: Date, default: null },
        restrictedBy: { type: String, default: '' }
    }
}, { timestamps: true });

// Indexes za User
UserSchema.index({ 'fcmTokens.token': 1 });
UserSchema.index({ 'contacts.userId': 1 });
UserSchema.index({ 'groups.groupId': 1 });
UserSchema.index({ 'security.twoFactorEnabled': 1 });
UserSchema.index({ lastSeen: -1 });
UserSchema.index({ isOnline: 1 });
UserSchema.index({ createdAt: -1 });
UserSchema.index({ isShadowBanned: 1 });
UserSchema.index({ 'temporaryRestriction.isRestricted': 1 });

// Virtuals
UserSchema.virtual('fullName').get(function () {
    return `${this.fname || ''} ${this.middleName || ''} ${this.lastname || ''}`.trim();
});
UserSchema.virtual('displayName').get(function () {
    return this.fname || this.phoneNumber || 'User';
});
UserSchema.virtual('isActive').get(function () {
    return this.accountStatus.type === 'active' && !this.isBlocked;
});

// Methods
UserSchema.methods = {
    addSavedMessage: async function (messageId, note = '') {
        if (!this.savedMessages.some(s => s.messageId.toString() === messageId.toString())) {
            this.savedMessages.push({ messageId, note, savedAt: new Date() });
            this.savedMessagesCount = this.savedMessages.length;
            await this.save();
            return true;
        }
        return false;
    },
    removeSavedMessage: async function (messageId) {
        this.savedMessages = this.savedMessages.filter(s => s.messageId.toString() !== messageId.toString());
        this.savedMessagesCount = this.savedMessages.length;
        await this.save();
    },
    addPinnedMessage: async function (messageId) {
        if (!this.pinnedMessages.some(p => p.messageId.toString() === messageId.toString())) {
            this.pinnedMessages.push({ messageId, pinnedAt: new Date() });
            this.pinnedMessagesCount = this.pinnedMessages.length;
            await this.save();
            return true;
        }
        return false;
    },
    removePinnedMessage: async function (messageId) {
        this.pinnedMessages = this.pinnedMessages.filter(p => p.messageId.toString() !== messageId.toString());
        this.pinnedMessagesCount = this.pinnedMessages.length;
        await this.save();
    },
    addEditHistory: async function (messageId, oldText, newText) {
        this.editHistory.push({ messageId, oldText, newText, editedAt: new Date() });
        this.messagesEdited += 1;
        await this.save();
    },
    addRecalledMessage: async function (messageId) {
        this.recalledMessages.push({ messageId, recalledAt: new Date() });
        this.messagesRecalled += 1;
        await this.save();
    },
    addFCMToken: async function (token, deviceInfo = {}) {
        const existing = this.fcmTokens.find(t => t.token === token);
        if (existing) {
            existing.isActive = true;
            existing.lastUsed = new Date();
            existing.deviceInfo = { ...existing.deviceInfo, ...deviceInfo };
        } else {
            this.fcmTokens.push({
                token, deviceInfo, isActive: true,
                lastUsed: new Date(), registeredAt: new Date()
            });
        }
        await this.save();
        return this.fcmTokens;
    },
    removeFCMToken: async function (token) {
        const existing = this.fcmTokens.find(t => t.token === token);
        if (existing) {
            existing.isActive = false;
            await this.save();
            return true;
        }
        return false;
    },
    getActiveTokens: function () {
        return this.fcmTokens.filter(t => t.isActive).map(t => t.token);
    },
    isInDNDMode: function () {
        if (!this.doNotDisturb.enabled) return false;
        const now = new Date();
        const currentTime = now.getHours().toString().padStart(2, '0') + ':' + now.getMinutes().toString().padStart(2, '0');
        const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
        const currentDay = days[now.getDay()];
        if (!this.doNotDisturb.days.includes(currentDay)) return false;
        const start = this.doNotDisturb.startTime;
        const end = this.doNotDisturb.endTime;
        if (start <= end) return currentTime >= start && currentTime <= end;
        return currentTime >= start || currentTime <= end;
    },
    shouldNotify: function (type) {
        if (this.isInDNDMode()) return false;
        const prefs = this.notificationPreferences;
        switch (type) {
            case 'message': return prefs.messages;
            case 'call': return prefs.calls;
            case 'broadcast': return prefs.broadcasts;
            case 'ephemeral': return prefs.ephemeral;
            case 'event': return prefs.events;
            case 'poll': return prefs.polls;
            case 'mention': return prefs.mentions;
            default: return true;
        }
    }
};

// Pre-save hook
UserSchema.pre('save', function () {
    if (this.isModified('phoneNumber') || !this.phoneHash) {
        const normalizedOwn = normalizePhoneNumber(this.phoneNumber, this.location?.country || null);
        this.phoneHash = hmacPhoneHash(normalizedOwn || this.phoneNumber);
    }
    if (this.isOnline && !this.lastSeen) {
        this.lastSeen = new Date();
    }
    if (!this.referralCode) {
        const timestamp = Date.now().toString(36).toUpperCase();
        const random = Math.random().toString(36).substring(2, 6).toUpperCase();
        this.referralCode = 'REF' + timestamp + random;
    }
    this.savedMessagesCount = Array.isArray(this.savedMessages) ? this.savedMessages.length : 0;
    this.pinnedMessagesCount = Array.isArray(this.pinnedMessages) ? this.pinnedMessages.length : 0;
});

const User = mongoose.model('User', UserSchema);

// ============================================================
//  SECTION 2: AUTH / OTP SCHEMAS (Model #2)
// ============================================================
const OtpRequestSchema = new mongoose.Schema({
    phoneNumber: String,
    otp: String,
    createdAt: { type: Date, default: Date.now }
});
const OtpRequest = mongoose.model('OtpRequest', OtpRequestSchema);

// ============================================================
//  SECTION 3: MESSAGING CORE (Models #3-6)
// ============================================================







// --- Model #3: Message ---
const MessageSchema = new mongoose.Schema({
    sender: String,
    receiver: String,
    text: String,
    originalText: String,
    translatedText: String,
    attachment: {
        kind: { type: String, enum: ['image', 'video', 'document'] },
        url: String,
        name: String,
        size: Number,
        mime: String
    },
    replyTo: {
        messageId: String,
        sender: String,
        text: String,
        kind: { type: String, enum: ['text', 'image', 'video', 'document'] },
        name: String
    },
    forwarded: { type: Boolean, default: false },
    starredBy: [String],
    deletedFor: [String],
    isBlocked: { type: Boolean, default: false },
    blockedReason: String,
    isShadowHidden: { type: Boolean, default: false },
    createdAt: { type: Date, default: Date.now },
    isEdited: { type: Boolean, default: false },
    editedAt: { type: Date },
    editCount: { type: Number, default: 0 },
    editHistory: [{ oldText: String, editedAt: Date, editedBy: String }],
    isPinned: { type: Boolean, default: false },
    pinnedAt: { type: Date },
    pinnedBy: { type: String },
    isRecalled: { type: Boolean, default: false },
    recalledAt: { type: Date },
    readBy: [{ userId: String, readAt: Date }],
    deliveredTo: [{ userId: String, deliveredAt: Date }]
});

// ⬅️ MPYA: indexes za Message (zinaondoa collection scans kwenye queries za mazungumzo na metrics)
MessageSchema.index({ sender: 1, receiver: 1, createdAt: -1 });
MessageSchema.index({ receiver: 1, sender: 1, createdAt: -1 });
MessageSchema.index({ createdAt: -1 });
MessageSchema.index({ isBlocked: 1 });

const Message = mongoose.model('Message', MessageSchema);

// --- Model #4: EditHistory ---
const EditHistorySchema = new mongoose.Schema({
    messageId: { type: mongoose.Schema.Types.ObjectId, ref: 'Message', required: true },
    oldText: { type: String, required: true },
    editedAt: { type: Date, default: Date.now },
    editedBy: { type: String, required: true }
});
const EditHistory = mongoose.model('EditHistory', EditHistorySchema);

// --- Model #5: Pin ---
const PinSchema = new mongoose.Schema({
    messageId: { type: mongoose.Schema.Types.ObjectId, ref: 'Message', required: true },
    chatId: { type: String, required: true },
    pinnedBy: { type: String, required: true },
    pinnedAt: { type: Date, default: Date.now },
    isPinned: { type: Boolean, default: true }
});
const Pin = mongoose.model('Pin', PinSchema);

// --- Model #6: SavedMessage ---
const SavedMessageSchema = new mongoose.Schema({
    userId: { type: String, required: true, index: true },
    messageId: { type: mongoose.Schema.Types.ObjectId, ref: 'Message', required: true },
    chatId: { type: String },
    note: { type: String, default: '' },
    savedAt: { type: Date, default: Date.now }
});
const SavedMessage = mongoose.model('SavedMessage', SavedMessageSchema);

// ============================================================
//  SECTION 4: POLLS & EVENTS (Models #7-8)
// ============================================================

// --- Model #7: Poll (+ PollOption sub-schema) ---
const PollOptionSchema = new mongoose.Schema({
    text: { type: String, required: true },
    votes: [{ type: String }]
});
const PollSchema = new mongoose.Schema({
    chatId: { type: String, required: true },
    createdBy: { type: String, required: true },
    question: { type: String, required: true },
    options: [PollOptionSchema],
    allowMultiple: { type: Boolean, default: false },
    isActive: { type: Boolean, default: true },
    createdAt: { type: Date, default: Date.now },
    expiresAt: { type: Date },
    totalVotes: { type: Number, default: 0 }
});
const Poll = mongoose.model('Poll', PollSchema);

// --- Model #8: Event ---
const EventSchema = new mongoose.Schema({
    chatId: { type: String, required: true },
    createdBy: { type: String, required: true },
    title: { type: String, required: true },
    description: { type: String, default: '' },
    location: { type: String, default: '' },
    startTime: { type: Date, required: true },
    endTime: { type: Date },
    isAllDay: { type: Boolean, default: false },
    attendees: [{ type: String }],
    reminders: [{
        time: { type: Date },
        sent: { type: Boolean, default: false }
    }],
    status: { type: String, enum: ['upcoming', 'ongoing', 'completed', 'cancelled'], default: 'upcoming' },
    createdAt: { type: Date, default: Date.now }
});
const Event = mongoose.model('Event', EventSchema);

// ============================================================
//  SECTION 5: LOCATION & PRIVACY (Models #9-11)
// ============================================================

// --- Model #9: LocationShare ---
const LocationShareSchema = new mongoose.Schema({
    chatId: { type: String, required: true },
    sharedBy: { type: String, required: true },
    latitude: { type: Number, required: true },
    longitude: { type: Number, required: true },
    accuracy: { type: Number, default: 0 },
    duration: { type: Number, default: 900 },
    startTime: { type: Date, default: Date.now },
    endTime: { type: Date },
    isActive: { type: Boolean, default: true },
    locationHistory: [{
        latitude: Number,
        longitude: Number,
        timestamp: { type: Date, default: Date.now }
    }]
});
const LocationShare = mongoose.model('LocationShare', LocationShareSchema);

// --- Model #10: ReadReceiptSettings ---
const ReadReceiptSettingsSchema = new mongoose.Schema({
    userId: { type: String, required: true, unique: true },
    readReceipts: { type: Boolean, default: true },
    typingIndicator: { type: Boolean, default: true },
    lastSeen: { type: Boolean, default: true }
});
const ReadReceiptSettings = mongoose.model('ReadReceiptSettings', ReadReceiptSettingsSchema);

// --- Model #11: MessageRecall ---
const MessageRecallSchema = new mongoose.Schema({
    messageId: { type: mongoose.Schema.Types.ObjectId, ref: 'Message', required: true },
    recalledBy: { type: String, required: true },
    recalledAt: { type: Date, default: Date.now },
    isRecalled: { type: Boolean, default: true }
});
const MessageRecall = mongoose.model('MessageRecall', MessageRecallSchema);

// ============================================================
//  SECTION 6: BACKUP & DELETION (Models #12-14)
// ============================================================

// --- Model #12: CloudBackup ---
const CloudBackupSchema = new mongoose.Schema({
    userId: { type: String, required: true, index: true },
    fileUrl: { type: String, required: true },
    fileSize: { type: Number },
    encryptionKey: { type: String },
    status: { type: String, enum: ['pending', 'completed', 'failed'], default: 'pending' },
    createdAt: { type: Date, default: Date.now },
    restoredAt: { type: Date },
    metadata: {
        messageCount: { type: Number, default: 0 },
        chatCount: { type: Number, default: 0 },
        version: { type: String, default: '1.0.0' }
    }
});
const CloudBackup = mongoose.model('CloudBackup', CloudBackupSchema);

// --- Model #13: DeletedUserBackup ---
const DeletedUserBackupSchema = new mongoose.Schema({
    originalUserId: { type: String, required: true, index: true },
    userData: { type: Object, required: true },
    deletedBy: String,
    deletedAt: { type: Date, default: Date.now },
    isRestored: { type: Boolean, default: false },
    restoredAt: { type: Date, default: null }
});
const DeletedUserBackup = mongoose.model('DeletedUserBackup', DeletedUserBackupSchema);

// --- Model #14: DeletedMessage ---
const DeletedMessageSchema = new mongoose.Schema({
    originalText: String,
    sender: String,
    receiver: String,
    reason: String,
    deletedBy: String,
    deletedAt: { type: Date, default: Date.now }
});
const DeletedMessage = mongoose.model('DeletedMessage', DeletedMessageSchema);

// ============================================================
//  SECTION 7: BROADCAST (Models #15-16)
// ============================================================

// --- Model #15: Broadcast ---
const BroadcastSchema = new mongoose.Schema({
    message: String,
    type: String,
    target: String,
    sentBy: String,
    sentAt: { type: Date, default: Date.now },
    recipients: Number,
    priority: { type: String, enum: ['normal', 'high', 'emergency'], default: 'normal' }
});
const Broadcast = mongoose.model('Broadcast', BroadcastSchema);

// --- Model #16: BroadcastMedia ---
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

// ============================================================
//  SECTION 8: TRANSLATION & LOGS (Models #17-21)
// ============================================================

// --- Model #17: TranslationLog ---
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

// --- Model #18: SpamLog ---
const SpamLogSchema = new mongoose.Schema({
    userId: String,
    userName: String,
    userPhone: String,
    message: String,
    reason: String,
    timestamp: { type: Date, default: Date.now }
});
const SpamLog = mongoose.model('SpamLog', SpamLogSchema);

// --- Model #19: ModerationLog ---
const ModerationLogSchema = new mongoose.Schema({
    type: { type: String, enum: ['spam', 'toxic', 'hate', 'scam', 'nsfw'], required: true },
    content: String,
    userId: String,
    userName: String,
    score: { type: Number, default: 0 },
    matchedWords: [String],
    media: String,
    messageId: String,
    source: String,
    status: { type: String, enum: ['pending', 'approved', 'removed', 'blocked'], default: 'pending' },
    reviewedBy: String,
    reviewedAt: Date,
    createdAt: { type: Date, default: Date.now }
});
const ModerationLog = mongoose.model('ModerationLog', ModerationLogSchema);

// --- Model #20: SuspiciousLog ---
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

// --- Model #21: IPLog ---
const IPLogSchema = new mongoose.Schema({
    userId: { type: String, required: true, index: true },
    ip: { type: String, required: true },
    location: { type: Object, default: {} },
    device: { type: String, default: 'unknown' },
    userAgent: { type: String, default: '' },
    action: { type: String, enum: ['login', 'otp_verify', 'profile_update', 'recovery'], default: 'login' },
    createdAt: { type: Date, default: Date.now }
});
IPLogSchema.index({ userId: 1, createdAt: -1 });
const IPLog = mongoose.model('IPLog', IPLogSchema);

// ============================================================
//  SECTION 9: CONTACT SYNC (Model #22)
// ============================================================
const ContactSyncSchema = new mongoose.Schema({
    ownerId: { type: String, required: true, index: true },
    contactPhoneHash: { type: String, required: true },
    contactPhoneNormalized: { type: String, default: '' },
    localName: { type: String, default: '' },
    matchedUserId: { type: String, default: null, index: true },
    isRegistered: { type: Boolean, default: false },
    lastSyncedAt: { type: Date, default: Date.now }
});
ContactSyncSchema.index({ ownerId: 1, contactPhoneHash: 1 }, { unique: true });
const ContactSync = mongoose.model('ContactSync', ContactSyncSchema);

// ============================================================
//  SECTION 10: CHAT ROOM & CALLS (Models #23-24)
// ============================================================

// --- Model #23: Room ---
const RoomSchema = new mongoose.Schema({
    roomName: String,
    participants: [{ type: String }],
    createdAt: { type: Date, default: Date.now },
    lastActivity: Date
});
const Room = mongoose.model('Room', RoomSchema);

// --- Model #24: Call ---
const CallSchema = new mongoose.Schema({
    callId: { type: String, required: true, unique: true },
    callType: { type: String, enum: ['voice', 'video'], required: true },
    mode: { type: String, enum: ['1-1', 'group'], default: '1-1' },
    callerId: { type: String, required: true },
    receiverId: { type: String, default: null },
    participants: [{
        userId: String,
        phoneNumber: String,
        name: String,
        joinedAt: Date,
        leftAt: { type: Date, default: null },
        participantStatus: {
            type: String,
            enum: ['ringing', 'connected', 'left', 'rejected', 'missed'],
            default: 'ringing'
        }
    }],
    status: {
        type: String,
        enum: ['ringing', 'active', 'answered', 'missed', 'rejected', 'failed'],
        default: 'ringing'
    },
    startTime: { type: Date, default: Date.now },
    endTime: { type: Date, default: null },
    duration: { type: Number, default: 0 },
    endedBy: {
        type: { type: String, enum: ['admin', 'participant', 'timeout', 'system'], default: null },
        userId: String,
        reason: { type: String, default: '' }
    }
}, { timestamps: true });

CallSchema.index({ status: 1 });
CallSchema.index({ startTime: -1 });
CallSchema.index({ 'participants.userId': 1 });
CallSchema.index({ callerId: 1 });

const Call = mongoose.model('Call', CallSchema);

// ============================================================
//  SECTION 11: AUDIT & SECURITY (Models #25-26)
// ============================================================

// --- Model #25: AuditLog (hash-chain) ---
const AuditLogSchema = new mongoose.Schema({
    action: String,
    adminId: String,
    adminName: String,
    targetUserId: String,
    targetUserName: String,
    details: Object,
    ip: String,
    timestamp: { type: Date, default: Date.now },
    hash: { type: String },
    previousHash: { type: String, default: '0x0000000000000000' }
});

AuditLogSchema.pre('save', async function () {
    if (this.hash) return;
    try {
        const last = await this.constructor.findOne().sort({ timestamp: -1 }).select('hash').lean();
        this.previousHash = last?.hash || '0x0000000000000000';
        const payload = `${this.action}|${this.adminName || ''}|${this.targetUserId || ''}|${JSON.stringify(this.details || {})}|${this.previousHash}|${Date.now()}`;
        this.hash = '0x' + crypto.createHash('sha256').update(payload).digest('hex').slice(0, 32);
    } catch (e) {
        console.error('Audit hash-chain error:', e);
    }
});

const AuditLog = mongoose.model('AuditLog', AuditLogSchema);

// --- Model #26: FeatureFlag ---
const FeatureFlagSchema = new mongoose.Schema({
    name: { type: String, unique: true },
    enabled: { type: Boolean, default: false },
    rollout: { type: Number, default: 0 },
    description: String
});
const FeatureFlag = mongoose.model('FeatureFlag', FeatureFlagSchema);

// ============================================================
//  SECTION 12: FCM & NOTIFICATIONS (Models #27-29)
// ============================================================

// --- Model #27: FCMToken ---
const FCMTokenSchema = new mongoose.Schema({
    userId: { type: String, required: true, index: true },
    token: { type: String, required: true, unique: true },
    deviceInfo: {
        platform: { type: String, enum: ['ios', 'android', 'web'], default: 'web' },
        model: String,
        appVersion: String,
        osVersion: String
    },
    isActive: { type: Boolean, default: true },
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now },
    lastUsed: { type: Date, default: Date.now }
});
const FCMToken = mongoose.model('FCMToken', FCMTokenSchema);

// --- Model #28: PushNotificationLog ---
const PushNotificationLogSchema = new mongoose.Schema({
    notificationId: { type: String, required: true },
    userId: { type: String, required: true },
    senderId: { type: String },
    chatId: { type: String },
    type: { type: String, enum: ['message', 'call', 'broadcast', 'system', 'ephemeral'], default: 'message' },
    title: String,
    body: String,
    data: Object,
    tokens: [String],
    successCount: { type: Number, default: 0 },
    failureCount: { type: Number, default: 0 },
    status: { type: String, enum: ['sent', 'failed', 'partial', 'pending'], default: 'pending' },
    error: String,
    sentAt: { type: Date, default: Date.now },
    deliveredAt: Date,
    readAt: Date
});
const PushNotificationLog = mongoose.model('PushNotificationLog', PushNotificationLogSchema);

// --- Model #29: NotificationSettings ---
const NotificationSettingsSchema = new mongoose.Schema({
    userId: { type: String, required: true, unique: true },
    pushEnabled: { type: Boolean, default: true },
    messageNotifications: { type: Boolean, default: true },
    callNotifications: { type: Boolean, default: true },
    broadcastNotifications: { type: Boolean, default: true },
    ephemeralNotifications: { type: Boolean, default: true },
    soundEnabled: { type: Boolean, default: true },
    silentMode: { type: Boolean, default: false },
    doNotDisturb: {
        enabled: { type: Boolean, default: false },
        start: { type: String, default: '22:00' },
        end: { type: String, default: '07:00' }
    }
});
const NotificationSettings = mongoose.model('NotificationSettings', NotificationSettingsSchema);

// ============================================================
//  SECTION 13: SECURE STEGANOGRAPHY (Models #30-31)
// ============================================================

// --- Model #30: SecureStegoMessage ---
const SecureStegoMessageSchema = new mongoose.Schema({
    sender: { type: String, required: true },
    receiver: { type: String, required: true },
    imageFilename: { type: String, required: true },
    passwordHash: { type: String, required: true, select: false },
    wordCount: { type: Number, required: true },
    status: {
        type: String,
        enum: [
            'pending_delivery',
            'delivered_waiting_open',
            'unlocked',
            'destroyed_wrong_password',
            'destroyed_after_view',
            'destroyed_offline_timeout'
        ],
        default: 'pending_delivery'
    },
    attemptCount: { type: Number, default: 0 },
    maxAttempts: { type: Number, default: 3 },
    viewedAt: { type: Date, default: null },
    destroyAt: { type: Date, default: null },
    isDestroyed: { type: Boolean, default: false },
    createdAt: { type: Date, default: Date.now }
});
SecureStegoMessageSchema.index({ receiver: 1, status: 1 });
const SecureStegoMessage = mongoose.model('SecureStegoMessage', SecureStegoMessageSchema);

// --- Model #31: SecureStegoReport ---
const SecureStegoReportSchema = new mongoose.Schema({
    messageId: { type: mongoose.Schema.Types.ObjectId, ref: 'SecureStegoMessage', required: true },
    reportedBy: { type: String, required: true },
    reason: { type: String, default: 'No reason provided' },
    status: { type: String, enum: ['pending', 'reviewed', 'destroyed'], default: 'pending' },
    reviewedBy: { type: String, default: null },
    reviewedAt: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now }
});
const SecureStegoReport = mongoose.model('SecureStegoReport', SecureStegoReportSchema);

// ============================================================
//  SECTION 14: EPHEMERAL MESSAGES (Models #32-33)
// ============================================================

// --- Model #32: EphemeralMessage ---
const EphemeralMessageSchema = new mongoose.Schema({
    sender: { type: String, required: true },
    receiver: { type: String, required: true },
    text: { type: String, default: '' },
        translatedText: { type: String, default: null },
    mediaUrl: { type: String, default: null },
    mediaType: { type: String, enum: ['text', 'image', 'video', 'audio'], default: 'text' },
    ttl: { type: Number, default: 60 },
    expiresAt: { type: Date, required: true },
    isRead: { type: Boolean, default: false },
    readAt: { type: Date, default: null },
    destroyedAt: { type: Date, default: null },
    isDestroyed: { type: Boolean, default: false },
    createdAt: { type: Date, default: Date.now },
    burnAfterReading: { type: Boolean, default: false },
    viewCount: { type: Number, default: 0 },
    maxViews: { type: Number, default: 1 }
});
const EphemeralMessage = mongoose.model('EphemeralMessage', EphemeralMessageSchema);

// --- Model #33: EphemeralReport ---
const EphemeralReportSchema = new mongoose.Schema({
    messageId: { type: mongoose.Schema.Types.ObjectId, ref: 'EphemeralMessage', required: true },
    reportedBy: { type: String, required: true },
    reason: { type: String, default: 'No reason provided' },
    status: { type: String, enum: ['pending', 'reviewed', 'destroyed'], default: 'pending' },
    reviewedBy: { type: String, default: null },
    reviewedAt: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now }
});
const EphemeralReport = mongoose.model('EphemeralReport', EphemeralReportSchema);

// ============================================================
//  SECTION 15: SPACES (Ephemeral Chat Rooms) (Models #34-35)
// ============================================================

// --- Model #34: Space ---
const SpaceSchema = new mongoose.Schema({
    createdBy: { type: String, required: true },
    members: [{
        userId: { type: String, required: true },
        status: { type: String, enum: ['active', 'left'], default: 'active' },
        joinedAt: { type: Date, default: Date.now },
        leftAt: { type: Date, default: null }
    }],
    duration: { type: Number, required: true },
    startTime: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true },
    isActive: { type: Boolean, default: true },
    closedReason: {
        type: String,
        enum: ['expired', 'creator_closed', 'member_cancelled_2p', 'creator_offline', null],
        default: null
    },
    extendRequest: {
        additionalSeconds: { type: Number, default: null },
        status: { type: String, enum: ['none', 'pending'], default: 'none' },
        requestedAt: { type: Date, default: null },
        confirmedBy: { type: [String], default: [] }
    },
    createdAt: { type: Date, default: Date.now }
});
const Space = mongoose.model('Space', SpaceSchema);

// --- Model #35: SpaceMessage ---
const SpaceMessageSchema = new mongoose.Schema({
    spaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Space', required: true },
    sender: { type: String, required: true },
    originalText: { type: String, required: true },
    originalLanguage: { type: String, default: 'en' },
    translations: [{
        userId: String,
        language: String,
        translatedText: String
    }],
    createdAt: { type: Date, default: Date.now }
});
const SpaceMessage = mongoose.model('SpaceMessage', SpaceMessageSchema);

// ============================================================
//  SECTION 16: SYSTEM METRICS & DEVOPS (Models #36-43)
// ============================================================

// --- Model #36: DbGrowthSnapshot ---
const DbGrowthSnapshotSchema = new mongoose.Schema({
    date: { type: Date, default: Date.now, index: true },
    dataSizeMB: Number,
    indexSizeMB: Number,
    totalDocuments: Number
});
const DbGrowthSnapshot = mongoose.model('DbGrowthSnapshot', DbGrowthSnapshotSchema);

// --- Model #37: LoadSnapshot ---
const LoadSnapshotSchema = new mongoose.Schema({
    timestamp: { type: Date, default: Date.now, index: true },
    cpuUsage: Number,
    memoryUsage: Number,
    eventLoopLagMs: Number,
    messagesPerHour: Number,
    activeUsers: Number
});
const LoadSnapshot = mongoose.model('LoadSnapshot', LoadSnapshotSchema);

// --- Model #38: CrashReport ---
const CrashReportSchema = new mongoose.Schema({
    userId: String,
    platform: { type: String, enum: ['ios', 'android', 'web'], default: 'web' },
    errorMessage: String,
    stackTrace: String,
    appVersion: String,
    timestamp: { type: Date, default: Date.now, index: true }
});
const CrashReport = mongoose.model('CrashReport', CrashReportSchema);

// --- Model #39: ClientPerformanceSample ---
const ClientPerformanceSampleSchema = new mongoose.Schema({
    userId: String,
    platform: { type: String, enum: ['ios', 'android', 'web'], default: 'web' },
    fps: Number,
    coldStartMs: Number,
    rttMs: Number,
    batteryPercentPerHour: Number,
    backgroundSyncSuccess: Boolean,
    anrDetected: { type: Boolean, default: false },
    crashed: { type: Boolean, default: false },
    timestamp: { type: Date, default: Date.now, index: true }
});
const ClientPerformanceSample = mongoose.model('ClientPerformanceSample', ClientPerformanceSampleSchema);

// --- Model #40: DataRequest (GDPR) ---
const DataRequestSchema = new mongoose.Schema({
    userId: { type: String, required: true, index: true },
    type: { type: String, enum: ['export', 'deletion'], required: true },
    status: { type: String, enum: ['pending', 'completed', 'rejected'], default: 'pending' },
    requestedAt: { type: Date, default: Date.now },
    completedAt: { type: Date, default: null },
    fileUrl: { type: String, default: null }
});
const DataRequest = mongoose.model('DataRequest', DataRequestSchema);

// --- Model #41: SystemConfig (Key Rotation) ---
const SystemConfigSchema = new mongoose.Schema({
    key: { type: String, unique: true },
    value: mongoose.Schema.Types.Mixed
});
const SystemConfig = mongoose.model('SystemConfig', SystemConfigSchema);

// --- Model #42: SystemReportSnapshot ---
const SystemReportSnapshotSchema = new mongoose.Schema({
    timestamp: { type: Date, default: Date.now, index: true },
    metrics: { type: Object, default: {} },
    issues: [{ metric: String, severity: String, value: Number }],
    overallHealth: { type: Number, default: 100 }
});
const SystemReportSnapshot = mongoose.model('SystemReportSnapshot', SystemReportSnapshotSchema);

// --- Model #43: StorageScan (Malware Scanner) ---
const StorageScanSchema = new mongoose.Schema({
    filename: String,
    folder: String,
    isInfected: { type: Boolean, default: false },
    viruses: [String],
    scannedAt: { type: Date, default: Date.now }
});
const StorageScan = mongoose.model('StorageScan', StorageScanSchema);

// ============================================================
//  STATUS (stories za saa 24)
// ============================================================
const StatusUpdateSchema = new mongoose.Schema({
    userId: { type: String, required: true, index: true },
   type: { type: String, enum: ['text', 'image', 'video'], required: true },
    text: { type: String, default: '' },
    bgColor: { type: String, default: '#0B1F4B' },
    mediaFilename: { type: String, default: null },
   viewers: [{ userId: String, viewedAt: { type: Date, default: Date.now }, liked: { type: Boolean, default: false } }],
    createdAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true, index: true }
});
StatusUpdateSchema.index({ userId: 1, expiresAt: 1 });
const StatusUpdate = mongoose.model('StatusUpdate', StatusUpdateSchema);


// ============================================================
//  MIPANGILIO YA CHAT (Disappearing: makubaliano ya pande mbili)
// ============================================================
const ChatSettingSchema = new mongoose.Schema({
    pair: { type: String, required: true, unique: true },
    users: [String],
    ttl: { type: Number, default: 0 },
    pending: {
        by: { type: String, default: null },
        ttl: { type: Number, default: null },
        requestedAt: { type: Date, default: null }
    },
    updatedAt: { type: Date, default: Date.now }
});
const ChatSetting = mongoose.model('ChatSetting', ChatSettingSchema);




// ============================================================
//  LUGHA YA KILA RAFIKI (mtumaji anachagua rafiki anasoma lugha gani)
// ============================================================
const FriendLangSchema = new mongoose.Schema({
    ownerId: { type: String, required: true, index: true },
    friendId: { type: String, required: true },
    language: { type: String, required: true },
    updatedAt: { type: Date, default: Date.now }
});
FriendLangSchema.index({ ownerId: 1, friendId: 1 }, { unique: true });
const FriendLang = mongoose.model('FriendLang', FriendLangSchema);





// ============================================================
//  VIKUNDI (groups) + UJUMBE WA VIKUNDI
// ============================================================









const GroupSchema = new mongoose.Schema({
    name: { type: String, required: true, trim: true, maxlength: 60 },
    description: { type: String, default: '', maxlength: 300 },
    photo: { type: String, default: '' },
    createdBy: { type: String, required: true },
    members: [{
        userId: { type: String, required: true },
        role: { type: String, enum: ['owner', 'admin', 'member'], default: 'member' },
        translate: { type: Boolean, default: false },
        muted: { type: Boolean, default: false },
        dmode: { type: String, enum: ['pending', 'accepted', 'rejected'], default: 'pending' },
        addedBy: { type: String, default: null },
        joinedAt: { type: Date, default: Date.now }
    }],
    disappear: {
        ttl: { type: Number, default: 0 },
        by: { type: String, default: null },
        requestedAt: { type: Date, default: null }
    },
    pinnedMessageId: { type: String, default: null },
    lastMessageAt: { type: Date, default: Date.now },
    createdAt: { type: Date, default: Date.now }
});
GroupSchema.index({ 'members.userId': 1, lastMessageAt: -1 });
const Group = mongoose.model('Group', GroupSchema);

const GroupMessageSchema = new mongoose.Schema({
    groupId: { type: String, required: true },
    sender: { type: String, default: null },
    type: { type: String, enum: ['text', 'system', 'call'], default: 'text' },
    text: { type: String, default: '' },
    translations: [{ lang: String, text: String }],
    attachment: { kind: String, name: String, size: Number, mime: String, url: String },
    replyTo: { messageId: String, sender: String, text: String, kind: String },
    forwarded: { type: Boolean, default: false },
    starredBy: [String],
    hiddenFor: [String],
    isRecalled: { type: Boolean, default: false },
    private: { type: Boolean, default: false },
    visibleTo: [String],
    expiresAt: { type: Date, default: null },
    readBy: [{ userId: String, readAt: Date }],
    shadowHidden: { type: Boolean, default: false },
    call: {
        callId: String, kind: String, by: String, status: String,
        endedAt: Date, duration: Number, joined: [String], ringed: Number
    },
    createdAt: { type: Date, default: Date.now }
});
GroupMessageSchema.index({ groupId: 1, createdAt: -1 });
const GroupMessage = mongoose.model('GroupMessage', GroupMessageSchema);


const CallHideSchema = new mongoose.Schema({
    userId: { type: String, required: true },
    callId: { type: String, required: true },
    createdAt: { type: Date, default: Date.now }
});
CallHideSchema.index({ userId: 1, callId: 1 }, { unique: true });
const CallHide = mongoose.model('CallHide', CallHideSchema);



const UserPrefSchema = new mongoose.Schema({
    userId: { type: String, required: true, unique: true },
    prefs: { type: mongoose.Schema.Types.Mixed, default: {} },
    updatedAt: { type: Date, default: Date.now }
});
const UserPref = mongoose.model('UserPref', UserPrefSchema);

const SupportReportSchema = new mongoose.Schema({
    userId: { type: String, required: true },
    text: { type: String, required: true, maxlength: 2000 },
    app: { type: mongoose.Schema.Types.Mixed, default: {} },
    status: { type: String, enum: ['new', 'resolved'], default: 'new' },
    resolvedBy: { type: String, default: null },
    resolvedAt: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now }
});
const SupportReport = mongoose.model('SupportReport', SupportReportSchema);


const PrivacySettingSchema = new mongoose.Schema({
    userId: { type: String, required: true, unique: true },
    presence: { type: String, enum: ['everyone', 'contacts', 'nobody'], default: 'everyone' },
    photo: { type: String, enum: ['everyone', 'contacts', 'nobody'], default: 'everyone' },
    groupsAdd: { type: String, enum: ['everyone', 'contacts', 'nobody'], default: 'everyone' },
    typing: { type: Boolean, default: true },
    updatedAt: { type: Date, default: Date.now }
});
const PrivacySetting = mongoose.model('PrivacySetting', PrivacySettingSchema);

const SessionSchema = new mongoose.Schema({
    userId: { type: String, required: true, index: true },
    hash: { type: String, required: true },
    device: { type: String, default: 'Unknown device' },
    ip: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now },
    lastActive: { type: Date, default: Date.now },
    revoked: { type: Boolean, default: false },   // <-- koma ilikosekana hapa
    lastIp: String,
    hijackAt: Date,
    hijackInfo: String,
    revokedHits: { type: Number, default: 0 },
    lastRevokedHit: Date
});

SessionSchema.index({ userId: 1, hash: 1 }, { unique: true });
SessionSchema.index({ lastActive: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 35 });
const Session = mongoose.model('Session', SessionSchema);

const ActionOtpSchema = new mongoose.Schema({
    userId: { type: String, required: true },
    purpose: { type: String, enum: ['change-number', 'delete-account'], required: true },
    payload: { type: String, default: '' },
    codeHash: { type: String, required: true },
    attempts: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true }
});
ActionOtpSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
ActionOtpSchema.index({ userId: 1, purpose: 1 });
const ActionOtp = mongoose.model('ActionOtp', ActionOtpSchema);


const PushSubSchema = new mongoose.Schema({
    userId: { type: String, required: true, index: true },
    endpoint: { type: String, required: true, unique: true },
    keys: { p256dh: String, auth: String },
    ua: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now }
});
const PushSub = mongoose.model('PushSub', PushSubSchema);

const NotifSettingSchema = new mongoose.Schema({
    userId: { type: String, required: true, unique: true },
    messages: { type: Boolean, default: true },
    groups: { type: Boolean, default: true },
    calls: { type: Boolean, default: true },
    preview: { type: Boolean, default: true },
    mutedUntil: { type: Date, default: null }
});
const NotifSetting = mongoose.model('NotifSetting', NotifSettingSchema);

// ============================================================
//  NOTICES (ujumbe rasmi wa GtalkLite: broadcast + welcome)
// ============================================================
const NoticeSchema = new mongoose.Schema({
    userId: { type: String, required: true },
    type: { type: String, enum: ['announcement', 'info', 'alert', 'targeted', 'welcome'], default: 'announcement' },
    message: { type: String, default: '' },
         translatedText: { type: String, default: null },
    translatedLang: { type: String, default: null },
    mediaType: { type: String, enum: ['text', 'image', 'video'], default: 'text' },
    mediaUrl: { type: String, default: null },
    readAt: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 180 }
});
NoticeSchema.index({ userId: 1, createdAt: -1 });
const Notice = mongoose.model('Notice', NoticeSchema);

// ============================================================
//  SECTION 17: EXPORTS
// ============================================================

module.exports = {
 

    // Core models
    User,
    OtpRequest,
    Message,
    EditHistory,
    Pin,
    SavedMessage,
    Poll,
    Event,
    LocationShare,
    ReadReceiptSettings,
    MessageRecall,
    CloudBackup,
    DeletedUserBackup,
    DeletedMessage,

    // Broadcast
    Broadcast,
    BroadcastMedia,

    // Logs & Translation
    TranslationLog,
    SpamLog,
    ModerationLog,
    SuspiciousLog,
    IPLog,

    // Contact
    ContactSync,

    // Chat & Calls
    Room,
    Call,

    // Audit & Security
    AuditLog,
    FeatureFlag,

    // Notifications
    FCMToken,
    PushNotificationLog,
    NotificationSettings,

    // Secure Stego
    SecureStegoMessage,
    SecureStegoReport,

    // Ephemeral
    EphemeralMessage,
    EphemeralReport,

    // Spaces
    Space,
    SpaceMessage,

    // System / Metrics
    DbGrowthSnapshot,
    LoadSnapshot,
    CrashReport,
    ClientPerformanceSample,
    DataRequest,
    SystemConfig,
    SystemReportSnapshot,
        StorageScan,
    StatusUpdate,
    
        ChatSetting,
    

        FriendLang,
    Group,
    GroupMessage,
     CallHide,

      UserPref,
       SupportReport,
    PrivacySetting,
    Session,
    ActionOtp,
       
        PushSub,
    NotifSetting,
    Notice

};