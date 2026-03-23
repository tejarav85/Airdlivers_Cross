// bot.js - AirDlivers production bot (webhook + auto-recovery)
// package.json must have: { "type": "module" }

import dotenv from "dotenv";
dotenv.config({ path: "./.env" });
import TelegramBot from 'node-telegram-bot-api';
import fs from 'fs-extra';
import { MongoClient, ObjectId } from 'mongodb';
import moment from 'moment';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import cors from "cors";
import express from 'express';
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import multer from "multer";
import { Readable } from "stream";
import { Blob } from "buffer";
const upload = multer({
    storage: multer.memoryStorage()
});

// ------------------- __dirname for ES modules -------------------
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// ------------------- ENV -------------------
// ------------------- ENV -------------------
const BOT_TOKEN = process.env.BOT_TOKEN;
const SUPER_ADMIN_ID = process.env.SUPER_ADMIN_ID || '';
const ADMIN_GROUP_ID = process.env.ADMIN_GROUP_ID;
const ADMIN_PIN = process.env.ADMIN_PIN;
const MONGO_URI = process.env.MONGO_URI;
const MONGO_DB_NAME = process.env.MONGO_DB_NAME || 'airdlivers';
const JWT_SECRET = process.env.JWT_SECRET || "secret";
const BASE_URL = process.env.BASE_URL;   // ✅ FIRST CREATE THIS

// ✅ ONLY AFTER BASE_URL EXISTS
const PORT = process.env.PORT || 8080;
const WEBHOOK_PATH = `/bot${BOT_TOKEN}`;
const WEBHOOK_URL = `${BASE_URL}${WEBHOOK_PATH}`;

console.log("BASE_URL =", BASE_URL);
console.log("WEBHOOK_URL =", WEBHOOK_URL);
if (!BOT_TOKEN) { console.error('FATAL: BOT_TOKEN missing'); process.exit(1); }
if (!ADMIN_GROUP_ID) { console.error('FATAL: ADMIN_GROUP_ID missing'); process.exit(1); }
if (!ADMIN_PIN) { console.error('FATAL: ADMIN_PIN missing'); process.exit(1); }
if (!MONGO_URI) { console.error('FATAL: MONGO_URI missing'); process.exit(1); }
const SUPPORT_TEXT =
    `\n\n📞 <b>Contact Support</b>\n` +
    `🔗 <a href="https://t.me/+CAntejDg9plmNWI0">AirDlivers Support Group</a>\n` +
    `📧 Email: <b>Hrmailsinfo@gmail.com</b>`;

// ------------------- JSON backup files -------------------
const SENDERS_JSON = join(__dirname, 'senders.json');
const TRAVELERS_JSON = join(__dirname, 'travelers.json');
await fs.ensureFile(SENDERS_JSON);
await fs.ensureFile(TRAVELERS_JSON);

// ------------------- MongoDB -------------------
let mongoClient, db, sendersCol, travelersCol, trackingCol, usersCol;
try {
    mongoClient = new MongoClient(MONGO_URI);
    await mongoClient.connect();
    db = mongoClient.db(MONGO_DB_NAME);
    sendersCol = db.collection('senders');
    travelersCol = db.collection('travelers');
    trackingCol = db.collection('trackingRequests');
    usersCol = db.collection("users");
    console.log('✅ MongoDB connected successfully');
} catch (e) {
    console.error('MongoDB connection error:', e);
    process.exit(1);
}

// ------------------- TELEGRAM BOT (webhook only) -------------------
const bot = new TelegramBot(BOT_TOKEN, {
    webHook: true
});
// 🔥 SAVE REAL TELEGRAM METHODS
bot.__realSendMessage = bot.sendMessage.bind(bot);
bot.__realSendPhoto = bot.sendPhoto.bind(bot);

// ------------------- EXPRESS SERVER & WEBHOOK -------------------
const app = express();

// 🔥 TELEGRAM WEBHOOK MUST BE RAW FIRST
// 🔥 TELEGRAM WEBHOOK MUST BE RAW FIRST
app.post(
    WEBHOOK_PATH,
    express.raw({ type: 'application/json' }),
    (req, res) => {
        try {
            const update = JSON.parse(req.body.toString());
            bot.processUpdate(update);
            res.sendStatus(200);
        } catch (err) {
            console.error("Webhook update error:", err);
            res.sendStatus(200);
        }
    }
);
// 🔥 THEN WEBSITE MIDDLEWARE
app.use(cors({
    origin: function (origin, callback) {
        if (!origin || origin.startsWith("http://localhost:") || origin.startsWith("http://127.0.0.1:")) {
            callback(null, true);
        } else {
            callback(new Error("Not allowed by CORS"));
        }
    },
    credentials: true
}));
app.use(express.json({ limit: "20mb" }));

app.get('/', (req, res) => {
    res.send('🌍 AirDlivers Telegram bot is running (webhook mode).');
});
// ---------------- WEBSITE AUTH MIDDLEWARE ----------------
function webAuth(req, res, next) {
    try {
        const authHeader = req.headers.authorization || "";
        const token = authHeader.startsWith("Bearer ")
            ? authHeader.slice(7)
            : authHeader;

        if (!token) return res.status(401).json({ error: "No token" });

        const decoded = jwt.verify(token, JWT_SECRET);
        req.user = decoded;
        next();
    } catch (err) {
        res.status(401).json({ error: "Invalid token" });
    }
}


// ---------------- MY SERVICES API ----------------
app.get("/api/my-services", webAuth, async (req, res) => {
    try {
        const userIdObj = new ObjectId(req.user.id);
        const mySenders = await sendersCol.find({ userId: userIdObj }).sort({ createdAt: -1 }).toArray();
        const myTravelers = await travelersCol.find({ userId: userIdObj }).sort({ createdAt: -1 }).toArray();

        res.json({ senders: mySenders, travelers: myTravelers });
    } catch (err) {
        console.error("my-services error", err);
        res.status(500).json({ error: "Failed to fetch services" });
    }
});

// ---------------- WEBSITE CHAT START ----------------
app.post("/api/chat/start", webAuth, async (req, res) => {
    try {

        const userId = req.user.id;
        const chatId = "web_" + userId;

        let { service, restart } = req.body;

        const user = await usersCol.findOne({ _id: new ObjectId(userId) });
        const activeMatch = await findActiveMatchForUser(chatId);
        const isMatched = !!(activeMatch && !activeMatch.deliveryCompleted);

        // -------- TRACK --------
        if (service === "track") {
            return res.json({ reply: "📞 Enter phone number used for shipment:" });
        }

        let history = user?.chatHistory || [];

        let pendingSender = await sendersCol.findOne({ userId: new ObjectId(userId), deliveryCompleted: { $ne: true } }, { sort: { createdAt: -1 } });
        let pendingTraveler = await travelersCol.findOne({ userId: new ObjectId(userId), deliveryCompleted: { $ne: true } }, { sort: { createdAt: -1 } });

        // Force service parameter to align with their active database request so they don't break their match.
        if ((pendingSender || pendingTraveler) && service !== "my_services" && service !== "track") {
            service = pendingSender ? 'sender' : 'traveler';
        }

        let shouldRestart = false;
        if (restart) {
            shouldRestart = true;
        } else if (!user?.flowActive) {
            if (service === "sender" && !pendingSender) shouldRestart = true;
            if (service === "traveler" && !pendingTraveler) shouldRestart = true;
            if (user?.currentService !== service) shouldRestart = true;
        } else {
            if (user?.currentService !== service) shouldRestart = true;
        }

        if (shouldRestart) {
            history = [];

            const startStep = service === "sender" ? "sender_name" : "traveler_name";
            const startReply = "👤 Enter your Full Name:";

            await usersCol.updateOne(
                { _id: new ObjectId(userId) },
                {
                    $set: {
                        currentService: service,
                        flowStep: startStep,
                        flowData: {},
                        flowActive: true,
                        chatHistory: [{ from: "bot", text: startReply }],
                        updatedAt: new Date()
                    }
                }
            );

            userSessions[chatId] = {
                type: service,
                step: startStep,
                data: {},
                expectingPhoto: null,
                webUserId: userId,
                requestId: null
            };

            return res.json({ history: [{ from: "bot", text: startReply }], isMatched });
        }

        // Resuming existing flow
        if (!userSessions[chatId] && user?.flowActive) {
            userSessions[chatId] = {
                type: user.currentService,
                step: user.flowStep,
                data: user.flowData || {},
                webUserId: userId,
                expectingPhoto: user.flowExpectingPhoto || null,
                requestId: user.flowRequestId || null
            };
        }

        if (history.length === 0 && !shouldRestart) {
            if (isMatched) {
                history = [{ from: 'bot', text: '🤝 Match Confirmed! You can now chat with your partner here.' }];
            } else {
                history = [{ from: 'bot', text: '✅ Request submitted successfully. Waiting for admin/matching...' }];
            }
        }

        return res.json({ history, isMatched });

    } catch (err) {
        console.error("chat start error", err);
        res.status(500).json({ error: "start failed" });
    }
});


