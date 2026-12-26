const { classifyCategoryAndSub } = require('./categoryCatalog');
const localSqlite = require('../localSqlite');

const USER_AGENT = 'MartGPT-KiranaPOS/1.0 (+https://github.com/shubhammore5145/ultra)';

const SOURCE_REGISTRY = [
  {
    id: 'openfoodfacts',
    name: 'Open Food Facts',
    domain: 'world.openfoodfacts.org',
    license: 'ODbL (Attribution Required, Commercial OK)',
    authRequired: false,
    rateLimitPerMin: 15,
    available: true,
    scope: 'Grocery, Food, Beverages, Sports Nutrition'
  },
  {
    id: 'nih_dsld',
    name: 'NIH DSLD (Gym & Supplements)',
    domain: 'api.ods.od.nih.gov',
    license: 'CC0 1.0 Public Domain (Attribution Requested, Commercial OK)',
    authRequired: false,
    rateLimitPerMin: 60,
    available: true,
    scope: 'Whey Protein, Creatine, Pre-Workout, BCAAs, Multivitamins, Protein Bars'
  },
  {
    id: 'openbeautyfacts',
    name: 'Open Beauty Facts',
    domain: 'world.openbeautyfacts.org',
    license: 'ODbL (Attribution Required, Commercial OK)',
    authRequired: false,
    rateLimitPerMin: 15,
    available: true,
    scope: 'Personal Care, Cosmetics, Shampoo, Skin/Hair/Oral Care'
  },
  {
    id: 'openproductsfacts',
    name: 'Open Products Facts',
    domain: 'world.openproductsfacts.org',
    license: 'ODbL (Attribution Required, Commercial OK)',
    authRequired: false,
    rateLimitPerMin: 15,
    available: true,
    scope: 'Household, Gym Accessories/Shakers, Electronics, Stationery, Tools'
  },
  {
    id: 'openpetfoodfacts',
    name: 'Open Pet Food Facts',
    domain: 'world.openpetfoodfacts.org',
    license: 'ODbL (Attribution Required, Commercial OK)',
    authRequired: false,
    rateLimitPerMin: 15,
    available: true,
    scope: 'Dog Food, Cat Food, Pet Nutrition'
  },
  {
    id: 'gs1_datakart',
    name: 'GS1 India DataKart',
    domain: 'gs1india.org',
    license: 'Commercial Gated API (Subscription & Credentials Required)',
    authRequired: true,
    rateLimitPerMin: null,
    available: Boolean(process.env.GS1_DATAKART_API_URL && process.env.GS1_DATAKART_API_KEY),
    scope: 'Indian Brand-Verified GTIN Master (Requires GS1 Credentials)'
  },
  {
    id: 'openmrp',
    name: 'OpenMRP (openmrp.in)',
    domain: 'openmrp.in',
    license: 'Unavailable / Domain Parked (/lander)',
    authRequired: false,
    rateLimitPerMin: 0,
    available: false,
    scope: 'Not integrated — verified unavailable public API'
  }
];

const inFlightBarcodes = new Map();
const searchCache = new Map(); // key -> { expiresAt, items, sources }
const rateWindows = new Map(); // `${shopId}:${sourceId}` -> { count, resetAt }

function checkSourceLimit(shopId, sourceId, maxPerMin = 20) {
  const now = Date.now();
  const key = `${shopId || 'global'}:${sourceId}`;
  let entry = rateWindows.get(key);
  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + 60 * 1000 };
  }
  entry.count += 1;
  rateWindows.set(key, entry);
  return entry.count <= maxPerMin;
}

function normalizeBarcodeDigits(raw) {
  return String(raw || '').replace(/[\s-]+/g, '').trim();
}

function parseWeightUnit(quantityStr = '', prodQty, prodUnit) {
  const qStr = String(quantityStr || '').trim();
  const raw = `${qStr} ${prodQty || ''}${prodUnit || ''}`.toLowerCase();
  let unit = 'pcs';
  if (/\bkg\b|\bkilogram/.test(raw)) unit = 'kg';
  else if (/\bgm\b|\bg\b|\bgram/.test(raw)) unit = 'gm';
  else if (/\bltr\b|\bl\b|\blitre|\bliter/.test(raw)) unit = 'ltr';
  else if (/\bml\b|\bmillilit/.test(raw)) unit = 'ml';
  else if (/\bpkt\b|\bpack|\bsachet|\bpouch/.test(raw)) unit = 'pkt';
  else if (/\bbox\b/.test(raw)) unit = 'box';
  else if (/\bcap|\btab|\bsoftgel/.test(raw)) unit = 'pcs';
  const weight = qStr || (prodQty ? `${prodQty}${prodUnit ? ' ' + prodUnit : ''}` : '');
  return { unit, weight: weight.trim() };
}

