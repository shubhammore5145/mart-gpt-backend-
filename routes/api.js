const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const path = require('path');
const os = require('os');
const pool = require('../db');
const { requireAuth, isSuperAdminUser } = require('../middleware/auth');
const localSqlite = require('../localSqlite');
const {
  SOURCE_REGISTRY,
  lookupUniversalBarcode,
  searchUniversalCatalog
} = require('../lib/universalLookup');
const {
  buildShopBackupPayload,
  runDriveBackupForShop,
  getSafeDriveConfigResponse,
  checkAndRunDailyDriveBackups,
  normalizeTimeHHMM,
  DEFAULT_BACKUP_TIME,
  DEFAULT_FOLDER_NAME
} = require('../lib/googleDriveBackup');

function toOptNum(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return isNaN(n) ? null : n;
}

function parseJsonSafe(val, fallback) {
  if (val === undefined || val === null) return fallback;
  if (typeof val === 'object') return val;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val);
    } catch {
      return fallback;
    }
  }
  return fallback;
}

async function recordAuditLog(db, req, { action, entityType, entityId = null, summary, details = null }) {
  try {
    if (!req?.user?.shopId) return;
    const actorName = req.user.name || req.user.displayName || req.user.email || req.user.uid || 'Staff';
    await db.collection('audit_logs').insertOne({
      id: crypto.randomUUID(),
      shopId: req.user.shopId,
      actorUid: req.user.uid || null,
      actorName: String(actorName),
      actorRole: req.user.role || 'cashier',
      action: String(action || ''),
      entityType: String(entityType || ''),
      entityId: entityId ? String(entityId) : null,
      summary: String(summary || ''),
      details,
      createdAt: new Date().toISOString()
    });
  } catch (err) {
    console.warn('Audit log write skipped:', err?.message || err);
  }
}

// Legacy OFF helpers now superseded by ../lib/universalLookup.js
const TRUSTED_IMAGE_HOSTS = new Set([
  'images.openfoodfacts.org',
  'static.openfoodfacts.org',
  'images.openbeautyfacts.org',
  'images.openproductsfacts.org',
  'images.openpetfoodfacts.org',
  'api.ods.od.nih.gov',
  'dsld.od.nih.gov'
]);

function normalizeBarcodeInput(raw) {
  const cleaned = String(raw || '').trim().replace(/\s+/g, '');
  if (!cleaned) return '';
  if (!/^[a-zA-Z0-9_-]{4,32}$/.test(cleaned)) return null;
  return cleaned;
}

async function recordProductHistory(db, shopId, productId, action, summary, source = 'manual') {
  try {
    await db.collection('product_history').insertOne({
      id: crypto.randomUUID(),
      shopId,
      productId: String(productId),
      action,
      source,
      summary,
      createdAt: new Date().toISOString()
    });
  } catch {}
}

async function upsertProductBatchIfPresent(db, shopId, doc) {
  try {
    if (!doc?.batchNumber && !doc?.expiryDate) return;
    if (!doc?.batchNumber) return;
    await db.collection('product_batches').updateOne(
      { shopId, productId: doc.id, batchNumber: String(doc.batchNumber) },
      {
        $set: {
          shopId,
          productId: doc.id,
          batchNumber: String(doc.batchNumber),
          mfgDate: doc.mfgDate || null,
          expiryDate: doc.expiryDate || null,
          qty: Number(doc.stock || 0),
          purchasePrice: Number(doc.purchasePrice || 0)
        },
        $setOnInsert: {
          id: crypto.randomUUID(),
          createdAt: new Date().toISOString()
        }
      },
      { upsert: true }
    );
  } catch {}
}