// ---------------- WEBSITE CHAT MESSAGE ----------------
// ---------------- WEBSITE CHAT MESSAGE (REAL ENGINE) ----------------
app.post("/api/chat/message", webAuth, async (req, res) => {

    try {
        const userId = req.user.id;
        const chatId = "web_" + userId;
        const message = (req.body.message || "").trim();
        // 🟢 POLLING REQUEST — DO NOT RUN CHAT FLOW
        const notif = webNotifications[req.user.id];

        if (notif) {
            delete webNotifications[req.user.id];

            let isMatched = false;
            try {
                const activeMatch = await findActiveMatchForUser(chatId);
                if (activeMatch && !activeMatch.deliveryCompleted) isMatched = true;
            } catch (e) { }

            const botObj = typeof notif === 'object'
                ? { from: "bot", text: notif.text, buttons: notif.buttons || null }
                : { from: "bot", text: notif };

            if (!notif.skipHistory) {
                await usersCol.updateOne(
                    { _id: new ObjectId(req.user.id) },
                    { $push: { chatHistory: botObj } }
                );
            }

            if (typeof notif === 'object') {
                return res.json({ reply: notif.text, buttons: notif.buttons, parse_mode: notif.parse_mode, isMatched });
            }
            return res.json({ reply: notif, isMatched });
        }
        // 🟢 WEBSITE POLLING — DO NOT INTERRUPT ACTIVE FLOW
        if (message.startsWith("m_") || message.startsWith("d_conf_") || message.startsWith("d_canc_") || message.startsWith("d_admin_")) {
            const mockQuery = {
                data: message,
                message: { chat: { id: chatId }, message_id: Date.now() },
                from: { id: req.user.id },
                id: "web_query_" + Date.now()
            };

            let interceptedReply = ""; // Fix: Empty instead of Processing

            const realAnswer = bot.answerCallbackQuery;
            const realEdit = bot.editMessageText;
            const realEditMarkup = bot.editMessageReplyMarkup;

            bot.answerCallbackQuery = async (queryId, options) => {
                // Ignore transient toast popups to prevent polluting web chat
            };
            bot.editMessageText = async (text, options) => {
                // Ignore message text edits to prevent polluting web chat
            };
            bot.editMessageReplyMarkup = async () => Promise.resolve();

            // We must simulate emitting the callback query event so the global listener catches it
            bot.emit('callback_query', mockQuery);

            // Wait a moment for the async handler to push its state
            await new Promise(resolve => setTimeout(resolve, 800));

            bot.answerCallbackQuery = realAnswer;
            bot.editMessageText = realEdit;
            bot.editMessageReplyMarkup = realEditMarkup;

            if (interceptedReply) {
                await usersCol.updateOne(
                    { _id: new ObjectId(req.user.id) },
                    { $push: { chatHistory: { from: 'bot', text: interceptedReply } } }
                );
                return res.json({ reply: interceptedReply });
            }

            return res.json({ reply: null });
        }

        if (message === "") {

            const user = await usersCol.findOne({
                _id: new ObjectId(req.user.id)
            });

            // 🚫 USER IS MID FLOW → IGNORE POLL
            if (user?.flowActive) {
                return res.json({ reply: null });
            }

            let isMatched = false;
            try {
                const activeMatch = await findActiveMatchForUser(chatId);
                if (activeMatch && !activeMatch.deliveryCompleted) isMatched = true;
            } catch (e) { }

            return res.json({ reply: null, isMatched });
        }

        // Fetch user from DB first
        const user = await usersCol.findOne({
            _id: new ObjectId(userId)
        });

        // 💬 FORWARD MESSAGES TO PARTNER IF MATCHED AND NOT IN A FLOW
        if (!user?.flowActive && message !== "" && !message.startsWith("confirm_") && !message.startsWith("cat_") && !message.startsWith("sender_")) {
            if (message === "ui_delivered") {
                let localBotReply = "";
                let localBotButtons = null;
                const realSend = bot.__realSendMessage;

                bot.sendMessage = async (id, text, options) => {
                    localBotReply = text;
                    if (options?.reply_markup?.inline_keyboard) {
                        localBotButtons = options.reply_markup.inline_keyboard;
                    }
                    return Promise.resolve();
                };

                try {
                    await handleDeliveredCommand(chatId);
                } finally {
                    bot.sendMessage = realSend;
                }

                if (localBotReply) {
                    await usersCol.updateOne(
                        { _id: new ObjectId(userId) },
                        { $push: { chatHistory: { from: 'bot', text: localBotReply, buttons: localBotButtons || null } } }
                    );
                }

                return res.json({ reply: localBotReply, buttons: localBotButtons || null });
            }
            const handled = await tryForwardChatMessage(chatId, message);
            if (handled) return res.json({ reply: "" });
        }

        if (!user?.flowActive) {
            return res.json({ reply: "Please select service to begin." });
        }

        if (!userSessions[chatId]) {
            userSessions[chatId] = {
                type: user.currentService,
                step: user.flowStep,
                data: user.flowData || {},
                webUserId: userId,
                expectingPhoto: null,
                requestId: user.flowRequestId || null
            };
        }

        // intercept bot message
        let botReply = "";
        let botButtons = null;
        let botParseMode = null;

        async function captureSendMessage(chatId, text, options = {}) {

            botReply = text;

            if (options?.parse_mode === "HTML") {
                botParseMode = "HTML";
            }

            if (options?.reply_markup?.inline_keyboard) {
                botButtons = options.reply_markup.inline_keyboard;
            }

            return Promise.resolve();
        }
        // ---- WEBSITE CONFIRM BUTTON HANDLER ----
        if (message.startsWith("confirm_yes_sender_")) {

            const requestId = message.split("confirm_yes_sender_")[1];
            const session = userSessions[chatId];

            if (!session || session.requestId !== requestId) {
                return res.json({ reply: "Session expired." });
            }

            // 🔥🔥🔥 RESTORE REAL TELEGRAM HERE


            // 🔥 restore BEFORE telegram sends anything
            await handleFinalSenderSubmit(chatId, session);

            return res.json({
                reply: "✅ Shipment submitted successfully. Please wait for admin approval."
            });
        }

        if (message.startsWith("confirm_no_sender_")) {

            delete userSessions[chatId];


            return res.json({
                reply: "❌ Shipment request cancelled."
            });
        }

        // ---- WEBSITE TRAVELER CONFIRM BUTTON HANDLER ----
        if (message.startsWith("confirm_yes_traveler_")) {
            const requestId = message.split("confirm_yes_traveler_")[1];
            const session = userSessions[chatId];

            if (!session || session.requestId !== requestId) {
                return res.json({ reply: "Session expired." });
            }

            await handleFinalTravelerSubmit(chatId, session);

            return res.json({
                reply: "✅ Travel submitted successfully. Please wait for admin approval."
            });
        }

        if (message.startsWith("confirm_no_traveler_")) {
            delete userSessions[chatId];
            return res.json({ reply: "❌ Travel request cancelled." });
        }
        // run original brain
        const session = userSessions[chatId];

        if (session && session.type === "sender") {

            // 🚨 IMPORTANT
            if (message === "sender_confirm_submit") {

                const session = userSessions[chatId];

                if (!session || !session.requestId) {
                    return res.json({ reply: "Session expired." });
                }

                await handleFinalSenderSubmit(chatId, session);

                return res.json({
                    reply: "✅ Shipment submitted successfully."
                });
            }

            if (message === "sender_cancel_submit") {

                delete userSessions[chatId];

                return res.json({
                    reply: "❌ Shipment request cancelled."
                });
            }

            const realSend = bot.__realSendMessage;
            const realPhoto = bot.__realSendPhoto;

            if (isWebChat(chatId)) {
                bot.sendMessage = captureSendMessage;
                bot.sendPhoto = async () => Promise.resolve(); // prevent Telegram call
            }

            try {
                // NORMAL FLOW ONLY FOR TEXT
                if (session.type !== "sender_photo_wait") {
                    await handleSenderTextStep(chatId, message);
                }
            } finally {
                // 🔥 VERY IMPORTANT
                if (isWebChat(chatId)) {
                    bot.sendMessage = realSend;
                    bot.sendPhoto = realPhoto;
                }
            }

        } else if (session && session.type === "traveler") {
            const realSend = bot.__realSendMessage;
            const realPhoto = bot.__realSendPhoto;

            if (isWebChat(chatId)) {
                bot.sendMessage = captureSendMessage;
                bot.sendPhoto = async () => Promise.resolve(); // prevent Telegram call
            }

            try {
                await handleTravelerTextStep(chatId, message);
            } finally {
                if (isWebChat(chatId)) {
                    bot.sendMessage = realSend;
                    bot.sendPhoto = realPhoto;
                }
            }
        } else if (userSessions[chatId].type === "tracking") {
            if (!isValidPhone(message)) botReply = "❌ Invalid phone number.";
            else botReply = "Tracking coming soon.";
        }


        let isMatched = false;
        try {
            const activeMatch = await findActiveMatchForUser(chatId);
            if (activeMatch && !activeMatch.deliveryCompleted) {
                isMatched = true;
            }
        } catch (e) { }

        let updateOps = [];
        if (message && message !== "ui_delivered" && !message.startsWith("m_")) {
            updateOps.push({ from: "user", text: message });
        }

        const botOutput = typeof botReply === "string" ? botReply : "";
        if (botOutput || botButtons) {
            updateOps.push({ from: "bot", text: botOutput, buttons: botButtons || null });
        }

        if (updateOps.length > 0) {
            await usersCol.updateOne(
                { _id: new ObjectId(userId) },
                { $push: { chatHistory: { $each: updateOps } } }
            );
        }

        res.json({
            reply: botOutput,
            buttons: botButtons || null,
            parse_mode: botParseMode || null,
            isMatched: isMatched
        });

    } catch (err) {
        console.error("chat message error:", err.message);
        res.status(500).json({ error: "message failed" });
    }
});
app.post("/api/chat/photo", webAuth, upload.single("photo"), async (req, res) => {
    try {
        const photoBuffer = req.file.buffer;

        // Upload silently to Telegram
        const blob = new Blob([photoBuffer], { type: req.file.mimetype });

        const tgMsg = await bot.sendPhoto(
            String(ADMIN_GROUP_ID),
            photoBuffer,
            {
                filename: "upload.jpg",
                contentType: req.file.mimetype,
                disable_notification: true
            }
        );

        // 🔥 DELETE IT IMMEDIATELY (Admin will NEVER see it)
        await bot.deleteMessage(
            String(ADMIN_GROUP_ID),
            tgMsg.message_id
        );

        // Now store file_id for later CONFIRM step
        const fileId = tgMsg.photo[tgMsg.photo.length - 1].file_id;

        const userId = req.user.id;
        const chatId = "web_" + userId;

        const session = userSessions[chatId];
        if (!session) {
            return res.json({ reply: "Session expired." });
        }

        // Define shared UI updater function for photo api
        const nextWebUI = async (step, expecting, replyText) => {
            session.expectingPhoto = expecting;
            session.step = step;
            await usersCol.updateOne(
                { _id: new ObjectId(session.webUserId) },
                {
                    $set: {
                        flowStep: session.step,
                        flowExpectingPhoto: session.expectingPhoto,
                        flowData: session.data
                    },
                    $push: {
                        chatHistory: {
                            $each: [
                                { from: 'user', text: "📷 Photo uploaded" },
                                { from: 'bot', text: replyText }
                            ]
                        }
                    }
                }
            );
            return res.json({ reply: replyText });
        };

        // Package photo
        if (session.expectingPhoto === 'package_photo') {
            session.data.packagePhoto = fileId;
            return nextWebUI('send_date', null, "📅 Enter Send Date (DD-MM-YYYY):");
        }

        // Selfie
        if (session.expectingPhoto === 'selfie_id') {
            session.data.selfieId = fileId;
            return nextWebUI('optional_notes', null, "📝 Add optional notes or type 'None':");
        }

        // TRAVELER PHOTOS //
        if (session.type === 'traveler') {
            if (session.expectingPhoto === 'passport_selfie') {
                session.data.passportSelfie = fileId;
                return nextWebUI('itinerary_photo', 'itinerary_photo', '📄 Upload your Itinerary Photo (mandatory):');
            }
            if (session.expectingPhoto === 'itinerary_photo') {
                session.data.itineraryPhoto = fileId;
                return nextWebUI('optional_notes', null, "📝 Add optional notes or type 'None':");
            }
            if (session.expectingPhoto === 'visa_photo') {
                session.data.visaPhoto = fileId;
                return nextWebUI('optional_notes', null, "📝 Add optional notes or type 'None':");
            }
        }

        return res.json({ reply: "Photo received." });

    } catch (err) {
        console.error("🚨 FULL PHOTO ERROR:", err);
        return res.status(500).json({ reply: "Upload crashed" });
    }
});

// ✅ WEBHOOK MUST BE AFTER PATH EXISTS
// ✅ WEBHOOK ENDPOINT (PASTE HERE)

// health check
// ---------------- WEBSITE REGISTER ----------------
app.post("/api/register", async (req, res) => {
    try {
        const { name, email, password } = req.body;

        const exist = await usersCol.findOne({ email });
        if (exist) return res.status(400).json({ error: "Email exists" });

        const hash = await bcrypt.hash(password, 10);

        await usersCol.insertOne({
            name,
            email,
            password: hash,
            role: "user",
            createdAt: new Date()
        });

        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: "Register failed" });
    }
});
// ---------------- WEBSITE LOGIN ----------------
app.post("/api/login", async (req, res) => {
    try {
        const { email, password } = req.body;

        const user = await usersCol.findOne({ email });
        if (!user) return res.status(404).json({ error: "User not found" });

        const ok = await bcrypt.compare(password, user.password);
        if (!ok) return res.status(400).json({ error: "Wrong password" });

        const token = jwt.sign(
            { id: user._id.toString(), role: user.role },
            JWT_SECRET
        );

        res.json({ token });
    } catch (e) {
        res.status(500).json({ error: "Login failed" });
    }
});
// ---------------- WEBSITE CREATE SENDER ----------------
app.post("/api/sender/create", webAuth, async (req, res) => {
    try {
        const requestId = makeRequestId("snd");

        const doc = {
            requestId,
            userId: req.user.id,
            role: "sender",
            data: req.body,
            status: "Pending",
            createdAt: new Date(),
            matchLocked: false
        };

        await sendersCol.insertOne(doc);

        res.json({ success: true, requestId });
    } catch (e) {
        res.status(500).json({ error: "Failed" });
    }
});


// start server + set webhook
app.listen(PORT, async () => {

    console.log(`🌍 Server running on port ${PORT}`);

    try {
        await bot.setWebHook(WEBHOOK_URL);
        console.log(`✅ Webhook set: ${WEBHOOK_URL}`);
    } catch (err) {
        console.error("❌ Webhook failed:", err.message);
    }

});

// ------------------- Utilities -------------------
function isWebChat(chatId) {
    return String(chatId).startsWith("web_");
}
function escapeHtml(str = '') {
    return String(str)
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;');
}

function nowYYMMDDHHMMSS() {
    return moment().format('YYMMDDHHmmss');
}
function makeRequestId(prefix = 'snd') {
    return `${prefix}${nowYYMMDDHHMMSS()}`;
}
function isValidPhone(txt) {
    return /^\+\d{8,15}$/.test(String(txt || '').trim());
}
function isValidEmail(txt) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(txt || '').trim());
}
function parseDate_ddmmyyyy(txt) {
    if (!txt) return null;
    const m = moment(txt, 'DD-MM-YYYY', true);
    return m.isValid() ? m.toDate() : null;
}
function parseDate_ddmmyyyy_hhmm(txt) {
    if (!txt) return null;
    const m = moment(txt, 'DD-MM-YYYY HH:mm', true);
    return m.isValid() ? m.toDate() : null;
}
function todayStart() {
    return moment().startOf('day').toDate();
}
async function findUserByUserId(userId) {
    const sender = await sendersCol.findOne({ userId });
    if (sender) return { doc: sender, col: sendersCol };

    const traveler = await travelersCol.findOne({ userId });
    if (traveler) return { doc: traveler, col: travelersCol };

    return null;
}

function isAdminMessage(msg) {
    return String(msg.chat.id) === String(ADMIN_GROUP_ID);
}


// --- airport + matching helpers ---
function normalizeAirportName(str = '') {
    return String(str || '')
        .trim()
        .toUpperCase()
        .replace(/\s+/g, ' ')
        .replace(/\s+AIRPORT\b/g, '')
        .replace(/\s+INTL\b/g, '')
        .replace(/\s+INTERNATIONAL\b/g, '');
}

function airportsMatch(a, b) {
    const na = normalizeAirportName(a);
    const nb = normalizeAirportName(b);
    return na && nb && na === nb;
}

function isWeightCompatible(senderWeight, travelerWeight) {
    if (senderWeight == null || travelerWeight == null) return false;
    const diff = Math.abs(Number(senderWeight) - Number(travelerWeight));
    return diff <= 2; // ±2 kg
}

function areDatesClose(senderSendDateStr, travelerDepartureStr) {
    if (!senderSendDateStr || !travelerDepartureStr) return false;
    const s = moment(senderSendDateStr, 'DD-MM-YYYY', true);
    const t = moment(travelerDepartureStr, 'DD-MM-YYYY HH:mm', true);
    if (!s.isValid() || !t.isValid()) return false;
    const diffDays = Math.abs(t.startOf('day').diff(s.startOf('day'), 'days'));
    return diffDays <= 1;
}

// ------------------- JSON backup helpers -------------------
async function backupSenderToJSON(doc) {
    const arr = (await fs.readJson(SENDERS_JSON).catch(() => [])) || [];
    arr.push(doc);
    await fs.writeJson(SENDERS_JSON, arr, { spaces: 2 });
}
async function backupTravelerToJSON(doc) {
    const arr = (await fs.readJson(TRAVELERS_JSON).catch(() => [])) || [];
    arr.push(doc);
    await fs.writeJson(TRAVELERS_JSON, arr, { spaces: 2 });
}

// ------------------- In-memory state -------------------
const userSessions = {}; // chatId -> session
const webNotifications = {};
/*
session example:
{
  type: 'sender'|'traveler'|'tracking',
  step: 'sender_name'|...,
  data: {},
  expectingPhoto: null|'package_photo'|'selfie_id'|'passport_selfie'|'itinerary_photo'|'visa_photo'
  requestId: 'snd...'
}
*/
const adminAuth = {}; // userId -> { awaitingPin, loggedIn, super, awaitingCustomReasonFor }

// ------------------- Keyboards -------------------
function categoryKeyboardSingle() {

    const items = [
        "Documents",
        "Gold (with bill)",
        "Medicines (With prescription & Bill)",
        "Clothes",
        "Food (Should be sealed)",
        "Electronics",
        "Gifts",
        "Other"
    ];

    return {
        reply_markup: {
            inline_keyboard: items.map(i => [{
                text: i,
                callback_data: `cat_${i}`
            }])
        }
    };
}

function confirmKeyboard(role, requestId) {
    return {
        reply_markup: {
            inline_keyboard: [
                [{ text: '✅ Confirm & Submit', callback_data: `confirm_yes_${role}_${requestId}` }],
                [{ text: '❌ Cancel', callback_data: `confirm_no_${role}_${requestId}` }]
            ]
        }
    };
}

