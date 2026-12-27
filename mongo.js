const { MongoClient } = require('mongodb');
const dns = require('dns');
const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '.env') });
require('dotenv').config({ path: path.join(__dirname, '..', '.env.local') });
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
require('dotenv').config();

const DEFAULT_DB_NAME = process.env.MONGODB_DB_NAME || 'martgpt';
const MONGODB_URI = process.env.MONGODB_URI || '';
const PUBLIC_DNS_SERVERS = ['8.8.8.8', '1.1.1.1', '8.8.4.4'];
const MONGO_CLIENT_OPTIONS = {
  maxPoolSize: 20,
  minPoolSize: 2,
  serverSelectionTimeoutMS: 10000,
  socketTimeoutMS: 45000
};

let indexesInitialized = false;
let lastMongoError = null;
let mongoReady = false;

/**
 * Resolve MongoDB URI dynamically (supports runtime env vars on Vercel/Render).
 */
function getMongoUri() {
  return process.env.MONGODB_URI || MONGODB_URI;
}

function isSrvDnsError(err) {
  const code = String(err?.code || '');
  const msg = String(err?.message || '');
  return (
    /querySrv|queryTxt/i.test(msg) ||
    ['ECONNREFUSED', 'EREFUSED', 'ENOTFOUND', 'ETIMEOUT', 'ESERVFAIL', 'EAI_AGAIN'].includes(code)
  );
}

function stripTrailingDot(host) {
  return String(host || '').trim().replace(/\.$/, '');
}

function normalizeTxtRecord(raw) {
  const parts = String(raw || '').match(/"([^"]*)"/g);
  if (parts && parts.length > 0) {
    return parts.map((p) => p.slice(1, -1)).join('');
  }
  return String(raw || '').replace(/^"|"$/g, '').trim();
}

async function resolveSrvAndTxtViaPublicDns(srvHost) {
  const resolver = new dns.promises.Resolver({ timeout: 2000, tries: 1 });
  resolver.setServers(PUBLIC_DNS_SERVERS);
  const [srvRecords, txtChunks] = await Promise.all([
    resolver.resolveSrv(`_mongodb._tcp.${srvHost}`),
    resolver.resolveTxt(srvHost).catch(() => [])
  ]);
  const txtString = (txtChunks || [])
    .map((entry) => (Array.isArray(entry) ? entry.join('') : String(entry)))
    .filter(Boolean)
    .join('&');
  return {
    srvRecords: (srvRecords || []).map((r) => ({
      name: stripTrailingDot(r.name),
      port: Number(r.port) || 27017
    })),
    txtString
  };
}

async function queryDohJson(domain, type) {
  const endpoints = [
    `https://dns.google/resolve?name=${encodeURIComponent(domain)}&type=${type}`,
    `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=${type}`
  ];
  try {
    return await Promise.any(
      endpoints.map(async (endpoint) => {
        const res = await fetch(endpoint, {
          headers: { accept: 'application/dns-json' },
          signal: AbortSignal.timeout(3000)
        });
        if (!res.ok) throw new Error(`DoH HTTP ${res.status}`);
        const data = await res.json();
        if (!Array.isArray(data?.Answer) || data.Answer.length === 0) {
          throw new Error('Empty DoH answer');
        }
        return data.Answer;
      })
    );
  } catch {
    return [];
  }
}

async function resolveSrvAndTxtViaDoh(srvHost) {
  const [srvAnswers, txtAnswers] = await Promise.all([
    queryDohJson(`_mongodb._tcp.${srvHost}`, 'SRV'),
    queryDohJson(srvHost, 'TXT')
  ]);
  const srvRecords = srvAnswers
    .map((ans) => {
      const tokens = String(ans.data || '').trim().split(/\s+/);
      if (tokens.length < 4) return null;
      return {
        name: stripTrailingDot(tokens[3]),
        port: Number(tokens[2]) || 27017
      };
    })
    .filter((r) => r && r.name);
  const txtString = txtAnswers
    .map((ans) => normalizeTxtRecord(ans.data))
    .filter(Boolean)
    .join('&');
  return { srvRecords, txtString };
}

/**
 * Converts a mongodb+srv:// URI to a standard seedlist mongodb:// URI when
 * local/ISP DNS fails SRV lookups (e.g. querySrv ECONNREFUSED on Windows/Jio).
 */
function buildDirectMongoUri(srvUri, srvRecords, txtString = '') {
  if (!String(srvUri || '').startsWith('mongodb+srv://') || !Array.isArray(srvRecords) || srvRecords.length === 0) {
    return null;
  }
  const parsed = new URL(srvUri);
  const parentDomain = parsed.hostname.split('.').slice(1).join('.');
  const hosts = srvRecords
    .map((r) => ({ name: stripTrailingDot(r.name), port: Number(r.port) || 27017 }))
    .filter((r) => r.name && (!parentDomain || r.name.endsWith(`.${parentDomain}`)))
    .map((r) => `${r.name}:${r.port}`);
  if (hosts.length === 0) return null;

  const mergedParams = new URLSearchParams(txtString || '');
  if (!mergedParams.has('tls') && !mergedParams.has('ssl')) {
    mergedParams.set('tls', 'true');
  }
  for (const [k, v] of parsed.searchParams.entries()) {
    mergedParams.set(k, v);
  }
  const auth = parsed.username
    ? (parsed.password ? `${parsed.username}:${parsed.password}@` : `${parsed.username}@`)
    : '';
  const dbPath = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '/';
  const query = mergedParams.toString();
  return `mongodb://${auth}${hosts.join(',')}${dbPath}${query ? `?${query}` : ''}`;
}

