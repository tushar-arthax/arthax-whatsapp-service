'use strict';

const express  = require('express');
const cors     = require('cors');
const axios    = require('axios');
const QRCode   = require('qrcode');
const path     = require('path');
const fs       = require('fs');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');

const app = express();
app.use(cors());
app.use(express.json());

const FASTAPI_WEBHOOK_URL = 'http://localhost:8000/api/whatsapp/webhook/status';
const SESSION_PATH = './sessions';

const clients          = new Map();
const qrCodes          = new Map();
const initializing     = new Set();
const connectionStatus = new Map();

const MAX_RETRIES    = 3;
const RETRY_DELAY_MS = 8000;

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

// ─── Wipe stale session/cache for a given SDR ─────────────────────────────────
function wipeSession(sdrId) {
    // Modified to match the custom dataPath used in your working sample
    const authDir = path.join(process.cwd(), 'sessions', `session-${sdrId}`);
    try {
        if (fs.existsSync(authDir)) {
            fs.rmSync(authDir, { recursive: true, force: true });
            console.log(`[${sdrId}] Wiped stale dir: ${authDir}`);
        }
    } catch (e) {
        console.warn(`[${sdrId}] Could not wipe ${authDir}:`, e.message);
    }
}

// ─── Client initialisation ────────────────────────────────────────────────────
async function initializeClient(sdrId, retryCount = 0) {
    if (clients.has(sdrId))      return clients.get(sdrId);
    if (initializing.has(sdrId)) return;

    if (retryCount > 0) {
        wipeSession(sdrId);
    }

    initializing.add(sdrId);
    connectionStatus.set(sdrId, 'INITIALIZING');
    console.log(`[${sdrId}] Booting WhatsApp browser… (attempt ${retryCount + 1}/${MAX_RETRIES})`);

    // EXACT copy from your working sample
    const client = new Client({
        authStrategy: new LocalAuth({
            clientId: sdrId,
            dataPath: SESSION_PATH
        }),
        puppeteer: {
            headless: true,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--disable-accelerated-2d-canvas',
                '--no-first-run',
                '--no-zygote',
                '--disable-gpu',
                '--single-process', // Helps with EC2/Docker
                '--disable-extensions',
                '--disable-background-networking',
                '--disable-default-apps',
                '--disable-sync',
                '--disable-translate',
                '--mute-audio',
                '--no-default-browser-check'
            ],
            timeout: 60000 // 60 second timeout for Puppeteer operations
        },
        qrMaxRetries: 3, // Limit QR retry attempts
        takeoverOnConflict: true, // Take over existing sessions
        takeoverTimeoutMs: 10000
    });

    client.on('qr', async (qr) => {
        console.log(`[${sdrId}] QR Code generated — waiting for scan…`);
        connectionStatus.set(sdrId, 'QR_READY');
        try {
            qrCodes.set(sdrId, await QRCode.toDataURL(qr, { width: 300, margin: 2 }));
        } catch (err) {
            console.error(`[${sdrId}] QR image generation failed:`, err.message);
        }
    });

    client.on('loading_screen', (percent, message) => {
        if (percent % 20 === 0) {
            console.log(`[${sdrId}] ⏳ Loading: ${percent}% - ${message}`);
        }
    });

    client.on('authenticated', () => {
        console.log(`[${sdrId}] 🔐 Authenticated successfully.`);
        connectionStatus.set(sdrId, 'AUTHENTICATED');
        qrCodes.delete(sdrId);
    });

    client.on('auth_failure', (msg) => {
        console.error(`[${sdrId}] ❌ Auth failed:`, msg);
        connectionStatus.set(sdrId, 'AUTH_FAILED');
        qrCodes.delete(sdrId);
        clients.delete(sdrId);
        initializing.delete(sdrId);
    });

    client.on('ready', () => {
        console.log(`[${sdrId}] ✅ WhatsApp READY & CONNECTED!`);
        connectionStatus.set(sdrId, 'CONNECTED');
        qrCodes.delete(sdrId);
        clients.set(sdrId, client);
        initializing.delete(sdrId); 
    });

    client.on('disconnected', (reason) => {
        console.log(`[${sdrId}] 🔌 Disconnected:`, reason);
        connectionStatus.set(sdrId, 'DISCONNECTED');
        clients.delete(sdrId);
        qrCodes.delete(sdrId);
        initializing.delete(sdrId);
    });

    client.on('message_ack', async (msg, ack) => {
        const statusMap = { 1: 'sent', 2: 'delivered', 3: 'read', 4: 'read' };
        if (!statusMap[ack]) return;
        try {
            await axios.post(FASTAPI_WEBHOOK_URL, {
                wa_message_id: msg.id._serialized,
                status:        statusMap[ack],
                sdr_id:        sdrId,
            }, { timeout: 5000 });
            console.log(`[${sdrId}] Webhook: ${statusMap[ack]} → ${msg.id._serialized}`);
        } catch (err) {
            console.error(`[${sdrId}] Webhook failed:`, err.message);
        }
    });

    try {
        // EXACT Initialization timeout wrapper from working sample
        const initPromise = client.initialize();
        const initTimeout = new Promise((_, reject) => 
            setTimeout(() => reject(new Error('Client initialization timeout after 90 seconds')), 90000)
        );
        
        await Promise.race([initPromise, initTimeout]);
    } catch (error) {
        console.error(`[${sdrId}] ❌ CRASH (attempt ${retryCount + 1}):`, error.message);

        // EXACT Cleanup wrapper from working sample
        try {
            if (client) {
                await Promise.race([
                    client.destroy(),
                    new Promise(resolve => setTimeout(resolve, 5000)) // 5s timeout for cleanup
                ]);
            }
        } catch (err) {
            console.warn(`[${sdrId}] Cleanup error (ignoring):`, err.message);
        }

        clients.delete(sdrId);
        qrCodes.delete(sdrId);
        connectionStatus.set(sdrId, 'CRASHED');
        initializing.delete(sdrId);

        if (retryCount < MAX_RETRIES - 1) {
            console.log(`[${sdrId}] Retrying in ${RETRY_DELAY_MS / 1000}s…`);
            await sleep(RETRY_DELAY_MS);
            return initializeClient(sdrId, retryCount + 1);
        }
        console.error(`[${sdrId}] All ${MAX_RETRIES} attempts failed.`);
        connectionStatus.set(sdrId, 'FAILED');
    }
}