function adminActionKeyboardForDoc(doc) {
    const rid = doc.requestId;
    if (doc.role === 'sender') {
        return {
            reply_markup: {
                inline_keyboard: [
                    [
                        { text: '✅ Approve', callback_data: `approve_${rid}` },
                        { text: '❌ Reject', callback_data: `reject_${rid}` }
                    ]
                ]
            }
        };
    } else {
        if (doc.status === 'VisaRequested') {
            return {
                reply_markup: {
                    inline_keyboard: [
                        [
                            { text: '✅ Approve', callback_data: `approve_${rid}` },
                            { text: '❌ Reject', callback_data: `reject_${rid}` }
                        ]
                    ]
                }
            };
        } else {
            return {
                reply_markup: {
                    inline_keyboard: [
                        [
                            { text: '✅ Approve', callback_data: `approve_${rid}` },
                            { text: '❌ Reject', callback_data: `reject_${rid}` }
                        ],
                        [{ text: '🛂 Request Visa', callback_data: `requestvisa_${rid}` }]
                    ]
                }
            };
        }
    }
}

function rejectionReasonsKeyboard(reqId) {
    return {
        reply_markup: {
            inline_keyboard: [
                [{ text: '❌ Incomplete Info', callback_data: `reason_info_${reqId}` }],
                [{ text: '🚫 Prohibited Item', callback_data: `reason_item_${reqId}` }],
                [{ text: '📄 Invalid Docs', callback_data: `reason_doc_${reqId}` }],
                [{ text: '✏️ Other (type reason)', callback_data: `reason_other_${reqId}` }]
            ]
        }
    };
}

const mainMenuInline = {
    reply_markup: {
        inline_keyboard: [
            [{ text: '📦 Send a Package', callback_data: 'flow_sender' }],
            [{ text: '🧳 Traveler (carry while travel)', callback_data: 'flow_traveler' }],
            [{ text: '📍 Track Shipment', callback_data: 'flow_tracking' }],
            [{ text: '📋 My Services', callback_data: 'flow_my_services' }],
            [{ text: 'ℹ️ Help / Support', callback_data: 'flow_help' }]
        ]
    }
};
const backToMenuKeyboard = {
    reply_markup: {
        inline_keyboard: [
            [{ text: '⬅️ Back to Menu', callback_data: 'back_to_menu' }]
        ]
    }
};


// ------------------- Matching helpers -------------------
function buildSenderSnapshot(doc) {
    const data = doc?.data || {};
    return {
        requestId: doc?.requestId,
        pickup: data.pickup,
        destination: data.destination,
        weight: data.weight,
        sendDate: data.sendDate,
        arrivalDate: data.arrivalDate,
        status: doc?.status || 'Pending',
        matchLocked: !!doc?.matchLocked,
        pendingMatchWith: doc?.pendingMatchWith || null
    };
}

function buildTravelerSnapshot(doc) {
    const data = doc?.data || {};
    return {
        requestId: doc?.requestId,
        departure: data.departure,
        destination: data.destination,
        departureTime: data.departureTime,
        arrivalTime: data.arrivalTime,
        availableWeight: data.availableWeight,
        status: doc?.status || 'Pending',
        matchLocked: !!doc?.matchLocked,
        pendingMatchWith: doc?.pendingMatchWith || null
    };
}

function isSenderTravelerCompatible(senderSnap, travelerSnap) {
    if (!senderSnap || !travelerSnap) return false;
    if (!senderSnap.pickup || !senderSnap.destination || !senderSnap.sendDate) return false;
    if (!travelerSnap.departure || !travelerSnap.destination || !travelerSnap.departureTime) return false;

    if (!airportsMatch(senderSnap.pickup, travelerSnap.departure)) return false;
    if (!airportsMatch(senderSnap.destination, travelerSnap.destination)) return false;
    if (!isWeightCompatible(senderSnap.weight, travelerSnap.availableWeight)) return false;
    if (!areDatesClose(senderSnap.sendDate, travelerSnap.departureTime)) return false;
    if (senderSnap.matchLocked || travelerSnap.matchLocked) return false;
    return true;
}

// ------------------- Match cards -------------------
async function sendMatchCardToSender(senderDoc, travelerDoc) {
    const s = buildSenderSnapshot(senderDoc);
    const t = buildTravelerSnapshot(travelerDoc);
    if (!isSenderTravelerCompatible(s, t)) return;

    let text = `<b>🔍 Possible Traveler Match</b>\n\n`;
    text += `<b>Your Request ID:</b> <code>${escapeHtml(s.requestId)}</code>\n`;
    text += `<b>Route:</b> ${escapeHtml(s.pickup)} → ${escapeHtml(s.destination)}\n`;
    text += `<b>Your Package:</b> ${escapeHtml(String(s.weight))} kg, ${escapeHtml(senderDoc.data?.category || 'N/A')}\n`;
    text += `<b>Your Send Date:</b> ${escapeHtml(s.sendDate)}\n\n`;

    text += `<b>Traveler Request ID:</b> <code>${escapeHtml(t.requestId)}</code>\n`;
    text += `<b>Traveler Route:</b> ${escapeHtml(t.departure)} → ${escapeHtml(t.destination)}\n`;
    text += `<b>Traveler Schedule:</b>\n  🛫 ${escapeHtml(t.departureTime)}\n  🛬 ${escapeHtml(t.arrivalTime || 'N/A')}\n`;
    text += `<b>Traveler Capacity:</b> ${escapeHtml(String(t.availableWeight))} kg\n\n`;
    if (travelerDoc.data?.notes) {
        text += `<b>Traveler Notes:</b> ${escapeHtml(travelerDoc.data.notes)}\n\n`;
    }
    text += `✅ <b>Verified</b> by admin using ID, phone, passport & itinerary.\n`;
    text += `🔒 Name / phone / email / passport details are hidden until you both confirm.\n`;

    const keyboard = {
        reply_markup: {
            inline_keyboard: [
                [{ text: '✅ Confirm with this traveler', callback_data: `m_s_conf_${s.requestId}_${t.requestId}` }],
                [{ text: '➡ Skip', callback_data: `m_s_skip_${s.requestId}_${t.requestId}` }]
            ]
        },
        parse_mode: 'HTML'
    };

    // WEBSITE USER
    if (!senderDoc.telegramId) {
        const textToSave = text.replace(/<br\/>/g, '\n');
        webNotifications[senderDoc.userId.toString()] = {
            text: textToSave,
            buttons: keyboard.reply_markup.inline_keyboard,
            parse_mode: 'HTML',
            skipHistory: true
        };
        usersCol.updateOne(
            { _id: new ObjectId(senderDoc.userId.toString()) },
            { $push: { chatHistory: { from: 'bot', text: textToSave, buttons: keyboard.reply_markup.inline_keyboard } } }
        ).catch(e => console.error("chatHistory update error", e));
        return;
    }

    const target = senderDoc.telegramId;
    if (!target) return;

    if (senderDoc.data?.packagePhoto) {
        await bot.sendPhoto(target, senderDoc.data.packagePhoto, {
            caption: text,
            parse_mode: 'HTML',
            reply_markup: keyboard.reply_markup
        });
    } else {
        await bot.sendMessage(target, text, keyboard);
    }
}

async function sendMatchCardToTraveler(travelerDoc, senderDoc) {
    const s = buildSenderSnapshot(senderDoc);
    const t = buildTravelerSnapshot(travelerDoc);
    if (!isSenderTravelerCompatible(s, t)) return;

    let text = `<b>🔍 Possible Sender Match</b>\n\n`;
    text += `<b>Your Request ID:</b> <code>${escapeHtml(t.requestId)}</code>\n`;
    text += `<b>Your Route:</b> ${escapeHtml(t.departure)} → ${escapeHtml(t.destination)}\n`;
    text += `<b>Your Capacity:</b> ${escapeHtml(String(t.availableWeight))} kg\n`;
    text += `<b>Your Departure:</b> ${escapeHtml(t.departureTime)}\n\n`;

    text += `<b>Sender Request ID:</b> <code>${escapeHtml(s.requestId)}</code>\n`;
    text += `<b>Sender Route:</b> ${escapeHtml(s.pickup)} → ${escapeHtml(s.destination)}\n`;
    text += `<b>Package:</b> ${escapeHtml(String(s.weight))} kg, ${escapeHtml(senderDoc.data?.category || 'N/A')}\n`;
    text += `<b>Send Date:</b> ${escapeHtml(s.sendDate)}\n\n`;
    if (senderDoc.data?.notes) {
        text += `<b>Sender Notes:</b> ${escapeHtml(senderDoc.data.notes)}\n\n`;
    }

    text += `✅ <b>Verified</b> by admin using ID, phone & documents.\n`;
    text += `🔒 Name / phone / email / passport details are hidden until you both confirm.\n`;

    const keyboard = {
        reply_markup: {
            inline_keyboard: [
                [{ text: '✅ Confirm with this sender', callback_data: `m_t_conf_${t.requestId}_${s.requestId}` }],
                [{ text: '➡ Skip', callback_data: `m_t_skip_${t.requestId}_${s.requestId}` }]
            ]
        },
        parse_mode: 'HTML'
    };

    // WEBSITE USER
    if (!travelerDoc.telegramId) {
        const textToSave = text.replace(/<br\/>/g, '\n');
        webNotifications[travelerDoc.userId.toString()] = {
            text: textToSave, // Passes full request details to Web Bot
            buttons: keyboard.reply_markup.inline_keyboard,
            parse_mode: 'HTML',
            skipHistory: true
        };
        // 💾 PUSH TO CHAT HISTORY TO SURVIVE REFRESHES
        await usersCol.updateOne(
            { _id: new ObjectId(travelerDoc.userId) },
            { $push: { chatHistory: { from: 'bot', text: textToSave, buttons: keyboard.reply_markup.inline_keyboard } } }
        );
        return;
    }

    const target = travelerDoc.telegramId;
    if (!target) return;

    if (senderDoc.data?.packagePhoto) {
        await bot.sendPhoto(target, senderDoc.data.packagePhoto, {
            caption: text,
            parse_mode: 'HTML',
            reply_markup: keyboard.reply_markup
        });
    } else {
        await bot.sendMessage(target, text, keyboard);
    }
}

// ------------------- Trigger matching after approval -------------------
async function triggerMatchingForRequest(role, requestId) {
    try {
        if (role === 'sender') {
            const senderDoc = await sendersCol.findOne({ requestId });
            if (!senderDoc) return;
            if (senderDoc.matchLocked || senderDoc.pendingMatchWith) return;

            const s = buildSenderSnapshot(senderDoc);
            if (!s || s.status !== 'Approved') return;

            const candidateTravelers = await travelersCol
                .find({
                    status: 'Approved',
                    matchLocked: { $ne: true },
                    $or: [{ pendingMatchWith: null }, { pendingMatchWith: { $exists: false } }]
                })
                .toArray();

            for (const trv of candidateTravelers) {
                const t = buildTravelerSnapshot(trv);
                if (isSenderTravelerCompatible(s, t)) {
                    await sendMatchCardToSender(senderDoc, trv);
                }
            }
        } else {
            const travelerDoc = await travelersCol.findOne({ requestId });
            if (!travelerDoc) return;
            if (travelerDoc.matchLocked || travelerDoc.pendingMatchWith) return;

            const t = buildTravelerSnapshot(travelerDoc);
            if (!t || t.status !== 'Approved') return;

            const candidateSenders = await sendersCol
                .find({
                    status: 'Approved',
                    matchLocked: { $ne: true },
                    $or: [{ pendingMatchWith: null }, { pendingMatchWith: { $exists: false } }]
                })
                .toArray();

            for (const snd of candidateSenders) {
                const s = buildSenderSnapshot(snd);
                if (isSenderTravelerCompatible(s, t)) {
                    await sendMatchCardToTraveler(travelerDoc, snd);
                }
            }
        }
    } catch (err) {
        console.error('triggerMatchingForRequest error', err);
    }
}

// ------------------- Match callbacks -------------------
async function handleMatchCallback(query) {
    const data = query.data;
    const parts = data.split('_'); // m_s_conf_sndReq_trvReq
    if (parts.length < 5) {
        await bot.answerCallbackQuery(query.id, { text: 'Invalid match token.' });
        return;
    }
    const side = parts[1];   // 's' or 't'
    const action = parts[2]; // 'conf' or 'skip'
    const myReqId = parts[3];
    const otherReqId = parts[4];
    const fromUserId = query.from.id;

    if (action === 'skip') {
        try {
            await bot.editMessageReplyMarkup({ inline_keyboard: [] }, {
                chat_id: query.message.chat.id,
                message_id: query.message.message_id
            }).catch(() => { });
            await bot.answerCallbackQuery(query.id, { text: 'Skipped this match.' });
        } catch (e) { }
        return;
    }

    if (action === 'conf') {
        const myRole = (side === 's') ? 'sender' : 'traveler';
        await handleUserMatchConfirm(myRole, myReqId, otherReqId, fromUserId, query);
        return;
    }

    await bot.answerCallbackQuery(query.id, { text: 'Unknown match action.' });
}