async function resolveFallbackMongoUri(uri) {
  if (process.env.MONGODB_DIRECT_URI) {
    return process.env.MONGODB_DIRECT_URI;
  }
  if (!String(uri || '').startsWith('mongodb+srv://')) {
    return null;
  }

  // Refresh Node c-ares DNS servers in case startup network/ISP DNS refused SRV queries
  try {
    dns.setServers(PUBLIC_DNS_SERVERS);
  } catch {}

  const srvHost = new URL(uri).hostname;
  try {
    const viaDns = await resolveSrvAndTxtViaPublicDns(srvHost);
    const direct = buildDirectMongoUri(uri, viaDns.srvRecords, viaDns.txtString);
    if (direct) return direct;
  } catch {}

  try {
    const viaDoh = await resolveSrvAndTxtViaDoh(srvHost);
    const direct = buildDirectMongoUri(uri, viaDoh.srvRecords, viaDoh.txtString);
    if (direct) return direct;
  } catch {}

  return null;
}

async function connectSingleUri(targetUri) {
  const client = new MongoClient(targetUri, MONGO_CLIENT_OPTIONS);
  try {
    await client.connect();
    return client;
  } catch (err) {
    await client.close().catch(() => {});
    throw err;
  }
}

async function connectMongoWithDnsFallback(uri) {
  try {
    return await connectSingleUri(uri);
  } catch (err) {
    if (!isSrvDnsError(err)) {
      throw err;
    }
    console.warn(`⚠️ Primary MongoDB DNS/SRV lookup failed (${err.message}); retrying via public DNS fallback...`);
    const fallbackUri = await resolveFallbackMongoUri(uri);
    if (fallbackUri) {
      return await connectSingleUri(fallbackUri);
    }
    throw err;
  }
}

/**
 * Ensures a single shared MongoClient promise across warm serverless invocations and Express.
 */
async function getMongoClient() {
  const uri = getMongoUri();
  if (!uri) {
    throw new Error('MONGODB_URI environment variable is not configured.');
  }

  if (global.__martgptMongoClient && global.__martgptMongoReady) {
    return global.__martgptMongoClient;
  }

  if (!global.__martgptMongoPromise) {
    global.__martgptMongoPromise = connectMongoWithDnsFallback(uri)
      .then(async (connectedClient) => {
        global.__martgptMongoClient = connectedClient;
        global.__martgptMongoReady = true;
        mongoReady = true;
        lastMongoError = null;
        return connectedClient;
      })
      .catch((err) => {
        global.__martgptMongoPromise = null;
        global.__martgptMongoReady = false;
        mongoReady = false;
        lastMongoError = err.message;
        throw err;
      });
  }

  return global.__martgptMongoPromise;
}

/**
 * Returns connected MongoDB Db instance and ensures indexes once.
 */
async function getMongoDb() {
  const client = await getMongoClient();
  const dbName = process.env.MONGODB_DB_NAME || DEFAULT_DB_NAME;
  const db = client.db(dbName);

  if (!indexesInitialized) {
    indexesInitialized = true;
    ensureIndexes(db).catch((err) => {
      console.warn('MongoDB index setup notice:', err.message);
    });
  }

  return db;
}