function mapOpenFactsProduct(barcode, p, sourceId, sourceDomain, attribution) {
  if (!p || typeof p !== 'object') return null;
  const rawName = p.product_name_en || p.product_name || p.generic_name || p.generic_name_en || '';
  const name = String(rawName).trim();
  const brandsArr = Array.isArray(p.brands) ? p.brands : String(p.brands || '').split(',');
  const firstBrand = String(brandsArr[0] || '').replace(/^[a-z]{2}:/i, '').trim();
  const categoriesText = Array.isArray(p.categories) ? p.categories.join(', ') : String(p.categories || '');
  const tagsArr = Array.isArray(p.categories_tags) ? p.categories_tags : [];
  const { unit, weight } = parseWeightUnit(p.quantity || p.serving_size, p.product_quantity || p.serving_quantity, p.product_quantity_unit || p.serving_quantity_unit);
  const packaging = String(p.packaging || '').trim();
  const imageUrl = String(p.image_front_url || p.image_url || p.image_front_small_url || p.image_small_url || '').trim();
  const resolvedName = name || (firstBrand ? `${firstBrand} ${weight}`.trim() : '');
  if (!resolvedName) return null;

  const { category, subcategory } = classifyCategoryAndSub(
    `${resolvedName} ${categoriesText} ${tagsArr.join(' ')}`,
    sourceId
  );

  const numericMrp = Number(p.mrp);
  return {
    barcode: normalizeBarcodeDigits(p.code || barcode),
    name: resolvedName,
    brand: firstBrand,
    manufacturer: firstBrand,
    category,
    subcategory,
    description: String(p.generic_name_en || p.generic_name || p.ingredients_text_en || '').slice(0, 280).trim(),
    unit,
    weight,
    size: String(p.serving_size || '').trim(),
    packaging,
    imageUrl,
    mrp: numericMrp > 0 ? numericMrp : null,
    source: sourceId,
    sourceAttribution: attribution,
    isVerified: Boolean(p.completeness && Number(p.completeness) >= 0.5)
  };
}

async function fetchOpenFactsByBarcode(baseUrl, sourceId, attribution, barcode, shopId) {
  if (!checkSourceLimit(shopId, sourceId, 15)) {
    const err = new Error(`${attribution} rate limit exceeded`);
    err.statusCode = 429;
    throw err;
  }
  const fields = [
    'code', 'product_name', 'product_name_en', 'generic_name',
    'brands', 'categories', 'categories_tags', 'completeness',
    'quantity', 'product_quantity', 'product_quantity_unit',
    'serving_size', 'packaging', 'image_front_url', 'image_url', 'image_small_url'
  ].join(',');
  const url = `${baseUrl}/api/v2/product/${encodeURIComponent(barcode)}.json?fields=${fields}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(5500)
  });
  if (res.status === 429) {
    const err = new Error(`${attribution} HTTP 429`);
    err.statusCode = 429;
    throw err;
  }
  if (res.status === 404 || !res.ok) return null;
  const json = await res.json();
  if (!json || json.status === 0 || !json.product) return null;
  return mapOpenFactsProduct(barcode, json.product, sourceId, baseUrl, attribution);
}

function mapDsldLabelToCandidate(label, fallbackBarcode = '') {
  if (!label || typeof label !== 'object') return null;
  const fullName = String(label.fullName || '').trim();
  if (!fullName) return null;
  const brandName = String(label.brandName || '').trim();
  const net = Array.isArray(label.netContents) && label.netContents[0] ? label.netContents[0] : null;
  const weight = net?.display || (net?.quantity ? `${net.quantity} ${net.unit || ''}`.trim() : '');
  const { unit } = parseWeightUnit(weight, net?.quantity, net?.unit);
  const rawBarcode = normalizeBarcodeDigits(label.upcSku || fallbackBarcode);
  const { category, subcategory } = classifyCategoryAndSub(`${fullName} ${brandName}`, 'nih_dsld');

  let imageUrl = '';
  if (label.thumbnail && String(label.thumbnail).trim()) {
    const th = String(label.thumbnail).trim();
    imageUrl = th.startsWith('http') ? th : `https://api.ods.od.nih.gov/dsld/v9/thumbnail/${encodeURIComponent(th)}`;
  }

  return {
    barcode: rawBarcode,
    name: fullName,
    brand: brandName,
    manufacturer: brandName,
    category,
    subcategory,
    description: label.productType?.langualCodeDescription
      ? `${label.productType.langualCodeDescription}${label.servingsPerContainer ? ` • ${label.servingsPerContainer} servings` : ''}`
      : 'Gym & Sports Nutrition Supplement (NIH DSLD)',
    unit,
    weight,
    size: label.servingsPerContainer ? `${label.servingsPerContainer} servings` : '',
    packaging: label.physicalState?.langualCodeDescription || '',
    imageUrl,
    mrp: null,
    source: 'nih_dsld',
    sourceAttribution: 'NIH Office of Dietary Supplements (DSLD)',
    isVerified: true
  };
}