// ------------------- Confirm match & lock -------------------
async function handleUserMatchConfirm(myRole, myReqId, otherReqId, telegramUserId, query) {
    try {
        const myCol = myRole === 'sender' ? sendersCol : travelersCol;
        const otherCol = myRole === 'sender' ? travelersCol : sendersCol;

        const myDoc = await myCol.findOne({ requestId: myReqId });
        const otherDoc = await otherCol.findOne({ requestId: otherReqId });

        if (!myDoc || !otherDoc) {
            await bot.answerCallbackQuery(query.id, { text: 'Match not found anymore.' });
            return;
        }

        // Allow Telegram traveler OR Telegram sender to confirm

        // Allow Telegram traveler OR Telegram sender to confirm
        // even if other side is a WEBSITE USER
        const myIsTelegram =
            myDoc.telegramId &&
            String(myDoc.telegramId) === String(telegramUserId);

        const myIsWeb = myDoc.userId && String(myDoc.userId) === String(telegramUserId);

        const otherIsTelegram =
            otherDoc.telegramId &&
            String(otherDoc.telegramId) === String(telegramUserId);

        const otherIsWebUserId = otherDoc.userId && String(otherDoc.userId) === String(telegramUserId);

        const otherIsWebUser = !otherDoc.telegramId;

        // allow telegram user to confirm if
        // either side belongs to him OR
        // other side is a website user
        if (!myIsTelegram && !otherIsTelegram && !otherIsWebUser && !myIsWeb && !otherIsWebUserId) {
            await bot.answerCallbackQuery(query.id, {
                text: 'This match card is not for you.'
            });
            return;
        }

        if (myDoc.status !== 'Approved' || otherDoc.status !== 'Approved') {
            await bot.answerCallbackQuery(query.id, { text: 'One of the requests is not approved anymore.' });
            return;
        }

        if (myDoc.matchLocked || otherDoc.matchLocked) {
            await bot.answerCallbackQuery(query.id, { text: 'Already matched with someone else.' });
            return;
        }

        if (myDoc.pendingMatchWith && myDoc.pendingMatchWith !== otherReqId) {
            await bot.answerCallbackQuery(query.id, { text: 'You already confirmed another match.' });
            return;
        }

        // second side confirming?
        if (otherDoc.pendingMatchWith === myReqId) {
            await myCol.updateOne(
                { requestId: myReqId },
                {
                    $set: {
                        matchLocked: true,
                        matchedWith: otherReqId,
                        matchFinalizedAt: new Date()
                    },
                    $unset: { pendingMatchWith: '' }
                }
            );
            await otherCol.updateOne(
                { requestId: otherReqId },
                {
                    $set: {
                        matchLocked: true,
                        matchedWith: myReqId,
                        matchFinalizedAt: new Date()
                    },
                    $unset: { pendingMatchWith: '' }
                }
            );

            const myLabel = myRole === 'sender' ? 'Sender' : 'Traveler';
            const otherLabel = myRole === 'sender' ? 'Traveler' : 'Sender';

            try {

                const myCol = myRole === 'sender' ? sendersCol : travelersCol;
                const otherCol = myRole === 'sender' ? travelersCol : sendersCol;

                await myCol.updateOne(
                    { requestId: myReqId },
                    {
                        $set: {
                            matchNotification: "MATCH_CONFIRMED"
                        }
                    }
                );

                await otherCol.updateOne(
                    { requestId: otherReqId },
                    {
                        $set: {
                            matchNotification: "MATCH_CONFIRMED"
                        }
                    }
                );

                const otherIsWebUser = !otherDoc.telegramId;

                if (otherIsWebUser) {
                    const matchMsg = `🤝 <b>Match Confirmed!</b> You can now chat with your partner.`;
                    webNotifications[otherDoc.userId.toString()] = {
                        text: matchMsg,
                        parse_mode: 'HTML',
                        skipHistory: true
                    };
                    await usersCol.updateOne(
                        { _id: new ObjectId(otherDoc.userId.toString()) },
                        { $push: { chatHistory: { from: 'bot', text: matchMsg } } }
                    );

                } else {

                    await bot.sendMessage(
                        otherDoc.telegramId,
                        `🤝 <b>Match Confirmed!</b>\n\n` +
                        `You are now matched with your partner.\n\n` +
                        `💬 You can now chat here.\n\n` +
                        `<i>⚠️ Do NOT share personal details.</i>`,
                        { parse_mode: 'HTML' }
                    );
                }
            } catch (e) { }

            try {
                await bot.sendMessage(
                    String(ADMIN_GROUP_ID),
                    `🤝 <b>Match finalized</b>\nSender: <code>${escapeHtml(myRole === 'sender' ? myReqId : otherReqId)}</code>\nTraveler: <code>${escapeHtml(myRole === 'sender' ? otherReqId : myReqId)}</code>`,
                    { parse_mode: 'HTML' }
                );
            } catch (e) { }

            try {
                await bot.editMessageReplyMarkup({ inline_keyboard: [] }, {
                    chat_id: query.message.chat.id,
                    message_id: query.message.message_id
                }).catch(() => { });
            } catch (e) { }

            await bot.answerCallbackQuery(query.id, { text: 'Match confirmed ✅' });
            return;
        } else {
            // first side confirming
            await myCol.updateOne(
                { requestId: myReqId },
                { $set: { pendingMatchWith: otherReqId } }
            );

            await bot.answerCallbackQuery(query.id, { text: 'Confirmation sent. Waiting for other user.' });

            // If the user clicking confirm is a web user, explicitly push the notification to their chat history
            // because answerCallbackQuery is silenced for web to prevent weird text bubbles.
            const webUidFinder = myRole === 'sender' ? sendersCol : travelersCol;
            const myU = await webUidFinder.findOne({ requestId: myReqId });
            if (myU && myU.userId) {
                const waitMsg = '⏳ Match confirmation sent. Waiting for the other user to verify.';
                webNotifications[myU.userId.toString()] = {
                    text: waitMsg,
                    parse_mode: 'HTML',
                    skipHistory: true
                };
                await usersCol.updateOne(
                    { _id: new ObjectId(myU.userId.toString()) },
                    { $push: { chatHistory: { from: 'bot', text: waitMsg } } }
                );
            }

            try {
                await bot.editMessageReplyMarkup({ inline_keyboard: [] }, {
                    chat_id: query.message.chat.id,
                    message_id: query.message.message_id
                }).catch(() => { });
            } catch (e) { }

            if (myRole === 'sender') {
                await sendMatchCardToTraveler(otherDoc, myDoc);
            } else {
                await sendMatchCardToSender(otherDoc, myDoc);
            }
        }
    } catch (err) {
        console.error('handleUserMatchConfirm error', err);
        try {
            await bot.answerCallbackQuery(query.id, { text: 'Error while confirming match.' });
        } catch (e) { }
    }
}

// ------------------- PRIVATE CHAT FOR MATCHED USERS -------------------
async function findActiveMatchForUser(chatId) {

    let dbUserId = null;

    if (String(chatId).startsWith("web_")) {
        dbUserId = new ObjectId(chatId.replace("web_", ""));
    } else {
        dbUserId = chatId;
    }

    const senderDoc = await sendersCol.findOne(
        {
            $or: [
                { userId: dbUserId },
                { telegramId: Number(dbUserId) }
            ], matchLocked: true, matchedWith: { $exists: true }
        },
        { sort: { matchFinalizedAt: -1, updatedAt: -1, createdAt: -1 } }
    );

    const travelerDoc = await travelersCol.findOne(
        {
            $or: [
                { userId: dbUserId },
                { telegramId: Number(dbUserId) }
            ], matchLocked: true, matchedWith: { $exists: true }
        },
        { sort: { matchFinalizedAt: -1, updatedAt: -1, createdAt: -1 } }
    );

    if (!senderDoc && !travelerDoc) return null;
    if (senderDoc && !travelerDoc) return senderDoc;
    if (!senderDoc && travelerDoc) return travelerDoc;

    const sTime = senderDoc.matchFinalizedAt || senderDoc.updatedAt || senderDoc.createdAt || new Date(0);
    const tTime = travelerDoc.matchFinalizedAt || travelerDoc.updatedAt || travelerDoc.createdAt || new Date(0);
    return sTime >= tTime ? senderDoc : travelerDoc;
}

async function tryForwardChatMessage(chatId, text) {
    try {
        if (String(chatId) === String(ADMIN_GROUP_ID)) return false;

        const myDoc = await findActiveMatchForUser(chatId);
        if (!myDoc) return false;

        if (myDoc.deliveryCompleted) return false;

        const otherCol = myDoc.role === 'sender' ? travelersCol : sendersCol;
        if (!myDoc.matchedWith) return false;

        const otherDoc = await otherCol.findOne({ requestId: myDoc.matchedWith, matchLocked: true });
        if (!otherDoc) return false;

        if (otherDoc.telegramId) {

            await bot.sendMessage(
                otherDoc.telegramId,
                `💬 Message from your match:\n${escapeHtml(text)}`,
                { parse_mode: 'HTML' }
            );

        } else {

            webNotifications[otherDoc.userId.toString()] =
                `💬 Message from your match:\n${text}`;
        }

        await bot.sendMessage(
            String(ADMIN_GROUP_ID),
            `👀 <b>Chat message</b>\n` +
            `${myDoc.role === 'sender' ? 'Sender' : 'Traveler'} <code>${escapeHtml(myDoc.requestId)}</code>\n\n` +
            `<i>${escapeHtml(text)}</i>`,
            { parse_mode: 'HTML' }
        );

        return true;
    } catch (err) {
        console.error('tryForwardChatMessage error', err);
        return false;
    }
}

// ------------------- Commands -------------------
bot.onText(/^\/(suspend|unsuspend|terminate)\s+(\d+)\s*(.*)?$/i, async (msg, match) => {
    try {
        if (!isAdminMessage(msg)) return;

        const fromId = msg.from.id;
        const isSuper = String(fromId) === String(SUPER_ADMIN_ID);
        const isAdmin = adminAuth[fromId]?.loggedIn;

        if (!isSuper && !isAdmin) {
            return bot.sendMessage(msg.chat.id, '🔒 Admin access required.');
        }

        const command = match[1].toLowerCase();
        const userId = Number(match[2]);
        const reason = match[3] || 'Action taken by admin';

        const found = await findUserByUserId(userId);
        if (!found) {
            return bot.sendMessage(msg.chat.id, '❌ User not found.');
        }

        const { col } = found;

        // 🔴 SUSPEND
        if (command === 'suspend') {
            await col.updateOne(
                { userId },
                { $set: { suspended: true, suspendReason: reason, suspendedAt: new Date() } }
            );

            await bot.sendMessage(
                userId,
                `🚫 <b>Your account has been suspended.</b>\n\n` +
                `<b>Reason:</b>\n${escapeHtml(reason)}` +
                SUPPORT_TEXT,
                {
                    parse_mode: 'HTML',
                    disable_web_page_preview: true
                }
            );

            return bot.sendMessage(msg.chat.id, `✅ User ${userId} suspended.`);
        }

        // 🟢 UNSUSPEND
        if (command === 'unsuspend') {
            await col.updateOne(
                { userId },
                { $unset: { suspended: '', suspendReason: '', suspendedAt: '' } }
            );

            await bot.sendMessage(
                userId,
                `✅ <b>Your account has been restored.</b>\n\nYou may continue your previous conversation.`,
                { parse_mode: 'HTML' }
            );

            return bot.sendMessage(msg.chat.id, `✅ User ${userId} unsuspended.`);
        }

        // 🛑 TERMINATE CHAT
        if (command === 'terminate') {
            await sendersCol.updateMany(
                { userId },
                { $set: { chatTerminated: true, terminationReason: reason }, $unset: { matchedWith: '', pendingMatchWith: '' } }
            );

            await travelersCol.updateMany(
                { userId },
                { $set: { chatTerminated: true, terminationReason: reason }, $unset: { matchedWith: '', pendingMatchWith: '' } }
            );

            await bot.sendMessage(
                userId,
                `🛑 <b>Your chat has been terminated.</b>\n\nReason:\n${escapeHtml(reason)}`,
                { parse_mode: 'HTML', ...mainMenuInline }
            );

            return bot.sendMessage(msg.chat.id, `🛑 Chat terminated for user ${userId}.`);
        }

    } catch (err) {
        console.error('Admin command error:', err);
        bot.sendMessage(msg.chat.id, '❌ Admin command failed.');
    }
});
//-------------------- Delivered--------------------///
async function handleDeliveredCommand(chatId) {
    try {
        const myDoc = await findActiveMatchForUser(chatId);

        // ❌ No active match
        if (!myDoc) {
            return bot.sendMessage(chatId,
                '❌ You don’t have any current shipment in process.',
                { parse_mode: 'HTML' }
            );
        }

        // ❌ Already completed
        if (myDoc.deliveryCompleted) {
            return bot.sendMessage(chatId,
                '❌ Your delivery is already completed.',
                { parse_mode: 'HTML' }
            );
        }

        if (myDoc.deliveryPendingApproval) {
            return bot.sendMessage(chatId,
                '⏳ Your delivery is currently pending admin approval.',
                { parse_mode: 'HTML' }
            );
        }

        const keyboard = {
            inline_keyboard: [
                [{ text: "✅ Yes, I'm sure", callback_data: `d_conf_${myDoc.requestId}` }],
                [{ text: "❌ Cancel", callback_data: `d_canc_${myDoc.requestId}` }]
            ]
        };

        return bot.sendMessage(chatId, "📦 <b>Are you sure you delivered to traveler/destination point?</b>", { reply_markup: keyboard, parse_mode: 'HTML' });
    } catch (err) {
        console.error('handleDeliveredCommand error', err);
        return bot.sendMessage(chatId, '❌ Error processing delivery request.');
    }
}

bot.onText(/^\/delivered$/i, async (msg) => {
    await handleDeliveredCommand(msg.chat.id);
});
bot.onText(/\/start/, async (msg) => {
    try {
        const chatId = msg.chat.id;
        userSessions[chatId] = null;
        const welcome =
            `<b>👋 Welcome to AirDlivers!</b>\n\n` +
            `AirDlivers is a secure communication platform that connects Senders and Airline Travelers for next-day international delivery.\n\n` +
            `Only route, travel date, and package weight are visible for matching.\n\n` +
            `<i>ℹ️ Note: All personal and document details are reviewed by our admin team and never shared between users.</i>\n\n` +
            `Choose an option below to begin.`;
        await bot.sendMessage(chatId, welcome, { parse_mode: 'HTML', ...mainMenuInline });
    } catch (err) {
        console.error('/start handler err', err);
    }
});

bot.onText(/\/id/, (msg) => {
    const chatId = msg.chat.id;
    const type = msg.chat.type;
    bot.sendMessage(
        chatId,
        `🆔 Chat ID: <code>${escapeHtml(String(chatId))}</code>\n💬 Type: ${escapeHtml(type)}`,
        { parse_mode: 'HTML' }
    );
});