// ─── Routes ───────────────────────────────────────────────────────────────────

app.get('/api/wa/qr/:sdr_id', async (req, res) => {
    const sdrId = req.params.sdr_id;

    if (clients.has(sdrId)) {
        const state = await clients.get(sdrId).getState().catch(() => null);
        if (state === 'CONNECTED') {
            return res.json({ status: 'CONNECTED', message: 'Already connected.' });
        }
    }

    if (!initializing.has(sdrId) && !clients.has(sdrId)) {
        initializeClient(sdrId);
    }

    const qr = qrCodes.get(sdrId);
    if (qr) return res.json({ status: 'QR_READY', qr_base64: qr });

    const status = connectionStatus.get(sdrId) || 'PENDING';
    if (status === 'FAILED') {
        return res.status(500).json({
            status: 'FAILED',
            message: 'All retries failed. Call POST /api/wa/restart/:sdr_id to try again.',
        });
    }

    return res.json({ status: 'PENDING', message: 'Booting WhatsApp engine…' });
});

app.get('/api/wa/status/:sdr_id', async (req, res) => {
    const sdrId = req.params.sdr_id;
    if (initializing.has(sdrId)) return res.json({ status: 'PENDING' });

    if (!clients.has(sdrId)) {
        const last = connectionStatus.get(sdrId);
        if (last === 'FAILED') return res.json({ status: 'FAILED', message: 'Restart required.' });
        return res.json({ status: 'DISCONNECTED' });
    }

    const state = await clients.get(sdrId).getState().catch(() => 'DISCONNECTED');
    return res.json({ status: state || 'DISCONNECTED' });
});

