const path = require('path');
const fs = require('fs');

let sqliteDbInstance = null;
let sqliteInitAttempted = false;

function getDataDir() {
  return process.env.MARTGPT_DATA_DIR || path.join(__dirname, 'data');
}

function getSqlitePath() {
  return path.join(getDataDir(), 'kirana.db');
}

function getBackupDir() {
  return path.join(getDataDir(), 'backups');
}

function openWritableSqlite() {
  if (sqliteDbInstance) return sqliteDbInstance;
  if (sqliteInitAttempted && !sqliteDbInstance) return null;
  sqliteInitAttempted = true;

  try {
    const { DatabaseSync } = require('node:sqlite');
    const dataDir = getDataDir();
    fs.mkdirSync(dataDir, { recursive: true });
    const db = new DatabaseSync(getSqlitePath());
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    ensureSqliteSchema(db);
    sqliteDbInstance = db;
    return db;
  } catch (err) {
    console.warn('[LocalSQLite] Unavailable in this runtime:', err.message);
    return null;
  }
}

function ensureSqliteSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY,
      shopId TEXT,
      name TEXT NOT NULL,
      category TEXT,
      subcategory TEXT,
      brand TEXT,
      manufacturer TEXT,
      description TEXT,
      unit TEXT,
      weight TEXT,
      packaging TEXT,
      size TEXT,
      source TEXT,
      sourceAttribution TEXT,
      isVerified INTEGER DEFAULT 0,
      purchasePrice REAL DEFAULT 0,
      sellingPrice REAL DEFAULT 0,
      wholesalePrice REAL,
      bulkMinQty REAL,
      bulkPrice REAL,
      mrp REAL DEFAULT 0,
      discount REAL DEFAULT 0,
      gst REAL DEFAULT 0,
      hsnCode TEXT,
      stock REAL DEFAULT 0,
      minStock REAL DEFAULT 0,
      maxStock REAL,
      reorderQty REAL,
      rackLocation TEXT,
      sku TEXT,
      barcode TEXT,
      shortCode TEXT,
      isLoose INTEGER DEFAULT 0,
      supplierId TEXT,
      supplierName TEXT,
      batchNumber TEXT,
      mfgDate TEXT,
      expiryDate TEXT,
      status TEXT DEFAULT 'active',
      imageUrl TEXT,
      variants TEXT,
      isDeleted INTEGER DEFAULT 0,
      deletedAt TEXT,
      updatedAt TEXT,
      createdAt TEXT
    );
  `);

  const existingCols = new Set(
    db.prepare('PRAGMA table_info(products)').all().map((r) => r.name)
  );
  const additiveCols = [
    ['subcategory', 'TEXT'],
    ['manufacturer', 'TEXT'],
    ['description', 'TEXT'],
    ['weight', 'TEXT'],
    ['packaging', 'TEXT'],
    ['size', 'TEXT'],
    ['source', 'TEXT'],
    ['sourceAttribution', 'TEXT'],
    ['isVerified', 'INTEGER DEFAULT 0'],
    ['discount', 'REAL DEFAULT 0'],
    ['hsnCode', 'TEXT'],
    ['supplierId', 'TEXT'],
    ['supplierName', 'TEXT'],
    ['batchNumber', 'TEXT'],
    ['mfgDate', 'TEXT'],
    ['status', "TEXT DEFAULT 'active'"],
    ['updatedAt', 'TEXT']
  ];
  for (const [colName, colType] of additiveCols) {
    if (!existingCols.has(colName)) {
      db.exec(`ALTER TABLE products ADD COLUMN ${colName} ${colType};`);
    }
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_products_shop_deleted ON products(shopId, isDeleted);
    CREATE INDEX IF NOT EXISTS idx_products_shop_barcode ON products(shopId, barcode);
    CREATE INDEX IF NOT EXISTS idx_products_shop_category ON products(shopId, category);
    CREATE INDEX IF NOT EXISTS idx_products_shop_brand ON products(shopId, brand);
    CREATE INDEX IF NOT EXISTS idx_products_shop_sku ON products(shopId, sku);

    CREATE TABLE IF NOT EXISTS categories_master (
      id TEXT PRIMARY KEY,
      shopId TEXT NOT NULL,
      name TEXT NOT NULL,
      subcategories TEXT DEFAULT '[]',
      isCustom INTEGER DEFAULT 1,
      createdAt TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_categories_shop ON categories_master(shopId, name);

    CREATE TABLE IF NOT EXISTS external_barcode_cache (
      barcode TEXT PRIMARY KEY,
      source TEXT,
      notFound INTEGER DEFAULT 0,
      payload TEXT,
      cachedAt TEXT
    );

    CREATE TABLE IF NOT EXISTS product_batches (
      id TEXT PRIMARY KEY,
      shopId TEXT NOT NULL,
      productId TEXT NOT NULL,
      batchNumber TEXT,
      mfgDate TEXT,
      expiryDate TEXT,
      qty REAL DEFAULT 0,
      purchasePrice REAL DEFAULT 0,
      createdAt TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_batches_shop_prod ON product_batches(shopId, productId);

    CREATE TABLE IF NOT EXISTS product_history (
      id TEXT PRIMARY KEY,
      shopId TEXT NOT NULL,
      productId TEXT NOT NULL,
      action TEXT,
      source TEXT,
      summary TEXT,
      snapshot TEXT,
      createdAt TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_history_shop_prod ON product_history(shopId, productId, createdAt);
  `);
}