bot.onText(/\/privacy|\/help/, (msg) => {
    const chatId = msg.chat.id;
    const text =
        `<b>ℹ️ Help / Support</b>\n\n` +
        `Support Group: <a href="https://t.me/+CAntejDg9plmNWI0">AirDlivers Support</a>\n` +
        `Support Email: Hrmailsinfo@gmail.com\n\n` +
        `Privacy: We collect data required to facilitate deliveries (name, contact, IDs when needed). We do not sell data.`;
    bot.sendMessage(chatId, text, { parse_mode: 'HTML', disable_web_page_preview: true });
});
// ------------------- Admin: WHOIS command -------------------
bot.onText(/^\/whois\s+(snd\d+|trv\d+)$/i, async (msg, match) => {
    try {
        const chatId = msg.chat.id;
        const fromId = msg.from.id;

        // Only admin group allowed
        if (String(chatId) !== String(ADMIN_GROUP_ID)) return;

        const isSuper = String(fromId) === String(SUPER_ADMIN_ID);
        const isAdmin = adminAuth[fromId]?.loggedIn;

        if (!isSuper && !isAdmin) {
            return bot.sendMessage(chatId, '🔒 Admin access required.');
        }

        const requestId = match[1];
        let doc = await sendersCol.findOne({ requestId });
        let role = 'Sender';

        if (!doc) {
            doc = await travelersCol.findOne({ requestId });
            role = 'Traveler';
        }

        if (!doc) {
            return bot.sendMessage(chatId, `❌ Request ID not found: ${requestId}`);
        }

        const suspended = doc.suspended ? 'YES 🚫' : 'NO ✅';

        const text =
            `<b>👤 USER INFO</b>\n\n` +
            `<b>Role:</b> ${role}\n` +
            `<b>Request ID:</b> <code>${escapeHtml(doc.requestId)}</code>\n` +
            `<b>Telegram User ID:</b> <code>${escapeHtml(String(doc.userId))}</code>\n\n` +
            `<b>Name:</b> ${escapeHtml(doc.data?.name || 'N/A')}\n` +
            `<b>Phone:</b> ${escapeHtml(doc.data?.phone || 'N/A')}\n` +
            `<b>Status:</b> ${escapeHtml(doc.status || 'N/A')}\n` +
            `<b>Suspended:</b> ${suspended}\n\n` +
            `🛠 You may now use:\n` +
            `<code>/suspend ${doc.userId} reason</code>\n` +
            `<code>/unsuspend ${doc.userId}</code>\n` +
            `<code>/terminate ${doc.userId} reason</code>`;

        await bot.sendMessage(chatId, text, { parse_mode: 'HTML' });

    } catch (err) {
        console.error('/whois error', err);
        bot.sendMessage(msg.chat.id, '❌ WHOIS command failed.');
    }
});

// ------------------- Callback handler -------------------
bot.on('callback_query', async (query) => {

    // 🔥🔥🔥 VERY IMPORTANT — RESTORE REAL TELEGRAM HERE
    bot.sendMessage = bot.__realSendMessage;
    bot.sendPhoto = bot.__realSendPhoto;

    try {
        const data = query.data;
        const chatId = query.message.chat.id;

        // matching callbacks
        if (data && data.startsWith('m_')) {
            await handleMatchCallback(query);
            return;
        }

        const fromId = query.from.id;

        // main flows
        if (data === 'flow_sender') return startSenderFlow(chatId);
        if (data === 'flow_traveler') return startTravelerFlow(chatId);
        if (data === 'flow_help') return showHelpMenu(chatId);
        if (data === 'flow_tracking') {
            userSessions[chatId] = { type: 'tracking', step: 'tracking_phone', data: {} };
            return bot.sendMessage(
                chatId,
                '📍 Enter the phone number used for shipment (format: +911234567890):',
                { parse_mode: 'HTML' }
            );
        }
        if (data === 'flow_my_services') {
            let dbUserId = fromId;
            const user = await usersCol.findOne({ telegramId: fromId });
            if (user) dbUserId = user._id;

            const mySenders = await sendersCol.find({ $or: [{ userId: dbUserId }, { telegramId: fromId }] }).toArray();
            const myTravelers = await travelersCol.find({ $or: [{ userId: dbUserId }, { telegramId: fromId }] }).toArray();

            let servicesText = "📋 <b>My Services</b>\n\n";

            if (mySenders.length === 0 && myTravelers.length === 0) {
                servicesText += "<i>No services found.</i>";
            }

            mySenders.forEach((s) => {
                servicesText += `📦 <b>Sender</b> [<code>${s.requestId}</code>]\n`;
                servicesText += `Route: ${s.data?.pickup || '?'} ➡️ ${s.data?.destination || '?'}\n`;
                servicesText += `Status: ${s.status}\n\n`;
            });

            myTravelers.forEach((t) => {
                servicesText += `🧳 <b>Traveler</b> [<code>${t.requestId}</code>]\n`;
                servicesText += `Route: ${t.data?.departure || '?'} ➡️ ${t.data?.destination || '?'}\n`;
                servicesText += `Status: ${t.status}\n\n`;
            });

            return bot.sendMessage(chatId, servicesText, { parse_mode: 'HTML', ...backToMenuKeyboard });
        }

        if (data === 'back_to_menu') {
            userSessions[chatId] = null;

            const welcome =
                `<b>👋 Welcome to AirDlivers!</b>\n\n` +
                `AirDlivers is a secure communication platform that connects Senders and Airline Travelers for next-day international delivery.\n\n` +
                `Only route, travel date, and package weight are visible for matching.\n\n` +
                `<i>Note: Personal and document details are reviewed by our admin team and never shared.</i>\n\n` +
                `Choose an option below to begin.`;

            return bot.sendMessage(chatId, welcome, {
                parse_mode: 'HTML',
                ...mainMenuInline
            });
        }
        if (data.startsWith('d_canc_')) {
            if (!String(chatId).startsWith("web_")) {
                await bot.editMessageText("❌ Delivery confirmation cancelled.", {
                    chat_id: chatId,
                    message_id: query.message.message_id
                });
            }
            return bot.answerCallbackQuery(query.id, { text: "❌ Delivery confirmation cancelled." });
        }

        if (data.startsWith('d_conf_')) {
            const reqId = data.replace('d_conf_', '');
            let myCol = null;
            let myDoc = await sendersCol.findOne({ requestId: reqId });
            if (myDoc) myCol = sendersCol;
            else {
                myDoc = await travelersCol.findOne({ requestId: reqId });
                myCol = travelersCol;
            }

            if (!myDoc || myDoc.deliveryCompleted) {
                return bot.answerCallbackQuery(query.id, { text: "Invalid or already completed." });
            }

            await myCol.updateOne({ requestId: reqId }, { $set: { deliveryPendingApproval: true } });

            if (!String(chatId).startsWith("web_")) {
                await bot.editMessageText("⏳ <b>Delivery confirmation sent to admin. Please wait for approval...</b>", {
                    chat_id: chatId,
                    message_id: query.message.message_id,
                    parse_mode: 'HTML'
                });
            }

            // Notify admin
            const adminKeyboard = {
                inline_keyboard: [
                    [{ text: "✅ Approve Delivery", callback_data: `d_admin_app_${reqId}` }],
                    [{ text: "❌ Reject", callback_data: `d_admin_rej_${reqId}` }]
                ]
            };

            await bot.sendMessage(String(ADMIN_GROUP_ID), `📦 <b>User Claims Delivery Completed</b>\nUser ID: <code>${myDoc.userId}</code>\nRequest ID: <code>${reqId}</code>\nApprove this delivery?`, { parse_mode: 'HTML', reply_markup: adminKeyboard });

            return bot.answerCallbackQuery(query.id);
        }

        if (data.startsWith('d_admin_app_')) {
            const reqId = data.replace('d_admin_app_', '');
            let doc = await sendersCol.findOne({ requestId: reqId });
            let col = sendersCol;
            if (!doc) {
                doc = await travelersCol.findOne({ requestId: reqId });
                col = travelersCol;
            }

            if (!doc) return bot.answerCallbackQuery(query.id, { text: "Request not found." });
            if (doc.deliveryCompleted) return bot.answerCallbackQuery(query.id, { text: "Already completed." });

            await col.updateOne({ requestId: reqId }, { $set: { deliveryCompleted: true, deliveryCompletedAt: new Date(), deliveryPendingApproval: false } });

            const otherCol = doc.role === 'sender' ? travelersCol : sendersCol;
            const otherDoc = await otherCol.findOne({ requestId: doc.matchedWith });
            if (otherDoc) {
                await otherCol.updateOne({ requestId: otherDoc.requestId }, { $set: { deliveryCompleted: true, deliveryCompletedAt: new Date() } });
            }

            if (!String(chatId).startsWith("web_")) {
                await bot.editMessageText(`✅ <b>Delivery Approved</b>\nRequest ID: <code>${reqId}</code>`, {
                    chat_id: chatId,
                    message_id: query.message.message_id,
                    parse_mode: 'HTML'
                });
            }

            const successMsg = '📦 <b>Delivery marked as completed.</b>\nThank you for using AirDlivers!';

            const notifyUser = async (userDoc) => {
                if (!userDoc) return;
                if (userDoc.telegramId) {
                    await bot.sendMessage(userDoc.telegramId, successMsg, { parse_mode: 'HTML', ...mainMenuInline });
                } else if (userDoc.userId) {
                    const uidStr = userDoc.userId.toString();
                    webNotifications[uidStr] = { text: successMsg, parse_mode: 'HTML', skipHistory: true };
                    await usersCol.updateOne(
                        { _id: new ObjectId(uidStr) },
                        {
                            $push: { chatHistory: { from: 'bot', text: successMsg } },
                            $set: { flowActive: false, currentService: null }
                        }
                    );
                }
            };

            await notifyUser(doc);
            await notifyUser(otherDoc);

            return bot.answerCallbackQuery(query.id, { text: "Approved." });
        }

        if (data.startsWith('d_admin_rej_')) {
            const reqId = data.replace('d_admin_rej_', '');
            let doc = await sendersCol.findOne({ requestId: reqId });
            let col = sendersCol;
            if (!doc) {
                doc = await travelersCol.findOne({ requestId: reqId });
                col = travelersCol;
            }

            if (!doc) return bot.answerCallbackQuery(query.id, { text: "Request not found." });

            await col.updateOne({ requestId: reqId }, { $set: { deliveryPendingApproval: false } });

            await bot.editMessageText(`❌ <b>Delivery Rejected</b>\nRequest ID: <code>${reqId}</code>`, {
                chat_id: chatId,
                message_id: query.message.message_id,
                parse_mode: 'HTML'
            });

            const rejMsg = '❌ <b>Delivery rejected by admin.</b>\nStill pending. Please complete delivery.';

            const notifyRejUser = async (userDoc) => {
                if (!userDoc) return;
                if (userDoc.telegramId) {
                    await bot.sendMessage(userDoc.telegramId, rejMsg, { parse_mode: 'HTML' });
                } else if (userDoc.userId) {
                    const uidStr = userDoc.userId.toString();
                    webNotifications[uidStr] = { text: rejMsg, parse_mode: 'HTML', skipHistory: true };
                    await usersCol.updateOne(
                        { _id: new ObjectId(uidStr) },
                        {
                            $push: { chatHistory: { from: 'bot', text: rejMsg } }
                        }
                    );
                }
            };

            await notifyRejUser(doc);

            return bot.answerCallbackQuery(query.id, { text: "Rejected." });
        }

        // categories
        if (data && data.startsWith('cat_')) {

            const session = userSessions[chatId];
            if (!session || session.type !== 'sender') return;

            const value = data.replace('cat_', '');

            if (value === "Other") {

                session.step = 'category_other';

                return bot.sendMessage(
                    chatId,
                    '✏️ Please enter the category type:',
                    { parse_mode: 'HTML' }
                );
            }

            session.data.category = value;
            session.step = 'package_photo';
            session.expectingPhoto = 'package_photo';

            return bot.sendMessage(
                chatId,
                '📷 Upload a photo of the package (mandatory):',
                { parse_mode: 'HTML' }
            );
        }

        // confirmations
        if (data && data.startsWith('confirm_')) {

            const parts = data.split('_');
            if (parts.length < 4) {
                await bot.answerCallbackQuery(query.id, { text: 'Invalid token' });
                return;
            }

            const decision = parts[1];
            const role = parts[2];
            const requestId = parts.slice(3).join('_');
            const sessChatId = chatId;
            const session = userSessions[sessChatId];

            if (!session || session.requestId !== requestId) {
                await bot.answerCallbackQuery(query.id, { text: 'Session expired.' });
                return;
            }

            // ✅ ANSWER TELEGRAM FIRST (CRITICAL)
            await bot.answerCallbackQuery(query.id, { text: 'Submitting...' });

            if (decision === 'no') {
                userSessions[sessChatId] = null;
                return;
            }

            // 🚀 RUN SUBMIT IN BACKGROUND
            setImmediate(async () => {
                if (role === 'sender') {
                    await handleFinalSenderSubmit(sessChatId, session);
                }
                if (role === 'traveler') {
                    await handleFinalTravelerSubmit(sessChatId, session);
                }
            });

            return;
        }

        // Admin actions
        if (
            data &&
            (data.startsWith('approve_') ||
                data.startsWith('reject_') ||
                data.startsWith('reason_') ||
                data.startsWith('requestvisa_'))
        ) {
            const invokedBy = query.from.id;
            const userIsSuper = String(invokedBy) === String(SUPER_ADMIN_ID);
            const userIsLogged = Boolean(adminAuth[invokedBy]?.loggedIn);

            if (!userIsSuper && !userIsLogged) {
                await bot.answerCallbackQuery(query.id, { text: '🔒 Not authorized. Login with /admin (PIN) in admin group.' });
                return;
            }

            if (data.startsWith('approve_')) {

                const reqId = data.replace('approve_', '');

                // ✅ Answer Telegram IMMEDIATELY (UNBLOCKS BOT)
                await bot.answerCallbackQuery(query.id, { text: 'Processing...' });

                // 🚀 Run approval in background
                setImmediate(async () => {
                    await processApprove(reqId, invokedBy, null);
                });

                return;
            }
            if (data.startsWith('reject_')) {
                const reqId = data.replace('reject_', '');
                adminAuth[invokedBy] = { ...adminAuth[invokedBy], awaitingCustomReasonFor: null };
                await bot.sendMessage(query.message.chat.id, '📝 Choose rejection reason:', rejectionReasonsKeyboard(reqId));
                await bot.answerCallbackQuery(query.id);
                return;
            }
            if (data.startsWith('reason_')) {
                const parts = data.split('_');
                const reasonType = parts[1];
                const reqId = parts.slice(2).join('_');
                if (reasonType === 'other') {
                    adminAuth[invokedBy] = { ...adminAuth[invokedBy], awaitingCustomReasonFor: reqId };
                    await bot.sendMessage(query.message.chat.id, '✏️ Please type the custom rejection reason in the group now (one message).');
                    await bot.answerCallbackQuery(query.id);
                    return;
                } else {
                    let msg = '';
                    if (reasonType === 'info') msg = '❌ Rejected: incomplete information.';
                    if (reasonType === 'item') msg = '🚫 Rejected: prohibited item.';
                    if (reasonType === 'doc') msg = '📄 Rejected: invalid or missing documents.';
                    await processReject(reqId, msg, invokedBy, query);
                    return;
                }
            }
            if (data.startsWith('requestvisa_')) {
                const reqId = data.replace('requestvisa_', '');
                await processRequestVisa(reqId, invokedBy, query);
                return;
            }
        }

        await bot.answerCallbackQuery(query.id, { text: 'Action received.' });
    } catch (err) {
        console.error('callback_query handler error', err);
        try { await bot.answerCallbackQuery(query.id, { text: 'Internal error.' }); } catch (e) { }
    }
});

