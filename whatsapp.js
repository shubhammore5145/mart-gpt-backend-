const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers
} = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const pino = require('pino');
const path = require('path');
const fs = require('fs');
const qrcode = require('qrcode');

// ─── Multi-Tenant Session Store (One WhatsApp per Shop) ─────────────────────
const sessions = new Map();
const syncTimers = new Map();

function cleanShopKey(shopId = 'default') {
  return String(shopId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
}

function getAuthDir(shopId = 'default') {
  const cleanId = cleanShopKey(shopId);
  const baseDir = path.join(__dirname, '.baileys_auth');
  const shopDir = path.join(baseDir, cleanId);
  if (!fs.existsSync(shopDir)) {
    fs.mkdirSync(shopDir, { recursive: true });
  }
  return shopDir;
}

function hasSavedCredentials(shopId = 'default') {
  try {
    const cleanId = cleanShopKey(shopId);
    const credsPath = path.join(__dirname, '.baileys_auth', cleanId, 'creds.json');
    return fs.existsSync(credsPath);
  } catch {
    return false;
  }
}

function getSessionState(shopId = 'default') {
  const cleanId = cleanShopKey(shopId);
  if (!sessions.has(cleanId)) {
    sessions.set(cleanId, {
      shopId: cleanId,
      sock: null,
      qrCodeDataUrl: null,
      rawQr: null,
      clientStatus: hasSavedCredentials(cleanId) ? 'CONNECTING' : 'DISCONNECTED',
      clientInfo: null,
      lastError: null,
      reconnectTimer: null,
      reconnectAttempts: 0,
      qrEmittedCount: 0,
      isConnecting: false,
      authDir: getAuthDir(cleanId)
    });
  }
  return sessions.get(cleanId);
}

// ─── Phone & Green API Helpers ──────────────────────────────────────────────
function formatPhoneNumber(phone) {
  let clean = String(phone || '').replace(/\D/g, '');
  if (clean.length === 10) clean = '91' + clean;
  else if (clean.length === 11 && clean.startsWith('0')) clean = '91' + clean.slice(1);
  return clean;
}

function isValidGreenConfig() {
  return false;
}

async function checkGreenApiStatus() {
  return { configured: false, isAuthorized: false, state: 'disabled', message: 'Green API has been removed.' };
}

// ─── MongoDB Backup for Baileys Multi-Tenant Sessions (survives Render restarts) ───
async function persistBaileysSessionToDb(shopId) {
  const cleanId = cleanShopKey(shopId);
  if (!cleanId || cleanId === 'default') return;
  try {
    const authDir = path.join(__dirname, '.baileys_auth', cleanId);
    if (!fs.existsSync(path.join(authDir, 'creds.json'))) return;

    const pool = require('./db');
    const db = await pool.getDb();
    const entries = await fs.promises.readdir(authDir);
    const files = {};
    let count = 0;
    for (const name of entries) {
      if (!name.endsWith('.json')) continue;
      const fullPath = path.join(authDir, name);
      try {
        const stat = await fs.promises.stat(fullPath);
        if (stat.isFile() && stat.size <= 512 * 1024) {
          files[name] = await fs.promises.readFile(fullPath, 'utf8');
        }
      } catch {}
      count += 1;
      if (count % 50 === 0) {
        await new Promise((r) => setImmediate(r));
      }
    }
    if (!files['creds.json']) return;

    await db.collection('whatsapp_sessions').updateOne(
      { shopId: cleanId },
      { $set: { shopId: cleanId, files, updatedAt: new Date().toISOString() } },
      { upsert: true }
    );
  } catch (err) {
    console.warn(`[WhatsApp - Shop ${cleanId}] Mongo session backup skipped:`, err.message);
  }
}

function scheduleDbSessionSync(shopId) {
  const cleanId = cleanShopKey(shopId);
  if (!cleanId || cleanId === 'default') return;
  if (syncTimers.has(cleanId)) {
    clearTimeout(syncTimers.get(cleanId));
  }
  const timer = setTimeout(() => {
    syncTimers.delete(cleanId);
    persistBaileysSessionToDb(cleanId).catch(() => {});
  }, 2000);
  syncTimers.set(cleanId, timer);
}

async function deleteDbSession(shopId) {
  const cleanId = cleanShopKey(shopId);
  try {
    const pool = require('./db');
    const db = await pool.getDb();
    await db.collection('whatsapp_sessions').deleteOne({ shopId: cleanId });
  } catch {}
}

async function hydrateSessionFiles(shopId, files) {
  if (!files || typeof files !== 'object' || !files['creds.json']) return false;
  const authDir = getAuthDir(shopId);
  let count = 0;
  for (const [name, content] of Object.entries(files)) {
    if (!name.endsWith('.json') || name.includes('/') || name.includes('\\') || name.includes('..')) continue;
    const target = path.join(authDir, name);
    await fs.promises.writeFile(target, String(content), 'utf8');
    count += 1;
    if (count % 50 === 0) {
      await new Promise((r) => setImmediate(r));
    }
  }
  return hasSavedCredentials(shopId);
}

// ─── Core: connectShop ──────────────────────────────────────────────────────
async function connectShop(shopId = 'default') {
  const cleanId = cleanShopKey(shopId);
  const session = getSessionState(cleanId);

  if (session.isConnecting) {
    console.log(`[WhatsApp - Shop ${cleanId}] Connection attempt in progress, skipping duplicate.`);
    return;
  }

  if (session.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
    session.reconnectTimer = null;
  }

  session.isConnecting = true;

  try {
    const authDir = getAuthDir(cleanId);
    if (!hasSavedCredentials(cleanId)) {
      // Purge any orphan files if creds.json does not exist so Baileys gets a fresh handshake
      try {
        const files = fs.readdirSync(authDir);
        for (const file of files) {
          fs.rmSync(path.join(authDir, file), { recursive: true, force: true });
        }
      } catch {}

      if (cleanId !== 'default') {
        try {
          const pool = require('./db');
          const db = await Promise.race([
            pool.getDb(),
            new Promise((_, r) => setTimeout(() => r(new Error('timeout')), 2000))
          ]);
          const saved = await db.collection('whatsapp_sessions').findOne({ shopId: cleanId });
          if (saved?.files) {
            hydrateSessionFiles(cleanId, saved.files);
          }
        } catch {}
      }
    }

    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const { version } = await Promise.race([
      fetchLatestBaileysVersion(),
      new Promise((_, r) => setTimeout(() => r(new Error('timeout')), 2500))
    ]).catch(() => ({
      version: [2, 3000, 1015901307]
    }));

    if (session.clientStatus !== 'PAIRING') {
      session.clientStatus = hasSavedCredentials(cleanId) ? 'CONNECTING' : 'INITIALIZING';
    }
    session.lastError = null;

    console.log(`[WhatsApp - Shop ${cleanId}] Connecting via Baileys v${version.join('.')}...`);

    const silentLogger = pino({ level: 'silent' });

    if (session.sock) {
      try {
        session.sock.ev.removeAllListeners();
        session.sock.ws?.close();
      } catch {}
      session.sock = null;
    }

    const sock = makeWASocket({
      version,
      auth: state,
      logger: silentLogger,
      printQRInTerminal: false,
      browser: Browsers.windows('Desktop'),
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 25000,
      retryRequestDelayMs: 2000,
      generateHighQualityLinkPreview: false,
      syncFullHistory: false
    });

    session.sock = sock;

    sock.ev.on('creds.update', async () => {
      try {
        await saveCreds();
        scheduleDbSessionSync(cleanId);
      } catch (err) {
        console.error(`[WhatsApp - Shop ${cleanId}] Error saving credentials:`, err.message);
      }
    });

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        session.qrEmittedCount = (session.qrEmittedCount || 0) + 1;
        // Stop generating endless QRs forever if nobody scans after 3 rotations (~3 mins)
        if (session.qrEmittedCount > 3 && !hasSavedCredentials(cleanId)) {
          console.log(`[WhatsApp - Shop ${cleanId}] QR scan timed out; pausing session cleanly.`);
          session.clientStatus = 'DISCONNECTED';
          session.qrCodeDataUrl = null;
          session.rawQr = null;
          session.lastError = 'QR code expired. Click "Start Local WhatsApp Bot" to generate a new QR.';
          try { sock.ws?.close(); } catch {}
          return;
        }

        session.rawQr = qr;
        try {
          session.qrCodeDataUrl = await qrcode.toDataURL(qr, { margin: 2, scale: 7 });
        } catch (e) {
          console.error(`[WhatsApp - Shop ${cleanId}] QR generation error:`, e.message);
        }
        session.clientStatus = 'NEEDS_QR';
        console.log(`[WhatsApp - Shop ${cleanId}] QR code generated — ready in Settings.`);
      }

      if (connection === 'open') {
        session.clientStatus = 'CONNECTED';
        session.qrCodeDataUrl = null;
        session.rawQr = null;
        session.lastError = null;
        session.reconnectAttempts = 0;
        session.qrEmittedCount = 0;
        const me = sock?.user;
        if (me) {
          session.clientInfo = {
            phone: me.id?.split(':')[0] || me.id?.split('@')[0] || '',
            pushname: me.name || me.notify || `Shop ${cleanId}`
          };
          console.log(`[WhatsApp - Shop ${cleanId}] ✅ Connected as: ${session.clientInfo.pushname} (+${session.clientInfo.phone})`);
        }
        scheduleDbSessionSync(cleanId);
      }

      if (connection === 'close') {
        const statusCode = (lastDisconnect?.error instanceof Boom)
          ? lastDisconnect.error.output?.statusCode
          : (lastDisconnect?.error?.code || null);

        const isLoggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;
        const isRestartRequired = statusCode === DisconnectReason.restartRequired || statusCode === 515;
        const isReplaced = statusCode === DisconnectReason.connectionReplaced || statusCode === 440;

        console.log(`[WhatsApp - Shop ${cleanId}] Connection closed. StatusCode: ${statusCode} | LoggedOut: ${isLoggedOut} | Restart: ${isRestartRequired}`);

        const oldSock = session.sock;
        session.sock = null;
        if (oldSock) {
          try {
            oldSock.ev.removeAllListeners();
            oldSock.ws?.close();
          } catch {}
        }

        if (isLoggedOut) {
          session.clientStatus = 'DISCONNECTED';
          session.clientInfo = null;
          session.qrCodeDataUrl = null;
          session.rawQr = null;
          session.lastError = 'Session logged out. Please scan QR again.';
          try { fs.rmSync(authDir, { recursive: true, force: true }); } catch {}
          deleteDbSession(cleanId).catch(() => {});
          console.log(`[WhatsApp - Shop ${cleanId}] Session cleared.`);
        } else if (isReplaced) {
          session.clientStatus = 'DISCONNECTED';
          session.rawQr = null;
          session.lastError = 'Connection replaced by another session.';
        } else if (isRestartRequired) {
          console.log(`[WhatsApp - Shop ${cleanId}] QR scanned & paired! Finalizing credentials...`);
          session.clientStatus = 'PAIRING';
          session.qrCodeDataUrl = null;
          session.rawQr = null;
          session.lastError = null;
          session.reconnectAttempts = 0;
          if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
          session.reconnectTimer = setTimeout(async () => {
            session.isConnecting = false;
            try { await connectShop(cleanId); } catch {}
          }, 1500);
        } else if (!hasSavedCredentials(cleanId)) {
          // Never infinite-loop on an unpaired QR session
          session.clientStatus = 'DISCONNECTED';
          session.qrCodeDataUrl = null;
          session.rawQr = null;
          session.lastError = 'QR session closed before scanning. Click Start Bot when ready to scan.';
        } else {
          session.reconnectAttempts = (session.reconnectAttempts || 0) + 1;
          if (session.reconnectAttempts > 8) {
            console.warn(`[WhatsApp - Shop ${cleanId}] Stopped auto-reconnect after 8 failed attempts to prevent infinite loop.`);
            session.clientStatus = 'DISCONNECTED';
            session.lastError = 'WhatsApp disconnected repeatedly. Please check your phone or reconnect in Settings.';
            return;
          }
          const delayMs = Math.min(300000, 5000 * Math.pow(2, session.reconnectAttempts - 1));
          session.clientStatus = 'CONNECTING';
          if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
          session.reconnectTimer = setTimeout(async () => {
            session.isConnecting = false;
            try { await connectShop(cleanId); } catch {}
          }, delayMs);
        }
      }
    });
  } catch (err) {
    console.error(`[WhatsApp - Shop ${cleanId}] Connection failure:`, err.message);
    session.lastError = err.message || String(err);
    session.clientStatus = 'DISCONNECTED';
    session.sock = null;
  } finally {
    session.isConnecting = false;
  }
}

