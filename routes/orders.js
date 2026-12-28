const express = require('express');
const crypto = require('crypto');
const pool = require('../db');
const { requireAuth } = require('../middleware/auth');

const ALLOWED_STATUSES = [
  'pending',
  'accepted',
  'packing',
  'ready',
  'out_for_delivery',
  'delivered',
  'cancelled'
];

const ALLOWED_TRANSITIONS = {
  pending: ['accepted', 'packing', 'cancelled'],
  accepted: ['packing', 'ready', 'cancelled'],
  packing: ['ready', 'out_for_delivery', 'cancelled'],
  ready: ['out_for_delivery', 'delivered', 'cancelled'],
  out_for_delivery: ['delivered', 'cancelled'],
  delivered: [],
  cancelled: []
};

const DELIVERY_TYPES = ['delivery', 'pickup'];
const PAYMENT_METHODS = ['cod', 'upi', 'udhar', 'online'];
const PAYMENT_STATUSES = ['pending', 'paid', 'failed'];

function normalizePhoneDigits(raw) {
  return String(raw || '').replace(/\D/g, '').slice(-10);
}

function getIstDateKey(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(date);
}

function generateOrderNumber() {
  const datePart = getIstDateKey().replace(/-/g, '');
  const rand = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `ORD-${datePart}-${rand}`;
}

function toSafeMoney(val, fallback = 0) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.round(n * 100) / 100;
}

async function resolveActorName(db, reqUser) {
  const direct = reqUser?.displayName || reqUser?.name;
  if (direct && String(direct).trim()) return String(direct).trim();

  if (reqUser?.uid) {
    try {
      const userDoc = await db.collection('users').findOne(
        { uid: reqUser.uid },
        { projection: { _id: 0, displayName: 1, name: 1, email: 1 } }
      );
      const found = userDoc?.displayName || userDoc?.name || userDoc?.email;
      if (found && String(found).trim()) return String(found).trim();
    } catch {}
  }

  if (reqUser?.email && String(reqUser.email).trim()) return String(reqUser.email).trim();
  return reqUser?.role === 'admin' ? 'Admin' : 'Staff';
}

async function sanitizeOrderItems(db, shopId, rawItems, { enforceCatalogPrices = false } = {}) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return { error: 'Order must contain at least one item.' };
  }
  if (rawItems.length > 200) {
    return { error: 'Too many items in a single order (max 200).' };
  }

  // Batch lookup referenced products so customer_app prices cannot be tampered with
  const productIds = Array.from(
    new Set(rawItems.map((it) => String(it?.productId || '').trim()).filter(Boolean))
  );
  const productMap = new Map();
  if (productIds.length > 0) {
    const prodDocs = await db
      .collection('products')
      .find(
        { shopId, id: { $in: productIds }, isDeleted: { $ne: 1 } },
        { projection: { _id: 0, id: 1, name: 1, unit: 1, sellingPrice: 1, mrp: 1, imageUrl: 1, variants: 1 } }
      )
      .toArray();
    for (const p of prodDocs) {
      productMap.set(p.id, p);
    }
  }

  const items = [];
  for (let i = 0; i < rawItems.length; i++) {
    const it = rawItems[i] || {};
    const productId = it.productId ? String(it.productId).trim() : null;
    const dbProduct = productId ? productMap.get(productId) : null;

    if (enforceCatalogPrices && productId && !dbProduct) {
      return { error: `Product #${i + 1} was not found in this shop's catalog.` };
    }

    const qty = Number(it.qty ?? it.quantity);
    if (!Number.isFinite(qty) || qty <= 0 || qty > 10000) {
      return { error: `Item #${i + 1} has an invalid quantity.` };
    }

    let name = String(it.name || it.productName || dbProduct?.name || '').trim().slice(0, 160);
    let unit = String(it.unit || dbProduct?.unit || 'pcs').trim().slice(0, 24);
    let variantName = it.variantName ? String(it.variantName).trim().slice(0, 60) : null;
    let priceRaw = it.price ?? it.sellingPrice ?? it.unitPrice;
    let price = Number(priceRaw);
    let mrp = it.mrp !== undefined ? toSafeMoney(it.mrp, 0) : undefined;
    let imageUrl = it.imageUrl ? String(it.imageUrl).trim().slice(0, 500) : (dbProduct?.imageUrl || null);

    // Override with authoritative DB sellingPrice for public customer_app orders
    if (enforceCatalogPrices && dbProduct) {
      const matchedVariant = variantName && Array.isArray(dbProduct.variants)
        ? dbProduct.variants.find((v) => String(v.name || '').trim().toLowerCase() === variantName.toLowerCase())
        : null;
      price = Number(matchedVariant ? matchedVariant.sellingPrice : dbProduct.sellingPrice);
      mrp = toSafeMoney(matchedVariant ? matchedVariant.mrp : dbProduct.mrp, price);
      name = String(dbProduct.name || name).trim().slice(0, 160);
      unit = String(matchedVariant?.unit || dbProduct.unit || unit).trim().slice(0, 24);
      if (matchedVariant) variantName = String(matchedVariant.name).trim().slice(0, 60);
    }

    if (!name) {
      return { error: `Item #${i + 1} is missing a product name.` };
    }
    if (!Number.isFinite(price) || price < 0 || price > 1000000) {
      return { error: `Item "${name}" has an invalid price.` };
    }
    if (mrp === undefined) {
      mrp = price;
    }

    const cleanPrice = Math.round(price * 100) / 100;
    const cleanQty = Math.round(qty * 1000) / 1000;
    const itemTotal = Math.round(cleanPrice * cleanQty * 100) / 100;

    items.push({
      productId: dbProduct ? dbProduct.id : productId,
      name,
      unit,
      variantName,
      qty: cleanQty,
      price: cleanPrice,
      mrp,
      total: itemTotal,
      imageUrl
    });
  }

  return { items };
}