// ------------------- Flow helpers -------------------
function startSenderFlow(chatId) {
    userSessions[chatId] = {
        type: 'sender',
        step: 'sender_name',
        data: {},
        expectingPhoto: null,
        requestId: null
    };
    bot.sendMessage(chatId, '👤 Enter your Full Name:', { parse_mode: 'HTML' });
}

function startTravelerFlow(chatId) {
    userSessions[chatId] = {
        type: 'traveler',
        step: 'traveler_name',
        data: {},
        expectingPhoto: null,
        requestId: null
    };
    bot.sendMessage(chatId, '👤 Enter your Full Name:', { parse_mode: 'HTML' });
}

function showHelpMenu(chatId) {
    const HELP_TEXT =
        `<b>ℹ️ AirDlivers – Help & Support</b>

<b>What is AirDlivers?</b>  
AirDlivers is a secure communication platform that connects Senders with Airline Travelers to coordinate international package delivery using available luggage space.

<b>How it Works</b>  
• Senders submit package & ID details  
• Travelers submit travel route & ID details  
• Admin verifies all documents  
• Only routes, dates & weight are matched  
• Users can confirm or skip matches  
• Once confirmed, users can chat inside the app  
• Personal details remain hidden  
• After delivery, the chat is closed  

<b>Privacy & Safety</b>  
• Only route, date & weight are visible  
• Personal documents are reviewed by admin only  
• No personal data is shared between users & for other uses 
• The inapp chat will not allow you to share any attachments(photos, locations,etc)
• All users are verified  

<b>Safety Enforcement</b>  
Any suspicious activity, unsafe communication, policy violations, or misuse will result in:  
• Immediate chat suspension  
• Account termination  
• Permanent ban from AirDlivers & legal actions will be taken relating to voilations. 

Once banned, the user will NOT be allowed to use the platform again.

<b>Terms of Use</b>  
• AirDlivers is a communication platform only  
• We do NOT handle payments or transport  
• Users are responsible for their own actions  
• Illegal or unsafe items are not allowed  
• Admin may suspend or terminate accounts  

<b>Legal Disclaimer</b>  
AirDlivers does NOT:  
• Transport packages  
• Handle money  
• Act as a courier company  
• Guarantee deliveries  

AirDlivers is not liable for loss, delays, customs issues, or disputes.

<b>Need Support?</b>  
📞 <a href="https://t.me/+CAntejDg9plmNWI0">AirDlivers Support Group</a>  
📧 Hrmailsinfo@gmail.com  

<b>By using AirDlivers, you agree to these rules.</b>`;

    return bot.sendMessage(chatId, HELP_TEXT, {
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: {
            inline_keyboard: [
                [{ text: '⬅️ Back to Menu', callback_data: 'back_to_menu' }]
            ]
        }
    });
}

// ------------------- Text message handler -------------------
bot.on('message', async (msg) => {
    try {
        const chatId = msg.chat.id;
        const fromId = msg.from.id;
        const text = (msg.text || '').trim();
        const session = userSessions[chatId];

        // 🚫 Suspended user check
        const suspended =
            (await sendersCol.findOne({ userId: chatId, suspended: true })) ||
            (await travelersCol.findOne({ userId: chatId, suspended: true }));

        if (suspended && !text.startsWith('/start')) {
            return bot.sendMessage(
                chatId,
                `🚫 <b>Your account is suspended.</b>\n\n<b>Reason:</b>\n${escapeHtml(
                    suspended.suspendReason || 'Contact support'
                )}${SUPPORT_TEXT}`,
                { parse_mode: 'HTML', disable_web_page_preview: true }
            );
        }

        // /admin
        if (text === '/admin') {
            if (String(fromId) === String(SUPER_ADMIN_ID)) {
                adminAuth[fromId] = { loggedIn: true, super: true };
                return bot.sendMessage(chatId, '🧠 Super Admin access granted ✅');
            }

            if (String(chatId) === String(ADMIN_GROUP_ID)) {
                adminAuth[fromId] = { awaitingPin: true };
                return bot.sendMessage(chatId, '🔑 Admin login: reply with PIN.');
            }

            return bot.sendMessage(chatId, '🚫 Not authorized.');
        }

        // Admin PIN
        if (String(chatId) === String(ADMIN_GROUP_ID) && adminAuth[fromId]?.awaitingPin) {
            if (text === String(ADMIN_PIN)) {
                adminAuth[fromId] = { loggedIn: true };
                return bot.sendMessage(chatId, '✅ Admin login successful.');
            } else {
                adminAuth[fromId] = {};
                return bot.sendMessage(chatId, '❌ Invalid PIN.');
            }
        }

        // If no session → forward chat if matched
        if (!session) {
            if (!msg.text) return; // Prevent photo uploads from breaking logic
            if (!text.startsWith('/')) {
                const handled = await tryForwardChatMessage(chatId, text);
                if (handled) return;
            }
            return;
        }

        // 🟢 ABORT IF NOT TEXT
        if (!msg.text) {
            return;
        }

        // Tracking flow
        if (session.type === 'tracking' && session.step === 'tracking_phone') {
            if (!isValidPhone(text)) {
                return bot.sendMessage(chatId, '❌ Invalid phone number.');
            }

            const doc =
                (await sendersCol.findOne({ 'data.phone': text })) ||
                (await travelersCol.findOne({ 'data.phone': text }));

            if (!doc) {
                return bot.sendMessage(chatId, '❌ No shipment found.');
            }

            return bot.sendMessage(
                chatId,
                `<b>📦 Status:</b> ${escapeHtml(doc.status || 'Pending')}`,
                { parse_mode: 'HTML' }
            );
        }

        // Sender flow
        if (session.type === 'sender') {
            await handleSenderTextStep(chatId, text);
            return;
        }

        // Traveler flow
        if (session.type === 'traveler') {
            await handleTravelerTextStep(chatId, text);
            return;
        }

    } catch (err) {
        console.error('message handler error', err);
    }
});

// ------------------- Photo handler (single, merged) -------------------

bot.on('photo', async (msg) => {
    try {
        const chatId = msg.chat.id;
        const active = await findActiveMatchForUser(chatId);
        if (active && !userSessions[chatId]) {
            return bot.sendMessage(chatId, "⚠️ Attachments are not allowed in private match chat.");
        }
        const fileId = msg.photo[msg.photo.length - 1].file_id;
        const session = userSessions[chatId];

        // If in a session expecting a photo (sender/traveler flows)
        if (session) {
            if (session.type === 'sender') {
                if (session.expectingPhoto === 'package_photo') {
                    session.data.packagePhoto = fileId;
                    session.expectingPhoto = null;
                    session.step = 'send_date';
                    await bot.sendMessage(chatId, '📅 Enter Send Date (DD-MM-YYYY):', { parse_mode: 'HTML' });
                    return;
                }
                if (session.expectingPhoto === 'selfie_id') {
                    session.data.selfieId = fileId;
                    session.expectingPhoto = null;
                    session.step = 'optional_notes';
                    await bot.sendMessage(chatId, "📝 Add optional notes or type 'None':", { parse_mode: 'HTML' });
                    return;
                }
            }

            if (session.type === 'traveler') {
                if (session.expectingPhoto === 'passport_selfie') {
                    session.data.passportSelfie = fileId;
                    session.expectingPhoto = 'itinerary_photo';
                    session.step = 'itinerary_photo';
                    await bot.sendMessage(chatId, '📄 Upload your Itinerary Photo (mandatory):', { parse_mode: 'HTML' });
                    return;
                }
                if (session.expectingPhoto === 'itinerary_photo') {
                    session.data.itineraryPhoto = fileId;
                    session.expectingPhoto = null;
                    session.step = 'optional_notes';
                    await bot.sendMessage(chatId, "📝 Add optional notes or type 'None':", { parse_mode: 'HTML' });
                    return;
                }
                if (session.expectingPhoto === 'visa_photo') {
                    session.data.visaPhoto = fileId;
                    session.expectingPhoto = null;
                    session.step = 'optional_notes';
                    await bot.sendMessage(chatId, "📝 Add optional notes or type 'None':", { parse_mode: 'HTML' });
                    return;
                }
            }
        }

        // If not in a "photo expected" step, maybe this is a visa upload after admin requested visa:
        const pendingVisa = await travelersCol.findOne({ userId: chatId, status: 'VisaRequested' });
        if (!pendingVisa) return;

        await travelersCol.updateOne(
            { requestId: pendingVisa.requestId },
            {
                $set: {
                    'data.visaPhoto': fileId,
                    status: 'VisaUploaded',
                    updatedAt: new Date()
                }
            }
        );

        await bot.sendPhoto(String(ADMIN_GROUP_ID), fileId, {
            caption: `🛂 Visa uploaded for ${escapeHtml(pendingVisa.requestId)}`
        });
        await bot.sendMessage(
            String(ADMIN_GROUP_ID),
            `Admin actions for <code>${escapeHtml(pendingVisa.requestId)}</code>:`,
            {
                parse_mode: 'HTML',
                ...adminActionKeyboardForDoc({
                    requestId: pendingVisa.requestId,
                    role: 'traveler',
                    status: 'VisaUploaded'
                })
            }
        );
        await bot.sendMessage(chatId, '✅ Visa received. Admin will review and approve/reject shortly.', {
            parse_mode: 'HTML'
        });
    } catch (err) {
        console.error('photo handler error', err);
    }
});