function toSqlParams(doc) {
  return {
    id: String(doc.id || ''),
    shopId: String(doc.shopId || ''),
    name: String(doc.name || ''),
    category: String(doc.category || ''),
    subcategory: String(doc.subcategory || ''),
    brand: String(doc.brand || ''),
    manufacturer: String(doc.manufacturer || ''),
    description: String(doc.description || ''),
    unit: String(doc.unit || 'pcs'),
    weight: String(doc.weight || ''),
    packaging: String(doc.packaging || ''),
    size: String(doc.size || ''),
    source: String(doc.source || 'manual'),
    sourceAttribution: String(doc.sourceAttribution || ''),
    isVerified: doc.isVerified ? 1 : 0,
    purchasePrice: Number(doc.purchasePrice || 0),
    sellingPrice: Number(doc.sellingPrice || 0),
    wholesalePrice: doc.wholesalePrice !== null && doc.wholesalePrice !== undefined ? Number(doc.wholesalePrice) : null,
    bulkMinQty: doc.bulkMinQty !== null && doc.bulkMinQty !== undefined ? Number(doc.bulkMinQty) : null,
    bulkPrice: doc.bulkPrice !== null && doc.bulkPrice !== undefined ? Number(doc.bulkPrice) : null,
    mrp: Number(doc.mrp || 0),
    discount: Number(doc.discount || 0),
    gst: Number(doc.gst || 0),
    hsnCode: String(doc.hsnCode || ''),
    stock: Number(doc.stock || 0),
    minStock: Number(doc.minStock || 0),
    maxStock: doc.maxStock !== null && doc.maxStock !== undefined ? Number(doc.maxStock) : null,
    reorderQty: doc.reorderQty !== null && doc.reorderQty !== undefined ? Number(doc.reorderQty) : null,
    rackLocation: doc.rackLocation ? String(doc.rackLocation) : null,
    sku: String(doc.sku || ''),
    barcode: doc.barcode ? String(doc.barcode) : null,
    shortCode: doc.shortCode ? String(doc.shortCode) : null,
    isLoose: doc.isLoose ? 1 : 0,
    supplierId: doc.supplierId ? String(doc.supplierId) : null,
    supplierName: doc.supplierName ? String(doc.supplierName) : null,
    batchNumber: doc.batchNumber ? String(doc.batchNumber) : null,
    mfgDate: doc.mfgDate ? String(doc.mfgDate) : null,
    expiryDate: doc.expiryDate ? String(doc.expiryDate) : null,
    status: String(doc.status || 'active'),
    imageUrl: doc.imageUrl ? String(doc.imageUrl) : null,
    variants: typeof doc.variants === 'string' ? doc.variants : JSON.stringify(doc.variants || []),
    isDeleted: doc.isDeleted ? 1 : 0,
    deletedAt: doc.deletedAt ? String(doc.deletedAt) : null,
    updatedAt: doc.updatedAt || new Date().toISOString(),
    createdAt: doc.createdAt || new Date().toISOString()
  };
}