async function ensureIndexes(db) {
  await Promise.allSettled([
    db.collection('shops').createIndex({ shopId: 1 }, { unique: true }),
    db.collection('users').createIndex({ uid: 1 }, { unique: true }),
    db.collection('users').createIndex({ email: 1 }),
    db.collection('users').createIndex({ loginId: 1 }),
    db.collection('users').createIndex({ shopId: 1 }),
    db.collection('products').createIndex({ id: 1 }, { unique: true }),
    db.collection('products').createIndex({ shopId: 1, isDeleted: 1 }),
    db.collection('products').createIndex({ shopId: 1, barcode: 1 }),
    db.collection('products').createIndex({ shopId: 1, isDeleted: 1, barcode: 1 }),
    db.collection('products').createIndex({ shopId: 1, category: 1 }),
    db.collection('products').createIndex({ shopId: 1, brand: 1 }),
    db.collection('products').createIndex({ shopId: 1, sku: 1 }),
    db.collection('products').createIndex({ shopId: 1, manufacturer: 1 }),
    db.collection('products').createIndex({ shopId: 1, status: 1 }),
    db.collection('categories_master').createIndex({ id: 1 }, { unique: true }),
    db.collection('categories_master').createIndex({ shopId: 1, name: 1 }),
    db.collection('product_batches').createIndex({ id: 1 }, { unique: true }),
    db.collection('product_batches').createIndex({ shopId: 1, productId: 1, expiryDate: 1 }),
    db.collection('product_history').createIndex({ id: 1 }, { unique: true }),
    db.collection('product_history').createIndex({ shopId: 1, productId: 1, createdAt: -1 }),
    db.collection('external_barcode_cache').createIndex({ barcode: 1 }, { unique: true }),
    db.collection('external_barcode_cache').createIndex({ cachedAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 30 }),
    db.collection('customers').createIndex({ id: 1 }, { unique: true }),
    db.collection('customers').createIndex({ shopId: 1, isDeleted: 1 }),
    db.collection('transactions').createIndex({ id: 1 }, { unique: true }),
    db.collection('transactions').createIndex({ shopId: 1, createdAt: -1 }),
    db.collection('transactions').createIndex({ shopId: 1, isDeleted: 1, createdAt: -1 }),
    db.collection('expenses').createIndex({ id: 1 }, { unique: true }),
    db.collection('expenses').createIndex({ shopId: 1, date: -1 }),
    db.collection('udhar_transactions').createIndex({ id: 1 }, { unique: true }),
    db.collection('udhar_transactions').createIndex({ shopId: 1, createdAt: -1 }),
    db.collection('udhar_transactions').createIndex({ customerId: 1 }),
    db.collection('suppliers').createIndex({ id: 1 }, { unique: true }),
    db.collection('suppliers').createIndex({ shopId: 1 }),
    db.collection('purchases').createIndex({ id: 1 }, { unique: true }),
    db.collection('purchases').createIndex({ shopId: 1, date: -1 }),
    db.collection('notifications').createIndex({ id: 1 }, { unique: true }),
    db.collection('notifications').createIndex({ shopId: 1, createdAt: -1 }),
    db.collection('promo_codes').createIndex({ code: 1 }, { unique: true }),
    db.collection('staff').createIndex({ id: 1 }, { unique: true }),
    db.collection('staff').createIndex({ shopId: 1 }),
    db.collection('staff').createIndex({ shopId: 1, uid: 1 }),
    db.collection('staff_attendance').createIndex({ id: 1 }, { unique: true }),
    db.collection('staff_attendance').createIndex({ shopId: 1, staffId: 1, date: 1 }),
    db.collection('staff_salary_payments').createIndex({ id: 1 }, { unique: true }),
    db.collection('staff_salary_payments').createIndex({ shopId: 1, paymentDate: -1 }),
    db.collection('sales_returns').createIndex({ id: 1 }, { unique: true }),
    db.collection('sales_returns').createIndex({ shopId: 1, createdAt: -1 }),
    db.collection('sales_returns').createIndex({ shopId: 1, originalBillId: 1 }),
    db.collection('damaged_goods').createIndex({ id: 1 }, { unique: true }),
    db.collection('damaged_goods').createIndex({ shopId: 1, createdAt: -1 }),
    db.collection('stock_movements').createIndex({ id: 1 }, { unique: true }),
    db.collection('stock_movements').createIndex({ shopId: 1, createdAt: -1 }),
    db.collection('cash_counter_closings').createIndex({ id: 1 }, { unique: true }),
    db.collection('cash_counter_closings').createIndex({ shopId: 1, closedAt: -1 }),
    db.collection('whatsapp_sessions').createIndex({ shopId: 1 }, { unique: true }),
    db.collection('supplier_payments').createIndex({ id: 1 }, { unique: true }),
    db.collection('supplier_payments').createIndex({ shopId: 1, createdAt: -1 }),
    db.collection('supplier_payments').createIndex({ shopId: 1, supplierId: 1 }),
    db.collection('audit_logs').createIndex({ id: 1 }, { unique: true }),
    db.collection('audit_logs').createIndex({ shopId: 1, createdAt: -1 })
  ]);
}

/**
 * Executes an operation inside a MongoDB Atlas replica-set transaction.
 */
async function withMongoTransaction(fn) {
  const client = await getMongoClient();
  const db = await getMongoDb();
  const session = client.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await fn(db, session);
    });
    return result;
  } finally {
    await session.endSession();
  }
}

function stripMongoId(doc) {
  if (!doc) return doc;
  const { _id, ...rest } = doc;
  return rest;
}

function stripMongoIds(docs) {
  return Array.isArray(docs) ? docs.map(stripMongoId) : [];
}

function escapeRegex(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getMongoStatus() {
  const uri = getMongoUri();
  let host = '';
  try {
    const match = uri.match(/@([^/?]+)/);
    host = match ? match[1] : '';
  } catch {}
  return {
    adapter: mongoReady || global.__martgptMongoReady ? 'mongodb_atlas' : 'mongodb_connecting',
    isMongoReady: Boolean(mongoReady || global.__martgptMongoReady),
    dbName: process.env.MONGODB_DB_NAME || DEFAULT_DB_NAME,
    host,
    configured: Boolean(uri),
    lastError: lastMongoError
  };
}

module.exports = {
  getMongoClient,
  getMongoDb,
  withMongoTransaction,
  stripMongoId,
  stripMongoIds,
  escapeRegex,
  getMongoStatus,
  buildDirectMongoUri,
  isSrvDnsError
};