// ------------------- Sender text steps -------------------
async function handleSenderTextStep(chatId, text) {
    const sess = userSessions[chatId];
    if (!sess) return;
    const data = sess.data;

    switch (sess.step) {
        case 'sender_name':
            if (text.length < 2) return bot.sendMessage(chatId, 'Enter a valid full name (min 2 chars).');
            data.name = text;
            sess.step = 'sender_phone';
            if (String(chatId).startsWith("web_")) {
                await usersCol.updateOne(
                    { _id: new ObjectId(sess.webUserId) },
                    {
                        $set: {
                            flowStep: sess.step,
                            flowData: sess.data
                        }
                    }
                );
            }
            return bot.sendMessage(
                chatId,
                '📞 Enter your Phone Number (example: +911234567089):',
                { parse_mode: 'HTML' }
            );

        case 'sender_phone':
            if (!isValidPhone(text)) {
                return bot.sendMessage(chatId, '❌ Invalid phone number. Use like +911234567890');
            }
            data.phone = text.trim();
            sess.step = 'sender_email';
            if (String(chatId).startsWith("web_")) {
                await usersCol.updateOne(
                    { _id: new ObjectId(sess.webUserId) },
                    {
                        $set: {
                            flowStep: sess.step,
                            flowData: sess.data
                        }
                    }
                );
            }
            return bot.sendMessage(chatId, '📧 Enter your Email:', { parse_mode: 'HTML' });

        case 'sender_email':
            if (!isValidEmail(text)) {
                return bot.sendMessage(chatId, '❌ Invalid email. Please enter a valid email.');
            }
            data.email = text.trim();
            sess.step = 'pickup_airport';
            if (String(chatId).startsWith("web_")) {
                await usersCol.updateOne(
                    { _id: new ObjectId(sess.webUserId) },
                    {
                        $set: {
                            flowStep: sess.step,
                            flowData: sess.data
                        }
                    }
                );
            }
            return bot.sendMessage(
                chatId,
                '🛫 Enter Pickup Airport (From):\n\n<i>Note:✈️ Please enter the airport clearly.\nExample: "Dubai International Airport" or "DXB".\nAvoid spelling mistakes or nicknames to ensure accurate matching.</i>',
                { parse_mode: 'HTML' }
            );

        case 'pickup_airport':
            if (!text) {
                return bot.sendMessage(chatId, 'Enter pickup airport name clearly as shown in example.');
            }
            data.pickup = text;
            sess.step = 'destination_airport';
            if (String(chatId).startsWith("web_")) {
                await usersCol.updateOne(
                    { _id: new ObjectId(sess.webUserId) },
                    {
                        $set: {
                            flowStep: sess.step,
                            flowData: sess.data
                        }
                    }
                );
            }
            return bot.sendMessage(
                chatId,
                '🛬 Enter Destination Airport (To):\n\n<i>Note:✈️ Please enter the airport clearly.\nExample: "Heathrow Airport" or "LHR".\nAvoid spelling mistakes or nicknames to ensure accurate matching.</i>',
                { parse_mode: 'HTML' }
            );

        case 'destination_airport':
            data.destination = text;
            sess.step = 'package_weight';
            if (String(chatId).startsWith("web_")) {
                await usersCol.updateOne(
                    { _id: new ObjectId(sess.webUserId) },
                    {
                        $set: {
                            flowStep: sess.step,
                            flowData: sess.data
                        }
                    }
                );
            }
            return bot.sendMessage(chatId, '⚖️ Enter Package Weight in kg (Max 10kg):', { parse_mode: 'HTML' });

        case 'package_weight': {
            const m = text.match(/(\d+(\.\d+)?)/);
            if (!m) return bot.sendMessage(chatId, 'Invalid weight format. Use numbers (e.g., 2.5).');
            const w = parseFloat(m[1]);
            if (isNaN(w) || w <= 0) return bot.sendMessage(chatId, 'Enter a positive weight.');
            if (w > 10) {
                return bot.sendMessage(
                    chatId,
                    '❌ Weight must be less than or equal to 10kg.\nPlease enter a valid weight:',
                    { parse_mode: 'HTML' }
                );
            }
            data.weight = w;
            sess.step = 'package_category';
            if (String(chatId).startsWith("web_")) {
                await usersCol.updateOne(
                    { _id: new ObjectId(sess.webUserId) },
                    {
                        $set: {
                            flowStep: sess.step,
                            flowData: sess.data
                        }
                    }
                );
            }
            sess.data.category = "";
            return bot.sendMessage(
                chatId,
                '📦 Choose package category:',
                categoryKeyboardSingle()
            );
        }
        case 'package_category':

            if (text.startsWith("cat_")) {

                const value = text.replace("cat_", "");

                if (value === "Other") {

                    sess.step = "category_other";

                    return bot.sendMessage(
                        chatId,
                        "✏️ Please enter the category type:"
                    );
                }

                data.category = value;

                sess.step = 'package_photo';
                sess.expectingPhoto = 'package_photo';

                if (String(chatId).startsWith("web_")) {
                    await usersCol.updateOne(
                        { _id: new ObjectId(sess.webUserId) },
                        {
                            $set: {
                                flowStep: sess.step,
                                flowData: sess.data
                            }
                        }
                    );
                }

                return bot.sendMessage(
                    chatId,
                    '📷 Upload a photo of the package (mandatory):'
                );
            }

            return;
        case 'category_other':

            if (!text || text.length < 2) {
                return bot.sendMessage(
                    chatId,
                    'Please enter valid category type.'
                );
            }

            data.category = text;
            sess.step = 'package_photo';
            sess.expectingPhoto = 'package_photo';

            if (String(chatId).startsWith("web_")) {
                await usersCol.updateOne(
                    { _id: new ObjectId(sess.webUserId) },
                    {
                        $set: {
                            flowStep: sess.step,
                            flowData: sess.data
                        }
                    }
                );
            }

            return bot.sendMessage(
                chatId,
                '📷 Upload a photo of the package (mandatory):'
            );
        case 'send_date': {

            if (!text || text.trim().length === 0) {
                return; // do nothing, wait for user input
            }

            const d = parseDate_ddmmyyyy(text);

            if (!d) {
                return bot.sendMessage(chatId, '📅 Please enter Send Date in DD-MM-YYYY format.');
            }

            if (d < todayStart()) {
                return bot.sendMessage(chatId, 'Send Date cannot be in the past.');
            }

            data.sendDate = moment(d).format('DD-MM-YYYY');
            sess.step = 'arrival_date';
            if (String(chatId).startsWith("web_")) {
                await usersCol.updateOne(
                    { _id: new ObjectId(sess.webUserId) },
                    {
                        $set: {
                            flowStep: sess.step,
                            flowData: sess.data
                        }
                    }
                );
            }

            return bot.sendMessage(chatId, '📅 Enter Arrival Date (DD-MM-YYYY):', { parse_mode: 'HTML' });
        }

        case 'arrival_date': {
            const d = parseDate_ddmmyyyy(text);
            if (!d) return bot.sendMessage(chatId, '❌ Invalid Arrival Date format. Use DD-MM-YYYY.');
            if (d < todayStart()) return bot.sendMessage(chatId, 'Arrival Date cannot be in the past.');
            if (data.sendDate) {
                const sd = moment(data.sendDate, 'DD-MM-YYYY').toDate();
                if (sd && d < sd) return bot.sendMessage(chatId, 'Arrival Date cannot be earlier than Send Date.');
            }
            data.arrivalDate = moment(d).format('DD-MM-YYYY');
            sess.step = 'selfie_id';
            if (String(chatId).startsWith("web_")) {
                await usersCol.updateOne(
                    { _id: new ObjectId(sess.webUserId) },
                    {
                        $set: {
                            flowStep: sess.step,
                            flowData: sess.data
                        }
                    }
                );
            }
            sess.expectingPhoto = 'selfie_id';
            return bot.sendMessage(
                chatId,
                '🪪 Upload a selfie holding your ID (passport/license/tax card) - mandatory:',
                { parse_mode: 'HTML' }
            );
        }

        case 'optional_notes':
            if (!text || text.length < 1) {
                return bot.sendMessage(chatId, "📝 Please type your notes or 'None' to continue.");
            }

            data.notes = (text.toLowerCase() === 'none') ? '' : text;

            sess.requestId = makeRequestId('snd');
            if (String(chatId).startsWith("web_")) {
                await usersCol.updateOne(
                    { _id: new ObjectId(sess.webUserId) },
                    {
                        $set: {
                            flowRequestId: sess.requestId,
                            flowStep: sess.step,
                            flowData: sess.data
                        }
                    }
                );
            }
            sess.step = 'confirm_pending';
            if (String(chatId).startsWith("web_")) {
                await usersCol.updateOne(
                    { _id: new ObjectId(sess.webUserId) },
                    {
                        $set: {
                            flowStep: sess.step,
                            flowData: sess.data
                        }
                    }
                );
            }

            let html = `<b>🧾 Sender Summary</b>\n\n`;
            html += `<b>Request ID:</b> <code>${escapeHtml(sess.requestId)}</code>\n`;
            html += `<b>Name:</b> ${escapeHtml(data.name)}\n`;
            html += `<b>Phone:</b> ${escapeHtml(data.phone)}\n`;
            html += `<b>Email:</b> ${escapeHtml(data.email)}\n`;
            html += `<b>Pickup:</b> ${escapeHtml(data.pickup)}\n`;
            html += `<b>Destination:</b> ${escapeHtml(data.destination)}\n`;
            html += `<b>Weight:</b> ${escapeHtml(String(data.weight))} kg\n`;
            html += `<b>Category:</b> ${escapeHtml(data.category || "N/A")}\n`;
            html += `<b>Send:</b> ${escapeHtml(data.sendDate)}\n`;
            html += `<b>Arrival:</b> ${escapeHtml(data.arrivalDate)}\n`;
            if (data.notes) html += `<b>Notes:</b> ${escapeHtml(data.notes)}\n`;

            return bot.sendMessage(chatId, html, {
                parse_mode: 'HTML',
                ...confirmKeyboard('sender', sess.requestId)
            });
            return;
    }
}

// ------------------- Traveler text steps -------------------
async function handleTravelerTextStep(chatId, text) {
    const sess = userSessions[chatId];
    if (!sess) return;
    const data = sess.data;

    switch (sess.step) {
        case 'traveler_name':
            if (text.length < 2) return bot.sendMessage(chatId, 'Enter valid full name.');
            data.name = text;
            sess.step = 'traveler_phone';
            if (String(chatId).startsWith("web_")) {
                await usersCol.updateOne(
                    { _id: new ObjectId(sess.webUserId) },
                    {
                        $set: {
                            flowStep: sess.step,
                            flowData: sess.data
                        }
                    }
                );
            }
            return bot.sendMessage(
                chatId,
                '📞 Enter your Phone Number (example: +911234567089):',
                { parse_mode: 'HTML' }
            );

        case 'traveler_phone':
            if (!isValidPhone(text)) return bot.sendMessage(chatId, '❌ Invalid phone format. Use +911234567890');
            data.phone = text.trim();
            sess.step = 'departure_airport';
            if (String(chatId).startsWith("web_")) {
                await usersCol.updateOne(
                    { _id: new ObjectId(sess.webUserId) },
                    {
                        $set: {
                            flowStep: sess.step,
                            flowData: sess.data
                        }
                    }
                );
            }
            return bot.sendMessage(
                chatId,
                '🛫 Enter Departure Airport (From):\n\n <i> Note:✈️ Please enter the airport clearly.\nExample: "Mumbai International" or "BOM".\nAvoid spelling mistakes or nicknames to ensure accurate matching.</i>',
                { parse_mode: 'HTML' }
            );

        case 'departure_airport':
            data.departure = text;
            sess.step = 'departure_country';
            if (String(chatId).startsWith("web_")) {
                await usersCol.updateOne(
                    { _id: new ObjectId(sess.webUserId) },
                    {
                        $set: {
                            flowStep: sess.step,
                            flowData: sess.data
                        }
                    }
                );
            }
            return bot.sendMessage(chatId, '🌍 Enter Departure Country (used to determine visa rules):', { parse_mode: 'HTML' });

        case 'departure_country':
            data.departureCountry = text;
            sess.step = 'destination_airport';
            return bot.sendMessage(
                chatId,
                '🛬 Enter Destination Airport (To):\n\n <i> Note:✈️ Please enter the airport clearly.\nExample: "Dubai International Airport" or "DXB".\nAvoid spelling mistakes or nicknames to ensure accurate matching.</i>.',
                { parse_mode: 'HTML' }
            );

        case 'destination_airport':
            data.destination = text;
            sess.step = 'arrival_country';
            if (String(chatId).startsWith("web_")) {
                await usersCol.updateOne(
                    { _id: new ObjectId(sess.webUserId) },
                    {
                        $set: {
                            flowStep: sess.step,
                            flowData: sess.data
                        }
                    }
                );
            }
            return bot.sendMessage(chatId, '🌍 Enter Arrival Country:', { parse_mode: 'HTML' });

        case 'arrival_country':
            data.arrivalCountry = text;
            sess.step = 'departure_time';
            if (String(chatId).startsWith("web_")) {
                await usersCol.updateOne(
                    { _id: new ObjectId(sess.webUserId) },
                    {
                        $set: {
                            flowStep: sess.step,
                            flowData: sess.data
                        }
                    }
                );
            }
            return bot.sendMessage(chatId, '⏰ Enter Departure Date & Time (DD-MM-YYYY HH:mm):', { parse_mode: 'HTML' });

        case 'departure_time': {
            const dt = parseDate_ddmmyyyy_hhmm(text);
            if (!dt) return bot.sendMessage(chatId, '❌ Invalid format. Use DD-MM-YYYY HH:mm');
            data.departureTime = moment(dt).format('DD-MM-YYYY HH:mm');
            sess.step = 'arrival_time';
            if (String(chatId).startsWith("web_")) {
                await usersCol.updateOne(
                    { _id: new ObjectId(sess.webUserId) },
                    {
                        $set: {
                            flowStep: sess.step,
                            flowData: sess.data
                        }
                    }
                );
            }
            return bot.sendMessage(chatId, '⏰ Enter Arrival Date & Time (DD-MM-YYYY HH:mm):', { parse_mode: 'HTML' });
        }

        case 'arrival_time': {
            const dt = parseDate_ddmmyyyy_hhmm(text);
            if (!dt) return bot.sendMessage(chatId, '❌ Invalid format. Use DD-MM-YYYY HH:mm');
            data.arrivalTime = moment(dt).format('DD-MM-YYYY HH:mm');
            sess.step = 'available_weight';
            if (String(chatId).startsWith("web_")) {
                await usersCol.updateOne(
                    { _id: new ObjectId(sess.webUserId) },
                    {
                        $set: {
                            flowStep: sess.step,
                            flowData: sess.data
                        }
                    }
                );
            }
            return bot.sendMessage(chatId, '⚖️ Enter Available Weight (kg) (Max 10):', { parse_mode: 'HTML' });
        }

        case 'available_weight': {
            const m = text.match(/(\d+(\.\d+)?)/);
            if (!m) return bot.sendMessage(chatId, 'Invalid weight. Enter number in kg.');
            const w = parseFloat(m[1]);
            if (isNaN(w) || w <= 0) return bot.sendMessage(chatId, 'Enter positive weight.');
            if (w > 10) {
                return bot.sendMessage(
                    chatId,
                    '❌ Weight must be less than or equal to 10kg.\nPlease enter a valid weight:',
                    { parse_mode: 'HTML' }
                );
            }
            data.availableWeight = w;
            sess.step = 'passport_number';
            return bot.sendMessage(chatId, '🛂 Enter your Passport Number (example: L7982227):', { parse_mode: 'HTML' });
        }

        case 'passport_number':
            if (!/^[A-Za-z0-9]{7,9}$/.test(text)) {
                return bot.sendMessage(chatId, 'Invalid passport format. Example: L7982227');
            }
            data.passportNumber = text.trim();
            sess.expectingPhoto = 'passport_selfie';
            sess.step = 'passport_selfie';
            return bot.sendMessage(chatId, '📸 Upload a selfie holding your passport (mandatory):', { parse_mode: 'HTML' });

        case 'optional_notes': {

            // First time entering this step → just wait for user input


            // Now validate the actual user reply
            if (!text || text.length < 1) {
                return bot.sendMessage(chatId, "📝 Please type your notes or 'None' to continue.");
            }

            data.notes = (text.toLowerCase() === 'none') ? '' : text;

            sess.requestId = makeRequestId('trv');
            sess.step = 'confirm_pending';
            if (String(chatId).startsWith("web_")) {
                await usersCol.updateOne(
                    { _id: new ObjectId(sess.webUserId) },
                    {
                        $set: {
                            flowStep: sess.step,
                            flowData: sess.data
                        }
                    }
                );
            }
            let html = `<b>🧾 Traveler Summary</b>\n\n`;
            html += `<b>Request ID:</b> <code>${escapeHtml(sess.requestId)}</code>\n`;
            html += `<b>Name:</b> ${escapeHtml(data.name)}\n`;
            html += `<b>Phone:</b> ${escapeHtml(data.phone)}\n`;
            html += `<b>From:</b> ${escapeHtml(data.departure)} (${escapeHtml(data.departureCountry)})\n`;
            html += `<b>To:</b> ${escapeHtml(data.destination)} (${escapeHtml(data.arrivalCountry)})\n`;
            html += `<b>Departure:</b> ${escapeHtml(data.departureTime)}\n`;
            html += `<b>Arrival:</b> ${escapeHtml(data.arrivalTime)}\n`;
            html += `<b>Available Weight:</b> ${escapeHtml(String(data.availableWeight))} kg\n`;
            html += `<b>Passport:</b> ${escapeHtml(data.passportNumber)}\n`;
            if (data.notes) html += `<b>Notes:</b> ${escapeHtml(data.notes)}\n`;

            await bot.sendMessage(chatId, html, {
                parse_mode: 'HTML',
                ...confirmKeyboard('traveler', sess.requestId)
            });

            return;
        }
    }

}