const UPSERT_PRODUCT_SQL = `
  INSERT INTO products (
    id, shopId, name, category, subcategory, brand, manufacturer, description,
    unit, weight, packaging, size, source, sourceAttribution, isVerified,
    purchasePrice, sellingPrice, wholesalePrice, bulkMinQty, bulkPrice,
    mrp, discount, gst, hsnCode, stock, minStock, maxStock, reorderQty,
    rackLocation, sku, barcode, shortCode, isLoose, supplierId, supplierName,
    batchNumber, mfgDate, expiryDate, status, imageUrl, variants,
    isDeleted, deletedAt, updatedAt, createdAt
  ) VALUES (
    @id, @shopId, @name, @category, @subcategory, @brand, @manufacturer, @description,
    @unit, @weight, @packaging, @size, @source, @sourceAttribution, @isVerified,
    @purchasePrice, @sellingPrice, @wholesalePrice, @bulkMinQty, @bulkPrice,
    @mrp, @discount, @gst, @hsnCode, @stock, @minStock, @maxStock, @reorderQty,
    @rackLocation, @sku, @barcode, @shortCode, @isLoose, @supplierId, @supplierName,
    @batchNumber, @mfgDate, @expiryDate, @status, @imageUrl, @variants,
    @isDeleted, @deletedAt, @updatedAt, @createdAt
  )
  ON CONFLICT(id) DO UPDATE SET
    name = excluded.name,
    category = excluded.category,
    subcategory = excluded.subcategory,
    brand = excluded.brand,
    manufacturer = excluded.manufacturer,
    description = excluded.description,
    unit = excluded.unit,
    weight = excluded.weight,
    packaging = excluded.packaging,
    size = excluded.size,
    source = excluded.source,
    sourceAttribution = excluded.sourceAttribution,
    isVerified = excluded.isVerified,
    purchasePrice = excluded.purchasePrice,
    sellingPrice = excluded.sellingPrice,
    wholesalePrice = excluded.wholesalePrice,
    bulkMinQty = excluded.bulkMinQty,
    bulkPrice = excluded.bulkPrice,
    mrp = excluded.mrp,
    discount = excluded.discount,
    gst = excluded.gst,
    hsnCode = excluded.hsnCode,
    stock = excluded.stock,
    minStock = excluded.minStock,
    maxStock = excluded.maxStock,
    reorderQty = excluded.reorderQty,
    rackLocation = excluded.rackLocation,
    sku = excluded.sku,
    barcode = excluded.barcode,
    shortCode = excluded.shortCode,
    isLoose = excluded.isLoose,
    supplierId = excluded.supplierId,
    supplierName = excluded.supplierName,
    batchNumber = excluded.batchNumber,
    mfgDate = excluded.mfgDate,
    expiryDate = excluded.expiryDate,
    status = excluded.status,
    imageUrl = excluded.imageUrl,
    variants = excluded.variants,
    isDeleted = excluded.isDeleted,
    deletedAt = excluded.deletedAt,
    updatedAt = excluded.updatedAt
`;

function syncProductToSqlite(doc) {
  const db = openWritableSqlite();
  if (!db || !doc?.id) return false;
  try {
    db.prepare(UPSERT_PRODUCT_SQL).run(toSqlParams(doc));
    return true;
  } catch (err) {
    console.warn('[LocalSQLite] Product mirror skipped:', err.message);
    return false;
  }
}

function bulkSyncProductsToSqlite(docs) {
  const db = openWritableSqlite();
  if (!db || !Array.isArray(docs) || docs.length === 0) return 0;
  const stmt = db.prepare(UPSERT_PRODUCT_SQL);
  let count = 0;
  try {
    db.exec('BEGIN IMMEDIATE;');
    for (const d of docs) {
      if (d?.id) {
        stmt.run(toSqlParams(d));
        count++;
      }
    }
    db.exec('COMMIT;');
    return count;
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch {}
    console.warn('[LocalSQLite] Bulk sync skipped:', err.message);
    return 0;
  }
}

function getExternalCacheSqlite(barcode) {
  const db = openWritableSqlite();
  if (!db || !barcode) return null;
  try {
    const row = db.prepare(
      'SELECT barcode, source, notFound, payload, cachedAt FROM external_barcode_cache WHERE barcode = ?'
    ).get(String(barcode));
    if (!row) return null;
    if (row.notFound) return { barcode: row.barcode, notFound: true };
    const parsed = row.payload ? JSON.parse(row.payload) : null;
    return parsed ? { barcode: row.barcode, source: row.source, product: parsed, notFound: false } : null;
  } catch {
    return null;
  }
}