async function waitForReady(shopId = 'default', timeoutMs = 12000) {
  const session = getSessionState(shopId);
  if (session.clientStatus === 'CONNECTED' && session.sock) return true;

  if (session.clientStatus === 'DISCONNECTED' && !session.isConnecting && hasSavedCredentials(shopId)) {
    connectShop(shopId).catch(() => {});
  }

  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await new Promise(r => setTimeout(r, 300));
    if (session.clientStatus === 'CONNECTED' && session.sock) return true;
  }
  return false;
}

// ─── Public Multi-Tenant APIs ────────────────────────────────────────────────
function initializeWhatsApp(shopId = 'default') {
  const cleanId = cleanShopKey(shopId);
  const session = getSessionState(cleanId);
  if (session.clientStatus === 'CONNECTED' || session.clientStatus === 'PAIRING') {
    return;
  }
  session.reconnectAttempts = 0;
  session.qrEmittedCount = 0;
  session.isConnecting = false;
  connectShop(cleanId).catch(err => {
    session.lastError = err.message || String(err);
    session.clientStatus = 'DISCONNECTED';
  });
}

function getStatus(shopId = 'default') {
  const cleanId = cleanShopKey(shopId);
  const session = sessions.get(cleanId);
  if (!session) {
    return {
      shopId: cleanId,
      status: hasSavedCredentials(cleanId) ? 'CONNECTING' : 'DISCONNECTED',
      qr: null,
      rawQr: null,
      info: null,
      error: null,
      hasSavedSession: hasSavedCredentials(cleanId)
    };
  }
  return {
    shopId: cleanId,
    status: session.clientStatus,
    qr: session.qrCodeDataUrl,
    rawQr: session.rawQr || null,
    info: session.clientInfo,
    error: session.lastError,
    hasSavedSession: hasSavedCredentials(cleanId)
  };
}