// ------------------- Final Sender submit -------------------
async function handleFinalSenderSubmit(chatId, session) {
    try {
        const requestId = session.requestId || makeRequestId('snd');
        session.requestId = requestId;

        const isWebUser = String(chatId).startsWith("web_");

        const doc = {
            requestId,
            userId: session.webUserId
                ? new ObjectId(session.webUserId)
                : null,
            telegramId: String(chatId).startsWith("web_") ? null : chatId,
            role: 'sender',
            data: session.data,
            status: 'Pending',
            adminNote: '',
            createdAt: new Date(),
            matchLocked: false,
            pendingMatchWith: null,
            matchedWith: null
        };

        await sendersCol.insertOne(doc);
        await backupSenderToJSON(doc);

        // ✅ Only send confirmation to Telegram users
        if (!isWebUser) {
            await bot.sendMessage(
                chatId,
                `✅ Your package has been submitted for admin approval.\nRequest ID: <code>${escapeHtml(requestId)}</code>\nPlease wait for admin action.`,
                { parse_mode: 'HTML' }
            );
        }

        // ---------------- ADMIN NOTIFICATION ----------------

        let summary = `<b>📦 New Sender Request</b>\n<b>Request ID:</b> <code>${escapeHtml(requestId)}</code>\n`;
        summary += `<b>Name:</b> ${escapeHtml(session.data.name)}\n`;
        summary += `<b>Phone:</b> ${escapeHtml(session.data.phone)}\n`;
        summary += `<b>Pickup:</b> ${escapeHtml(session.data.pickup)}\n`;
        summary += `<b>Destination:</b> ${escapeHtml(session.data.destination)}\n`;
        summary += `<b>Weight:</b> ${escapeHtml(String(session.data.weight))} kg\n`;
        summary += `<b>Category:</b> ${escapeHtml(session.data.category || "N/A")}\n`;
        summary += `<b>Send:</b> ${escapeHtml(session.data.sendDate)}\n`;
        summary += `<b>Arrival:</b> ${escapeHtml(session.data.arrivalDate)}\n`;
        if (session.data.notes) summary += `<b>Notes:</b> ${escapeHtml(session.data.notes)}\n`;

        await bot.sendMessage(String(ADMIN_GROUP_ID), summary, { parse_mode: 'HTML' });

        if (session.data.packagePhoto) {
            await bot.sendPhoto(String(ADMIN_GROUP_ID), session.data.packagePhoto, {
                caption: `📦 Package Photo - ${escapeHtml(requestId)}`
            });
        }

        if (session.data.selfieId) {
            await bot.sendPhoto(String(ADMIN_GROUP_ID), session.data.selfieId, {
                caption: `🪪 Selfie with ID - ${escapeHtml(requestId)}`
            });
        }

        await bot.sendMessage(
            String(ADMIN_GROUP_ID),
            `Admin actions for <code>${escapeHtml(requestId)}</code>:`,
            { parse_mode: 'HTML', ...adminActionKeyboardForDoc(doc) }
        );

        userSessions[chatId] = null;
        if (isWebUser) {
            await usersCol.updateOne(
                { _id: new ObjectId(session.webUserId) },
                {
                    $set: {
                        flowStep: "waiting_admin_approval",
                        flowActive: false
                    }
                }
            );
        }

    } catch (err) {
        console.error('handleFinalSenderSubmit err', err);

        // ✅ Only notify Telegram users
        if (!String(chatId).startsWith("web_")) {
            await bot.sendMessage(chatId, '❌ Internal error submitting request. Please try again later.');
        }
    }
}
// ------------------- Final Traveler submit -------------------
async function handleFinalTravelerSubmit(chatId, session) {
    try {
        const requestId = session.requestId || makeRequestId('trv');
        session.requestId = requestId;

        const isWebUser = String(chatId).startsWith("web_");

        const doc = {
            requestId,
            userId: session.webUserId
                ? new ObjectId(session.webUserId)
                : null,
            telegramId: String(chatId).startsWith("web_") ? null : chatId,
            role: 'traveler',
            data: session.data,
            status: 'Pending',
            adminNote: '',
            createdAt: new Date(),
            matchLocked: false,
            pendingMatchWith: null,
            matchedWith: null
        };

        await travelersCol.insertOne(doc);
        await backupTravelerToJSON(doc);

        // ✅ Only Telegram users get confirmation
        if (!isWebUser) {
            await bot.sendMessage(
                chatId,
                `✅ Your travel has been listed for admin approval.\nRequest ID: <code>${escapeHtml(requestId)}</code>\nWe will try to match packages on your route.`,
                { parse_mode: 'HTML' }
            );
        }

        // ---------------- ADMIN NOTIFICATION ----------------

        let summary = `<b>🧳 New Traveler Request</b>\n<b>Request ID:</b> <code>${escapeHtml(requestId)}</code>\n`;
        summary += `<b>Name:</b> ${escapeHtml(session.data.name)}\n`;
        summary += `<b>Phone:</b> ${escapeHtml(session.data.phone)}\n`;
        summary += `<b>From:</b> ${escapeHtml(session.data.departure)} (${escapeHtml(session.data.departureCountry)})\n`;
        summary += `<b>To:</b> ${escapeHtml(session.data.destination)} (${escapeHtml(session.data.arrivalCountry)})\n`;
        summary += `<b>Departure:</b> ${escapeHtml(session.data.departureTime)}\n`;
        summary += `<b>Arrival:</b> ${escapeHtml(session.data.arrivalTime)}\n`;
        summary += `<b>Weight:</b> ${escapeHtml(String(session.data.availableWeight))} kg\n`;
        summary += `<b>Passport:</b> ${escapeHtml(session.data.passportNumber)}\n`;
        if (session.data.notes) summary += `<b>Notes:</b> ${escapeHtml(session.data.notes)}\n`;

        await bot.sendMessage(String(ADMIN_GROUP_ID), summary, { parse_mode: 'HTML' });

        if (session.data.passportSelfie) {
            await bot.sendPhoto(String(ADMIN_GROUP_ID), session.data.passportSelfie, {
                caption: `🪪 Passport Selfie - ${escapeHtml(requestId)}`
            });
        }

        if (session.data.itineraryPhoto) {
            await bot.sendPhoto(String(ADMIN_GROUP_ID), session.data.itineraryPhoto, {
                caption: `📄 Itinerary - ${escapeHtml(requestId)}`
            });
        }

        if (session.data.visaPhoto) {
            await bot.sendPhoto(String(ADMIN_GROUP_ID), session.data.visaPhoto, {
                caption: `🛂 Visa - ${escapeHtml(requestId)}`
            });
        }

        await bot.sendMessage(
            String(ADMIN_GROUP_ID),
            `Admin actions for <code>${escapeHtml(requestId)}</code>:`,
            { parse_mode: 'HTML', ...adminActionKeyboardForDoc(doc) }
        );

        userSessions[chatId] = null;

        if (String(chatId).startsWith("web_")) {
            await usersCol.updateOne(
                { _id: new ObjectId(session.webUserId) },
                {
                    $set: {
                        flowStep: "waiting_admin_approval",
                        flowActive: false
                    }
                }
            );
        }

    } catch (err) {
        console.error('handleFinalTravelerSubmit err', err);

        if (!String(chatId).startsWith("web_")) {
            await bot.sendMessage(chatId, '❌ Internal error submitting travel. Please try again later.');
        }
    }
}
// ------------------- Admin: Approve -------------------
async function processApprove(requestId, invokedBy, query) {
    try {
        let found = await sendersCol.findOne({ requestId }) || await travelersCol.findOne({ requestId });
        if (!found) {
            await bot.sendMessage(String(ADMIN_GROUP_ID), `⚠️ Request ${escapeHtml(requestId)} not found.`);
            if (query) await bot.answerCallbackQuery(query.id, { text: 'Request not found.' });
            return;
        }
        if (found.status === 'Approved') {
            if (query) await bot.answerCallbackQuery(query.id, { text: 'Already approved.' });
            return;
        }
        if (found.status === 'Rejected') {
            if (query) await bot.answerCallbackQuery(query.id, { text: 'Request was already rejected.' });
            return;
        }

        const col = found.role === 'sender' ? sendersCol : travelersCol;
        await col.updateOne(
            { requestId },
            { $set: { status: 'Approved', adminNote: `Approved by admin ${invokedBy}`, updatedAt: new Date() } }
        );

        const matchLine = found.role === 'sender'
            ? 'Please wait for matching traveler.'
            : 'Please wait for matching sender.';

        try {

            const isWebUser = !found.telegramId;

            if (isWebUser) {

                webNotifications[found.userId.toString()] =
                    `✅ Your request ${requestId} has been APPROVED by admin.
            Please wait for matching traveler.`;

            } else {

                try {
                    await bot.sendMessage(
                        found.telegramId,
                        `✅ Your request <code>${requestId}</code> has been APPROVED by admin.
            Please wait for matching traveler.`,
                        { parse_mode: 'HTML' }
                    );
                } catch (e) {
                    console.warn('Could not notify Telegram user', found.telegramId);
                }



            }

        } catch (e) {
            console.warn('Could not notify user', found.userId, e.message);
        }

        await bot.sendMessage(
            String(ADMIN_GROUP_ID),
            `✅ Approved ${escapeHtml(requestId)} by admin <code>${escapeHtml(String(invokedBy))}</code>`,
            { parse_mode: 'HTML' }
        );

        await triggerMatchingForRequest(found.role, requestId);
    } catch (err) {
        console.error('processApprove err', err);
        if (query) await bot.answerCallbackQuery(query.id, { text: 'Error during approval.' });
    }
}

// ------------------- Admin: Reject -------------------
async function processReject(requestId, reasonText, invokedBy, query) {
    try {
        let found = await sendersCol.findOne({ requestId }) || await travelersCol.findOne({ requestId });
        if (!found) {
            await bot.sendMessage(String(ADMIN_GROUP_ID), `⚠️ Request ${escapeHtml(requestId)} not found.`);
            if (query) await bot.answerCallbackQuery(query.id, { text: 'Request not found.' });
            return;
        }
        if (found.status === 'Rejected') {
            if (query) await bot.answerCallbackQuery(query.id, { text: 'Already rejected.' });
            return;
        }
        if (found.status === 'Approved') {
            if (query) await bot.answerCallbackQuery(query.id, { text: 'Already approved; cannot reject.' });
            return;
        }

        const col = found.role === 'sender' ? sendersCol : travelersCol;
        await col.updateOne(
            { requestId },
            {
                $set: {
                    status: 'Rejected',
                    adminNote: reasonText,
                    updatedAt: new Date()
                },
                $unset: {
                    pendingMatchWith: '',
                    matchedWith: '',
                    matchLocked: ''
                }
            }
        );

        const isWebUser = !found.telegramId;

        if (isWebUser) {

            webNotifications[found.userId.toString()] =
                `❌ Your request ${requestId} was REJECTED by admin.
        Reason: ${reasonText}`;

        } else {

            await bot.sendMessage(
                found.telegramId,
                `❌ Your request <code>${escapeHtml(requestId)}</code> was <b>REJECTED</b>.
        Reason: ${escapeHtml(reasonText)}`,
                { parse_mode: 'HTML' }
            );

            await bot.sendMessage(
                found.telegramId,
                '➡️ Back to Main Menu:',
                { parse_mode: 'HTML', ...mainMenuInline }
            );
        }

        await bot.sendMessage(
            String(ADMIN_GROUP_ID),
            `❌ Rejected ${escapeHtml(requestId)} by admin <code>${escapeHtml(String(invokedBy))}</code>\nReason: ${escapeHtml(reasonText)}`,
            { parse_mode: 'HTML' }
        );
        if (query) await bot.answerCallbackQuery(query.id, { text: 'Rejection sent.' });
    } catch (err) {
        console.error('processReject err', err);
        if (query) await bot.answerCallbackQuery(query.id, { text: 'Error during rejection.' });
    }
}

// ------------------- Admin: Request Visa -------------------
async function processRequestVisa(requestId, invokedBy, query) {
    try {
        const found = await travelersCol.findOne({ requestId });
        if (!found) {
            await bot.sendMessage(String(ADMIN_GROUP_ID), `⚠️ Traveler ${escapeHtml(requestId)} not found or not a traveler request.`);
            if (query) await bot.answerCallbackQuery(query.id, { text: 'Traveler request not found.' });
            return;
        }
        if (found.status === 'VisaRequested') {
            if (query) await bot.answerCallbackQuery(query.id, { text: 'Visa already requested.' });
            return;
        }
        if (found.status === 'Approved') {
            if (query) await bot.answerCallbackQuery(query.id, { text: 'Already approved.' });
            return;
        }
        if (found.status === 'Rejected') {
            if (query) await bot.answerCallbackQuery(query.id, { text: 'Already rejected.' });
            return;
        }

        await travelersCol.updateOne(
            { requestId },
            {
                $set: {
                    status: 'VisaRequested',
                    adminNote: `Visa requested by admin ${invokedBy}`,
                    updatedAt: new Date()
                }
            }
        );

        try {
            const isWebUser = !found.telegramId;

            if (isWebUser) {

                webNotifications[found.userId.toString()] =
                    `🛂 Admin has requested your Visa for request ${requestId}.
            Please upload visa in chat.`;

            } else {

                await bot.sendMessage(
                    found.telegramId,
                    `🛂 Admin has requested your Visa for request <code>${escapeHtml(requestId)}</code>.
            Please upload a clear photo of your visa now (send as photo). If you do not have a visa, type None.`,
                    { parse_mode: 'HTML' }
                );

            }
        } catch (e) {
            console.warn('Could not notify traveler', found.userId);
        }

        await bot.sendMessage(
            String(ADMIN_GROUP_ID),
            `🛂 Visa requested from traveler ${escapeHtml(requestId)} by admin <code>${escapeHtml(String(invokedBy))}</code>`,
            { parse_mode: 'HTML' }
        );
        if (query) await bot.answerCallbackQuery(query.id, { text: 'Visa requested.' });
    } catch (err) {
        console.error('processRequestVisa err', err);
        if (query) await bot.answerCallbackQuery(query.id, { text: 'Error during visa request.' });
    }
}

// ------------------- graceful shutdown -------------------
process.on('SIGINT', async () => {
    console.log('Shutting down...');
    try { if (mongoClient) await mongoClient.close(); } catch (e) { }
    process.exit(0);
});

// ------------------- startup log -------------------
console.log('✅ AirDlivers bot (webhook + auto-recovery) is running...');