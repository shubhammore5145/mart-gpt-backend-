const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const pool = require('../db');
const { JWT_SECRET, verifyFirebaseIdToken } = require('../middleware/auth');

// Helper to generate unique ID
const generateId = () => Math.random().toString(36).substring(2, 15);

function normalizePermissions(perms) {
  if (Array.isArray(perms)) return perms;
  if (typeof perms === 'string' && perms.trim()) {
    try {
      const parsed = JSON.parse(perms);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

// 1. Sign Up
router.post('/signup', async (req, res) => {
  try {
    const db = await pool.getDb();
    const { email, password, displayName, shopName, ownerName, phone, role, shopId: joinShopId } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const emailRegex = new RegExp(`^${pool.escapeRegex(cleanEmail)}$`, 'i');

    const existing = await db.collection('users').findOne({ email: { $regex: emailRegex } });
    if (existing) {
      return res.status(400).json({ error: 'Email already exists' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const uid = generateId();
    const nowIso = new Date().toISOString();

    if (role === 'cashier' || joinShopId) {
      if (!joinShopId) {
        return res.status(400).json({ error: 'Shop ID is required to join as cashier.' });
      }

      const targetShop = pool.stripMongoId(
        await db.collection('shops').findOne({ shopId: String(joinShopId).trim() })
      );
      if (!targetShop) {
        return res.status(404).json({ error: 'Shop not found. Please enter a valid Shop ID.' });
      }

      const newUser = {
        uid,
        email: cleanEmail,
        password: hashedPassword,
        displayName: displayName || cleanEmail.split('@')[0],
        role: 'cashier',
        shopId: targetShop.shopId,
        permissions: [],
        createdAt: nowIso
      };
      await db.collection('users').insertOne({ ...newUser });

      const token = jwt.sign({ uid, shopId: targetShop.shopId, role: 'cashier' }, JWT_SECRET, { expiresIn: '7d' });
      const { password: _pw, ...safeUser } = newUser;
      res.json({ token, user: safeUser, shop: targetShop });
    } else {
      const shopId = generateId();

      const newShop = {
        shopId,
        name: shopName || 'My Shop',
        ownerName: ownerName || displayName || cleanEmail.split('@')[0],
        phone: phone || '',
        email: cleanEmail,
        plan: 'free',
        settings: { invoicePrefix: 'INV', currency: '₹', taxEnabled: true },
        createdAt: nowIso
      };
      await db.collection('shops').insertOne({ ...newShop });

      const newUser = {
        uid,
        email: cleanEmail,
        password: hashedPassword,
        displayName: displayName || cleanEmail.split('@')[0],
        role: 'admin',
        shopId,
        permissions: [],
        createdAt: nowIso
      };
      await db.collection('users').insertOne({ ...newUser });

      const token = jwt.sign({ uid, shopId, role: 'admin' }, JWT_SECRET, { expiresIn: '7d' });
      const { password: _pw, ...safeUser } = newUser;
      res.json({ token, user: safeUser, shop: newShop });
    }
  } catch (error) {
    console.error('Signup error:', error);
    res.status(500).json({ error: 'Server error during signup' });
  }
});

// 2. Login (Supports Email OR Staff Login ID)
router.post('/login', async (req, res) => {
  try {
    const db = await pool.getDb();
    const { email, loginId, password } = req.body;
    const rawIdentifier = String(loginId || email || '').trim().toLowerCase();
    if (!rawIdentifier || !password) {
      return res.status(400).json({ error: 'Login ID / Email and password are required.' });
    }

    const idRegex = new RegExp(`^${pool.escapeRegex(rawIdentifier)}$`, 'i');
    const userDoc = await db.collection('users').findOne({
      $or: [{ loginId: { $regex: idRegex } }, { email: { $regex: idRegex } }]
    });

    if (!userDoc) {
      return res.status(400).json({ error: 'Invalid Login ID / Email or account not found.' });
    }

    if (!userDoc.password) {
      return res.status(400).json({
        error: 'This account was registered with Google. Please use the "Continue with Google" button.'
      });
    }

    const isMatch = await bcrypt.compare(password, userDoc.password);
    if (!isMatch) {
      return res.status(400).json({ error: 'Incorrect password. Please try again.' });
    }

    const user = pool.stripMongoId(userDoc);
    delete user.password;
    user.permissions = normalizePermissions(user.permissions);
    user.permissionsConfigured = Boolean(user.permissionsConfigured);
    user.loginId = user.loginId || user.email;

    let shop = user.shopId
      ? pool.stripMongoId(await db.collection('shops').findOne({ shopId: user.shopId }))
      : null;

    if (!shop && !user.shopId && user.email) {
      shop = pool.stripMongoId(
        await db.collection('shops').findOne({ email: { $regex: new RegExp(`^${pool.escapeRegex(user.email.trim().toLowerCase())}$`, 'i') } })
      );
      if (shop?.shopId) {
        await db.collection('users').updateOne({ uid: user.uid }, { $set: { shopId: shop.shopId } });
        user.shopId = shop.shopId;
      }
    }

    if (!shop && user.role === 'admin') {
      try {
        const resolvedId = user.shopId || generateId();
        const fallbackShop = {
          shopId: resolvedId,
          name: user.displayName ? `${user.displayName} Store` : 'MartGPT Store',
          ownerName: user.displayName || 'Owner',
          email: user.email,
          plan: 'free',
          settings: { invoicePrefix: 'INV', currency: '₹', taxEnabled: true },
          createdAt: new Date().toISOString()
        };
        await db.collection('shops').insertOne({ ...fallbackShop });
        if (!user.shopId) {
          await db.collection('users').updateOne({ uid: user.uid }, { $set: { shopId: resolvedId } });
          user.shopId = resolvedId;
        }
        shop = fallbackShop;
      } catch (err) {
        console.warn('Fallback shop auto-creation in login:', err.message);
      }
    }

    if (!user.shopId) {
      return res.status(403).json({ error: 'Account is not linked to any shop. Please contact store admin.' });
    }

    // Block inactive staff logins and pull latest staff permissions if linked
    if (user.role !== 'admin') {
      const staffQuery = {
        shopId: user.shopId,
        $or: [
          { uid: user.uid },
          ...(user.staffId ? [{ id: user.staffId }] : [])
        ]
      };
      const staffDoc = await db.collection('staff').findOne(staffQuery);
      if (staffDoc && staffDoc.status === 'inactive') {
        return res.status(403).json({ error: 'Your staff account is inactive. Please contact Shop Admin.' });
      }
      if (staffDoc && !user.staffId) {
        user.staffId = staffDoc.id;
      }
    }

    if (shop && user.role !== 'admin' && shop.attendanceConfig) {
      const { qrToken: _hiddenQr, ...safeAttCfg } = shop.attendanceConfig;
      shop.attendanceConfig = safeAttCfg;
    }

    const token = jwt.sign({ uid: user.uid, shopId: user.shopId, role: user.role }, JWT_SECRET, { expiresIn: '7d' });

    res.json({ token, user, shop });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ error: error.message || 'Server error during login' });
  }
});

// 3. Get Current User Data (Me)
router.get('/me', async (req, res) => {
  try {
    const db = await pool.getDb();
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'No token provided' });
    }

    const token = authHeader.slice(7).trim();
    if (!token || token.startsWith('sb_')) {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, JWT_SECRET);
    } catch {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }

    const uid = decoded?.uid || decoded?.user_id || decoded?.sub;
    const tokenShopId = decoded?.shopId ? String(decoded.shopId).trim() : '';
    if (!uid) {
      return res.status(401).json({ error: 'Invalid token' });
    }

    let userDoc = await db.collection('users').findOne(
      { uid },
      { projection: { _id: 0, password: 0 } }
    );

    if (!userDoc && decoded.isImpersonated && tokenShopId) {
      const targetShop = pool.stripMongoId(await db.collection('shops').findOne({ shopId: tokenShopId }));
      if (targetShop) {
        return res.json({
          user: {
            uid,
            email: targetShop.email || `admin@${tokenShopId}.com`,
            displayName: targetShop.ownerName || targetShop.name || 'Store Owner',
            role: 'admin',
            shopId: targetShop.shopId,
            permissions: []
          },
          shop: targetShop
        });
      }
    }

    if (!userDoc) return res.status(401).json({ error: 'User not found' });

    userDoc.permissions = normalizePermissions(userDoc.permissions);
    userDoc.permissionsConfigured = Boolean(userDoc.permissionsConfigured);
    userDoc.loginId = userDoc.loginId || userDoc.email;

    const targetShopId = userDoc.shopId || tokenShopId;
    if (userDoc.role !== 'admin' && targetShopId) {
      const staffDoc = await db.collection('staff').findOne({
        shopId: targetShopId,
        $or: [{ uid: userDoc.uid }, ...(userDoc.staffId ? [{ id: userDoc.staffId }] : [])]
      });
      if (staffDoc && staffDoc.status === 'inactive') {
        return res.status(403).json({ error: 'Your staff account has been deactivated by Shop Admin.' });
      }
      if (staffDoc && !userDoc.staffId) {
        userDoc.staffId = staffDoc.id;
      }
    }

    const shop = targetShopId
      ? pool.stripMongoId(await db.collection('shops').findOne({ shopId: targetShopId }))
      : null;

    if (shop && userDoc.role !== 'admin' && shop.attendanceConfig) {
      const { qrToken: _hiddenQr, ...safeAttCfg } = shop.attendanceConfig;
      shop.attendanceConfig = safeAttCfg;
    }

    res.json({ user: userDoc, shop: shop || null });
  } catch (error) {
    console.error('Auth error:', error);
    res.status(401).json({ error: 'Invalid token' });
  }
});