async function fetchNihDsldByBarcode(barcode, shopId) {
  if (!checkSourceLimit(shopId, 'nih_dsld', 45)) return null;
  const cleanDigits = normalizeBarcodeDigits(barcode);
  if (cleanDigits.length < 8) return null;

  const res = await fetch(
    `https://api.ods.od.nih.gov/dsld/v9/search-filter?q=${encodeURIComponent(cleanDigits)}&size=5`,
    { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }, signal: AbortSignal.timeout(5500) }
  );
  if (!res.ok) return null;
  const json = await res.json();
  const hits = Array.isArray(json?.hits) ? json.hits : [];
  for (const h of hits.slice(0, 3)) {
    const id = h._id;
    if (!id) continue;
    const lblRes = await fetch(`https://api.ods.od.nih.gov/dsld/v9/label/${encodeURIComponent(id)}`, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      signal: AbortSignal.timeout(4500)
    });
    if (!lblRes.ok) continue;
    const lbl = await lblRes.json();
    const lblUpc = normalizeBarcodeDigits(lbl?.upcSku || '');
    if (lblUpc && (lblUpc === cleanDigits || lblUpc.endsWith(cleanDigits) || cleanDigits.endsWith(lblUpc))) {
      return mapDsldLabelToCandidate(lbl, cleanDigits);
    }
  }
  return null;
}

async function fetchGs1DatakartIfConfigured(barcode) {
  const endpoint = process.env.GS1_DATAKART_API_URL;
  const apiKey = process.env.GS1_DATAKART_API_KEY;
  if (!endpoint || !apiKey) return null;

  try {
    const url = `${endpoint.replace(/\/$/, '')}/${encodeURIComponent(barcode)}`;
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Authorization: `Bearer ${apiKey}`, 'x-api-key': apiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data?.name) return null;
    const { category, subcategory } = classifyCategoryAndSub(`${data.name} ${data.category || ''}`, 'gs1_datakart');
    return {
      barcode,
      name: String(data.name).trim(),
      brand: String(data.brand || '').trim(),
      manufacturer: String(data.manufacturer || data.brand || '').trim(),
      category: data.category || category,
      subcategory: data.subcategory || subcategory,
      description: String(data.description || '').trim(),
      unit: String(data.unit || 'pcs').trim(),
      weight: String(data.weight || '').trim(),
      packaging: String(data.packaging || '').trim(),
      imageUrl: String(data.imageUrl || '').trim(),
      mrp: Number(data.mrp) > 0 ? Number(data.mrp) : null,
      source: 'gs1_datakart',
      sourceAttribution: 'GS1 India DataKart (Verified Manufacturer)',
      isVerified: true
    };
  } catch {
    return null;
  }
}