// --- PUBLIC ROUTES (No Auth Required) ---
router.get('/public/receipt/:id', async (req, res) => {
  try {
    const db = await pool.getDb();
    const rawId = String(req.params.id || '').trim();
    if (!rawId || rawId.length < 8) {
      return res.status(404).json({ error: 'Receipt not found' });
    }

    // Match exact UUID or anchored suffix (>=8 chars) so short partial IDs cannot enumerate other stores' bills
    const suffixRegex = new RegExp(`${pool.escapeRegex(rawId)}$`, 'i');
    const txDoc = pool.stripMongoId(
      await db.collection('transactions')
        .find({ $or: [{ id: rawId }, { id: { $regex: suffixRegex } }], isDeleted: { $ne: 1 } })
        .sort({ createdAt: -1 })
        .limit(1)
        .next()
    );

    if (!txDoc) {
      return res.status(404).json({ error: 'Receipt not found' });
    }

    const [shopDoc, custDoc] = await Promise.all([
      txDoc.shopId ? db.collection('shops').findOne({ shopId: txDoc.shopId }, { projection: { _id: 0, name: 1, shopName: 1, phone: 1, address: 1, gstNumber: 1, upiId: 1 } }) : null,
      txDoc.customerId && txDoc.shopId ? db.collection('customers').findOne({ id: txDoc.customerId, shopId: txDoc.shopId }, { projection: { _id: 0, name: 1, phone: 1 } }) : null
    ]);

    res.json({
      ...txDoc,
      items: Array.isArray(txDoc.items) ? txDoc.items : parseJsonSafe(txDoc.items, []),
      shopName: shopDoc?.name || shopDoc?.shopName || 'MartGPT Kirana',
      shopPhone: shopDoc?.phone || '',
      shopAddress: shopDoc?.address || '',
      shopGstNumber: shopDoc?.gstNumber || '',
      shopUpiId: shopDoc?.upiId || '',
      customerName: custDoc?.name || txDoc.customerName || '',
      customerPhone: custDoc?.phone || txDoc.customerPhone || ''
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Validate Promo Code
router.post('/coupons/validate', async (req, res) => {
  const { code, planName, price } = req.body;
  if (!code || !code.trim()) {
    return res.status(400).json({ error: 'Please enter a coupon code.' });
  }

  try {
    const db = await pool.getDb();
    const cleanCode = code.trim().toUpperCase();
    const codeRegex = new RegExp(`^${pool.escapeRegex(cleanCode)}$`, 'i');
    const coupon = pool.stripMongoId(await db.collection('promo_codes').findOne({ code: { $regex: codeRegex } }));

    if (!coupon) {
      return res.status(404).json({ error: 'Invalid coupon code. Please verify and try again.' });
    }

    if (coupon.validUntil && new Date(coupon.validUntil) < new Date()) {
      return res.status(400).json({ error: 'This coupon code has expired.' });
    }

    if (coupon.maxUses && Number(coupon.usedCount || 0) >= Number(coupon.maxUses)) {
      return res.status(400).json({ error: 'This coupon usage limit has been reached.' });
    }

    if (coupon.planType && coupon.planType !== 'all') {
      const target = (planName || '').toLowerCase();
      if (!target.includes(coupon.planType.toLowerCase())) {
        return res.status(400).json({ error: `This coupon is only valid for ${coupon.planType.toUpperCase()} plans.` });
      }
    }

    const originalPrice = Number(price || 0);
    let discountAmount = 0;
    if (Number(coupon.discountPercent || 0) > 0) {
      discountAmount = Math.round((originalPrice * Number(coupon.discountPercent)) / 100);
    } else if (Number(coupon.flatDiscount || 0) > 0) {
      discountAmount = Math.min(Number(coupon.flatDiscount), originalPrice);
    }

    const finalPrice = Math.max(1, originalPrice - discountAmount);
    res.json({
      success: true,
      code: coupon.code,
      discountPercent: coupon.discountPercent,
      flatDiscount: coupon.flatDiscount,
      discountAmount,
      originalPrice,
      finalPrice,
      message: `Promo code ${coupon.code} applied! You save ₹${discountAmount}.`
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.use(requireAuth);

// --- PRODUCTS ---
router.get('/products', async (req, res) => {
  try {
    const db = await pool.getDb();
    const targetShopId = req.user.shopId;

    const rows = pool.stripMongoIds(
      await db.collection('products')
        .find({ shopId: targetShopId, isDeleted: { $ne: 1 } })
        .sort({ name: 1 })
        .toArray()
    );

    const shopDoc = await db.collection('shops').findOne({ shopId: targetShopId }, { projection: { _id: 0, settings: 1 } });
    const shopSettings = parseJsonSafe(shopDoc?.settings, {});
    const metaMap = (shopSettings && typeof shopSettings.productMeta === 'object') ? shopSettings.productMeta : {};

    const formatted = rows.map((p) => {
      const m = metaMap[p.id] || {};
      const parsedVariants = Array.isArray(p.variants) ? p.variants : parseJsonSafe(p.variants, []);
      return {
        ...p,
        wholesalePrice: p.wholesalePrice ?? m.wholesalePrice ?? undefined,
        bulkMinQty: p.bulkMinQty ?? m.bulkMinQty ?? undefined,
        bulkPrice: p.bulkPrice ?? m.bulkPrice ?? undefined,
        rackLocation: p.rackLocation ?? m.rackLocation ?? undefined,
        reorderQty: p.reorderQty ?? m.reorderQty ?? undefined,
        maxStock: p.maxStock ?? m.maxStock ?? undefined,
        variants: Array.isArray(parsedVariants) ? parsedVariants : []
      };
    });

    res.json(formatted);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/products/sources-status', async (req, res) => {
  try {
    const db = await pool.getDb();
    const cacheCount = await db.collection('external_barcode_cache').countDocuments({ notFound: { $ne: true } });
    const sqliteStats = localSqlite.getSqliteStats();
    res.json({
      sources: SOURCE_REGISTRY,
      externalCacheCount: cacheCount,
      sqlite: sqliteStats
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/products/cache-image', async (req, res) => {
  try {
    const { imageUrl } = req.body || {};
    if (!imageUrl || typeof imageUrl !== 'string') {
      return res.status(400).json({ error: 'imageUrl is required.' });
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(imageUrl);
    } catch {
      return res.status(400).json({ error: 'Invalid image URL.' });
    }
    if (parsedUrl.protocol !== 'https:' || !TRUSTED_IMAGE_HOSTS.has(parsedUrl.hostname.toLowerCase())) {
      return res.status(403).json({ error: 'Image host is not in the trusted external product catalog CDN list.' });
    }

    const imgRes = await fetch(parsedUrl.toString(), {
      headers: { 'User-Agent': 'MartGPT-KiranaPOS/1.0' },
      signal: AbortSignal.timeout(6000)
    });
    if (!imgRes.ok) {
      return res.status(502).json({ error: `Remote image download returned HTTP ${imgRes.status}` });
    }
    const contentType = String(imgRes.headers.get('content-type') || '').toLowerCase();
    if (!contentType.startsWith('image/')) {
      return res.status(400).json({ error: 'Remote URL did not return an image.' });
    }

    const arrayBuf = await imgRes.arrayBuffer();
    if (arrayBuf.byteLength > 2 * 1024 * 1024) {
      return res.status(413).json({ error: 'Image exceeds 2 MB limit.' });
    }

    const ext = contentType.includes('png') ? 'png' : contentType.includes('webp') ? 'webp' : 'jpg';
    const hash = crypto.createHash('sha256').update(parsedUrl.toString()).digest('hex').slice(0, 24);
    const filename = `${hash}.${ext}`;
    const imagesDir = path.join(process.env.MARTGPT_DATA_DIR || path.join(__dirname, '..', 'data'), 'product_images');
    fs.mkdirSync(imagesDir, { recursive: true });
    fs.writeFileSync(path.join(imagesDir, filename), Buffer.from(arrayBuf));

    res.json({ success: true, localUrl: `/product-images/${filename}`, remoteUrl: parsedUrl.toString() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/products/sqlite-backup', async (req, res) => {
  try {
    const outPath = localSqlite.createSqliteBackup();
    if (!outPath) {
      return res.status(503).json({ error: 'Local SQLite runtime is not available on this host.' });
    }
    const stat = fs.statSync(outPath);
    res.json({
      success: true,
      backupFile: path.basename(outPath),
      sizeBytes: stat.size,
      createdAt: new Date().toISOString()
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/products/import-sqlite', async (req, res) => {
  let tmpPath = null;
  try {
    const { base64Db, useServerSqlite = false } = req.body || {};
    let sourcePath;
    if (useServerSqlite) {
      sourcePath = localSqlite.getSqlitePath();
      if (!fs.existsSync(sourcePath)) {
        return res.status(404).json({ error: 'Local kirana.db file was not found on server.' });
      }
    } else {
      if (!base64Db || typeof base64Db !== 'string') {
        return res.status(400).json({ error: 'Upload a .db/.sqlite file or choose server kirana.db.' });
      }
      const cleanB64 = base64Db.replace(/^data:[^;]+;base64,/, '');
      const buf = Buffer.from(cleanB64, 'base64');
      if (buf.length > 25 * 1024 * 1024) {
        return res.status(413).json({ error: 'SQLite file exceeds 25 MB limit.' });
      }
      tmpPath = path.join(os.tmpdir(), `martgpt_import_${crypto.randomUUID()}.db`);
      fs.writeFileSync(tmpPath, buf);
      sourcePath = tmpPath;
    }

    const items = localSqlite.readProductsFromSqliteFile(sourcePath, req.user.shopId);
    res.json({ success: true, count: items.length, items });
  } catch (err) {
    res.status(400).json({ error: err.message });
  } finally {
    if (tmpPath && fs.existsSync(tmpPath)) {
      try { fs.unlinkSync(tmpPath); } catch {}
    }
  }
});

router.get('/categories', async (req, res) => {
  try {
    const db = await pool.getDb();
    const rows = pool.stripMongoIds(
      await db.collection('categories_master').find({ shopId: req.user.shopId }).sort({ name: 1 }).toArray()
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/categories', async (req, res) => {
  try {
    const db = await pool.getDb();
    const cleanName = String(req.body?.name || '').trim();
    if (!cleanName) return res.status(400).json({ error: 'Category name is required.' });
    const subs = Array.isArray(req.body?.subcategories)
      ? req.body.subcategories.map((s) => String(s || '').trim()).filter(Boolean)
      : [];
    const catId = req.body?.id || crypto.randomUUID();
    const existing = await db.collection('categories_master').findOne({
      shopId: req.user.shopId,
      name: { $regex: new RegExp(`^${pool.escapeRegex(cleanName)}$`, 'i') }
    });
    if (existing) {
      const mergedSubs = Array.from(new Set([...(existing.subcategories || []), ...subs]));
      await db.collection('categories_master').updateOne(
        { id: existing.id, shopId: req.user.shopId },
        { $set: { name: cleanName, subcategories: mergedSubs } }
      );
      return res.json({ success: true, id: existing.id, merged: true });
    }
    await db.collection('categories_master').insertOne({
      id: catId,
      shopId: req.user.shopId,
      name: cleanName,
      subcategories: subs,
      isCustom: true,
      createdAt: new Date().toISOString()
    });
    res.json({ success: true, id: catId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/categories/:id', async (req, res) => {
  try {
    const db = await pool.getDb();
    await db.collection('categories_master').deleteOne({ id: req.params.id, shopId: req.user.shopId });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/products/:id/history', async (req, res) => {
  try {
    const db = await pool.getDb();
    const [history, batches] = await Promise.all([
      db.collection('product_history').find({ shopId: req.user.shopId, productId: req.params.id }).sort({ createdAt: -1 }).limit(50).toArray(),
      db.collection('product_batches').find({ shopId: req.user.shopId, productId: req.params.id }).sort({ expiryDate: 1 }).toArray()
    ]);
    res.json({ history: pool.stripMongoIds(history), batches: pool.stripMongoIds(batches) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/products/barcode-lookup/:barcode', async (req, res) => {
  try {
    const db = await pool.getDb();
    const barcode = normalizeBarcodeInput(req.params.barcode);
    if (!barcode) {
      return res.status(400).json({
        found: false,
        error: 'Invalid barcode format. Enter 4 to 32 alphanumeric/digit characters.'
      });
    }

    // 1. Always search the shop's own local database first
    const localMatch = pool.stripMongoId(
      await db.collection('products').findOne({
        shopId: req.user.shopId,
        isDeleted: { $ne: 1 },
        $or: [{ barcode }, { shortCode: barcode }, { sku: barcode }]
      })
    );

    if (localMatch) {
      return res.json({
        found: true,
        source: 'local_db',
        isExistingInShop: true,
        product: localMatch
      });
    }

    // 2. Unified multi-source lookup (Food, Beauty, Products, Pet, NIH DSLD Gym Supplements, optional GS1)
    const categoryHint = String(req.query.category || '').trim();
    const externalRes = await lookupUniversalBarcode(db, barcode, req.user.shopId, categoryHint);
    if (!externalRes.found) {
      return res.status(404).json({
        found: false,
        source: externalRes.source,
        isExistingInShop: false,
        error: externalRes.error || 'Product not found in external databases.'
      });
    }

    return res.json({
      found: true,
      source: externalRes.source,
      cached: Boolean(externalRes.cached),
      isExistingInShop: false,
      product: externalRes.product
    });
  } catch (err) {
    const status = err.statusCode || (err.name === 'TimeoutError' || /fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT/i.test(err.message) ? 503 : 500);
    return res.status(status).json({
      found: false,
      offlineOrTimeout: status === 503,
      error: status === 503
        ? 'External databases unreachable or timed out. Continuing with offline/manual entry.'
        : (err.message || 'Barcode lookup failed')
    });
  }
});

router.get('/products/external-search', async (req, res) => {
  try {
    const query = String(req.query.q || '').trim();
    const scope = String(req.query.scope || 'all').trim().toLowerCase();
    if (query.length < 2) {
      return res.status(400).json({ items: [], error: 'Enter at least 2 characters to search.' });
    }

    const result = await searchUniversalCatalog(query, req.user.shopId, scope);
    return res.json(result);
  } catch (err) {
    const isOfflineOrTimeout = err.name === 'TimeoutError' || /fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT/i.test(err.message);
    return res.status(isOfflineOrTimeout ? 503 : 500).json({
      items: [],
      offlineOrTimeout: isOfflineOrTimeout,
      error: isOfflineOrTimeout
        ? 'External search unavailable offline or timed out.'
        : (err.message || 'External product search failed')
    });
  }
});

router.post('/products', async (req, res) => {
  try {
    const db = await pool.getDb();
    const {
      id, name, category, subcategory, brand, manufacturer, description,
      unit, weight, packaging, size, source, sourceAttribution, isVerified,
      purchasePrice, sellingPrice, mrp, discount, gst, hsnCode,
      stock, minStock, sku, barcode, imageUrl, shortCode, isLoose,
      supplierId, supplierName, batchNumber, mfgDate, expiryDate, status,
      variants, wholesalePrice, bulkMinQty, bulkPrice, rackLocation, reorderQty, maxStock
    } = req.body;

    const cleanName = String(name || '').trim();
    if (!cleanName) {
      return res.status(400).json({ error: 'Product name is required.' });
    }

    const cleanBarcode = barcode && String(barcode).trim() ? String(barcode).trim() : null;
    const productId = id || crypto.randomUUID();
    if (id) {
      const existingOwner = await db.collection('products').findOne(
        { id: productId },
        { projection: { _id: 0, shopId: 1 } }
      );
      if (existingOwner && existingOwner.shopId && existingOwner.shopId !== req.user.shopId) {
        return res.status(409).json({ error: 'Product ID belongs to another shop.' });
      }
    }

    // Prevent duplicate barcodes within the same shop (excluding soft-deleted items & same product ID)
    if (cleanBarcode) {
      const dupBarcode = await db.collection('products').findOne(
        {
          shopId: req.user.shopId,
          barcode: cleanBarcode,
          isDeleted: { $ne: 1 },
          id: { $ne: productId }
        },
        { projection: { _id: 0, id: 1, name: 1, barcode: 1 } }
      );
      if (dupBarcode) {
        return res.status(409).json({
          error: `Duplicate barcode "${cleanBarcode}" already exists on "${dupBarcode.name}".`,
          duplicateProduct: dupBarcode
        });
      }
    }

    const nowIso = new Date().toISOString();
    const doc = {
      id: productId,
      shopId: req.user.shopId,
      name: cleanName,
      category: category || '',
      subcategory: subcategory ? String(subcategory).trim() : '',
      brand: brand || '',
      manufacturer: manufacturer ? String(manufacturer).trim() : '',
      description: description ? String(description).trim() : '',
      unit: unit || 'pcs',
      weight: weight ? String(weight).trim() : '',
      packaging: packaging ? String(packaging).trim() : '',
      size: size ? String(size).trim() : '',
      source: source ? String(source).trim() : 'manual',
      sourceAttribution: sourceAttribution ? String(sourceAttribution).trim() : '',
      isVerified: Boolean(isVerified),
      purchasePrice: Number(purchasePrice || 0),
      sellingPrice: Number(sellingPrice || 0),
      mrp: Number(mrp || 0),
      discount: Number(discount || 0),
      gst: Number(gst || 0),
      hsnCode: hsnCode ? String(hsnCode).trim() : '',
      stock: Number(stock || 0),
      minStock: Number(minStock || 0),
      sku: sku || '',
      barcode: cleanBarcode,
      imageUrl: imageUrl || null,
      shortCode: shortCode || null,
      isLoose: Boolean(isLoose) ? 1 : 0,
      supplierId: supplierId || null,
      supplierName: supplierName ? String(supplierName).trim() : null,
      batchNumber: batchNumber ? String(batchNumber).trim() : null,
      mfgDate: mfgDate || null,
      expiryDate: expiryDate || null,
      status: status || 'active',
      variants: Array.isArray(variants) ? variants : parseJsonSafe(variants, []),
      wholesalePrice: toOptNum(wholesalePrice),
      bulkMinQty: toOptNum(bulkMinQty),
      bulkPrice: toOptNum(bulkPrice),
      rackLocation: rackLocation && String(rackLocation).trim() ? String(rackLocation).trim() : null,
      reorderQty: toOptNum(reorderQty),
      maxStock: toOptNum(maxStock),
      isDeleted: 0,
      deletedAt: null,
      updatedAt: nowIso,
      createdAt: req.body.createdAt || nowIso
    };

    await db.collection('products').updateOne(
      { id: productId, shopId: req.user.shopId },
      { $set: doc },
      { upsert: true }
    );
    localSqlite.syncProductToSqlite(doc);
    await Promise.all([
      upsertProductBatchIfPresent(db, req.user.shopId, doc),
      recordProductHistory(db, req.user.shopId, productId, 'created', `Created "${cleanName}" (Price ₹${doc.sellingPrice}, Stock ${doc.stock})`, doc.source)
    ]);

    res.json({ success: true, id: productId });
  } catch (error) {
    console.error('Create Product Error:', error);
    res.status(500).json({ error: error.message });
  }
});

router.post('/products/bulk-import', async (req, res) => {
  try {
    const db = await pool.getDb();
    const { items, mode = 'skip_duplicates' } = req.body || {};
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'No product rows provided for import.' });
    }
    if (items.length > 1000) {
      return res.status(400).json({ error: 'Batch size exceeds 1000 rows. Split into smaller batches.' });
    }

    const shopId = req.user.shopId;
    const candidateBarcodes = Array.from(
      new Set(
        items
          .map((r) => (r?.barcode ? String(r.barcode).trim() : ''))
          .filter(Boolean)
      )
    );

    const existingDocs = candidateBarcodes.length > 0
      ? await db.collection('products')
          .find(
            { shopId, isDeleted: { $ne: 1 }, barcode: { $in: candidateBarcodes } },
            { projection: { _id: 0 } }
          )
          .toArray()
      : [];

    const existingByBarcode = new Map();
    for (const d of existingDocs) {
      if (d.barcode) existingByBarcode.set(String(d.barcode).trim(), d);
    }

    const seenInBatch = new Set();
    const bulkOps = [];
    const skippedDuplicates = [];
    const failedRows = [];
    let insertedCount = 0;
    let updatedCount = 0;
    const nowIso = new Date().toISOString();

    for (let idx = 0; idx < items.length; idx++) {
      const row = items[idx] || {};
      const rowNum = row._rowNumber || idx + 1;
      const cleanName = String(row.name || '').trim();
      const sp = Number(row.sellingPrice);
      const cleanBarcode = row.barcode ? String(row.barcode).trim() : '';

      if (!cleanName) {
        failedRows.push({ row: rowNum, name: '', barcode: cleanBarcode, reason: 'Missing Product Name' });
        continue;
      }
      if (isNaN(sp) || sp < 0) {
        failedRows.push({ row: rowNum, name: cleanName, barcode: cleanBarcode, reason: 'Invalid Selling Price' });
        continue;
      }
      if (cleanBarcode && !/^[a-zA-Z0-9_-]{3,32}$/.test(cleanBarcode)) {
        failedRows.push({ row: rowNum, name: cleanName, barcode: cleanBarcode, reason: 'Invalid Barcode format' });
        continue;
      }

      if (cleanBarcode) {
        if (seenInBatch.has(cleanBarcode)) {
          skippedDuplicates.push({ row: rowNum, name: cleanName, barcode: cleanBarcode, reason: 'Duplicate barcode inside file' });
          continue;
        }
        seenInBatch.add(cleanBarcode);

        const existing = existingByBarcode.get(cleanBarcode);
        if (existing) {
          if (mode === 'merge_metadata') {
            // Strictly preserve shop purchasePrice, sellingPrice, and stock; only enrich missing metadata
            const patch = {};
            if (!existing.brand && row.brand) patch.brand = String(row.brand).trim();
            if (!existing.manufacturer && row.manufacturer) patch.manufacturer = String(row.manufacturer).trim();
            if (!existing.category && row.category) patch.category = String(row.category).trim();
            if (!existing.subcategory && row.subcategory) patch.subcategory = String(row.subcategory).trim();
            if (!existing.description && row.description) patch.description = String(row.description).trim();
            if (!existing.packaging && row.packaging) patch.packaging = String(row.packaging).trim();
            if (!existing.weight && row.weight) patch.weight = String(row.weight).trim();
            if (!existing.size && row.size) patch.size = String(row.size).trim();
            if (!existing.hsnCode && row.hsnCode) patch.hsnCode = String(row.hsnCode).trim();
            if (!existing.imageUrl && row.imageUrl) patch.imageUrl = String(row.imageUrl).trim();
            if (!existing.expiryDate && row.expiryDate) patch.expiryDate = String(row.expiryDate).trim();
            if (Object.keys(patch).length > 0) {
              patch.updatedAt = nowIso;
              bulkOps.push({
                updateOne: {
                  filter: { id: existing.id, shopId },
                  update: { $set: patch }
                }
              });
              updatedCount++;
            } else {
              skippedDuplicates.push({ row: rowNum, name: cleanName, barcode: cleanBarcode, reason: `Already exists (${existing.name})` });
            }
          } else {
            skippedDuplicates.push({ row: rowNum, name: cleanName, barcode: cleanBarcode, reason: `Already exists (${existing.name})` });
          }
          continue;
        }
      }

      const prodId = row.id || crypto.randomUUID();
      const doc = {
        id: prodId,
        shopId,
        name: cleanName,
        category: String(row.category || 'Other Retail Products').trim(),
        subcategory: String(row.subcategory || '').trim(),
        brand: String(row.brand || '').trim(),
        manufacturer: String(row.manufacturer || '').trim(),
        description: String(row.description || '').trim(),
        unit: String(row.unit || 'pcs').trim() || 'pcs',
        weight: String(row.weight || '').trim(),
        packaging: String(row.packaging || '').trim(),
        size: String(row.size || '').trim(),
        source: String(row.source || 'bulk_import').trim(),
        sourceAttribution: String(row.sourceAttribution || '').trim(),
        isVerified: Boolean(row.isVerified),
        purchasePrice: Number(row.purchasePrice || 0) || 0,
        sellingPrice: sp,
        mrp: Number(row.mrp || 0) || 0,
        discount: Number(row.discount || 0) || 0,
        gst: Number(row.gst || 0) || 0,
        hsnCode: String(row.hsnCode || '').trim(),
        stock: Math.min(100000, Math.max(0, Number(row.stock || 0) || 0)),
        minStock: Math.max(0, Number(row.minStock ?? 5) || 0),
        sku: String(row.sku || '').trim(),
        barcode: cleanBarcode || null,
        imageUrl: row.imageUrl ? String(row.imageUrl).trim() : null,
        shortCode: row.shortCode ? String(row.shortCode).trim() : null,
        isLoose: Boolean(row.isLoose) ? 1 : 0,
        supplierId: row.supplierId || null,
        supplierName: row.supplierName ? String(row.supplierName).trim() : null,
        batchNumber: row.batchNumber ? String(row.batchNumber).trim() : null,
        mfgDate: row.mfgDate ? String(row.mfgDate).trim() : null,
        expiryDate: row.expiryDate ? String(row.expiryDate).trim() : null,
        status: String(row.status || 'active'),
        variants: [],
        wholesalePrice: toOptNum(row.wholesalePrice),
        bulkMinQty: toOptNum(row.bulkMinQty),
        bulkPrice: toOptNum(row.bulkPrice),
        rackLocation: row.rackLocation ? String(row.rackLocation).trim() : null,
        reorderQty: toOptNum(row.reorderQty),
        maxStock: toOptNum(row.maxStock),
        isDeleted: 0,
        deletedAt: null,
        updatedAt: nowIso,
        createdAt: nowIso
      };

      bulkOps.push({ insertOne: { document: doc } });
      insertedCount++;
    }

    if (bulkOps.length > 0) {
      await db.collection('products').bulkWrite(bulkOps, { ordered: false });
      const insertedDocs = bulkOps.filter((op) => op.insertOne?.document).map((op) => op.insertOne.document);
      if (insertedDocs.length > 0) {
        localSqlite.bulkSyncProductsToSqlite(insertedDocs);
      }
    }

    res.json({
      success: true,
      totalReceived: items.length,
      insertedCount,
      updatedCount,
      skippedDuplicates,
      failedRows
    });
  } catch (error) {
    console.error('Bulk Import Error:', error);
    res.status(500).json({ error: error.message });
  }
});

router.put('/products/:id', async (req, res) => {
  try {
    const db = await pool.getDb();
    const existing = await db.collection('products').findOne({ id: req.params.id, shopId: req.user.shopId });
    if (!existing) {
      return res.status(404).json({ error: 'Product not found' });
    }

    const {
      name, category, subcategory, brand, manufacturer, description,
      unit, weight, packaging, size, source, sourceAttribution, isVerified,
      purchasePrice, sellingPrice, mrp, discount, gst, hsnCode,
      stock, minStock, sku, barcode, imageUrl, shortCode, isLoose,
      supplierId, supplierName, batchNumber, mfgDate, expiryDate, status,
      variants, wholesalePrice, bulkMinQty, bulkPrice, rackLocation, reorderQty, maxStock
    } = req.body;

    const cleanBarcode = barcode !== undefined
      ? (barcode && String(barcode).trim() ? String(barcode).trim() : null)
      : existing.barcode;

    if (cleanBarcode && cleanBarcode !== existing.barcode) {
      const dupBarcode = await db.collection('products').findOne(
        {
          shopId: req.user.shopId,
          barcode: cleanBarcode,
          isDeleted: { $ne: 1 },
          id: { $ne: req.params.id }
        },
        { projection: { _id: 0, id: 1, name: 1, barcode: 1 } }
      );
      if (dupBarcode) {
        return res.status(409).json({
          error: `Duplicate barcode "${cleanBarcode}" already exists on "${dupBarcode.name}".`,
          duplicateProduct: dupBarcode
        });
      }
    }

    const resolveOptNum = (incoming, prev) => {
      if (incoming === undefined) return prev ?? null;
      if (incoming === null || incoming === '') return null;
      const n = Number(incoming);
      return isNaN(n) ? (prev ?? null) : n;
    };

    const updates = {
      name: name !== undefined ? name : existing.name,
      category: category !== undefined ? category : existing.category,
      subcategory: subcategory !== undefined ? String(subcategory || '').trim() : (existing.subcategory || ''),
      brand: brand !== undefined ? brand : existing.brand,
      manufacturer: manufacturer !== undefined ? String(manufacturer || '').trim() : (existing.manufacturer || ''),
      description: description !== undefined ? String(description || '').trim() : (existing.description || ''),
      unit: unit !== undefined ? unit : existing.unit,
      weight: weight !== undefined ? String(weight || '').trim() : (existing.weight || ''),
      packaging: packaging !== undefined ? String(packaging || '').trim() : (existing.packaging || ''),
      size: size !== undefined ? String(size || '').trim() : (existing.size || ''),
      source: source !== undefined ? String(source || '').trim() : (existing.source || 'manual'),
      sourceAttribution: sourceAttribution !== undefined ? String(sourceAttribution || '').trim() : (existing.sourceAttribution || ''),
      isVerified: isVerified !== undefined ? Boolean(isVerified) : Boolean(existing.isVerified),
      purchasePrice: purchasePrice !== undefined ? Number(purchasePrice) : Number(existing.purchasePrice || 0),
      sellingPrice: sellingPrice !== undefined ? Number(sellingPrice) : Number(existing.sellingPrice || 0),
      mrp: mrp !== undefined ? Number(mrp) : Number(existing.mrp || 0),
      discount: discount !== undefined ? Number(discount) : Number(existing.discount || 0),
      gst: gst !== undefined ? Number(gst) : Number(existing.gst || 0),
      hsnCode: hsnCode !== undefined ? String(hsnCode || '').trim() : (existing.hsnCode || ''),
      stock: stock !== undefined ? Number(stock) : Number(existing.stock || 0),
      minStock: minStock !== undefined ? Number(minStock) : Number(existing.minStock || 0),
      sku: sku !== undefined ? sku : existing.sku,
      barcode: cleanBarcode,
      imageUrl: imageUrl !== undefined ? imageUrl : existing.imageUrl,
      shortCode: shortCode !== undefined ? (shortCode || null) : (existing.shortCode || null),
      isLoose: isLoose !== undefined ? (Boolean(isLoose) ? 1 : 0) : (existing.isLoose ? 1 : 0),
      supplierId: supplierId !== undefined ? (supplierId || null) : (existing.supplierId || null),
      supplierName: supplierName !== undefined ? (supplierName ? String(supplierName).trim() : null) : (existing.supplierName || null),
      batchNumber: batchNumber !== undefined ? (batchNumber ? String(batchNumber).trim() : null) : (existing.batchNumber || null),
      mfgDate: mfgDate !== undefined ? (mfgDate || null) : (existing.mfgDate || null),
      expiryDate: expiryDate !== undefined ? (expiryDate || null) : (existing.expiryDate || null),
      status: status !== undefined ? String(status || 'active') : (existing.status || 'active'),
      variants: variants !== undefined
        ? (Array.isArray(variants) ? variants : parseJsonSafe(variants, []))
        : (existing.variants || []),
      wholesalePrice: resolveOptNum(wholesalePrice, existing.wholesalePrice),
      bulkMinQty: resolveOptNum(bulkMinQty, existing.bulkMinQty),
      bulkPrice: resolveOptNum(bulkPrice, existing.bulkPrice),
      rackLocation: rackLocation !== undefined
        ? (rackLocation && String(rackLocation).trim() ? String(rackLocation).trim() : null)
        : (existing.rackLocation ?? null),
      reorderQty: resolveOptNum(reorderQty, existing.reorderQty),
      maxStock: resolveOptNum(maxStock, existing.maxStock),
      updatedAt: new Date().toISOString()
    };

    await db.collection('products').updateOne(
      { id: req.params.id, shopId: req.user.shopId },
      { $set: updates }
    );
    localSqlite.syncProductToSqlite({ ...existing, ...updates, id: req.params.id, shopId: req.user.shopId });
    await upsertProductBatchIfPresent(db, req.user.shopId, { ...existing, ...updates, id: req.params.id });

    const changedFields = [];
    if (updates.sellingPrice !== Number(existing.sellingPrice || 0)) {
      changedFields.push(`Price ₹${existing.sellingPrice ?? 0} → ₹${updates.sellingPrice}`);
    }
    if (updates.purchasePrice !== Number(existing.purchasePrice || 0)) {
      changedFields.push(`Cost ₹${existing.purchasePrice ?? 0} → ₹${updates.purchasePrice}`);
    }
    if (updates.stock !== Number(existing.stock || 0)) {
      changedFields.push(`Stock ${existing.stock ?? 0} → ${updates.stock}`);
    }
    if (changedFields.length > 0 || updates.name !== existing.name) {
      const summary = `Updated "${updates.name}": ${changedFields.length > 0 ? changedFields.join(', ') : 'details edited'}`;
      await Promise.all([
        recordProductHistory(db, req.user.shopId, req.params.id, 'updated', summary, updates.source),
        recordAuditLog(db, req, {
          action: 'product_update',
          entityType: 'product',
          entityId: req.params.id,
          summary,
          details: {
            previous: { sellingPrice: existing.sellingPrice, purchasePrice: existing.purchasePrice, stock: existing.stock },
            updated: { sellingPrice: updates.sellingPrice, purchasePrice: updates.purchasePrice, stock: updates.stock }
          }
        })
      ]);
    }

    res.json({ success: true });
  } catch (error) {
    console.error('Update Product Error:', error);
    res.status(500).json({ error: error.message });
  }
});

router.delete('/products/:id', async (req, res) => {
  try {
    const db = await pool.getDb();
    const { permanent } = req.query;
    const existing = await db.collection('products').findOne(
      { id: req.params.id, shopId: req.user.shopId },
      { projection: { _id: 0, name: 1, barcode: 1, stock: 1 } }
    );
    if (permanent === 'true') {
      await db.collection('products').deleteOne({ id: req.params.id, shopId: req.user.shopId });
    } else {
      await db.collection('products').updateOne(
        { id: req.params.id, shopId: req.user.shopId },
        { $set: { isDeleted: 1, deletedAt: new Date().toISOString() } }
      );
    }
    if (existing) {
      await recordAuditLog(db, req, {
        action: permanent === 'true' ? 'product_permanent_delete' : 'product_delete',
        entityType: 'product',
        entityId: req.params.id,
        summary: `${permanent === 'true' ? 'Permanently deleted' : 'Moved to Recycle Bin'} product "${existing.name}" (Stock: ${existing.stock ?? 0})`
      });
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// --- CUSTOMERS ---
router.get('/customers', async (req, res) => {
  try {
    const db = await pool.getDb();
    const { phone } = req.query;
    const filter = { shopId: req.user.shopId, isDeleted: { $ne: 1 } };

    if (phone) {
      const clean = String(phone).replace(/\D/g, '').slice(-10);
      filter.$or = [
        { phone: clean },
        { phone: { $regex: new RegExp(`${pool.escapeRegex(clean)}$`) } }
      ];
    }

    const rows = pool.stripMongoIds(
      await db.collection('customers').find(filter).sort({ name: 1 }).toArray()
    );
    res.json(rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/customers', async (req, res) => {
  try {
    const db = await pool.getDb();
    const { id, name, phone, address, balance, creditLimit, aadharNumber, photoUrl, aadharPhotoUrl } = req.body;
    const customerId = id || crypto.randomUUID();
    if (id) {
      const existingOwner = await db.collection('customers').findOne(
        { id: customerId },
        { projection: { _id: 0, shopId: 1 } }
      );
      if (existingOwner && existingOwner.shopId && existingOwner.shopId !== req.user.shopId) {
        return res.status(409).json({ error: 'Customer ID belongs to another shop.' });
      }
    }

    await db.collection('customers').updateOne(
      { id: customerId, shopId: req.user.shopId },
      {
        $set: {
          id: customerId,
          shopId: req.user.shopId,
          name: name || '',
          phone: phone || '',
          address: address || '',
          balance: Number(balance || 0),
          creditLimit: toOptNum(creditLimit),
          aadharNumber: aadharNumber || null,
          photoUrl: photoUrl || null,
          aadharPhotoUrl: aadharPhotoUrl || null,
          isDeleted: 0
        },
        $setOnInsert: {
          visits: 0,
          totalSpent: 0,
          loyaltyPoints: 0,
          createdAt: new Date().toISOString()
        }
      },
      { upsert: true }
    );

    res.json({ success: true, id: customerId });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/customers/:id', async (req, res) => {
  try {
    const db = await pool.getDb();
    const existing = await db.collection('customers').findOne({ id: req.params.id, shopId: req.user.shopId });
    if (!existing) return res.status(404).json({ error: 'Customer not found' });

    const { name, phone, address, balance, creditLimit, aadharNumber, photoUrl, aadharPhotoUrl } = req.body;
    await db.collection('customers').updateOne(
      { id: req.params.id, shopId: req.user.shopId },
      {
        $set: {
          name: name !== undefined ? name : existing.name,
          phone: phone !== undefined ? phone : existing.phone,
          address: address !== undefined ? address : existing.address,
          balance: balance !== undefined ? Number(balance) : Number(existing.balance || 0),
          creditLimit: creditLimit !== undefined ? toOptNum(creditLimit) : (existing.creditLimit ?? null),
          aadharNumber: aadharNumber !== undefined ? aadharNumber : existing.aadharNumber,
          photoUrl: photoUrl !== undefined ? photoUrl : existing.photoUrl,
          aadharPhotoUrl: aadharPhotoUrl !== undefined ? aadharPhotoUrl : existing.aadharPhotoUrl
        }
      }
    );

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/customers/:id', async (req, res) => {
  try {
    const db = await pool.getDb();
    const { permanent } = req.query;
    if (permanent === 'true') {
      await db.collection('customers').deleteOne({ id: req.params.id, shopId: req.user.shopId });
    } else {
      await db.collection('customers').updateOne(
        { id: req.params.id, shopId: req.user.shopId },
        { $set: { isDeleted: 1, deletedAt: new Date().toISOString() } }
      );
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// --- TRANSACTIONS (POS) ---
router.get('/transactions', async (req, res) => {
  try {
    const db = await pool.getDb();
    const { startDate, endDate, month, limit, all } = req.query;
    const filter = { shopId: req.user.shopId, isDeleted: { $ne: 1 } };

    if (startDate && endDate) {
      filter.createdAt = { $gte: String(startDate), $lte: String(endDate) };
    } else if (month) {
      filter.createdAt = { $regex: new RegExp(`^${pool.escapeRegex(String(month))}`) };
    } else if (all !== 'true') {
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      filter.createdAt = { $gte: thirtyDaysAgo };
    }

    const defaultLimit = all === 'true' ? 5000 : 500;
    const maxLimit = Math.min(parseInt(limit) || defaultLimit, 10000);
    const rows = pool.stripMongoIds(
      await db.collection('transactions')
        .find(filter)
        .sort({ createdAt: -1 })
        .limit(maxLimit)
        .toArray()
    );

    const formatted = rows.map((r) => {
      let dt = r.createdAt;
      if (dt instanceof Date) dt = dt.toISOString();
      else if (typeof dt === 'string' && !dt.includes('Z') && !dt.includes('+')) {
        dt = dt.replace(' ', 'T') + 'Z';
      }
      const rawItems = Array.isArray(r.items) ? r.items : parseJsonSafe(r.items, []);
      const parsedItems = rawItems.map((it) => {
        if (!it || typeof it !== 'object') return it;
        const { imageUrl, variants, ...rest } = it;
        return rest;
      });
      return { ...r, createdAt: dt, items: parsedItems };
    });

    res.json(formatted);
  } catch (err) {
    console.error('Failed to fetch transactions:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.delete('/transactions/:id', async (req, res) => {
  try {
    const db = await pool.getDb();
    const shopId = req.user.shopId;
    const { permanent } = req.query;
    const filter = { id: req.params.id, shopId };
    const existing = await db.collection('transactions').findOne(
      filter,
      { projection: { _id: 0, totalAmount: 1, paymentMethod: 1 } }
    );

    if (permanent === 'true') {
      await db.collection('transactions').deleteOne(filter);
    } else {
      await db.collection('transactions').updateOne(
        filter,
        { $set: { isDeleted: 1, deletedAt: new Date().toISOString() } }
      );
    }
    if (existing) {
      await recordAuditLog(db, req, {
        action: permanent === 'true' ? 'bill_permanent_delete' : 'bill_delete',
        entityType: 'transaction',
        entityId: req.params.id,
        summary: `${permanent === 'true' ? 'Permanently deleted' : 'Deleted'} bill #${String(req.params.id).slice(-6).toUpperCase()} (₹${Number(existing.totalAmount || 0).toFixed(2)}, ${existing.paymentMethod || 'cash'})`
      });
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/transactions', async (req, res) => {
  const {
    id, subtotal, taxAmount, discountAmount, totalAmount,
    paymentMethod, customerId, items, createdAt, splitAmounts,
    cashTendered, changeReturn, newCustomer,
    loyaltyPointsRedeemed, roundOffAmount
  } = req.body;

  try {
    const txId = id || crypto.randomUUID();
    const txCreatedAt = createdAt ? new Date(createdAt).toISOString() : new Date().toISOString();
    const rawItems = Array.isArray(items) ? items : parseJsonSafe(items, []);
    // Strip heavy non-billing blobs (like base64 imageUrl / variants) to keep documents compact & fast
    const parsedItems = rawItems.map((it) => {
      if (!it || typeof it !== 'object') return it;
      const { imageUrl, variants, ...rest } = it;
      return rest;
    });
    const numTotal = Number(totalAmount || 0);
    const shopId = req.user.shopId;

    // Aggregate stock decrements by product id for a single bulkWrite round-trip
    const stockDecMap = new Map();
    for (const item of parsedItems) {
      if (item?.isCustom || String(item?.id || '').startsWith('custom_')) continue;
      if (item?.id && item?.qty) {
        const dec = Number(item.qty);
        if (dec > 0) {
          stockDecMap.set(item.id, (stockDecMap.get(item.id) || 0) + dec);
        }
      }
    }
    const stockBulkOps = Array.from(stockDecMap.entries()).map(([prodId, decQty]) => ({
      updateOne: {
        filter: { id: prodId, shopId },
        update: { $inc: { stock: -decQty } }
      }
    }));

    const requestedPtsRedeemed = Math.max(0, Math.floor(Number(loyaltyPointsRedeemed || 0)));
    const loyaltyPointsEarned = Math.floor(numTotal / 100);

    const txDoc = {
      id: txId,
      shopId,
      subtotal: Number(subtotal || 0),
      taxAmount: Number(taxAmount || 0),
      discountAmount: Number(discountAmount || 0),
      totalAmount: numTotal,
      paymentMethod: paymentMethod || 'cash',
      ...(splitAmounts ? { splitAmounts } : {}),
      ...(cashTendered !== undefined ? { cashTendered: Number(cashTendered) } : {}),
      ...(changeReturn !== undefined ? { changeReturn: Number(changeReturn) } : {}),
      ...(requestedPtsRedeemed > 0 ? { loyaltyPointsRedeemed: requestedPtsRedeemed } : {}),
      ...(loyaltyPointsEarned > 0 ? { loyaltyPointsEarned } : {}),
      ...(roundOffAmount ? { roundOffAmount: Number(roundOffAmount) } : {}),
      customerId: customerId || null,
      items: parsedItems,
      createdAt: txCreatedAt,
      isDeleted: 0,
      deletedAt: null
    };

    let udharAmountToAdd = 0;
    if (paymentMethod === 'udhar') {
      udharAmountToAdd = numTotal;
    } else if (paymentMethod === 'split' && splitAmounts?.udhar) {
      udharAmountToAdd = Number(splitAmounts.udhar) || 0;
    }

    const upsertNewCustomerOp = async (db, session) => {
      if (!newCustomer || !customerId) return;
      const custFilter = { id: customerId, shopId };
      const custUpdate = {
        $setOnInsert: {
          id: customerId,
          shopId,
          name: newCustomer.name || 'New Customer',
          phone: newCustomer.phone || '',
          address: newCustomer.address || '',
          balance: 0,
          creditLimit: toOptNum(newCustomer.creditLimit),
          aadharNumber: newCustomer.aadharNumber || null,
          photoUrl: newCustomer.photoUrl || null,
          aadharPhotoUrl: newCustomer.aadharPhotoUrl || null,
          visits: 0,
          totalSpent: 0,
          loyaltyPoints: 0,
          isDeleted: 0,
          createdAt: newCustomer.createdAt || txCreatedAt
        }
      };
      await db.collection('customers').updateOne(
        custFilter,
        custUpdate,
        session ? { upsert: true, session } : { upsert: true }
      );
    };

    const resolveLoyaltyDelta = async (db, session) => {
      if (requestedPtsRedeemed <= 0) return loyaltyPointsEarned;
      const custDoc = await db.collection('customers').findOne(
        { id: customerId, shopId },
        { projection: { _id: 0, loyaltyPoints: 1 }, ...(session ? { session } : {}) }
      );
      const availablePts = Math.max(0, Math.floor(Number(custDoc?.loyaltyPoints || 0)));
      const actualRedeemed = Math.min(requestedPtsRedeemed, availablePts);
      return loyaltyPointsEarned - actualRedeemed;
    };

    if (udharAmountToAdd > 0 && customerId) {
      // Atomic multi-collection transaction when Udhar balance + ledger entry are involved
      await pool.withTransaction(async (db, session) => {
        await upsertNewCustomerOp(db, session);

        const customerDoc = await db.collection('customers').findOne(
          { id: customerId, shopId },
          { projection: { _id: 0, balance: 1, creditLimit: 1, name: 1 }, session }
        );
        if (customerDoc) {
          const cLimit = Number(customerDoc.creditLimit || 0);
          const cBal = Number(customerDoc.balance || 0);
          if (cLimit > 0 && (cBal + udharAmountToAdd) > cLimit) {
            const left = Math.max(0, cLimit - cBal);
            const limitErr = new Error(
              left <= 0
                ? `Credit limit of ₹${cLimit} ended for ${customerDoc.name || 'customer'} (Current due: ₹${cBal.toFixed(0)}).`
                : `Credit limit exceeded for ${customerDoc.name || 'customer'}. Limit: ₹${cLimit}, Remaining allowed: ₹${left.toFixed(0)}.`
            );
            limitErr.statusCode = 400;
            throw limitErr;
          }
        }

        const existingTx = await db.collection('transactions').findOne(
          { id: txId },
          { projection: { _id: 1 }, session }
        );
        if (existingTx) return;

        await db.collection('transactions').insertOne(txDoc, { session });

        if (stockBulkOps.length > 0) {
          await db.collection('products').bulkWrite(stockBulkOps, { session, ordered: false });
        }

        const netLoyaltyDelta = await resolveLoyaltyDelta(db, session);
        await db.collection('customers').updateOne(
          { id: customerId, shopId },
          {
            $inc: {
              balance: udharAmountToAdd,
              totalSpent: numTotal,
              visits: 1,
              loyaltyPoints: netLoyaltyDelta
            }
          },
          { session }
        );

        await db.collection('udhar_transactions').insertOne(
          {
            id: crypto.randomUUID(),
            shopId,
            customerId,
            amount: udharAmountToAdd,
            type: 'credit',
            notes: `POS bill #${txId.slice(-6).toUpperCase()}`,
            createdAt: txCreatedAt
          },
          { session }
        );
      });
    } else {
      // Fast-path for Cash / UPI bills: parallel single-round-trip operations without 2PC transaction overhead
      const db = await pool.getDb();
      try {
        await db.collection('transactions').insertOne(txDoc);
      } catch (insErr) {
        if (insErr?.code === 11000) {
          return res.json({ success: true, id: txId, deduplicated: true });
        }
        throw insErr;
      }

      const followUps = [];
      if (stockBulkOps.length > 0) {
        followUps.push(db.collection('products').bulkWrite(stockBulkOps, { ordered: false }));
      }
      if (customerId) {
        followUps.push((async () => {
          await upsertNewCustomerOp(db);
          const netLoyaltyDelta = await resolveLoyaltyDelta(db);
          await db.collection('customers').updateOne(
            { id: customerId, shopId },
            {
              $inc: {
                totalSpent: numTotal,
                visits: 1,
                loyaltyPoints: netLoyaltyDelta
              }
            }
          );
        })());
      }
      if (followUps.length > 0) {
        await Promise.all(followUps);
      }
    }

    res.json({ success: true, id: txId });
  } catch (error) {
    if (error?.statusCode === 400) {
      return res.status(400).json({ error: error.message });
    }
    console.error('Create Transaction Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// --- EXPENSES ---
router.get('/expenses', async (req, res) => {
  try {
    const db = await pool.getDb();
    const rows = pool.stripMongoIds(
      await db.collection('expenses').find({ shopId: req.user.shopId }).sort({ date: -1, createdAt: -1 }).toArray()
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/expenses', async (req, res) => {
  try {
    const db = await pool.getDb();
    const { id, title, category, amount, description, date, notes } = req.body;
    const expId = id || crypto.randomUUID();
    await db.collection('expenses').insertOne({
      id: expId,
      shopId: req.user.shopId,
      title: title || category || 'Expense',
      category: category || 'Other',
      amount: Number(amount || 0),
      description: description || '',
      date: date || new Date().toISOString().slice(0, 10),
      notes: notes || null,
      addedBy: req.user.uid,
      createdAt: new Date().toISOString()
    });
    res.json({ success: true, id: expId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/expenses/:id', async (req, res) => {
  try {
    const db = await pool.getDb();
    await db.collection('expenses').deleteOne({ id: req.params.id, shopId: req.user.shopId });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- UDHAR TRANSACTIONS ---
router.get('/udhar', async (req, res) => {
  try {
    const db = await pool.getDb();
    const rows = pool.stripMongoIds(
      await db.collection('udhar_transactions').find({ shopId: req.user.shopId }).sort({ createdAt: -1 }).toArray()
    );
    const formatted = rows.map((r) => {
      let dt = r.createdAt;
      if (dt instanceof Date) dt = dt.toISOString();
      else if (typeof dt === 'string' && !dt.includes('Z') && !dt.includes('+')) {
        dt = dt.replace(' ', 'T') + 'Z';
      }
      return { ...r, createdAt: dt };
    });
    res.json(formatted);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/udhar', async (req, res) => {
  const { id, customerId, amount, type, notes, transactionDate, dueDate } = req.body;
  try {
    const udharId = id || crypto.randomUUID();
    const numAmt = Number(amount || 0);
    const balanceDelta = type === 'payment' ? -numAmt : numAmt;

    const cleanTxDate = transactionDate && /^\d{4}-\d{2}-\d{2}$/.test(String(transactionDate).trim())
      ? String(transactionDate).trim()
      : new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const cleanDueDate = dueDate && /^\d{4}-\d{2}-\d{2}$/.test(String(dueDate).trim())
      ? String(dueDate).trim()
      : null;
    const todayIst = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const createdAtIso = cleanTxDate === todayIst
      ? new Date().toISOString()
      : `${cleanTxDate}T12:00:00.000Z`;

    await pool.withTransaction(async (db, session) => {
      let prevBal = 0;
      if (customerId) {
        const custDoc = await db.collection('customers').findOne(
          { id: customerId, shopId: req.user.shopId },
          { projection: { _id: 0, balance: 1, creditLimit: 1, name: 1 }, session }
        );
        if (custDoc) {
          prevBal = Number(custDoc.balance || 0);
          if (type !== 'payment') {
            const cLimit = Number(custDoc.creditLimit || 0);
            if (cLimit > 0 && (prevBal + numAmt) > cLimit) {
              const left = Math.max(0, cLimit - prevBal);
              const limitErr = new Error(
                left <= 0
                  ? `Credit limit of ₹${cLimit} ended for ${custDoc.name || 'customer'}. Collect payment first.`
                  : `Credit limit exceeded for ${custDoc.name || 'customer'}. Limit: ₹${cLimit}, Remaining allowed: ₹${left.toFixed(0)}.`
              );
              limitErr.statusCode = 400;
              throw limitErr;
            }
          }
        }
      }

      await db.collection('udhar_transactions').insertOne(
        {
          id: udharId,
          shopId: req.user.shopId,
          customerId,
          amount: numAmt,
          type,
          notes: notes || '',
          transactionDate: cleanTxDate,
          dueDate: type !== 'payment' ? cleanDueDate : null,
          createdAt: createdAtIso
        },
        { session }
      );

      const newBal = prevBal + balanceDelta;
      const customerSet = {};
      if (type !== 'payment') {
        customerSet.lastUdharDate = cleanTxDate;
        if (cleanDueDate) customerSet.nextDueDate = cleanDueDate;
      } else {
        customerSet.lastPaymentDate = cleanTxDate;
        if (newBal <= 0) {
          customerSet.nextDueDate = null;
        } else if (cleanDueDate) {
          customerSet.nextDueDate = cleanDueDate;
        }
      }

      await db.collection('customers').updateOne(
        { id: customerId, shopId: req.user.shopId },
        {
          $inc: { balance: balanceDelta },
          ...(Object.keys(customerSet).length > 0 ? { $set: customerSet } : {})
        },
        { session }
      );
    });

    res.json({ success: true, id: udharId, transactionDate: cleanTxDate, dueDate: cleanDueDate });
  } catch (err) {
    if (err?.statusCode === 400) {
      return res.status(400).json({ error: err.message });
    }
    res.status(500).json({ error: err.message });
  }
});

// Log customer udhar follow-up (call / whatsapp / visit / note) + optional promised payment date
router.post('/customers/:id/followup', async (req, res) => {
  try {
    const db = await pool.getDb();
    const customerId = req.params.id;
    const customer = await db.collection('customers').findOne({
      id: customerId,
      shopId: req.user.shopId,
      isDeleted: { $ne: 1 }
    });
    if (!customer) {
      return res.status(404).json({ error: 'Customer not found.' });
    }

    const allowedChannels = ['call', 'whatsapp', 'visit', 'other'];
    const channel = allowedChannels.includes(req.body?.channel) ? req.body.channel : 'call';
    const note = String(req.body?.note || '').trim().slice(0, 400);
    const promisedRaw = String(req.body?.promisedDate || '').trim();
    const promisedDate = /^\d{4}-\d{2}-\d{2}$/.test(promisedRaw) ? promisedRaw : null;

    if (!note && !promisedDate) {
      return res.status(400).json({ error: 'Please add a follow-up note or promised payment date.' });
    }

    const nowIso = new Date().toISOString();
    const byName = req.user.displayName || req.user.email || (req.user.role === 'admin' ? 'Admin' : 'Staff');
    const entry = {
      id: crypto.randomUUID(),
      channel,
      note: note || (promisedDate ? `Promised to pay on ${promisedDate}` : 'Follow-up recorded'),
      promisedDate,
      byName,
      createdAt: nowIso
    };

    const setFields = {
      lastFollowUpAt: nowIso,
      lastFollowUpNote: entry.note,
      lastFollowUpChannel: channel
    };
    if (promisedDate) {
      setFields.nextDueDate = promisedDate;
    }

    await db.collection('customers').updateOne(
      { id: customerId, shopId: req.user.shopId },
      {
        $set: setFields,
        $push: {
          followUps: {
            $each: [entry],
            $position: 0,
            $slice: 100
          }
        }
      }
    );

    const updated = pool.stripMongoId(
      await db.collection('customers').findOne({ id: customerId, shopId: req.user.shopId })
    );
    res.json({ success: true, followUp: entry, customer: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- SHOPS ---
router.get('/shops', async (req, res) => {
  try {
    const db = await pool.getDb();
    const shop = pool.stripMongoId(await db.collection('shops').findOne({ shopId: req.user.shopId }));
    if (!shop) return res.status(404).json({ error: 'Shop not found' });

    if (typeof shop.settings === 'string') {
      shop.settings = parseJsonSafe(shop.settings, {});
    }
    if (req.user.role !== 'admin' && shop.attendanceConfig) {
      const { qrToken: _hiddenQr, ...safeCfg } = shop.attendanceConfig;
      shop.attendanceConfig = safeCfg;
    }
    if (shop.googleDriveBackup) {
      shop.googleDriveBackup = getSafeDriveConfigResponse(shop);
    }
    res.json(shop);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/shops', async (req, res) => {
  const {
    name, ownerName, phone, email, address, upiId, publicUrl, settings, gstNumber,
    receiptHeader, receiptFooter, receiptPaperSize, fssaiNumber, invoiceTerms
  } = req.body;

  try {
    const db = await pool.getDb();
    const existing = await db.collection('shops').findOne({ shopId: req.user.shopId });

    const parsedSettings = typeof settings === 'string' ? parseJsonSafe(settings, {}) : settings;

    if (!existing) {
      await db.collection('shops').insertOne({
        shopId: req.user.shopId,
        name: name || 'My Kirana Store',
        ownerName: ownerName || '',
        phone: phone || null,
        email: email || null,
        address: address || null,
        gstNumber: gstNumber || null,
        upiId: upiId || null,
        publicUrl: publicUrl || null,
        plan: 'free',
        settings: parsedSettings || { invoicePrefix: 'INV', currency: '₹', taxEnabled: true },
        receiptHeader: receiptHeader || null,
        receiptFooter: receiptFooter || null,
        receiptPaperSize: receiptPaperSize || 'thermal',
        fssaiNumber: fssaiNumber || null,
        invoiceTerms: invoiceTerms || null,
        createdAt: new Date().toISOString()
      });
    } else {
      await db.collection('shops').updateOne(
        { shopId: req.user.shopId },
        {
          $set: {
            name: name !== undefined ? name : existing.name,
            ownerName: ownerName !== undefined ? ownerName : existing.ownerName,
            phone: phone !== undefined ? phone : existing.phone,
            email: email !== undefined ? email : existing.email,
            address: address !== undefined ? address : existing.address,
            gstNumber: gstNumber !== undefined ? (gstNumber || null) : existing.gstNumber,
            upiId: upiId !== undefined ? upiId : existing.upiId,
            publicUrl: publicUrl !== undefined ? (publicUrl || null) : existing.publicUrl,
            settings: parsedSettings !== undefined ? parsedSettings : existing.settings,
            receiptHeader: receiptHeader !== undefined ? receiptHeader : existing.receiptHeader,
            receiptFooter: receiptFooter !== undefined ? receiptFooter : existing.receiptFooter,
            receiptPaperSize: receiptPaperSize !== undefined ? receiptPaperSize : existing.receiptPaperSize,
            fssaiNumber: fssaiNumber !== undefined ? fssaiNumber : existing.fssaiNumber,
            invoiceTerms: invoiceTerms !== undefined ? invoiceTerms : existing.invoiceTerms
          }
        }
      );
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/shops/plan', async (req, res) => {
  if (!isSuperAdminUser(req.user)) {
    return res.status(403).json({
      error: 'Direct plan self-upgrade is disabled. Contact support or Super Admin.'
    });
  }

  const { plan, planExpiry, couponCode } = req.body;
  try {
    const db = await pool.getDb();
    const p = (plan || 'free').toLowerCase();
    let normalizedPlan = 'free';
    if (p.includes('ultra')) normalizedPlan = 'ultra_pro';
    else if (p.includes('pro')) normalizedPlan = 'pro';
    else if (p.includes('plus') || p.includes('growth')) normalizedPlan = 'plus';

    await db.collection('shops').updateOne(
      { shopId: req.user.shopId },
      { $set: { plan: normalizedPlan, planExpiry: planExpiry ? new Date(planExpiry).toISOString() : null } }
    );

    if (couponCode) {
      const codeRegex = new RegExp(`^${pool.escapeRegex(String(couponCode).trim().toUpperCase())}$`, 'i');
      await db.collection('promo_codes').updateOne(
        { code: { $regex: codeRegex } },
        { $inc: { usedCount: 1 } }
      ).catch(() => {});
    }

    res.json({ success: true, plan: normalizedPlan });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- STAFF USERS (LOGIN ACCOUNTS & PERMISSIONS) ---
router.get('/staff', async (req, res) => {
  try {
    const db = await pool.getDb();
    const rows = await db.collection('users')
      .find(
        { shopId: req.user.shopId },
        { projection: { _id: 0, uid: 1, email: 1, loginId: 1, staffId: 1, displayName: 1, role: 1, permissions: 1, permissionsConfigured: 1 } }
      )
      .sort({ role: 1, displayName: 1 })
      .toArray();

    const parsed = rows.map((r) => {
      let perms = [];
      if (Array.isArray(r.permissions)) perms = r.permissions;
      else if (typeof r.permissions === 'string' && r.permissions.trim()) {
        perms = parseJsonSafe(r.permissions, []);
      }
      return {
        ...r,
        loginId: r.loginId || r.email,
        permissions: perms,
        permissionsConfigured: Boolean(r.permissionsConfigured)
      };
    });
    res.json(parsed);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/staff/:uid/permissions', async (req, res) => {
  if (req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Only shop admin can modify staff permissions.' });
  }

  const targetUid = req.params.uid;
  const permissions = Array.isArray(req.body.permissions) ? req.body.permissions : [];

  try {
    const db = await pool.getDb();
    await Promise.all([
      db.collection('users').updateOne(
        { uid: targetUid, shopId: req.user.shopId },
        { $set: { permissions, permissionsConfigured: true } }
      ),
      db.collection('staff').updateOne(
        { uid: targetUid, shopId: req.user.shopId },
        { $set: { permissions, permissionsConfigured: true } }
      )
    ]);
    res.json({ success: true, permissions });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/staff/:uid', async (req, res) => {
  if (req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Only shop admin can remove staff members.' });
  }
  if (req.user.uid === req.params.uid) {
    return res.status(400).json({ error: 'You cannot remove your own admin account.' });
  }

  try {
    const db = await pool.getDb();
    await Promise.all([
      db.collection('users').deleteOne({ uid: req.params.uid, shopId: req.user.shopId }),
      db.collection('staff').updateOne(
        { uid: req.params.uid, shopId: req.user.shopId },
        { $set: { uid: null, loginId: null } }
      )
    ]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Customer full passbook/ledger statement
router.get('/customers/:id/ledger', async (req, res) => {
  try {
    const db = await pool.getDb();
    const [salesDocs, udharDocs] = await Promise.all([
      db.collection('transactions')
        .find({ customerId: req.params.id, shopId: req.user.shopId, isDeleted: { $ne: 1 } })
        .sort({ createdAt: -1 })
        .toArray(),
      db.collection('udhar_transactions')
        .find({ customerId: req.params.id, shopId: req.user.shopId })
        .sort({ createdAt: -1 })
        .toArray()
    ]);

    const sales = salesDocs.map((t) => ({
      id: t.id,
      amount: Number(t.totalAmount || 0),
      paymentMethod: t.paymentMethod,
      items: Array.isArray(t.items) ? t.items : parseJsonSafe(t.items, []),
      createdAt: t.createdAt,
      entryType: 'sale'
    }));

    const udhars = udharDocs.map((u) => ({
      id: u.id,
      amount: Number(u.amount || 0),
      type: u.type,
      notes: u.notes,
      createdAt: u.createdAt,
      entryType: 'udhar'
    }));

    const combined = [...sales, ...udhars].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
    res.json(combined);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// --- SUPPLIERS ---
router.get('/suppliers', async (req, res) => {
  try {
    const db = await pool.getDb();
    const rows = pool.stripMongoIds(
      await db.collection('suppliers').find({ shopId: req.user.shopId }).sort({ name: 1 }).toArray()
    );
    res.json(rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/suppliers/payments', async (req, res) => {
  try {
    const db = await pool.getDb();
    const filter = { shopId: req.user.shopId };
    if (req.query.supplierId) filter.supplierId = String(req.query.supplierId);
    const rows = pool.stripMongoIds(
      await db.collection('supplier_payments').find(filter).sort({ createdAt: -1 }).limit(300).toArray()
    );
    res.json(rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/suppliers/payments', async (req, res) => {
  const { supplierId, amount, paymentMethod, notes, paymentDate } = req.body || {};
  const numAmt = Number(amount || 0);
  if (!supplierId || isNaN(numAmt) || numAmt <= 0) {
    return res.status(400).json({ error: 'Valid supplierId and positive amount are required.' });
  }

  try {
    const paymentId = crypto.randomUUID();
    const nowIso = new Date().toISOString();
    let paymentDoc = null;

    await pool.withTransaction(async (db, session) => {
      const supplier = await db.collection('suppliers').findOne(
        { id: supplierId, shopId: req.user.shopId },
        { session }
      );
      if (!supplier) {
        const err = new Error('Supplier not found');
        err.statusCode = 404;
        throw err;
      }

      paymentDoc = {
        id: paymentId,
        shopId: req.user.shopId,
        supplierId,
        supplierName: supplier.name || '',
        amount: numAmt,
        paymentMethod: paymentMethod || 'Cash',
        paymentDate: paymentDate || nowIso.slice(0, 10),
        notes: String(notes || '').trim(),
        createdAt: nowIso
      };

      await db.collection('supplier_payments').insertOne(paymentDoc, { session });
      await db.collection('suppliers').updateOne(
        { id: supplierId, shopId: req.user.shopId },
        { $inc: { balance: -numAmt } },
        { session }
      );
    });

    const db = await pool.getDb();
    await recordAuditLog(db, req, {
      action: 'supplier_payment',
      entityType: 'supplier',
      entityId: supplierId,
      summary: `Paid ₹${numAmt.toFixed(2)} via ${paymentMethod || 'Cash'} to supplier "${paymentDoc?.supplierName || supplierId}"`
    });

    res.json({ success: true, id: paymentId, payment: paymentDoc });
  } catch (error) {
    res.status(error.statusCode || 500).json({ error: error.message });
  }
});

router.post('/suppliers', async (req, res) => {
  const { id, name, phone, address, gstNumber, balance, contactPerson, email, paymentTerms } = req.body;
  try {
    const db = await pool.getDb();
    const supplierId = id || crypto.randomUUID();
    await db.collection('suppliers').insertOne({
      id: supplierId,
      shopId: req.user.shopId,
      name: name || '',
      contactPerson: contactPerson || null,
      phone: phone || null,
      email: email || null,
      address: address || null,
      gstNumber: gstNumber || null,
      paymentTerms: paymentTerms || null,
      balance: Number(balance || 0),
      createdAt: new Date().toISOString()
    });
    res.json({ success: true, id: supplierId });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.put('/suppliers/:id', async (req, res) => {
  const { name, phone, address, gstNumber, balance } = req.body;
  try {
    const db = await pool.getDb();
    await db.collection('suppliers').updateOne(
      { id: req.params.id, shopId: req.user.shopId },
      { $set: { name, phone, address, gstNumber, balance: Number(balance || 0) } }
    );
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.delete('/suppliers/:id', async (req, res) => {
  try {
    const db = await pool.getDb();
    await db.collection('suppliers').deleteOne({ id: req.params.id, shopId: req.user.shopId });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// --- PURCHASES (STOCK-IN) ---
router.get('/purchases', async (req, res) => {
  try {
    const db = await pool.getDb();
    const purchaseLimit = Math.min(parseInt(req.query.limit) || 2000, 10000);
    const [purchases, suppliers] = await Promise.all([
      db.collection('purchases').find({ shopId: req.user.shopId }).sort({ date: -1, createdAt: -1 }).limit(purchaseLimit).toArray(),
      db.collection('suppliers').find({ shopId: req.user.shopId }, { projection: { _id: 0, id: 1, name: 1, phone: 1 } }).toArray()
    ]);

    const supplierMap = new Map(suppliers.map((s) => [s.id, s]));
    const rows = purchases.map((p) => {
      const clean = pool.stripMongoId(p);
      const sup = clean.supplierId ? supplierMap.get(clean.supplierId) : null;
      return {
        ...clean,
        items: Array.isArray(clean.items) ? clean.items : parseJsonSafe(clean.items, []),
        supplierName: sup?.name || null,
        supplierPhone: sup?.phone || null
      };
    });
    res.json(rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/purchases', async (req, res) => {
  const { id, supplierId, invoiceNumber, date, totalAmount, paidAmount, paymentStatus, paymentMethod, items, notes } = req.body;
  try {
    const purchaseId = id || crypto.randomUUID();
    const parsedItems = Array.isArray(items) ? items : parseJsonSafe(items, []);
    const purchaseDate = date ? new Date(date).toISOString() : new Date().toISOString();

    await pool.withTransaction(async (db, session) => {
      await db.collection('purchases').insertOne(
        {
          id: purchaseId,
          shopId: req.user.shopId,
          supplierId: supplierId || null,
          invoiceNumber: invoiceNumber || '',
          date: purchaseDate,
          purchaseDate: purchaseDate,
          totalAmount: Number(totalAmount || 0),
          paidAmount: Number(paidAmount || 0),
          paymentStatus: paymentStatus || 'paid',
          paymentMethod: paymentMethod || null,
          items: parsedItems,
          notes: notes || '',
          createdAt: new Date().toISOString()
        },
        { session }
      );

      for (const item of parsedItems) {
        if (item.productId && item.qty) {
          const updateOps = { $inc: { stock: Number(item.qty) } };
          if (item.purchasePrice) {
            updateOps.$set = { purchasePrice: Number(item.purchasePrice) };
          }
          await db.collection('products').updateOne(
            { id: item.productId, shopId: req.user.shopId },
            updateOps,
            { session }
          );
        }
      }

      const unpaid = Number(totalAmount || 0) - Number(paidAmount || 0);
      if (supplierId && unpaid > 0) {
        await db.collection('suppliers').updateOne(
          { id: supplierId, shopId: req.user.shopId },
          { $inc: { balance: unpaid } },
          { session }
        );
      }
    });

    res.json({ success: true, id: purchaseId });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// --- STAFF MANAGEMENT (WITH LOGIN CREDENTIALS, PERMISSIONS & GEO-QR ATTENDANCE) ---
const DEFAULT_STAFF_PERMISSIONS = ['pos', 'bill_store', 'customers'];
const DEFAULT_SHIFT_START = '09:00';
const DEFAULT_SHIFT_END = '21:00';

function normalizeShiftTime(raw, fallback) {
  const s = String(raw || '').trim();
  if (/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) return s;
  return fallback;
}

function parseIstDateTimeMs(dateStr, hhmm) {
  if (!dateStr || !hhmm || !/^\d{2}:\d{2}$/.test(String(hhmm))) return null;
  const d = new Date(`${dateStr}T${hhmm}:00+05:30`);
  return Number.isNaN(d.getTime()) ? null : d.getTime();
}

function formatTime24To12Backend(hhmm) {
  if (!hhmm || !/^\d{2}:\d{2}$/.test(String(hhmm))) return hhmm || '—';
  const [hStr, mStr] = String(hhmm).split(':');
  const h = Number(hStr);
  const m = Number(mStr);
  const period = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${String(h12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${period}`;
}

function formatIstTimeBackend(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Kolkata'
  });
}

function formatDurationBackend(mins) {
  const mTotal = Math.max(0, Math.round(Number(mins) || 0));
  const h = Math.floor(mTotal / 60);
  const m = mTotal % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

async function createStaffAdminNotification(db, { shopId, title, message, type, alertKey = null }) {
  try {
    if (!shopId || !title || !message) return false;
    if (alertKey) {
      const existing = await db.collection('notifications').findOne({ shopId, alertKey });
      if (existing) return false;
    }
    await db.collection('notifications').insertOne({
      id: crypto.randomUUID(),
      shopId,
      title,
      message,
      type: type || 'staff_alert',
      alertKey,
      channel: 'in_app',
      actionUrl: '/staff',
      isRead: 0,
      createdAt: new Date().toISOString()
    });

    // Optional non-blocking WhatsApp alert to Shop Owner when WhatsApp bot is linked
    if (type === 'staff_early_checkin' || type === 'staff_missed_checkout') {
      try {
        const whatsappBot = require('../whatsapp');
        const waStatus = typeof whatsappBot?.getStatus === 'function' ? whatsappBot.getStatus(shopId) : null;
        if (waStatus?.status === 'CONNECTED' && typeof whatsappBot?.sendMessage === 'function') {
          const shop = await db.collection('shops').findOne(
            { shopId },
            { projection: { _id: 0, name: 1, phone: 1, settings: 1 } }
          );
          const settings = parseJsonSafe(shop?.settings, {});
          const ownerPhone = settings?.whatsappSummaryPhone || shop?.phone || '';
          if (ownerPhone && String(ownerPhone).replace(/\D/g, '').length >= 10) {
            const waText = `🔔 *${shop?.name || 'MartGPT'} — Staff Alert*\n\n*${title}*\n${message}`;
            whatsappBot.sendMessage(ownerPhone, waText, shopId).catch((waErr) => {
              console.warn('Staff WhatsApp alert skipped:', waErr?.message || waErr);
            });
          }
        }
      } catch (waErr) {
        console.warn('Staff WhatsApp alert init skipped:', waErr?.message || waErr);
      }
    }

    return true;
  } catch (err) {
    console.warn('Staff admin notification warning:', err.message);
    return false;
  }
}

async function checkMissedStaffCheckouts(db, targetShopId = null) {
  try {
    const todayIst = getIstDateKey();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const query = {
      date: todayIst,
      checkInTime: { $ne: null },
      checkOutTime: null,
      missedCheckoutNotifiedAt: null
    };
    if (targetShopId) query.shopId = targetShopId;

    const openRecords = await db.collection('staff_attendance').find(query).toArray();
    if (!openRecords.length) return 0;

    let notifiedCount = 0;
    for (const att of openRecords) {
      if (!att.checkInTime || att.checkOutTime || att.missedCheckoutNotifiedAt) continue;
      const staffDoc = await db.collection('staff').findOne({ id: att.staffId, shopId: att.shopId });
      const shiftStart = normalizeShiftTime(att.scheduledStart || staffDoc?.shiftStart, DEFAULT_SHIFT_START);
      const shiftEnd = normalizeShiftTime(att.scheduledEnd || staffDoc?.shiftEnd, DEFAULT_SHIFT_END);

      const startMs = parseIstDateTimeMs(todayIst, shiftStart);
      let endMs = parseIstDateTimeMs(todayIst, shiftEnd);
      if (!endMs) continue;
      if (startMs !== null && endMs <= startMs) {
        endMs += 24 * 60 * 60 * 1000;
      }

      if (nowMs > endMs) {
        const staffName = staffDoc?.name || att.staffName || 'Staff Member';
        const alertKey = `missed_checkout_${att.shopId}_${att.staffId}_${todayIst}`;
        const created = await createStaffAdminNotification(db, {
          shopId: att.shopId,
          title: `Missed Check-Out — ${staffName}`,
          message: `${staffName}'s shift ended at ${formatTime24To12Backend(shiftEnd)}, but they have not checked OUT yet (Checked IN at ${formatIstTimeBackend(att.checkInTime)}).`,
          type: 'staff_missed_checkout',
          alertKey
        });
        await db.collection('staff_attendance').updateOne(
          { id: att.id, shopId: att.shopId },
          { $set: { missedCheckoutNotifiedAt: nowIso } }
        );
        if (created) notifiedCount += 1;
      }
    }
    return notifiedCount;
  } catch (err) {
    console.warn('checkMissedStaffCheckouts notice:', err.message);
    return 0;
  }
}

function normalizeLoginIdentifier(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  if (!clean) return '';
  if (/\s/.test(clean) || clean.length < 3) {
    return null;
  }
  return clean;
}

function getIstDateKey(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(date);
}

function calculateDistanceMeters(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const earthRadiusM = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return earthRadiusM * c;
}

function buildAttendanceQrPayload(shopId, token) {
  return `MARTGPT_ATT:${shopId}:${token}`;
}

function parseAttendanceQrPayload(rawQr, expectedShopId) {
  const text = String(rawQr || '').trim();
  if (!text) return { error: 'Empty QR code scanned.' };
  if (text.startsWith('MARTGPT_ATT:')) {
    const parts = text.split(':');
    if (parts.length < 3) {
      return { error: 'Invalid Shop Attendance QR format.' };
    }
    const qrShopId = parts[1];
    const token = parts.slice(2).join(':').trim();
    if (qrShopId !== expectedShopId) {
      return { error: 'This QR code belongs to a different shop.' };
    }
    return { token };
  }
  return { token: text };
}

router.get('/staff-members', async (req, res) => {
  try {
    const db = await pool.getDb();
    const [staffRows, userRows] = await Promise.all([
      db.collection('staff').find({ shopId: req.user.shopId }).sort({ createdAt: -1 }).toArray(),
      db.collection('users')
        .find(
          { shopId: req.user.shopId },
          { projection: { _id: 0, uid: 1, email: 1, loginId: 1, staffId: 1, displayName: 1, role: 1, permissions: 1, permissionsConfigured: 1 } }
        )
        .toArray()
    ]);

    const userByUid = new Map();
    const userByStaffId = new Map();
    userRows.forEach((u) => {
      if (u.uid) userByUid.set(u.uid, u);
      if (u.staffId) userByStaffId.set(u.staffId, u);
    });

    const linkedUids = new Set();
    const linkedStaffIds = new Set();
    const enriched = pool.stripMongoIds(staffRows).map((staff) => {
      const linkedUser = (staff.uid && userByUid.get(staff.uid)) || userByStaffId.get(staff.id) || null;
      const mergedPerms = linkedUser
        ? (Array.isArray(linkedUser.permissions) ? linkedUser.permissions : [])
        : (Array.isArray(staff.permissions) ? staff.permissions : []);
      if (linkedUser?.uid) linkedUids.add(linkedUser.uid);
      if (staff.id) linkedStaffIds.add(staff.id);
      return {
        ...staff,
        uid: linkedUser?.uid || staff.uid || null,
        loginId: linkedUser ? (linkedUser.loginId || linkedUser.email) : (staff.loginId || null),
        permissions: mergedPerms,
        permissionsConfigured: linkedUser ? Boolean(linkedUser.permissionsConfigured) : Boolean(staff.permissionsConfigured)
      };
    });

    // Auto-bridge any legacy non-admin login users into staff directory
    for (const u of userRows) {
      if (u.role === 'admin') continue;
      if ((u.uid && linkedUids.has(u.uid)) || (u.staffId && linkedStaffIds.has(u.staffId))) continue;
      const bridgedId = u.staffId || crypto.randomUUID();
      const bridgedStaff = {
        id: bridgedId,
        shopId: req.user.shopId,
        uid: u.uid,
        loginId: u.loginId || u.email,
        name: u.displayName || u.email || 'Staff Member',
        phone: u.phone || null,
        role: 'Cashier',
        salaryType: 'monthly',
        salary: 0,
        joinDate: getIstDateKey(),
        address: null,
        status: 'active',
        permissions: Array.isArray(u.permissions) ? u.permissions : [...DEFAULT_STAFF_PERMISSIONS],
        permissionsConfigured: Boolean(u.permissionsConfigured),
        createdAt: new Date().toISOString()
      };
      await Promise.all([
        db.collection('staff').insertOne({ ...bridgedStaff }),
        u.uid ? db.collection('users').updateOne({ uid: u.uid, shopId: req.user.shopId }, { $set: { staffId: bridgedId } }) : Promise.resolve()
      ]);
      enriched.unshift(bridgedStaff);
    }

    res.json(enriched);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/staff-members', async (req, res) => {
  try {
    const db = await pool.getDb();
    const {
      id, name, phone, role, salaryType, salary, shiftStart, shiftEnd, joinDate, address, status,
      loginId, password, permissions, createLogin
    } = req.body;

    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: 'Staff name is required.' });
    }

    const staffId = id || crypto.randomUUID();
    const wantsCredentials = Boolean(createLogin || (loginId && String(loginId).trim()) || (password && String(password).trim()));
    const hasPermissionsInput = Array.isArray(permissions);

    if ((wantsCredentials || hasPermissionsInput) && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Only Shop Admin can assign staff login credentials or permissions.' });
    }

    let createdUid = null;
    let cleanLoginId = null;
    const assignedPermissions = hasPermissionsInput
      ? permissions.map((p) => String(p))
      : [...DEFAULT_STAFF_PERMISSIONS];
    const nowIso = new Date().toISOString();

    if (wantsCredentials) {
      cleanLoginId = normalizeLoginIdentifier(loginId);
      if (!cleanLoginId) {
        return res.status(400).json({ error: 'Login ID must be at least 3 characters with no spaces.' });
      }
      const cleanPass = String(password || '').trim();
      if (cleanPass.length < 4) {
        return res.status(400).json({ error: 'Staff Password must be at least 4 characters.' });
      }

      const idRegex = new RegExp(`^${pool.escapeRegex(cleanLoginId)}$`, 'i');
      const existingUser = await db.collection('users').findOne({
        $or: [{ loginId: { $regex: idRegex } }, { email: { $regex: idRegex } }]
      });
      if (existingUser) {
        return res.status(400).json({ error: `Login ID "${cleanLoginId}" is already in use. Choose another ID.` });
      }

      createdUid = crypto.randomUUID();
      const hashedPassword = await bcrypt.hash(cleanPass, 10);
      await db.collection('users').insertOne({
        uid: createdUid,
        email: cleanLoginId,
        loginId: cleanLoginId,
        password: hashedPassword,
        displayName: String(name).trim(),
        phone: phone ? String(phone).trim() : null,
        role: 'cashier',
        shopId: req.user.shopId,
        staffId,
        permissions: assignedPermissions,
        permissionsConfigured: true,
        createdAt: nowIso
      });
    }

    await db.collection('staff').insertOne({
      id: staffId,
      shopId: req.user.shopId,
      uid: createdUid,
      loginId: cleanLoginId,
      name: String(name).trim(),
      phone: phone ? String(phone).trim() : null,
      role: role || 'Helper',
      salaryType: salaryType || 'monthly',
      salary: Number(salary || 0),
      shiftStart: normalizeShiftTime(shiftStart, DEFAULT_SHIFT_START),
      shiftEnd: normalizeShiftTime(shiftEnd, DEFAULT_SHIFT_END),
      joinDate: joinDate || null,
      address: address ? String(address).trim() : null,
      status: status || 'active',
      permissions: assignedPermissions,
      permissionsConfigured: Boolean(wantsCredentials || hasPermissionsInput),
      createdAt: nowIso
    });

    res.json({
      success: true,
      id: staffId,
      uid: createdUid,
      loginId: cleanLoginId,
      permissions: assignedPermissions
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/staff-members/:id', async (req, res) => {
  try {
    const db = await pool.getDb();
    const existingStaff = await db.collection('staff').findOne({ id: req.params.id, shopId: req.user.shopId });
    if (!existingStaff) {
      return res.status(404).json({ error: 'Staff member not found.' });
    }

    const {
      name, phone, role, salaryType, salary, shiftStart, shiftEnd, joinDate, address, status,
      loginId, password, permissions
    } = req.body;

    const wantsCredentialEdit = loginId !== undefined || (password && String(password).trim() !== '');
    const wantsPermissionsEdit = Array.isArray(permissions);

    if ((wantsCredentialEdit || wantsPermissionsEdit) && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Only Shop Admin can modify staff login credentials or permissions.' });
    }

    const nextName = name !== undefined ? String(name).trim() : existingStaff.name;
    const nextPhone = phone !== undefined ? (String(phone).trim() || null) : existingStaff.phone;
    const nextPermissions = wantsPermissionsEdit
      ? permissions.map((p) => String(p))
      : (Array.isArray(existingStaff.permissions) ? existingStaff.permissions : [...DEFAULT_STAFF_PERMISSIONS]);

    let nextUid = existingStaff.uid || null;
    let nextLoginId = existingStaff.loginId || null;

    if (nextUid) {
      const existingUser = await db.collection('users').findOne({ uid: nextUid, shopId: req.user.shopId });
      if (existingUser && existingUser.role !== 'admin') {
        const userUpdates = {
          displayName: nextName,
          phone: nextPhone,
          staffId: existingStaff.id,
          ...(wantsPermissionsEdit ? { permissions: nextPermissions, permissionsConfigured: true } : {})
        };

        if (loginId !== undefined && String(loginId).trim() !== '') {
          const cleanLoginId = normalizeLoginIdentifier(loginId);
          if (!cleanLoginId) {
            return res.status(400).json({ error: 'Login ID must be at least 3 characters with no spaces.' });
          }
          const idRegex = new RegExp(`^${pool.escapeRegex(cleanLoginId)}$`, 'i');
          const dupUser = await db.collection('users').findOne({
            uid: { $ne: nextUid },
            $or: [{ loginId: { $regex: idRegex } }, { email: { $regex: idRegex } }]
          });
          if (dupUser) {
            return res.status(400).json({ error: `Login ID "${cleanLoginId}" is already taken.` });
          }
          userUpdates.loginId = cleanLoginId;
          userUpdates.email = cleanLoginId;
          nextLoginId = cleanLoginId;
        }

        if (password && String(password).trim() !== '') {
          const cleanPass = String(password).trim();
          if (cleanPass.length < 4) {
            return res.status(400).json({ error: 'New password must be at least 4 characters.' });
          }
          userUpdates.password = await bcrypt.hash(cleanPass, 10);
        }

        await db.collection('users').updateOne(
          { uid: nextUid, shopId: req.user.shopId },
          { $set: userUpdates }
        );
      } else if (!existingUser) {
        nextUid = null;
      }
    } else if (loginId && String(loginId).trim() !== '') {
      // Linking a brand-new login account to an existing staff member
      const cleanLoginId = normalizeLoginIdentifier(loginId);
      if (!cleanLoginId) {
        return res.status(400).json({ error: 'Login ID must be at least 3 characters with no spaces.' });
      }
      const cleanPass = String(password || '').trim();
      if (cleanPass.length < 4) {
        return res.status(400).json({ error: 'Password (at least 4 characters) is required when creating a Login ID.' });
      }
      const idRegex = new RegExp(`^${pool.escapeRegex(cleanLoginId)}$`, 'i');
      const dupUser = await db.collection('users').findOne({
        $or: [{ loginId: { $regex: idRegex } }, { email: { $regex: idRegex } }]
      });
      if (dupUser) {
        return res.status(400).json({ error: `Login ID "${cleanLoginId}" is already in use.` });
      }

      nextUid = crypto.randomUUID();
      nextLoginId = cleanLoginId;
      const hashedPassword = await bcrypt.hash(cleanPass, 10);
      await db.collection('users').insertOne({
        uid: nextUid,
        email: cleanLoginId,
        loginId: cleanLoginId,
        password: hashedPassword,
        displayName: nextName,
        phone: nextPhone,
        role: 'cashier',
        shopId: req.user.shopId,
        staffId: existingStaff.id,
        permissions: nextPermissions,
        permissionsConfigured: true,
        createdAt: new Date().toISOString()
      });
    }

    await db.collection('staff').updateOne(
      { id: req.params.id, shopId: req.user.shopId },
      {
        $set: {
          name: nextName,
          phone: nextPhone,
          role: role !== undefined ? role : existingStaff.role,
          salaryType: salaryType !== undefined ? salaryType : existingStaff.salaryType,
          salary: salary !== undefined ? Number(salary || 0) : existingStaff.salary,
          shiftStart: shiftStart !== undefined
            ? normalizeShiftTime(shiftStart, DEFAULT_SHIFT_START)
            : normalizeShiftTime(existingStaff.shiftStart, DEFAULT_SHIFT_START),
          shiftEnd: shiftEnd !== undefined
            ? normalizeShiftTime(shiftEnd, DEFAULT_SHIFT_END)
            : normalizeShiftTime(existingStaff.shiftEnd, DEFAULT_SHIFT_END),
          joinDate: joinDate !== undefined ? (joinDate || null) : existingStaff.joinDate,
          address: address !== undefined ? (String(address).trim() || null) : existingStaff.address,
          status: status !== undefined ? status : existingStaff.status,
          uid: nextUid,
          loginId: nextLoginId,
          permissions: nextPermissions,
          ...(wantsPermissionsEdit || nextUid ? { permissionsConfigured: true } : {})
        }
      }
    );

    res.json({ success: true, uid: nextUid, loginId: nextLoginId, permissions: nextPermissions });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/staff-members/:id', async (req, res) => {
  try {
    const db = await pool.getDb();
    const staffDoc = await db.collection('staff').findOne({ id: req.params.id, shopId: req.user.shopId });
    const ops = [
      db.collection('staff').deleteOne({ id: req.params.id, shopId: req.user.shopId }),
      db.collection('staff_attendance').deleteMany({ staffId: req.params.id, shopId: req.user.shopId }),
      db.collection('staff_salary_payments').deleteMany({ staffId: req.params.id, shopId: req.user.shopId })
    ];
    if (staffDoc?.uid && req.user.role === 'admin' && staffDoc.uid !== req.user.uid) {
      ops.push(
        db.collection('users').deleteOne({ uid: staffDoc.uid, shopId: req.user.shopId, role: { $ne: 'admin' } })
      );
    }
    await Promise.all(ops);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- SHOP ATTENDANCE QR & 50M LOCATION CONFIG (QR IS ADMIN-ONLY) ---
router.get('/staff-attendance/config', async (req, res) => {
  try {
    const db = await pool.getDb();
    const shop = pool.stripMongoId(await db.collection('shops').findOne({ shopId: req.user.shopId }));
    if (!shop) {
      return res.status(404).json({ error: 'Shop not found' });
    }

    const cfg = shop.attendanceConfig || {};
    const latNum = Number(cfg.latitude);
    const lngNum = Number(cfg.longitude);
    const hasLocation = Number.isFinite(latNum) && Number.isFinite(lngNum);
    const hasQr = Boolean(cfg.qrToken);
    const radiusMeters = Number(cfg.radiusMeters) > 0 ? Number(cfg.radiusMeters) : 50;

    const basePayload = {
      shopId: req.user.shopId,
      shopName: shop.name || 'Store',
      isConfigured: hasLocation && hasQr,
      hasQr,
      hasLocation,
      latitude: hasLocation ? latNum : null,
      longitude: hasLocation ? lngNum : null,
      radiusMeters,
      addressLabel: cfg.addressLabel || shop.address || '',
      updatedAt: cfg.updatedAt || null
    };

    if (req.user.role === 'admin') {
      return res.json({
        ...basePayload,
        qrToken: cfg.qrToken || null,
        qrPayload: hasQr ? buildAttendanceQrPayload(req.user.shopId, cfg.qrToken) : null,
        qrGeneratedAt: cfg.qrGeneratedAt || null
      });
    }

    // Security: Non-admin staff must NEVER receive the QR token or QR payload via API
    const userDoc = await db.collection('users').findOne(
      { uid: req.user.uid, shopId: req.user.shopId },
      { projection: { _id: 0, staffId: 1 } }
    );
    let staffDoc = null;
    if (userDoc?.staffId) {
      staffDoc = await db.collection('staff').findOne({ id: userDoc.staffId, shopId: req.user.shopId });
    }
    if (!staffDoc) {
      staffDoc = await db.collection('staff').findOne({
        shopId: req.user.shopId,
        uid: req.user.uid
      });
    }
    return res.json({
      ...basePayload,
      myShiftStart: normalizeShiftTime(staffDoc?.shiftStart, DEFAULT_SHIFT_START),
      myShiftEnd: normalizeShiftTime(staffDoc?.shiftEnd, DEFAULT_SHIFT_END)
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/staff-attendance/config', async (req, res) => {
  if (req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Only Shop Admin can configure attendance location or generate the Shop QR.' });
  }

  try {
    const db = await pool.getDb();
    const shop = await db.collection('shops').findOne({ shopId: req.user.shopId });
    if (!shop) {
      return res.status(404).json({ error: 'Shop not found' });
    }

    const { latitude, longitude, radiusMeters, addressLabel, regenerateQr } = req.body;
    const latNum = Number(latitude);
    const lngNum = Number(longitude);

    if (
      latitude === undefined || latitude === null || latitude === '' ||
      longitude === undefined || longitude === null || longitude === '' ||
      !Number.isFinite(latNum) || !Number.isFinite(lngNum) ||
      latNum < -90 || latNum > 90 || lngNum < -180 || lngNum > 180
    ) {
      return res.status(400).json({ error: 'Valid Shop GPS Latitude & Longitude are required before generating Attendance QR.' });
    }

    const existingCfg = shop.attendanceConfig || {};
    const radiusNum = Math.max(10, Math.min(200, Math.round(Number(radiusMeters) || 50)));
    const shouldGenerateNewToken = !existingCfg.qrToken || Boolean(regenerateQr);
    const qrToken = shouldGenerateNewToken
      ? crypto.randomBytes(12).toString('hex').toUpperCase()
      : existingCfg.qrToken;
    const nowIso = new Date().toISOString();

    const nextConfig = {
      qrToken,
      latitude: Number(latNum.toFixed(7)),
      longitude: Number(lngNum.toFixed(7)),
      radiusMeters: radiusNum,
      addressLabel: addressLabel !== undefined ? String(addressLabel).trim() : (existingCfg.addressLabel || shop.address || ''),
      qrGeneratedAt: shouldGenerateNewToken ? nowIso : (existingCfg.qrGeneratedAt || nowIso),
      updatedAt: nowIso
    };

    await db.collection('shops').updateOne(
      { shopId: req.user.shopId },
      { $set: { attendanceConfig: nextConfig } }
    );

    await recordAuditLog(db, req, {
      action: 'attendance_qr_config',
      entityType: 'shop',
      entityId: req.user.shopId,
      summary: `${shouldGenerateNewToken ? 'Generated' : 'Updated'} Single Shop Attendance QR (${radiusNum}m zone at ${nextConfig.latitude}, ${nextConfig.longitude})`
    });

    res.json({
      success: true,
      shopId: req.user.shopId,
      shopName: shop.name || 'Store',
      isConfigured: true,
      hasQr: true,
      hasLocation: true,
      qrToken: nextConfig.qrToken,
      qrPayload: buildAttendanceQrPayload(req.user.shopId, nextConfig.qrToken),
      latitude: nextConfig.latitude,
      longitude: nextConfig.longitude,
      radiusMeters: nextConfig.radiusMeters,
      addressLabel: nextConfig.addressLabel,
      qrGeneratedAt: nextConfig.qrGeneratedAt,
      updatedAt: nextConfig.updatedAt
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- STAFF ATTENDANCE ---
router.get('/staff-attendance', async (req, res) => {
  try {
    const db = await pool.getDb();
    const { month, date, staffId, mine } = req.query;
    const filter = { shopId: req.user.shopId };

    if (date) {
      filter.date = String(date);
    } else if (month) {
      filter.date = { $regex: new RegExp(`^${pool.escapeRegex(String(month))}`) };
    }

    // Non-admin users can ONLY view their own attendance records
    if (req.user.role !== 'admin' || mine === 'true') {
      const userDoc = await db.collection('users').findOne(
        { uid: req.user.uid, shopId: req.user.shopId },
        { projection: { _id: 0, staffId: 1, uid: 1 } }
      );
      let myStaffDoc = null;
      if (userDoc?.staffId) {
        myStaffDoc = await db.collection('staff').findOne({ id: userDoc.staffId, shopId: req.user.shopId });
      }
      if (!myStaffDoc) {
        myStaffDoc = await db.collection('staff').findOne({ uid: req.user.uid, shopId: req.user.shopId });
      }
      if (!myStaffDoc) {
        return res.json([]);
      }
      filter.staffId = myStaffDoc.id;
    } else {
      await checkMissedStaffCheckouts(db, req.user.shopId);
      if (staffId) {
        filter.staffId = String(staffId);
      }
    }

    const rows = pool.stripMongoIds(
      await db.collection('staff_attendance').find(filter).sort({ date: -1, createdAt: -1 }).toArray()
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/staff-attendance', async (req, res) => {
  if (req.user.role !== 'admin') {
    return res.status(403).json({
      error: 'Only Shop Admin can mark attendance manually. Staff must use QR + Live 50m GPS Attendance.'
    });
  }
  try {
    const db = await pool.getDb();
    const { records } = req.body;
    const items = Array.isArray(records) ? records : [req.body];

    for (const item of items) {
      if (!item.staffId || !item.date) continue;
      const existing = await db.collection('staff_attendance').findOne({
        shopId: req.user.shopId,
        staffId: item.staffId,
        date: item.date
      });

      if (existing) {
        await db.collection('staff_attendance').updateOne(
          { id: existing.id, shopId: req.user.shopId },
          {
            $set: {
              status: item.status || 'present',
              notes: item.notes !== undefined ? (item.notes || null) : (existing.notes || null),
              method: existing.method || 'manual',
              ...(item.checkInTime !== undefined ? { checkInTime: item.checkInTime || null } : {}),
              ...(item.checkOutTime !== undefined ? { checkOutTime: item.checkOutTime || null } : {})
            }
          }
        );
      } else {
        await db.collection('staff_attendance').insertOne({
          id: crypto.randomUUID(),
          shopId: req.user.shopId,
          staffId: item.staffId,
          date: item.date,
          status: item.status || 'present',
          method: 'manual',
          qrVerified: false,
          notes: item.notes || null,
          createdAt: new Date().toISOString()
        });
      }
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/staff-attendance/qr-checkin', async (req, res) => {
  try {
    const db = await pool.getDb();
    const { qrCode, latitude, longitude, accuracy, notes } = req.body;

    const shop = await db.collection('shops').findOne({ shopId: req.user.shopId });
    if (!shop) {
      return res.status(404).json({ error: 'Shop not found.' });
    }

    const cfg = shop.attendanceConfig || {};
    const shopLat = Number(cfg.latitude);
    const shopLng = Number(cfg.longitude);
    const radiusMeters = Number(cfg.radiusMeters) > 0 ? Number(cfg.radiusMeters) : 50;

    if (!cfg.qrToken || !Number.isFinite(shopLat) || !Number.isFinite(shopLng)) {
      return res.status(400).json({
        code: 'NOT_CONFIGURED',
        error: 'Shop Attendance QR & Location are not set up yet. Ask Admin to generate QR & set shop location first.'
      });
    }

    // 1. Validate Single Shop QR Token
    const parsedQr = parseAttendanceQrPayload(qrCode, req.user.shopId);
    if (parsedQr.error || parsedQr.token !== cfg.qrToken) {
      return res.status(400).json({
        code: 'INVALID_QR',
        error: parsedQr.error || 'Invalid or expired Shop Attendance QR Code. Please scan the active QR printed by Admin.'
      });
    }

    // 2. Validate Live Staff GPS Location & Strict 50m Range
    const staffLat = Number(latitude);
    const staffLng = Number(longitude);
    if (
      latitude === undefined || latitude === null || latitude === '' ||
      longitude === undefined || longitude === null || longitude === '' ||
      !Number.isFinite(staffLat) || !Number.isFinite(staffLng) ||
      staffLat < -90 || staffLat > 90 || staffLng < -180 || staffLng > 180
    ) {
      return res.status(400).json({
        code: 'LOCATION_REQUIRED',
        error: 'Live GPS location is required to mark attendance. Turn ON Location and try again.'
      });
    }

    const accNum = toOptNum(accuracy);
    if (accNum !== null && accNum > 500) {
      return res.status(400).json({
        code: 'WEAK_GPS',
        error: `GPS accuracy is too weak (±${Math.round(accNum)}m). Turn ON High-Accuracy Location and retry at the shop.`
      });
    }

    const rawDistance = calculateDistanceMeters(shopLat, shopLng, staffLat, staffLng);
    const distanceMeters = Math.round(rawDistance);

    if (rawDistance > radiusMeters) {
      return res.status(403).json({
        code: 'OUT_OF_RANGE',
        distanceMeters,
        radiusMeters,
        error: `Attendance Blocked: You are ${distanceMeters}m away from the shop. Allowed range is ${radiusMeters}m.`
      });
    }

    // 3. Resolve Linked Staff Member
    const userDoc = await db.collection('users').findOne({ uid: req.user.uid, shopId: req.user.shopId });
    if (!userDoc) {
      return res.status(401).json({ error: 'User account not found.' });
    }

    let staffDoc = null;
    if (userDoc.staffId) {
      staffDoc = await db.collection('staff').findOne({ id: userDoc.staffId, shopId: req.user.shopId });
    }
    if (!staffDoc) {
      staffDoc = await db.collection('staff').findOne({ uid: req.user.uid, shopId: req.user.shopId });
    }

    // Allow Admin to verify live QR + GPS setup without creating a dummy payroll record
    if (!staffDoc && req.user.role === 'admin') {
      return res.json({
        success: true,
        adminTestVerified: true,
        distanceMeters,
        radiusMeters,
        message: `Admin Verification Passed! Live QR + GPS matched (${distanceMeters}m away, within ${radiusMeters}m range).`
      });
    }

    if (!staffDoc) {
      const autoStaffId = crypto.randomUUID();
      staffDoc = {
        id: autoStaffId,
        shopId: req.user.shopId,
        uid: req.user.uid,
        loginId: userDoc.loginId || userDoc.email,
        name: userDoc.displayName || userDoc.email || 'Staff Member',
        phone: userDoc.phone || null,
        role: 'Cashier',
        salaryType: 'monthly',
        salary: 0,
        joinDate: getIstDateKey(),
        status: 'active',
        permissions: Array.isArray(userDoc.permissions) ? userDoc.permissions : [...DEFAULT_STAFF_PERMISSIONS],
        permissionsConfigured: Boolean(userDoc.permissionsConfigured),
        createdAt: new Date().toISOString()
      };
      await Promise.all([
        db.collection('staff').insertOne(staffDoc),
        db.collection('users').updateOne({ uid: req.user.uid, shopId: req.user.shopId }, { $set: { staffId: autoStaffId } })
      ]);
    }

    if (staffDoc.status === 'inactive') {
      return res.status(403).json({ error: 'Your staff account is inactive. Contact Admin.' });
    }

    // 4. Record Verified Today (IST) Check-IN / Check-OUT with Shift & Overtime Calculation
    const todayIst = getIstDateKey();
    const now = new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const shiftStart = normalizeShiftTime(staffDoc.shiftStart, DEFAULT_SHIFT_START);
    const shiftEnd = normalizeShiftTime(staffDoc.shiftEnd, DEFAULT_SHIFT_END);
    const shiftStartMs = parseIstDateTimeMs(todayIst, shiftStart);
    let shiftEndMs = parseIstDateTimeMs(todayIst, shiftEnd);
    if (shiftStartMs !== null && shiftEndMs !== null && shiftEndMs <= shiftStartMs) {
      shiftEndMs += 24 * 60 * 60 * 1000;
    }

    const existing = await db.collection('staff_attendance').findOne({
      shopId: req.user.shopId,
      staffId: staffDoc.id,
      date: todayIst
    });

    // Case A: Already checked IN and checked OUT today
    if (existing && existing.checkInTime && existing.checkOutTime) {
      return res.json({
        success: true,
        action: 'completed',
        alreadyMarked: true,
        distanceMeters,
        radiusMeters,
        record: pool.stripMongoId(existing),
        message: `Today's shift already completed: IN ${formatIstTimeBackend(existing.checkInTime)} • OUT ${formatIstTimeBackend(existing.checkOutTime)}${existing.workMinutes ? ` (${formatDurationBackend(existing.workMinutes)})` : ''}.`
      });
    }

    // Case B: Already checked IN today -> Record CHECK-OUT (after 2 min accidental double-scan guard)
    if (existing && existing.checkInTime && !existing.checkOutTime) {
      const inMs = new Date(existing.checkInTime).getTime();
      const diffMs = nowMs - inMs;
      const diffSeconds = Math.floor(diffMs / 1000);

      if (Number.isFinite(inMs) && diffSeconds < 120) {
        return res.json({
          success: true,
          action: 'cooldown',
          alreadyMarked: true,
          distanceMeters,
          radiusMeters,
          record: pool.stripMongoId(existing),
          message: `Already checked IN at ${formatIstTimeBackend(existing.checkInTime)}. Scan again when leaving (after 2 min) to Check OUT.`
        });
      }

      const workMinutes = Number.isFinite(inMs) && diffMs > 0 ? Math.round(diffMs / 60000) : 0;
      const existingEarlyOt = Math.max(0, Number(existing.earlyOvertimeMinutes) || 0);
      const lateOvertimeMinutes = shiftEndMs !== null && nowMs > shiftEndMs
        ? Math.round((nowMs - shiftEndMs) / 60000)
        : 0;
      const totalOtMinutes = existingEarlyOt + lateOvertimeMinutes;

      const otParts = [];
      if (existingEarlyOt > 0) otParts.push(`Early OT ${formatDurationBackend(existingEarlyOt)}`);
      if (lateOvertimeMinutes > 0) otParts.push(`Late OT ${formatDurationBackend(lateOvertimeMinutes)}`);

      const checkoutFields = {
        staffName: staffDoc.name,
        scheduledStart: existing.scheduledStart || shiftStart,
        scheduledEnd: existing.scheduledEnd || shiftEnd,
        checkOutTime: nowIso,
        checkOutLat: Number(staffLat.toFixed(7)),
        checkOutLng: Number(staffLng.toFixed(7)),
        checkOutAccuracy: accNum !== null ? Math.round(accNum) : null,
        checkOutDistanceMeters: distanceMeters,
        workMinutes,
        lateOvertimeMinutes,
        overtimeMinutes: totalOtMinutes,
        notes: String(notes || '').trim() || `IN ${formatIstTimeBackend(existing.checkInTime)} • OUT ${formatIstTimeBackend(nowIso)} (${formatDurationBackend(workMinutes)}${otParts.length ? ` • ${otParts.join(', ')}` : ''})`
      };

      await db.collection('staff_attendance').updateOne(
        { id: existing.id, shopId: req.user.shopId },
        { $set: checkoutFields }
      );
      const updatedRecord = pool.stripMongoId({ ...existing, ...checkoutFields });

      return res.json({
        success: true,
        action: 'check_out',
        alreadyMarked: false,
        distanceMeters,
        radiusMeters,
        record: updatedRecord,
        message: `Checked OUT for ${staffDoc.name} at ${formatIstTimeBackend(nowIso)} (${distanceMeters}m) • Worked: ${formatDurationBackend(workMinutes)}${totalOtMinutes > 0 ? ` • Overtime: ${formatDurationBackend(totalOtMinutes)}` : ''}.`
      });
    }

    // Case C: First scan today -> Record CHECK-IN (early arrival counts as Overtime + alerts Admin)
    const earlyOvertimeMinutes = shiftStartMs !== null && nowMs < shiftStartMs
      ? Math.round((shiftStartMs - nowMs) / 60000)
      : 0;
    const lateArrivalMinutes = shiftStartMs !== null && nowMs > shiftStartMs
      ? Math.round((nowMs - shiftStartMs) / 60000)
      : 0;
    const isEarlyCheckIn = earlyOvertimeMinutes > 0;

    const attendanceNote = String(notes || '').trim() || (
      isEarlyCheckIn
        ? `Early Check-IN at ${formatIstTimeBackend(nowIso)} (Shift ${formatTime24To12Backend(shiftStart)} • ${formatDurationBackend(earlyOvertimeMinutes)} Early OT)`
        : lateArrivalMinutes > 5
          ? `Checked IN ${formatDurationBackend(lateArrivalMinutes)} late (${distanceMeters}m away)`
          : `Checked IN via QR + GPS (${distanceMeters}m away)`
    );

    const fields = {
      status: 'present',
      staffName: staffDoc.name,
      method: 'qr_gps',
      qrVerified: true,
      scheduledStart: shiftStart,
      scheduledEnd: shiftEnd,
      checkInTime: nowIso,
      checkInLat: Number(staffLat.toFixed(7)),
      checkInLng: Number(staffLng.toFixed(7)),
      checkInAccuracy: accNum !== null ? Math.round(accNum) : null,
      distanceMeters,
      earlyCheckIn: isEarlyCheckIn,
      earlyOvertimeMinutes,
      lateOvertimeMinutes: 0,
      overtimeMinutes: earlyOvertimeMinutes,
      lateArrivalMinutes,
      missedCheckoutNotifiedAt: null,
      notes: attendanceNote
    };

    let savedRecord;
    if (existing) {
      await db.collection('staff_attendance').updateOne(
        { id: existing.id, shopId: req.user.shopId },
        { $set: fields }
      );
      savedRecord = pool.stripMongoId({ ...existing, ...fields });
    } else {
      savedRecord = {
        id: crypto.randomUUID(),
        shopId: req.user.shopId,
        staffId: staffDoc.id,
        date: todayIst,
        ...fields,
        createdAt: nowIso
      };
      await db.collection('staff_attendance').insertOne({ ...savedRecord });
    }

    if (isEarlyCheckIn) {
      await createStaffAdminNotification(db, {
        shopId: req.user.shopId,
        title: `Early Check-In (OT) — ${staffDoc.name}`,
        message: `${staffDoc.name} checked IN early at ${formatIstTimeBackend(nowIso)} (Shift starts ${formatTime24To12Backend(shiftStart)} • ${formatDurationBackend(earlyOvertimeMinutes)} counted as Overtime).`,
        type: 'staff_early_checkin',
        alertKey: `early_checkin_${req.user.shopId}_${staffDoc.id}_${todayIst}`
      });
    }

    res.json({
      success: true,
      action: 'check_in',
      alreadyMarked: false,
      distanceMeters,
      radiusMeters,
      earlyOvertimeMinutes,
      lateArrivalMinutes,
      record: savedRecord,
      message: isEarlyCheckIn
        ? `Early Check-IN for ${staffDoc.name} at ${formatIstTimeBackend(nowIso)}! ${formatDurationBackend(earlyOvertimeMinutes)} added to Overtime (Admin notified).`
        : `Checked IN for ${staffDoc.name} at ${formatIstTimeBackend(nowIso)} (${distanceMeters}m from shop, within ${radiusMeters}m).`
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- STAFF SALARY & ADVANCE PAYMENTS ---
router.get('/staff-salary-payments', async (req, res) => {
  try {
    const db = await pool.getDb();
    const { staffId, monthYear } = req.query;
    const filter = { shopId: req.user.shopId };
    if (monthYear) filter.monthYear = String(monthYear);

    if (req.user.role !== 'admin') {
      const userDoc = await db.collection('users').findOne(
        { uid: req.user.uid, shopId: req.user.shopId },
        { projection: { _id: 0, staffId: 1 } }
      );
      let myStaffDoc = null;
      if (userDoc?.staffId) {
        myStaffDoc = await db.collection('staff').findOne({ id: userDoc.staffId, shopId: req.user.shopId });
      }
      if (!myStaffDoc) {
        myStaffDoc = await db.collection('staff').findOne({ uid: req.user.uid, shopId: req.user.shopId });
      }
      if (!myStaffDoc) {
        return res.json([]);
      }
      filter.staffId = myStaffDoc.id;
    } else if (staffId) {
      filter.staffId = String(staffId);
    }

    const rows = pool.stripMongoIds(
      await db.collection('staff_salary_payments').find(filter).sort({ paymentDate: -1, createdAt: -1 }).toArray()
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/staff-salary-payments', async (req, res) => {
  if (req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Only Shop Admin can record salary or advance payments.' });
  }
  try {
    const db = await pool.getDb();
    const { staffId, amount, type, monthYear, paymentDate, paymentMethod, notes } = req.body;
    const id = crypto.randomUUID();
    const cleanDate = paymentDate || new Date().toISOString().slice(0, 10);

    await db.collection('staff_salary_payments').insertOne({
      id,
      shopId: req.user.shopId,
      staffId,
      amount: Number(amount || 0),
      type: type || 'salary',
      monthYear: monthYear || cleanDate.slice(0, 7),
      paymentDate: cleanDate,
      paymentMethod: paymentMethod || 'Cash',
      notes: notes || null,
      createdAt: new Date().toISOString()
    });

    if (type === 'salary' || type === 'advance') {
      try {
        const staffDoc = await db.collection('staff').findOne({ id: staffId, shopId: req.user.shopId });
        const staffName = staffDoc?.name || 'Staff';
        await db.collection('expenses').insertOne({
          id: crypto.randomUUID(),
          shopId: req.user.shopId,
          title: `${type === 'advance' ? 'Advance Payout' : 'Salary Payout'} - ${staffName}`,
          category: 'Salary',
          amount: Number(amount || 0),
          description: notes || `${staffName} ${type} payout`,
          date: cleanDate,
          addedBy: req.user.uid,
          createdAt: new Date().toISOString()
        });
      } catch (expErr) {
        console.warn('Expense auto-log warning:', expErr.message);
      }
    }

    res.json({ success: true, id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/staff-salary-payments/:id', async (req, res) => {
  if (req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Only Shop Admin can delete salary or advance records.' });
  }
  try {
    const db = await pool.getDb();
    await db.collection('staff_salary_payments').deleteOne({ id: req.params.id, shopId: req.user.shopId });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- SALES RETURNS (PARTIAL + DUPLICATE GUARDED IN MONGODB) ---
function roundReturnQty(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 1000) / 1000;
}

class SalesReturnHttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function buildBillLineReturnStates(txItems, priorReturns) {
  const states = (Array.isArray(txItems) ? txItems : []).map((it, idx) => ({
    itemIndex: idx,
    productId: String(it.productId || it.id || '').trim(),
    name: String(it.name || it.productName || 'Product').trim(),
    purchasedQty: roundReturnQty(Math.max(0, Number(it.qty || 0))),
    returnedQty: 0
  }));

  const unindexed = [];
  for (const ret of Array.isArray(priorReturns) ? priorReturns : []) {
    const retItems = Array.isArray(ret.items) ? ret.items : parseJsonSafe(ret.items, []);
    for (const rItem of retItems) {
      const rQty = roundReturnQty(Math.max(0, Number(rItem.qty || 0)));
      if (rQty <= 0) continue;
      const idx = typeof rItem.itemIndex === 'number' ? rItem.itemIndex : -1;
      const target = idx >= 0 && idx < states.length ? states[idx] : null;
      const rPid = String(rItem.productId || '').trim();
      const rName = String(rItem.productName || '').trim().toLowerCase();

      const matchesIndexed =
        target &&
        ((rPid && target.productId && target.productId === rPid) ||
          (rName && target.name.toLowerCase() === rName) ||
          (!rPid && !rName));

      if (target && matchesIndexed) {
        target.returnedQty = roundReturnQty(target.returnedQty + rQty);
      } else {
        unindexed.push({ productId: rPid, productName: String(rItem.productName || ''), qty: rQty });
      }
    }
  }

  for (const rItem of unindexed) {
    let rem = rItem.qty;
    const rPid = rItem.productId;
    const rName = rItem.productName.trim().toLowerCase();
    const candidates = states.filter(
      (st) => (rPid && st.productId && st.productId === rPid) || (rName && st.name.toLowerCase() === rName)
    );
    for (const st of candidates) {
      if (rem <= 0) break;
      const cap = roundReturnQty(Math.max(0, st.purchasedQty - st.returnedQty));
      if (cap > 0) {
        const take = roundReturnQty(Math.min(cap, rem));
        st.returnedQty = roundReturnQty(st.returnedQty + take);
        rem = roundReturnQty(rem - take);
      }
    }
    if (rem > 0 && candidates.length > 0) {
      candidates[0].returnedQty = roundReturnQty(candidates[0].returnedQty + rem);
    }
  }

  return states;
}

router.get('/sales-returns', async (req, res) => {
  try {
    const db = await pool.getDb();
    const { originalBillId } = req.query;
    const filter = { shopId: req.user.shopId };
    if (originalBillId) filter.originalBillId = String(originalBillId);

    const rows = pool.stripMongoIds(
      await db.collection('sales_returns')
        .find(filter)
        .sort({ createdAt: -1 })
        .limit(500)
        .toArray()
    );

    const formatted = rows.map((r) => ({
      ...r,
      items: Array.isArray(r.items) ? r.items : parseJsonSafe(r.items, [])
    }));
    res.json(formatted);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/sales-returns', async (req, res) => {
  const {
    id,
    originalBillId,
    customerId,
    customerName,
    customerPhone,
    items,
    totalRefund,
    refundMethod,
    reason,
    createdAt
  } = req.body;

  try {
    const billId = String(originalBillId || '').trim();
    if (!billId) {
      return res.status(400).json({ error: 'Original Bill ID is required for a sales return.' });
    }

    const parsedItems = Array.isArray(items) ? items : parseJsonSafe(items, []);
    if (!Array.isArray(parsedItems) || parsedItems.length === 0) {
      return res.status(400).json({ error: 'Please select at least 1 product to return.' });
    }

    const returnId = String(id || `RET-${Date.now().toString().slice(-8)}-${crypto.randomUUID().slice(0, 4)}`).trim();
    const createdIso = createdAt ? new Date(createdAt).toISOString() : new Date().toISOString();
    const normalizedMethod = refundMethod === 'udhar' ? 'credit_note' : (refundMethod || 'cash');
    const shopId = req.user.shopId;

    let savedRecord = null;
    const stockUpdates = [];

    await pool.withTransaction(async (db, session) => {
      const existingReturnWithId = await db.collection('sales_returns').findOne(
        { id: returnId, shopId },
        { session }
      );
      if (existingReturnWithId) {
        throw new SalesReturnHttpError(409, 'This sales return has already been recorded.');
      }

      const [txDoc, priorReturns] = await Promise.all([
        db.collection('transactions').findOne({ id: billId, shopId }, { session }),
        db.collection('sales_returns').find({ originalBillId: billId, shopId }, { session }).toArray()
      ]);

      const normalizedItems = [];

      if (txDoc) {
        const txItems = Array.isArray(txDoc.items) ? txDoc.items : parseJsonSafe(txDoc.items, []);
        const lineStates = buildBillLineReturnStates(txItems, priorReturns);

        for (const reqItem of parsedItems) {
          const reqQty = roundReturnQty(Number(reqItem.qty || 0));
          const reqName = String(reqItem.productName || reqItem.name || 'Product').trim();
          const reqPid = String(reqItem.productId || '').trim();
          if (reqQty <= 0) {
            throw new SalesReturnHttpError(400, `Return quantity for "${reqName}" must be greater than 0.`);
          }

          let targetLine = null;
          if (typeof reqItem.itemIndex === 'number' && reqItem.itemIndex >= 0 && reqItem.itemIndex < lineStates.length) {
            const candidate = lineStates[reqItem.itemIndex];
            const idOk = !reqPid || !candidate.productId || candidate.productId === reqPid;
            const nameOk = !reqName || candidate.name.toLowerCase() === reqName.toLowerCase();
            if (idOk || nameOk) {
              targetLine = candidate;
            }
          }

          if (!targetLine) {
            const matches = lineStates.filter(
              (st) => (reqPid && st.productId && st.productId === reqPid) || st.name.toLowerCase() === reqName.toLowerCase()
            );
            targetLine = matches.find((st) => roundReturnQty(st.purchasedQty - st.returnedQty) > 0.0001) || matches[0] || null;
          }

          if (!targetLine) {
            throw new SalesReturnHttpError(400, `"${reqName}" was not found in Bill #${billId.slice(-8).toUpperCase()}.`);
          }

          const remaining = roundReturnQty(Math.max(0, targetLine.purchasedQty - targetLine.returnedQty));
          if (remaining <= 0.0001) {
            throw new SalesReturnHttpError(409, `"${targetLine.name}" is already returned on this bill.`);
          }
          if (reqQty > remaining + 0.0001) {
            throw new SalesReturnHttpError(
              400,
              `Cannot return ${reqQty} of "${targetLine.name}". Only ${remaining} remaining on this bill.`
            );
          }

          // Reserve this quantity immediately so duplicate rows in the same request cannot bypass the cap
          targetLine.returnedQty = roundReturnQty(targetLine.returnedQty + reqQty);

          const unitPrice = Number(reqItem.sellingPrice || 0);
          const itemRefund = reqItem.refundAmount !== undefined ? Number(reqItem.refundAmount) : roundReturnQty(unitPrice * reqQty);
          normalizedItems.push({
            itemIndex: targetLine.itemIndex,
            productId: targetLine.productId || reqPid,
            productName: targetLine.name || reqName,
            qty: reqQty,
            purchasedQty: targetLine.purchasedQty,
            sellingPrice: unitPrice,
            refundAmount: Number(itemRefund.toFixed(2)),
            condition: reqItem.condition === 'damaged' ? 'damaged' : 'resellable'
          });
        }
      } else {
        // Fallback for offline-created bills not yet synced: still guard duplicates via priorReturns
        const returnedMap = new Map();
        for (const pRet of priorReturns) {
          const pItems = Array.isArray(pRet.items) ? pRet.items : parseJsonSafe(pRet.items, []);
          for (const it of pItems) {
            const key = String(it.productId || it.productName || '').trim().toLowerCase();
            if (!key) continue;
            returnedMap.set(key, roundReturnQty((returnedMap.get(key) || 0) + Number(it.qty || 0)));
          }
        }

        for (const reqItem of parsedItems) {
          const reqQty = roundReturnQty(Number(reqItem.qty || 0));
          const reqName = String(reqItem.productName || reqItem.name || 'Product').trim();
          const reqPid = String(reqItem.productId || '').trim();
          const key = String(reqPid || reqName).trim().toLowerCase();
          if (reqQty <= 0) {
            throw new SalesReturnHttpError(400, `Return quantity for "${reqName}" must be greater than 0.`);
          }

          const purchased = reqItem.purchasedQty !== undefined ? roundReturnQty(Number(reqItem.purchasedQty)) : null;
          const alreadyRet = returnedMap.get(key) || 0;
          if (purchased !== null) {
            const remaining = roundReturnQty(Math.max(0, purchased - alreadyRet));
            if (remaining <= 0.0001) {
              throw new SalesReturnHttpError(409, `"${reqName}" is already returned on this bill.`);
            }
            if (reqQty > remaining + 0.0001) {
              throw new SalesReturnHttpError(400, `Cannot return ${reqQty} of "${reqName}". Only ${remaining} remaining.`);
            }
          }
          returnedMap.set(key, roundReturnQty(alreadyRet + reqQty));

          const unitPrice = Number(reqItem.sellingPrice || 0);
          const itemRefund = reqItem.refundAmount !== undefined ? Number(reqItem.refundAmount) : roundReturnQty(unitPrice * reqQty);
          normalizedItems.push({
            ...(typeof reqItem.itemIndex === 'number' ? { itemIndex: reqItem.itemIndex } : {}),
            productId: reqPid,
            productName: reqName,
            qty: reqQty,
            ...(purchased !== null ? { purchasedQty: purchased } : {}),
            sellingPrice: unitPrice,
            refundAmount: Number(itemRefund.toFixed(2)),
            condition: reqItem.condition === 'damaged' ? 'damaged' : 'resellable'
          });
        }
      }

      const computedTotalRefund = normalizedItems.reduce((sum, it) => sum + Number(it.refundAmount || 0), 0);
      const finalTotalRefund = Number((totalRefund !== undefined ? Number(totalRefund) : computedTotalRefund).toFixed(2));
      const resolvedCustomerId = customerId || txDoc?.customerId || null;

      savedRecord = {
        id: returnId,
        shopId,
        originalBillId: billId,
        customerId: resolvedCustomerId,
        customerName: customerName || txDoc?.customerName || 'Walk-in Customer',
        customerPhone: customerPhone || txDoc?.customerPhone || '',
        items: normalizedItems,
        totalRefund: finalTotalRefund,
        refundMethod: normalizedMethod,
        reason: String(reason || 'Customer Return'),
        createdAt: createdIso
      };

      await db.collection('sales_returns').insertOne(savedRecord, { session });

      for (const item of normalizedItems) {
        if (item.condition === 'resellable') {
          let targetProd = null;
          if (item.productId) {
            targetProd = await db.collection('products').findOne(
              { id: item.productId, shopId, isDeleted: { $ne: 1 } },
              { session }
            );
          }
          if (!targetProd && item.productName) {
            targetProd = await db.collection('products').findOne(
              {
                shopId,
                isDeleted: { $ne: 1 },
                name: { $regex: new RegExp(`^${pool.escapeRegex(item.productName)}$`, 'i') }
              },
              { session }
            );
          }

          if (targetProd) {
            const prevStock = roundReturnQty(Number(targetProd.stock || 0));
            const newStock = roundReturnQty(prevStock + item.qty);
            await db.collection('products').updateOne(
              { id: targetProd.id, shopId },
              { $set: { stock: newStock } },
              { session }
            );
            stockUpdates.push({
              productId: targetProd.id,
              productName: targetProd.name,
              qty: item.qty,
              previousStock: prevStock,
              newStock
            });
          }
        }
      }

      if (normalizedMethod === 'credit_note' && resolvedCustomerId && finalTotalRefund > 0) {
        const custDoc = await db.collection('customers').findOne(
          { id: resolvedCustomerId, shopId, isDeleted: { $ne: 1 } },
          { session }
        );
        if (custDoc) {
          await db.collection('customers').updateOne(
            { id: resolvedCustomerId, shopId },
            { $inc: { balance: -finalTotalRefund } },
            { session }
          );
          await db.collection('udhar_transactions').insertOne(
            {
              id: crypto.randomUUID(),
              shopId,
              customerId: resolvedCustomerId,
              amount: finalTotalRefund,
              type: 'payment',
              notes: `Sales Return Credit #${returnId} (Bill #${billId.slice(-8).toUpperCase()})`,
              createdAt: createdIso
            },
            { session }
          );
        }
      }
    });

    res.json({
      success: true,
      returnRecord: savedRecord,
      stockUpdates,
      stockRestocked: true
    });
  } catch (err) {
    if (err instanceof SalesReturnHttpError) {
      return res.status(err.status).json({ error: err.message });
    }
    console.error('Sales Return Error:', err);
    res.status(500).json({ error: err.message || 'Failed to process sales return.' });
  }
});

// --- DAMAGED GOODS & WRITE-OFFS ---
router.get('/damaged-goods', async (req, res) => {
  try {
    const db = await pool.getDb();
    const rows = pool.stripMongoIds(
      await db.collection('damaged_goods')
        .find({ shopId: req.user.shopId })
        .sort({ createdAt: -1 })
        .limit(500)
        .toArray()
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/damaged-goods', async (req, res) => {
  try {
    const db = await pool.getDb();
    const { id, productId, productName, qty, costPrice, totalLoss, reason, notes, createdAt } = req.body;
    const itemId = id || crypto.randomUUID();
    const doc = {
      id: itemId,
      shopId: req.user.shopId,
      productId: String(productId || ''),
      productName: String(productName || 'Product'),
      qty: Number(qty || 0),
      costPrice: Number(costPrice || 0),
      totalLoss: Number(totalLoss || 0),
      reason: String(reason || 'other'),
      notes: notes ? String(notes) : '',
      createdAt: createdAt ? new Date(createdAt).toISOString() : new Date().toISOString(),
      addedBy: req.user.uid
    };
    await db.collection('damaged_goods').updateOne(
      { id: itemId, shopId: req.user.shopId },
      { $set: doc },
      { upsert: true }
    );
    res.json({ success: true, item: doc });
  } catch (err) {
    if (err?.code === 11000) {
      return res.status(409).json({ error: 'Damaged good record ID belongs to another shop.' });
    }
    res.status(500).json({ error: err.message });
  }
});

router.delete('/damaged-goods/:id', async (req, res) => {
  try {
    const db = await pool.getDb();
    await db.collection('damaged_goods').deleteOne({ id: req.params.id, shopId: req.user.shopId });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- STOCK MOVEMENTS (AUDIT TRAIL) ---
router.get('/stock-movements', async (req, res) => {
  try {
    const db = await pool.getDb();
    const filter = { shopId: req.user.shopId };
    if (req.query.productId) filter.productId = String(req.query.productId);
    const rows = pool.stripMongoIds(
      await db.collection('stock_movements')
        .find(filter)
        .sort({ createdAt: -1 })
        .limit(500)
        .toArray()
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/stock-movements', async (req, res) => {
  try {
    const db = await pool.getDb();
    const { id, productId, productName, type, qty, previousStock, newStock, reason, referenceId, createdAt } = req.body;
    const movId = id || crypto.randomUUID();
    const doc = {
      id: movId,
      shopId: req.user.shopId,
      productId: String(productId || ''),
      productName: String(productName || 'Product'),
      type: String(type || 'audit_adjustment'),
      qty: Number(qty || 0),
      previousStock: Number(previousStock || 0),
      newStock: Number(newStock || 0),
      reason: reason ? String(reason) : '',
      referenceId: referenceId ? String(referenceId) : undefined,
      createdAt: createdAt ? new Date(createdAt).toISOString() : new Date().toISOString(),
      addedBy: req.user.uid
    };
    await db.collection('stock_movements').updateOne(
      { id: movId, shopId: req.user.shopId },
      { $set: doc },
      { upsert: true }
    );
    res.json({ success: true, movement: doc });
  } catch (err) {
    if (err?.code === 11000) {
      return res.status(409).json({ error: 'Stock movement record ID belongs to another shop.' });
    }
    res.status(500).json({ error: err.message });
  }
});

// --- CASH COUNTER / REGISTER SHIFT CLOSINGS ---
router.get('/cash-counter', async (req, res) => {
  try {
    const db = await pool.getDb();
    const rows = pool.stripMongoIds(
      await db.collection('cash_counter_closings')
        .find({ shopId: req.user.shopId })
        .sort({ closedAt: -1 })
        .limit(365)
        .toArray()
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/cash-counter', async (req, res) => {
  try {
    const db = await pool.getDb();
    const {
      id, cashierName, openingCash, cashSales, cashReturns, cashExpenses,
      expectedCash, actualCountedCash, discrepancy, notes, closedAt
    } = req.body;
    const closingId = id || crypto.randomUUID();
    const doc = {
      id: closingId,
      shopId: req.user.shopId,
      cashierName: String(cashierName || req.user.uid || 'Cashier'),
      openingCash: Number(openingCash || 0),
      cashSales: Number(cashSales || 0),
      cashReturns: Number(cashReturns || 0),
      cashExpenses: Number(cashExpenses || 0),
      expectedCash: Number(expectedCash || 0),
      actualCountedCash: Number(actualCountedCash || 0),
      discrepancy: Number(discrepancy || 0),
      notes: notes ? String(notes) : '',
      closedAt: closedAt ? new Date(closedAt).toISOString() : new Date().toISOString(),
      createdBy: req.user.uid
    };
    await db.collection('cash_counter_closings').updateOne(
      { id: closingId, shopId: req.user.shopId },
      { $set: doc },
      { upsert: true }
    );
    res.json({ success: true, closing: doc });
  } catch (err) {
    if (err?.code === 11000) {
      return res.status(409).json({ error: 'Cash counter record ID belongs to another shop.' });
    }
    res.status(500).json({ error: err.message });
  }
});

// --- RECYCLE BIN ---
router.get('/recycle-bin', async (req, res) => {
  try {
    const db = await pool.getDb();
    const shopId = req.user.shopId;
    const filter = { shopId, isDeleted: 1 };

    const [deletedProducts, deletedTransactions, deletedCustomers] = await Promise.all([
      db.collection('products').find(filter, { projection: { _id: 0 } }).sort({ deletedAt: -1, createdAt: -1 }).toArray(),
      db.collection('transactions').find(filter, { projection: { _id: 0 } }).sort({ deletedAt: -1, createdAt: -1 }).limit(200).toArray(),
      db.collection('customers').find(filter, { projection: { _id: 0 } }).sort({ deletedAt: -1, createdAt: -1 }).toArray()
    ]);

    res.json({
      products: deletedProducts.map((p) => ({
        ...p,
        variants: Array.isArray(p.variants) ? p.variants : parseJsonSafe(p.variants, [])
      })),
      transactions: deletedTransactions.map((t) => ({
        ...t,
        items: Array.isArray(t.items) ? t.items : parseJsonSafe(t.items, [])
      })),
      customers: deletedCustomers
    });
  } catch (err) {
    console.error('Recycle Bin list error:', err);
    res.status(500).json({ error: err.message, products: [], transactions: [], customers: [] });
  }
});

router.post('/recycle-bin/restore', async (req, res) => {
  const { type, id } = req.body;
  const shopId = req.user.shopId;
  const collectionMap = {
    product: 'products',
    transaction: 'transactions',
    customer: 'customers'
  };
  const col = collectionMap[type];
  if (!col) return res.status(400).json({ error: 'Invalid restore type' });

  try {
    const db = await pool.getDb();
    await db.collection(col).updateOne(
      { id, shopId },
      { $set: { isDeleted: 0, deletedAt: null } }
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/recycle-bin/purge', async (req, res) => {
  const { type, id } = req.body;
  const shopId = req.user.shopId;
  const collectionMap = {
    product: 'products',
    transaction: 'transactions',
    customer: 'customers'
  };
  const col = collectionMap[type];
  if (!col) return res.status(400).json({ error: 'Invalid purge type' });

  try {
    const db = await pool.getDb();
    await db.collection(col).deleteOne({ id, shopId, isDeleted: 1 });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/recycle-bin/empty', async (req, res) => {
  const shopId = req.user.shopId;
  const filter = { shopId, isDeleted: 1 };
  try {
    const db = await pool.getDb();
    await Promise.all([
      db.collection('products').deleteMany(filter),
      db.collection('transactions').deleteMany(filter),
      db.collection('customers').deleteMany(filter)
    ]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── FULL SHOP BACKUP & SAFE RESTORE (ALL COLLECTIONS) ────────────────────────
router.get('/shop/backup', async (req, res) => {
  try {
    const db = await pool.getDb();
    const payload = await buildShopBackupPayload(db, req.user.shopId);
    res.json(payload);
  } catch (err) {
    console.error('Shop Backup Error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── DAILY AUTOMATIC GOOGLE DRIVE BACKUP (ADMIN ONLY) ─────────────────────────
router.get('/shop/backup/gdrive/config', async (req, res) => {
  if (req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Only Shop Admin can view Google Drive backup settings.' });
  }
  try {
    const db = await pool.getDb();
    const shop = await db.collection('shops').findOne({ shopId: req.user.shopId });
    if (!shop) return res.status(404).json({ error: 'Shop not found' });
    res.json(getSafeDriveConfigResponse(shop));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/shop/backup/gdrive/config', async (req, res) => {
  if (req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Only Shop Admin can configure Google Drive backup.' });
  }
  try {
    const db = await pool.getDb();
    const shop = await db.collection('shops').findOne({ shopId: req.user.shopId });
    if (!shop) return res.status(404).json({ error: 'Shop not found' });

    const { enabled, mode, time, folderName, folderId, webhookUrl, webhookSecret, serviceAccountJson } = req.body;
    const prev = shop.googleDriveBackup || {};
    const cleanMode = mode === 'service_account' ? 'service_account' : 'apps_script';
    const cleanUrl = webhookUrl !== undefined ? String(webhookUrl || '').trim() : (prev.webhookUrl || '');

    if (Boolean(enabled) && cleanMode === 'apps_script' && (!cleanUrl || !cleanUrl.startsWith('https://'))) {
      return res.status(400).json({
        error: 'Please enter a valid Google Apps Script Web App URL starting with https:// before enabling daily backup.'
      });
    }

    let cleanSaJson = prev.serviceAccountJson || null;
    if (serviceAccountJson !== undefined && String(serviceAccountJson || '').trim() !== '') {
      try {
        const parsedSa = JSON.parse(String(serviceAccountJson).trim());
        if (!parsedSa?.client_email || !parsedSa?.private_key) {
          return res.status(400).json({ error: 'Service Account JSON must contain client_email and private_key.' });
        }
        cleanSaJson = JSON.stringify(parsedSa);
      } catch {
        return res.status(400).json({ error: 'Invalid Service Account JSON format.' });
      }
    }

    if (Boolean(enabled) && cleanMode === 'service_account' && !cleanSaJson && !process.env.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON) {
      return res.status(400).json({
        error: 'Please paste your Google Service Account JSON (or configure GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON on Render).'
      });
    }

    const nextCfg = {
      ...prev,
      enabled: Boolean(enabled),
      mode: cleanMode,
      time: normalizeTimeHHMM(time, DEFAULT_BACKUP_TIME),
      folderName: String(folderName || prev.folderName || DEFAULT_FOLDER_NAME).trim().slice(0, 80) || DEFAULT_FOLDER_NAME,
      folderId: folderId !== undefined ? String(folderId || '').trim() : (prev.folderId || ''),
      webhookUrl: cleanUrl,
      webhookSecret:
        webhookSecret !== undefined && String(webhookSecret).trim() !== ''
          ? String(webhookSecret).trim()
          : (prev.webhookSecret || ''),
      serviceAccountJson: cleanSaJson,
      updatedAt: new Date().toISOString()
    };

    await db.collection('shops').updateOne(
      { shopId: req.user.shopId },
      { $set: { googleDriveBackup: nextCfg } }
    );

    res.json({ success: true, config: getSafeDriveConfigResponse({ googleDriveBackup: nextCfg }) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/shop/backup/gdrive/run', async (req, res) => {
  if (req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Only Shop Admin can trigger Google Drive backups.' });
  }
  try {
    const db = await pool.getDb();
    const result = await runDriveBackupForShop(db, req.user.shopId, { trigger: 'manual' });
    const shop = await db.collection('shops').findOne({ shopId: req.user.shopId });
    res.json({ ...result, config: getSafeDriveConfigResponse(shop) });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Google Drive backup failed.' });
  }
});

router.post('/shop/restore', async (req, res) => {
  try {
    const db = await pool.getDb();
    const shopId = req.user.shopId;
    const backup = req.body;
    if (!backup || !backup.data || typeof backup.data !== 'object') {
      return res.status(400).json({ error: 'Invalid backup payload.' });
    }

    const colMappings = [
      { key: 'products', col: 'products' },
      { key: 'customers', col: 'customers' },
      { key: 'transactions', col: 'transactions' },
      { key: 'udhar', col: 'udhar_transactions' },
      { key: 'purchases', col: 'purchases' },
      { key: 'suppliers', col: 'suppliers' },
      { key: 'expenses', col: 'expenses' },
      { key: 'salesReturns', col: 'sales_returns' },
      { key: 'staffMembers', col: 'staff' },
      { key: 'damagedGoods', col: 'damaged_goods' },
      { key: 'stockMovements', col: 'stock_movements' },
      { key: 'cashClosings', col: 'cash_counter_closings' }
    ];

    const restoredCounts = {};
    for (const { key, col } of colMappings) {
      const list = backup.data[key];
      if (!Array.isArray(list) || list.length === 0) {
        restoredCounts[key] = 0;
        continue;
      }

      const ops = list
        .filter((item) => item && typeof item === 'object')
        .map((item) => {
          const docId = item.id || crypto.randomUUID();
          const { _id, ...cleanItem } = item;
          return {
            updateOne: {
              filter: { id: docId, shopId },
              update: {
                $setOnInsert: {
                  ...cleanItem,
                  id: docId,
                  shopId
                }
              },
              upsert: true
            }
          };
        });

      if (ops.length > 0) {
        const result = await db.collection(col).bulkWrite(ops, { ordered: false });
        restoredCounts[key] = Number(result.upsertedCount || 0);
      } else {
        restoredCounts[key] = 0;
      }
    }

    res.json({ success: true, restoredCounts });
  } catch (err) {
    console.error('Shop Restore Error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── DUPLICATE BARCODE MERGER ────────────────────────────────────────────────
router.post('/products/merge-duplicates', async (req, res) => {
  try {
    const db = await pool.getDb();
    const shopId = req.user.shopId;
    const { keepId, removeIds, combineStock = true } = req.body || {};

    if (!keepId || !Array.isArray(removeIds) || removeIds.length === 0) {
      return res.status(400).json({ error: 'keepId and non-empty removeIds are required.' });
    }

    const cleanRemoveIds = removeIds.filter((rid) => rid && rid !== keepId);
    if (cleanRemoveIds.length === 0) {
      return res.status(400).json({ error: 'No duplicate IDs to remove.' });
    }

    const [keepDoc, dupDocs] = await Promise.all([
      db.collection('products').findOne({ id: keepId, shopId, isDeleted: { $ne: 1 } }),
      db.collection('products').find({ id: { $in: cleanRemoveIds }, shopId, isDeleted: { $ne: 1 } }).toArray()
    ]);

    if (!keepDoc) {
      return res.status(404).json({ error: 'Target product to keep was not found.' });
    }

    let finalStock = Math.min(100000, Math.max(0, Number(keepDoc.stock || 0)));
    if (combineStock) {
      for (const d of dupDocs) {
        const s = Number(d.stock || 0);
        if (s > 0 && s <= 100000) {
          finalStock = Math.min(100000, finalStock + s);
        }
      }
    }

    const nowIso = new Date().toISOString();
    await Promise.all([
      db.collection('products').updateOne(
        { id: keepId, shopId },
        { $set: { stock: finalStock } }
      ),
      db.collection('products').updateMany(
        { id: { $in: cleanRemoveIds }, shopId },
        { $set: { isDeleted: 1, deletedAt: nowIso } }
      )
    ]);

    res.json({
      success: true,
      keepId,
      removedCount: dupDocs.length,
      finalStock
    });
  } catch (err) {
    console.error('Merge Duplicates Error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── CASHIER ACTION AUDIT LOGS ──────────────────────────────────────────────
router.get('/audit-logs', async (req, res) => {
  try {
    const db = await pool.getDb();
    const limit = Math.min(500, Math.max(10, Number(req.query.limit || 200)));
    const filter = { shopId: req.user.shopId };
    if (req.query.entityType && req.query.entityType !== 'all') {
      filter.entityType = String(req.query.entityType);
    }
    const rows = pool.stripMongoIds(
      await db.collection('audit_logs').find(filter).sort({ createdAt: -1 }).limit(limit).toArray()
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.checkMissedStaffCheckouts = checkMissedStaffCheckouts;
router.checkAndRunDailyDriveBackups = checkAndRunDailyDriveBackups;
module.exports = router;