function getActiveSessionCount() {
  let connected = 0;
  for (const s of sessions.values()) {
    if (s.clientStatus === 'CONNECTED') connected++;
  }
  return connected;
}

async function sendViaGreenApi() {
  return null;
}

async function sendMessage(phoneNumber, message, shopId = 'default', maxRetries = 3) {
  const cleanId = cleanShopKey(shopId);
  const clean = formatPhoneNumber(phoneNumber);
  if (clean.length < 10) {
    throw new Error('Invalid phone number: ' + phoneNumber);
  }

  const session = getSessionState(cleanId);

  if (!hasSavedCredentials(cleanId) && session.clientStatus !== 'CONNECTED') {
    throw new Error(`WhatsApp bot (${cleanId}) is not linked. Please go to Settings -> WhatsApp and scan the QR code.`);
  }

  const isReady = await waitForReady(cleanId, 12000);
  if (!isReady || !session.sock || session.clientStatus !== 'CONNECTED') {
    throw new Error(`WhatsApp bot (${cleanId}) is not connected (Status: ${session.clientStatus}). Please scan the QR code again in Settings -> WhatsApp.`);
  }

  const jid = clean + '@s.whatsapp.net';

  let attempt = 0;
  while (attempt <= maxRetries) {
    try {
      if (!session.sock || session.clientStatus !== 'CONNECTED') {
        const reconnected = await waitForReady(cleanId, 8000);
        if (!reconnected) throw new Error('Connection lost during send');
      }
      await session.sock.sendMessage(jid, { text: message });
      console.log(`[WhatsApp - Shop ${cleanId}] Message delivered to ${jid}`);
      return { success: true, jid };
    } catch (err) {
      attempt++;
      console.warn(`[WhatsApp - Shop ${cleanId}] Send attempt ${attempt} failed for ${jid}: ${err.message}`);
      if (attempt > maxRetries) {
        throw new Error(`Failed to send WhatsApp message after ${maxRetries} retries: ${err.message}`);
      }
      await new Promise(r => setTimeout(r, 1500 * attempt));
    }
  }
}