async function lookupUniversalBarcode(db, rawBarcode, shopId, categoryHint = '') {
  const barcode = normalizeBarcodeDigits(rawBarcode);
  if (!barcode) return { found: false, error: 'Invalid barcode' };

  // 1. Check Mongo cache first
  const mongoCached = await db.collection('external_barcode_cache').findOne(
    { barcode },
    { projection: { _id: 0 } }
  );
  if (mongoCached?.product) {
    return { found: true, source: mongoCached.product.source || 'cache', cached: true, product: mongoCached.product };
  }
  if (mongoCached?.notFound) {
    return { found: false, source: 'cache', cached: true, error: 'Product not found in connected product databases.' };
  }

  // 2. Check local SQLite cache if available
  const sqliteCached = localSqlite.getExternalCacheSqlite(barcode);
  if (sqliteCached?.product) {
    return { found: true, source: sqliteCached.source || 'sqlite_cache', cached: true, product: sqliteCached.product };
  }

  if (inFlightBarcodes.has(barcode)) {
    return inFlightBarcodes.get(barcode);
  }

  const job = (async () => {
    let candidate = null;
    let rateLimited = false;

    // Optional verified commercial GS1 adapter first if user supplied official keys
    candidate = await fetchGs1DatakartIfConfigured(barcode);

    // Priority route depending on hint (Gym/Fitness vs Personal Care vs Household/Pet vs Food)
    if (!candidate && /gym|fitness|supplement|protein|creatine/i.test(categoryHint)) {
      candidate = await fetchNihDsldByBarcode(barcode, shopId);
    }

    if (!candidate) {
      try {
        candidate = await fetchOpenFactsByBarcode(
          'https://world.openfoodfacts.org',
          'openfoodfacts',
          'Open Food Facts (ODbL)',
          barcode,
          shopId
        );
      } catch (e) {
        if (e.statusCode === 429) rateLimited = true;
      }
    }

    // Fan out on 404 miss to Beauty, Products, Pet Food, and NIH DSLD Gym DB
    if (!candidate) {
      const fallbacks = await Promise.allSettled([
        fetchOpenFactsByBarcode('https://world.openbeautyfacts.org', 'openbeautyfacts', 'Open Beauty Facts (ODbL)', barcode, shopId),
        fetchOpenFactsByBarcode('https://world.openproductsfacts.org', 'openproductsfacts', 'Open Products Facts (ODbL)', barcode, shopId),
        fetchOpenFactsByBarcode('https://world.openpetfoodfacts.org', 'openpetfoodfacts', 'Open Pet Food Facts (ODbL)', barcode, shopId),
        fetchNihDsldByBarcode(barcode, shopId)
      ]);
      for (const r of fallbacks) {
        if (r.status === 'fulfilled' && r.value) {
          candidate = r.value;
          break;
        }
        if (r.status === 'rejected' && r.reason?.statusCode === 429) {
          rateLimited = true;
        }
      }
    }

    if (!candidate) {
      if (rateLimited) {
        const err = new Error('External product lookup rate limit reached. Please try again in a moment.');
        err.statusCode = 429;
        throw err;
      }
      await db.collection('external_barcode_cache').updateOne(
        { barcode },
        { $set: { barcode, notFound: true, cachedAt: new Date() } },
        { upsert: true }
      ).catch(() => {});
      localSqlite.upsertExternalCacheSqlite(barcode, 'none', null, true);
      return { found: false, source: 'multi_source', error: 'Product not found across Food, Beauty, Products, Pet & Gym DSLD databases.' };
    }

    await db.collection('external_barcode_cache').updateOne(
      { barcode },
      { $set: { barcode, notFound: false, product: candidate, cachedAt: new Date() } },
      { upsert: true }
    ).catch(() => {});
    localSqlite.upsertExternalCacheSqlite(barcode, candidate.source, candidate, false);

    return { found: true, source: candidate.source, product: candidate };
  })();

  inFlightBarcodes.set(barcode, job);
  try {
    return await job;
  } finally {
    inFlightBarcodes.delete(barcode);
  }
}

async function searchOpenFoodFactsSearchApi(query, shopId) {
  if (!checkSourceLimit(shopId, 'openfoodfacts_search', 12)) return [];
  try {
    const res = await fetch(
      `https://search.openfoodfacts.org/search?q=${encodeURIComponent(query)}&page_size=10`,
      { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }, signal: AbortSignal.timeout(5500) }
    );
    if (!res.ok) return [];
    const json = await res.json();
    const hits = Array.isArray(json?.hits) ? json.hits : [];
    return hits
      .map((h) => mapOpenFactsProduct(h.code || '', h, 'openfoodfacts', 'https://world.openfoodfacts.org', 'Open Food Facts (ODbL)'))
      .filter((x) => x && x.name && x.barcode);
  } catch {
    return [];
  }
}

async function searchSisterOpenFacts(baseUrl, sourceId, attribution, query, shopId) {
  if (!checkSourceLimit(shopId, sourceId, 12)) return [];
  try {
    const fields = 'code,product_name,product_name_en,generic_name,brands,categories,categories_tags,quantity,product_quantity,product_quantity_unit,packaging,image_front_url,image_url,image_small_url,completeness';
    const res = await fetch(
      `${baseUrl}/cgi/search.pl?search_terms=${encodeURIComponent(query)}&search_simple=1&action=process&json=1&page_size=8&lc=en&fields=${fields}`,
      { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }, signal: AbortSignal.timeout(5500) }
    );
    if (!res.ok) return [];
    const json = await res.json();
    const list = Array.isArray(json?.products) ? json.products : [];
    return list
      .map((p) => mapOpenFactsProduct(p.code || '', p, sourceId, baseUrl, attribution))
      .filter((x) => x && x.name && x.barcode);
  } catch {
    return [];
  }
}