// 4. Firebase Auth Sync (Cryptographically verifies Google Firebase ID token)
router.post('/firebase-sync', async (req, res) => {
  try {
    const db = await pool.getDb();
    const { idToken, displayName, role, shopId: joinShopId, shopName, ownerName, phone } = req.body;

    let verified;
    try {
      verified = await verifyFirebaseIdToken(idToken);
    } catch (verifyErr) {
      return res.status(401).json({ error: verifyErr.message || 'Valid Firebase ID token is required' });
    }

    const uid = verified.uid;
    const cleanEmail = verified.email;
    if (!uid || !cleanEmail) {
      return res.status(400).json({ error: 'Verified Firebase UID and email are required' });
    }

    const cleanDisplayName = displayName || verified.name || cleanEmail.split('@')[0];
    const emailRegex = new RegExp(`^${pool.escapeRegex(cleanEmail)}$`, 'i');

    // 1. Check by verified UID first
    let userDoc = await db.collection('users').findOne({ uid });

    // 2. Link by email ONLY if Firebase email ownership is verified (prevents unverified-email takeover)
    if (!userDoc) {
      const byEmail = await db.collection('users').findOne({ email: { $regex: emailRegex } });
      if (byEmail) {
        if (!verified.emailVerified) {
          return res.status(403).json({
            error: 'Account already exists with this email. Please verify your email or log in with your password.'
          });
        }
        userDoc = byEmail;
        try {
          await db.collection('users').updateOne({ _id: byEmail._id }, { $set: { uid } });
          userDoc.uid = uid;
        } catch (e) {
          console.warn('Could not update user UID to Firebase UID:', e.message);
        }
      }
    }

    if (userDoc) {
      const user = pool.stripMongoId(userDoc);
      delete user.password;
      user.permissions = normalizePermissions(user.permissions);

      let shop = pool.stripMongoId(await db.collection('shops').findOne({ shopId: user.shopId }));

      if (!shop && user.role === 'admin') {
        const fallbackShopId = user.shopId || generateId();
        const newShop = {
          shopId: fallbackShopId,
          name: shopName || 'My Kirana Store',
          ownerName: ownerName || cleanDisplayName,
          email: cleanEmail,
          plan: 'free',
          settings: { invoicePrefix: 'INV', currency: '₹', taxEnabled: true },
          createdAt: new Date().toISOString()
        };
        await db.collection('shops').insertOne({ ...newShop });
        if (!user.shopId) {
          await db.collection('users').updateOne({ uid: user.uid }, { $set: { shopId: fallbackShopId } });
          user.shopId = fallbackShopId;
        }
        shop = newShop;
      }

      const token = jwt.sign({ uid: user.uid, shopId: user.shopId, role: user.role }, JWT_SECRET, { expiresIn: '7d' });
      return res.json({ token, user, shop: shop || null });
    }

    // 3. Brand New User
    const nowIso = new Date().toISOString();
    if (role === 'cashier' || joinShopId) {
      const targetShopId = (joinShopId || '').trim();
      if (!targetShopId) {
        return res.status(400).json({ error: 'Shop ID is required to join as cashier.' });
      }
      const targetShop = pool.stripMongoId(await db.collection('shops').findOne({ shopId: targetShopId }));
      if (!targetShop) {
        return res.status(404).json({ error: 'Shop not found with provided Shop ID.' });
      }

      const newUser = {
        uid,
        email: cleanEmail,
        displayName: cleanDisplayName,
        role: 'cashier',
        shopId: targetShop.shopId,
        permissions: [],
        createdAt: nowIso
      };
      await db.collection('users').insertOne({ ...newUser });

      const token = jwt.sign({ uid, shopId: targetShop.shopId, role: 'cashier' }, JWT_SECRET, { expiresIn: '7d' });
      return res.json({ token, user: newUser, shop: targetShop });
    } else {
      const newShopId = generateId();
      const newShop = {
        shopId: newShopId,
        name: shopName || 'My Kirana Store',
        ownerName: ownerName || cleanDisplayName,
        phone: phone || '',
        email: cleanEmail,
        plan: 'free',
        settings: { invoicePrefix: 'INV', currency: '₹', taxEnabled: true },
        createdAt: nowIso
      };
      await db.collection('shops').insertOne({ ...newShop });

      const newUser = {
        uid,
        email: cleanEmail,
        displayName: cleanDisplayName,
        role: 'admin',
        shopId: newShopId,
        permissions: [],
        createdAt: nowIso
      };
      await db.collection('users').insertOne({ ...newUser });

      const token = jwt.sign({ uid, shopId: newShopId, role: 'admin' }, JWT_SECRET, { expiresIn: '7d' });
      return res.json({ token, user: newUser, shop: newShop });
    }
  } catch (error) {
    console.error('Firebase sync error:', error);
    res.status(500).json({ error: error.message || 'Server error during Firebase sync' });
  }
});

module.exports = router;