async function logout(shopId = 'default') {
  const cleanId = cleanShopKey(shopId);
  const session = getSessionState(cleanId);
  if (session.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
    session.reconnectTimer = null;
  }
  if (session.sock) {
    try {
      session.sock.ev.removeAllListeners();
      await session.sock.logout().catch(() => {});
      session.sock.ws?.close();
    } catch {}
    session.sock = null;
  }
  session.clientStatus = 'DISCONNECTED';
  session.qrCodeDataUrl = null;
  session.rawQr = null;
  session.clientInfo = null;
  session.lastError = null;
  session.isConnecting = false;
  const authDir = getAuthDir(cleanId);
  try {
    fs.rmSync(authDir, { recursive: true, force: true });
  } catch {}
  await deleteDbSession(cleanId).catch(() => {});
  console.log(`[WhatsApp - Shop ${cleanId}] Logged out and session cleared.`);
}

async function restoreAllSavedSessions() {
  try {
    const shopIdsToRestore = new Set();

    // 1. Check local disk sessions first (instant, avoids rewriting 8k+ files on every restart)
    const baseDir = path.join(__dirname, '.baileys_auth');
    if (fs.existsSync(baseDir)) {
      const items = fs.readdirSync(baseDir, { withFileTypes: true });
      for (const item of items) {
        if (item.isDirectory() && item.name !== 'default' && hasSavedCredentials(item.name)) {
          shopIdsToRestore.add(item.name);
        }
      }
    }

    // 2. Hydrate missing Baileys sessions from MongoDB (survives fresh Render restarts/redeploys)
    try {
      const pool = require('./db');
      const db = await pool.getDb();
      const metaDocs = await db
        .collection('whatsapp_sessions')
        .find({}, { projection: { shopId: 1 } })
        .toArray();
      for (const meta of metaDocs) {
        const sid = meta?.shopId;
        if (!sid || sid === 'default' || shopIdsToRestore.has(sid)) continue;
        const fullDoc = await db.collection('whatsapp_sessions').findOne({ shopId: sid });
        if (fullDoc?.files?.['creds.json'] && (await hydrateSessionFiles(sid, fullDoc.files))) {
          shopIdsToRestore.add(sid);
        }
      }
    } catch (dbErr) {
      console.warn('[WhatsApp] MongoDB session hydration notice:', dbErr.message);
    }

    let delay = 0;
    for (const shopId of shopIdsToRestore) {
      setTimeout(() => {
        console.log(`[WhatsApp] Auto-restoring saved session for shop: ${shopId}`);
        initializeWhatsApp(shopId);
      }, delay);
      delay += 600;
    }
  } catch (err) {
    console.error('[WhatsApp] Error restoring saved sessions:', err.message);
  }
}

module.exports = {
  initializeWhatsApp,
  getStatus,
  getActiveSessionCount,
  sendMessage,
  sendViaGreenApi,
  isValidGreenConfig,
  checkGreenApiStatus,
  logout,
  restoreAllSavedSessions
};