app.post('/api/wa/send', async (req, res) => {
    const { sdr_id, phone_number, s3_file_url, caption } = req.body;

    if (!sdr_id || !phone_number)
        return res.status(400).json({ error: 'sdr_id and phone_number are required.' });
    if (!clients.has(sdr_id))
        return res.status(400).json({ error: 'SDR not connected.' });

    const client = clients.get(sdr_id);
    const state  = await client.getState().catch(() => null);
    if (state !== 'CONNECTED')
        return res.status(400).json({ error: `WhatsApp not ready. State: ${state}` });

    try {
        const digits = phone_number.replace(/\D/g, '');
        if (!digits) return res.status(400).json({ error: 'Invalid phone number.' });

        // FIX: Force WhatsApp Web to resolve the contact and its internal LID first
        // This will also validate if the number actually has a WhatsApp account.
        const numberId = await client.getNumberId(digits);
        
        if (!numberId) {
            console.error(`[${sdr_id}] Number ${digits} is not registered on WhatsApp.`);
            return res.status(400).json({ error: `Phone number ${digits} is not registered on WhatsApp.` });
        }

        const chatId = numberId._serialized; // Will safely format as '1234567890@c.us'

        let media = null;
        if (s3_file_url) {
            console.log(`[${sdr_id}] Fetching media: ${s3_file_url}`);
            media = await MessageMedia.fromUrl(s3_file_url, { unsafeMime: true });
        }

        // Send using the verified chatId instead of raw string
        const sent = await client.sendMessage(
            chatId,
            media || caption || '',
            { caption: media ? (caption || '') : undefined }
        );
        
        console.log(`[${sdr_id}] Sent to ${chatId} — ${sent.id._serialized}`);
        return res.json({ success: true, wa_message_id: sent.id._serialized });
        
    } catch (err) {
        console.error(`[${sdr_id}] Send error:`, err);
        return res.status(500).json({ error: err.message });
    }
});

app.post('/api/wa/logout/:sdr_id', async (req, res) => {
    const sdrId = req.params.sdr_id;
    if (clients.has(sdrId)) {
        const c = clients.get(sdrId);
        try { await c.logout();  } catch (_) {}
        try {
            await Promise.race([
                c.destroy(),
                new Promise(resolve => setTimeout(resolve, 5000)) 
            ]);
        } catch (_) {}
        clients.delete(sdrId);
        qrCodes.delete(sdrId);
        connectionStatus.set(sdrId, 'DISCONNECTED');
        console.log(`[${sdrId}] Logged out.`);
    }
    return res.json({ success: true, message: 'Logged out.' });
});

app.post('/api/wa/restart/:sdr_id', async (req, res) => {
    const sdrId = req.params.sdr_id;
    if (clients.has(sdrId)) {
        try {
            await Promise.race([
                clients.get(sdrId).destroy(),
                new Promise(resolve => setTimeout(resolve, 5000)) 
            ]);
        } catch (_) {}
        clients.delete(sdrId);
    }
    qrCodes.delete(sdrId);
    connectionStatus.delete(sdrId);
    initializing.delete(sdrId);
    wipeSession(sdrId);
    initializeClient(sdrId);
    return res.json({ success: true, message: 'Restarting…' });
});

app.get('/api/wa/health', async (req, res) => {
    const sessions = [];
    for (const [sdrId, client] of clients.entries()) {
        const state = await client.getState().catch(() => 'ERROR');
        sessions.push({ sdr_id: sdrId, state, has_qr: qrCodes.has(sdrId) });
    }
    return res.json({ active_sessions: sessions.length, sessions, uptime_seconds: Math.floor(process.uptime()) });
});

// Create sessions directory if it doesn't exist
if (!fs.existsSync(SESSION_PATH)) {
    fs.mkdirSync(SESSION_PATH, { recursive: true });
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`🚀 Arthax WhatsApp Microservice on port ${PORT}`);
});