async function createOnlineOrderDocument(db, { shopId, payload, source, createdBy }) {
  const shop = await db.collection('shops').findOne(
    { shopId },
    { projection: { shopId: 1, name: 1 } }
  );
  if (!shop) {
    const err = new Error('Shop not found for the given shopId.');
    err.status = 404;
    throw err;
  }

  const isCustomerApp = source !== 'manual';
  const customerName = String(payload.customerName || '').trim().slice(0, 120);
  const customerPhone = String(payload.customerPhone || '').trim().slice(0, 24);
  const phoneDigits = normalizePhoneDigits(customerPhone);

  if (!customerName) {
    const err = new Error('Customer name is required.');
    err.status = 400;
    throw err;
  }
  if (phoneDigits.length < 10) {
    const err = new Error('Please enter a valid 10-digit customer mobile number.');
    err.status = 400;
    throw err;
  }

  const { items, error: itemError } = await sanitizeOrderItems(db, shopId, payload.items, {
    enforceCatalogPrices: isCustomerApp
  });
  if (itemError) {
    const err = new Error(itemError);
    err.status = 400;
    throw err;
  }

  const deliveryType = DELIVERY_TYPES.includes(payload.deliveryType)
    ? payload.deliveryType
    : 'delivery';
  const address = String(payload.address || payload.deliveryAddress || '').trim().slice(0, 400);
  if (deliveryType === 'delivery' && !address) {
    const err = new Error('Delivery address is required for home delivery orders.');
    err.status = 400;
    throw err;
  }

  const paymentMethod = PAYMENT_METHODS.includes(payload.paymentMethod)
    ? payload.paymentMethod
    : 'cod';

  // Never allow public customer_app callers to spoof paymentStatus = 'paid' or arbitrary discounts
  const paymentStatus = !isCustomerApp && PAYMENT_STATUSES.includes(payload.paymentStatus)
    ? payload.paymentStatus
    : 'pending';

  const subtotal = Math.round(items.reduce((sum, it) => sum + it.total, 0) * 100) / 100;
  const discount = isCustomerApp ? 0 : Math.min(subtotal, toSafeMoney(payload.discount, 0));
  const deliveryFee = deliveryType === 'delivery' ? toSafeMoney(payload.deliveryFee, 0) : 0;
  const total = Math.max(0, Math.round((subtotal - discount + deliveryFee) * 100) / 100);

  const nowIso = new Date().toISOString();
  const id = crypto.randomUUID();
  const orderNumber = generateOrderNumber();

  const orderDoc = {
    id,
    orderNumber,
    shopId,
    source: isCustomerApp ? 'customer_app' : 'manual',
    customerId: payload.customerId || null,
    customerName,
    customerPhone,
    customerPhoneDigits: phoneDigits,
    deliveryType,
    address,
    landmark: payload.landmark ? String(payload.landmark).trim().slice(0, 160) : '',
    paymentMethod,
    paymentStatus,
    notes: String(payload.notes || '').trim().slice(0, 500),
    items,
    itemCount: items.length,
    subtotal,
    discount,
    deliveryFee,
    total,
    status: 'pending',
    assignedStaffName: null,
    rejectionReason: null,
    statusHistory: [
      {
        status: 'pending',
        note: isCustomerApp ? 'Order placed by customer via app' : 'Order logged manually',
        byName: createdBy?.name || customerName,
        byRole: createdBy?.role || 'customer',
        at: nowIso
      }
    ],
    dateKey: getIstDateKey(),
    isDeleted: 0,
    createdAt: nowIso,
    updatedAt: nowIso
  };

  await db.collection('online_orders').insertOne(orderDoc);

  // Notify Admin & Staff in-app
  await db.collection('notifications').insertOne({
    id: crypto.randomUUID(),
    shopId,
    title: `New Online Order #${orderNumber}`,
    message: `${customerName} (${phoneDigits}) placed a ${deliveryType} order of ₹${total.toFixed(2)} (${items.length} item${items.length === 1 ? '' : 's'}).`,
    type: 'online_order',
    channel: 'in_app',
    actionUrl: '/orders',
    isRead: 0,
    createdAt: nowIso
  }).catch(() => {});

  return orderDoc;
}