function upsertExternalCacheSqlite(barcode, source, product, notFound = false) {
  const db = openWritableSqlite();
  if (!db || !barcode) return false;
  try {
    db.prepare(`
      INSERT INTO external_barcode_cache (barcode, source, notFound, payload, cachedAt)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(barcode) DO UPDATE SET
        source = excluded.source,
        notFound = excluded.notFound,
        payload = excluded.payload,
        cachedAt = excluded.cachedAt
    `).run(
      String(barcode),
      String(source || ''),
      notFound ? 1 : 0,
      product ? JSON.stringify(product) : null,
      new Date().toISOString()
    );
    return true;
  } catch {
    return false;
  }
}

function createSqliteBackup() {
  const db = openWritableSqlite();
  if (!db) return null;
  const backupDir = getBackupDir();
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outPath = path.join(backupDir, `kirana_backup_${stamp}.db`);
  try {
    const escapedPath = outPath.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escapedPath}';`);
  } catch {
    fs.copyFileSync(getSqlitePath(), outPath);
  }
  try {
    const files = fs.readdirSync(backupDir)
      .filter((f) => f.endsWith('.db'))
      .sort()
      .reverse();
    for (const stale of files.slice(10)) {
      fs.unlinkSync(path.join(backupDir, stale));
    }
  } catch {}
  return outPath;
}

function readProductsFromSqliteFile(filePath, targetShopId) {
  const { DatabaseSync } = require('node:sqlite');
  const roDb = new DatabaseSync(filePath, { readOnly: true });
  try {
    const hasTable = roDb.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='products'"
    ).get();
    if (!hasTable) {
      throw new Error('Uploaded SQLite database does not contain a "products" table.');
    }
    const rows = roDb.prepare('SELECT * FROM products WHERE COALESCE(isDeleted, 0) = 0').all();
    return rows.map((r) => ({
      name: String(r.name || '').trim(),
      barcode: r.barcode ? String(r.barcode).trim() : '',
      brand: String(r.brand || '').trim(),
      manufacturer: String(r.manufacturer || '').trim(),
      category: String(r.category || 'Other Retail Products').trim(),
      subcategory: String(r.subcategory || '').trim(),
      description: String(r.description || '').trim(),
      unit: String(r.unit || 'pcs').trim(),
      weight: String(r.weight || '').trim(),
      packaging: String(r.packaging || '').trim(),
      size: String(r.size || '').trim(),
      mrp: Number(r.mrp || 0) || 0,
      purchasePrice: Number(r.purchasePrice || 0) || 0,
      sellingPrice: Number(r.sellingPrice || 0) || 0,
      wholesalePrice: r.wholesalePrice ?? null,
      discount: Number(r.discount || 0) || 0,
      gst: Number(r.gst || 0) || 0,
      hsnCode: String(r.hsnCode || '').trim(),
      stock: Number(r.stock || 0) || 0,
      minStock: Number(r.minStock ?? 5) || 0,
      maxStock: r.maxStock ?? null,
      sku: String(r.sku || '').trim(),
      expiryDate: r.expiryDate ? String(r.expiryDate) : '',
      batchNumber: r.batchNumber ? String(r.batchNumber) : '',
      mfgDate: r.mfgDate ? String(r.mfgDate) : '',
      status: String(r.status || 'active'),
      source: 'sqlite_import',
      shopId: targetShopId
    }));
  } finally {
    try { roDb.close(); } catch {}
  }
}

function getSqliteStats() {
  const db = openWritableSqlite();
  if (!db) return { available: false };
  try {
    const prodCount = db.prepare('SELECT COUNT(*) AS c FROM products WHERE COALESCE(isDeleted, 0) = 0').get()?.c || 0;
    const cacheCount = db.prepare('SELECT COUNT(*) AS c FROM external_barcode_cache WHERE COALESCE(notFound, 0) = 0').get()?.c || 0;
    return {
      available: true,
      dbPath: getSqlitePath(),
      productsCount: prodCount,
      cachedBarcodesCount: cacheCount
    };
  } catch (err) {
    return { available: false, error: err.message };
  }
}

module.exports = {
  openWritableSqlite,
  syncProductToSqlite,
  bulkSyncProductsToSqlite,
  getExternalCacheSqlite,
  upsertExternalCacheSqlite,
  createSqliteBackup,
  readProductsFromSqliteFile,
  getSqliteStats,
  getSqlitePath
};