async function searchNihDsldGymCatalog(query, shopId) {
  if (!checkSourceLimit(shopId, 'nih_dsld_search', 45)) return [];
  try {
    const res = await fetch(
      `https://api.ods.od.nih.gov/dsld/v9/search-filter?q=${encodeURIComponent(query)}&size=8`,
      { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }, signal: AbortSignal.timeout(5500) }
    );
    if (!res.ok) return [];
    const json = await res.json();
    const hits = Array.isArray(json?.hits) ? json.hits : [];
    const results = [];
    // Resolve up to 5 top DSLD label metadata in parallel for real UPC barcodes & servings
    const labelJobs = hits.slice(0, 5).map(async (h) => {
      try {
        const lr = await fetch(`https://api.ods.od.nih.gov/dsld/v9/label/${encodeURIComponent(h._id)}`, {
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
          signal: AbortSignal.timeout(4000)
        });
        if (lr.ok) {
          const lbl = await lr.json();
          const cand = mapDsldLabelToCandidate(lbl);
          if (cand) return cand;
        }
      } catch {}
      return mapDsldLabelToCandidate({ ...h._source, id: h._id });
    });
    const resolved = await Promise.all(labelJobs);
    for (const r of resolved) {
      if (r && r.name) results.push(r);
    }
    return results;
  } catch {
    return [];
  }
}

async function searchUniversalCatalog(query, shopId, scope = 'all') {
  const cleanQ = String(query || '').trim();
  if (cleanQ.length < 2) return { items: [], sourcesQueried: [] };

  const cacheKey = `${scope}:${cleanQ.toLowerCase()}`;
  const cached = searchCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { items: cached.items, sourcesQueried: cached.sourcesQueried, cached: true };
  }

  const isGymQuery =
    scope === 'gym' ||
    /whey|creatine|protein|pre.?workout|bcaa|gainer|vitamin|shaker|dumbbell|gym|yoga|fitness|supplement|glutamine|omega/i.test(cleanQ);

  const tasks = [];
  const sourcesQueried = [];

  if (scope === 'all' || scope === 'food' || scope === 'gym') {
    sourcesQueried.push('openfoodfacts');
    tasks.push(searchOpenFoodFactsSearchApi(cleanQ, shopId));
  }
  if (scope === 'gym' || isGymQuery || scope === 'all') {
    sourcesQueried.push('nih_dsld');
    tasks.push(searchNihDsldGymCatalog(cleanQ, shopId));
  }
  if (scope === 'beauty' || (scope === 'all' && !isGymQuery)) {
    sourcesQueried.push('openbeautyfacts');
    tasks.push(searchSisterOpenFacts('https://world.openbeautyfacts.org', 'openbeautyfacts', 'Open Beauty Facts (ODbL)', cleanQ, shopId));
  }
  if (scope === 'household' || scope === 'gym' || scope === 'all') {
    sourcesQueried.push('openproductsfacts');
    tasks.push(searchSisterOpenFacts('https://world.openproductsfacts.org', 'openproductsfacts', 'Open Products Facts (ODbL)', cleanQ, shopId));
  }
  if (scope === 'pet' || /dog|cat|pet|puppy|kitten|pedigree|whiskas/i.test(cleanQ)) {
    sourcesQueried.push('openpetfoodfacts');
    tasks.push(searchSisterOpenFacts('https://world.openpetfoodfacts.org', 'openpetfoodfacts', 'Open Pet Food Facts (ODbL)', cleanQ, shopId));
  }

  const settled = await Promise.allSettled(tasks);
  const combined = [];
  const seenKey = new Set();

  for (const s of settled) {
    if (s.status !== 'fulfilled' || !Array.isArray(s.value)) continue;
    for (const item of s.value) {
      const k = item.barcode ? `${item.source}:${item.barcode}` : `${item.source}:${item.name.toLowerCase()}`;
      if (!seenKey.has(k)) {
        seenKey.add(k);
        combined.push(item);
      }
    }
  }

  searchCache.set(cacheKey, {
    expiresAt: Date.now() + 10 * 60 * 1000,
    items: combined.slice(0, 30),
    sourcesQueried
  });

  return { items: combined.slice(0, 30), sourcesQueried, cached: false };
}

module.exports = {
  SOURCE_REGISTRY,
  lookupUniversalBarcode,
  searchUniversalCatalog
};