// ── 1. AUTHENTICATED STAFF & ADMIN ROUTER (/api/orders) ──────────────────────
const ordersRouter = express.Router();
ordersRouter.use(requireAuth);

// List online orders for the logged-in shop (both Admin & Staff can view)
ordersRouter.get('/', async (req, res) => {
  try {
    const db = await pool.getDb();
    const shopId = req.user.shopId;
    const baseFilter = { shopId, isDeleted: { $ne: 1 } };

    // Apply date filter to BOTH list AND status pill counts so Today shows Today's counts
    const dateParam = String(req.query.date || '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
      baseFilter.dateKey = dateParam;
    }

    const allForCounts = await db
      .collection('online_orders')
      .find(baseFilter, { projection: { _id: 0, status: 1, total: 1 } })
      .toArray();

    const counts = {
      all: allForCounts.length,
      pending: 0,
      accepted: 0,
      packing: 0,
      ready: 0,
      out_for_delivery: 0,
      delivered: 0,
      cancelled: 0
    };
    let pendingAmount = 0;
    for (const row of allForCounts) {
      if (row.status in counts) counts[row.status] += 1;
      if (row.status === 'pending') pendingAmount += Number(row.total || 0);
    }

    const queryFilter = { ...baseFilter };
    const statusParam = String(req.query.status || 'all').trim();
    if (statusParam && statusParam !== 'all' && ALLOWED_STATUSES.includes(statusParam)) {
      queryFilter.status = statusParam;
    }

    const searchRaw = String(req.query.search || '').trim();
    if (searchRaw) {
      const rx = new RegExp(pool.escapeRegex(searchRaw), 'i');
      queryFilter.$or = [
        { orderNumber: rx },
        { customerName: rx },
        { customerPhone: rx },
        { address: rx },
        { 'items.name': rx }
      ];
    }

    const limit = Math.min(300, Math.max(1, Number(req.query.limit || 150)));
    const rows = pool.stripMongoIds(
      await db
        .collection('online_orders')
        .find(queryFilter)
        .sort({ createdAt: -1 })
        .limit(limit)
        .toArray()
    );

    res.json({
      orders: rows,
      counts,
      pendingAmount: Math.round(pendingAmount * 100) / 100
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Single order detail (strict shopId isolation)
ordersRouter.get('/:id', async (req, res) => {
  try {
    const db = await pool.getDb();
    const order = pool.stripMongoId(
      await db.collection('online_orders').findOne({
        id: req.params.id,
        shopId: req.user.shopId,
        isDeleted: { $ne: 1 }
      })
    );
    if (!order) return res.status(404).json({ error: 'Order not found.' });
    res.json(order);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Manual order creation by Admin or Staff (e.g. phone/WhatsApp order)
ordersRouter.post('/', async (req, res) => {
  try {
    const db = await pool.getDb();
    const actorName = await resolveActorName(db, req.user);
    const orderDoc = await createOnlineOrderDocument(db, {
      shopId: req.user.shopId,
      payload: req.body || {},
      source: 'manual',
      createdBy: {
        name: actorName,
        role: req.user.role || 'staff'
      }
    });
    res.status(201).json(orderDoc);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Update order status (both Admin & Staff can accept/pack/dispatch/deliver/cancel)
ordersRouter.patch('/:id/status', async (req, res) => {
  try {
    const { status, note, assignedStaffName, rejectionReason, paymentStatus } = req.body || {};
    if (!ALLOWED_STATUSES.includes(status)) {
      return res.status(400).json({
        error: `Invalid order status. Allowed: ${ALLOWED_STATUSES.join(', ')}`
      });
    }

    const db = await pool.getDb();
    const order = await db.collection('online_orders').findOne({
      id: req.params.id,
      shopId: req.user.shopId,
      isDeleted: { $ne: 1 }
    });
    if (!order) return res.status(404).json({ error: 'Order not found.' });

    // Validate status transition (allow updating paymentStatus on same status)
    if (status !== order.status) {
      const allowedNext = ALLOWED_TRANSITIONS[order.status] || [];
      if (!allowedNext.includes(status)) {
        return res.status(400).json({
          error: `Cannot change order status from "${order.status}" to "${status}".`
        });
      }
    }

    const nowIso = new Date().toISOString();
    const actorName = await resolveActorName(db, req.user);
    const actorRole = req.user.role || 'staff';
    const historyEntry = {
      status,
      note: String(note || rejectionReason || `Marked as ${status.replace(/_/g, ' ')}`).trim().slice(0, 300),
      byName: actorName,
      byRole: actorRole,
      at: nowIso
    };

    const nextHistory = Array.isArray(order.statusHistory)
      ? [...order.statusHistory, historyEntry]
      : [historyEntry];

    const updates = {
      status,
      updatedAt: nowIso,
      statusHistory: nextHistory
    };
    if (assignedStaffName !== undefined) {
      updates.assignedStaffName = String(assignedStaffName || '').trim().slice(0, 100) || null;
    } else if (['accepted', 'packing', 'out_for_delivery', 'delivered'].includes(status) && !order.assignedStaffName) {
      updates.assignedStaffName = actorName;
    }
    if (status === 'cancelled' && rejectionReason !== undefined) {
      updates.rejectionReason = String(rejectionReason || '').trim().slice(0, 300) || null;
    }
    if (paymentStatus && PAYMENT_STATUSES.includes(paymentStatus)) {
      updates.paymentStatus = paymentStatus;
    } else if (status === 'delivered' && order.paymentMethod === 'cod') {
      updates.paymentStatus = 'paid';
    }

    await db.collection('online_orders').updateOne(
      { id: order.id, shopId: req.user.shopId },
      { $set: updates }
    );

    await db.collection('audit_logs').insertOne({
      id: crypto.randomUUID(),
      shopId: req.user.shopId,
      userId: req.user.uid || null,
      userName: actorName,
      userRole: actorRole,
      action: 'ORDER_STATUS_UPDATED',
      entityType: 'online_order',
      entityId: order.id,
      summary: `Order #${order.orderNumber} changed from ${order.status} → ${status}`,
      details: { previousStatus: order.status, status, note: historyEntry.note },
      createdAt: nowIso
    }).catch(() => {});

    const updated = pool.stripMongoId(
      await db.collection('online_orders').findOne({ id: order.id, shopId: req.user.shopId })
    );
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Soft-delete an order (Admin only)
ordersRouter.delete('/:id', async (req, res) => {
  if (req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Only Shop Admin can delete online orders.' });
  }
  try {
    const db = await pool.getDb();
    const result = await db.collection('online_orders').updateOne(
      { id: req.params.id, shopId: req.user.shopId, isDeleted: { $ne: 1 } },
      { $set: { isDeleted: 1, deletedAt: new Date().toISOString() } }
    );
    if (!result.matchedCount) {
      return res.status(404).json({ error: 'Order not found.' });
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── 2. PUBLIC CUSTOMER APP ROUTER (/api/customer-app) ────────────────────────
const customerAppRouter = express.Router();

// Place an order from the Customer / User App
customerAppRouter.post('/orders', async (req, res) => {
  try {
    const shopId = String(req.body?.shopId || '').trim();
    if (!shopId) {
      return res.status(400).json({ error: 'shopId is required.' });
    }
    const db = await pool.getDb();
    const orderDoc = await createOnlineOrderDocument(db, {
      shopId,
      payload: req.body || {},
      source: 'customer_app',
      createdBy: { name: req.body?.customerName || 'Customer', role: 'customer' }
    });
    res.status(201).json({
      success: true,
      id: orderDoc.id,
      orderNumber: orderDoc.orderNumber,
      status: orderDoc.status,
      total: orderDoc.total,
      createdAt: orderDoc.createdAt
    });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// Check order status from Customer App (requires matching 10-digit phone for privacy)
customerAppRouter.get('/orders/:orderId', async (req, res) => {
  try {
    const phoneDigits = normalizePhoneDigits(req.query.phone);
    if (phoneDigits.length < 10) {
      return res.status(400).json({ error: 'Valid 10-digit phone query parameter is required.' });
    }
    const db = await pool.getDb();
    const order = await db.collection('online_orders').findOne(
      {
        $or: [{ id: req.params.orderId }, { orderNumber: req.params.orderId }],
        customerPhoneDigits: phoneDigits,
        isDeleted: { $ne: 1 }
      },
      {
        projection: {
          _id: 0,
          id: 1,
          orderNumber: 1,
          shopId: 1,
          status: 1,
          deliveryType: 1,
          paymentMethod: 1,
          paymentStatus: 1,
          items: 1,
          subtotal: 1,
          discount: 1,
          deliveryFee: 1,
          total: 1,
          statusHistory: 1,
          rejectionReason: 1,
          createdAt: 1,
          updatedAt: 1
        }
      }
    );
    if (!order) return res.status(404).json({ error: 'Order not found for this phone number.' });
    res.json(order);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Public read-only product catalog for Customer App (no purchase price or supplier cost exposed)
customerAppRouter.get('/catalog/:shopId', async (req, res) => {
  try {
    const shopId = String(req.params.shopId || '').trim();
    if (!shopId) return res.status(400).json({ error: 'shopId is required.' });

    const db = await pool.getDb();
    const shop = await db.collection('shops').findOne(
      { shopId },
      { projection: { _id: 0, shopId: 1, name: 1, phone: 1, address: 1, upiId: 1 } }
    );
    if (!shop) return res.status(404).json({ error: 'Shop not found.' });

    const rawProducts = await db
      .collection('products')
      .find(
        { shopId, isDeleted: { $ne: 1 }, status: { $ne: 'inactive' } },
        {
          projection: {
            _id: 0,
            id: 1,
            name: 1,
            category: 1,
            subcategory: 1,
            brand: 1,
            unit: 1,
            weight: 1,
            size: 1,
            sellingPrice: 1,
            mrp: 1,
            discount: 1,
            stock: 1,
            isLoose: 1,
            imageUrl: 1,
            variants: 1
          }
        }
      )
      .toArray();

    const products = rawProducts.map((p) => ({
      ...p,
      variants: Array.isArray(p.variants)
        ? p.variants.map(({ purchasePrice: _pp, ...safeVar }) => safeVar)
        : undefined
    }));

    res.json({ shop, products });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = {
  ordersRouter,
  customerAppRouter,
  ALLOWED_STATUSES,
  ALLOWED_TRANSITIONS
};
