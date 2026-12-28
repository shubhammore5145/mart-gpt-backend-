const crypto = require('crypto');

const DEFAULT_BACKUP_TIME = '22:00';
const DEFAULT_FOLDER_NAME = 'MartGPT Backups';

function getIstParts(date = new Date()) {
  const dateKey = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(date);
  const hhmm = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(date);
  return { dateKey, hhmm };
}

function normalizeTimeHHMM(raw, fallback = DEFAULT_BACKUP_TIME) {
  const s = String(raw || '').trim();
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(s) ? s : fallback;
}

function sanitizeFileSlug(name) {
  return String(name || 'Shop')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40) || 'Shop';
}

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

async function buildShopBackupPayload(db, shopId) {
  const filter = { shopId };
  const [
    shopDoc,
    products,
    customers,
    transactions,
    udhar,
    purchases,
    suppliers,
    expenses,
    salesReturns,
    staffMembers,
    staffAttendance,
    staffSalaryPayments,
    damagedGoods,
    stockMovements,
    cashClosings,
    onlineOrders
  ] = await Promise.all([
    db.collection('shops').findOne({ shopId }, { projection: { _id: 0 } }),
    db.collection('products').find({ shopId, isDeleted: { $ne: 1 } }, { projection: { _id: 0 } }).toArray(),
    db.collection('customers').find({ shopId, isDeleted: { $ne: 1 } }, { projection: { _id: 0 } }).toArray(),
    db.collection('transactions').find({ shopId, isDeleted: { $ne: 1 } }, { projection: { _id: 0 } }).sort({ createdAt: -1 }).toArray(),
    db.collection('udhar_transactions').find(filter, { projection: { _id: 0 } }).toArray(),
    db.collection('purchases').find(filter, { projection: { _id: 0 } }).toArray(),
    db.collection('suppliers').find(filter, { projection: { _id: 0 } }).toArray(),
    db.collection('expenses').find(filter, { projection: { _id: 0 } }).toArray(),
    db.collection('sales_returns').find(filter, { projection: { _id: 0 } }).toArray(),
    db.collection('staff').find(filter, { projection: { _id: 0 } }).toArray(),
    db.collection('staff_attendance').find(filter, { projection: { _id: 0 } }).toArray(),
    db.collection('staff_salary_payments').find(filter, { projection: { _id: 0 } }).toArray(),
    db.collection('damaged_goods').find(filter, { projection: { _id: 0 } }).toArray(),
    db.collection('stock_movements').find(filter, { projection: { _id: 0 } }).toArray(),
    db.collection('cash_counter_closings').find(filter, { projection: { _id: 0 } }).toArray(),
    db.collection('online_orders').find({ shopId, isDeleted: { $ne: 1 } }, { projection: { _id: 0 } }).toArray()
  ]);

  // Never include internal Drive webhook secrets or QR tokens inside exported backup JSON
  let safeShopInfo = shopDoc ? { ...shopDoc } : null;
  if (safeShopInfo?.attendanceConfig) {
    const { qrToken: _hiddenQr, ...safeAttendance } = safeShopInfo.attendanceConfig;
    safeShopInfo.attendanceConfig = safeAttendance;
  }
  if (safeShopInfo?.googleDriveBackup) {
    const { webhookSecret: _ws, serviceAccountJson: _sa, ...safeDrive } = safeShopInfo.googleDriveBackup;
    safeShopInfo.googleDriveBackup = safeDrive;
  }

  return {
    version: '2.1',
    exportedAt: new Date().toISOString(),
    shopId,
    shopInfo: safeShopInfo,
    counts: {
      products: products.length,
      customers: customers.length,
      transactions: transactions.length,
      udhar: udhar.length,
      purchases: purchases.length,
      suppliers: suppliers.length,
      expenses: expenses.length,
      salesReturns: salesReturns.length,
      staffMembers: staffMembers.length,
      staffAttendance: staffAttendance.length,
      staffSalaryPayments: staffSalaryPayments.length,
      damagedGoods: damagedGoods.length,
      stockMovements: stockMovements.length,
      cashClosings: cashClosings.length,
      onlineOrders: onlineOrders.length
    },
    data: {
      products,
      customers,
      transactions,
      udhar,
      purchases,
      suppliers,
      expenses,
      salesReturns,
      staffMembers,
      staffAttendance,
      staffSalaryPayments,
      damagedGoods,
      stockMovements,
      cashClosings,
      onlineOrders
    }
  };
}

async function uploadViaAppsScript({ webhookUrl, webhookSecret, folderName, fileName, jsonContent }) {
  const cleanUrl = String(webhookUrl || '').trim();
  if (!cleanUrl || !cleanUrl.startsWith('https://')) {
    throw new Error('Google Apps Script Web App URL must start with https://');
  }

  const res = await fetch(cleanUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    redirect: 'follow',
    signal: AbortSignal.timeout(30000),
    body: JSON.stringify({
      secret: webhookSecret || '',
      folderName: folderName || DEFAULT_FOLDER_NAME,
      fileName,
      mimeType: 'application/json',
      content: jsonContent
    })
  });

  const text = await res.text();
  let parsed = {};
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`Google Apps Script returned HTTP ${res.status} (expected JSON response). Ensure Web App access is set to "Anyone".`);
  }

  if (!res.ok || parsed.ok === false || parsed.error) {
    throw new Error(parsed.error || `Google Drive upload failed (HTTP ${res.status}).`);
  }

  return {
    fileId: parsed.fileId || null,
    fileUrl: parsed.fileUrl || (parsed.fileId ? `https://drive.google.com/file/d/${parsed.fileId}/view` : null),
    fileName: parsed.fileName || fileName
  };
}

async function getServiceAccountAccessToken(serviceAccount) {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claimSet = base64UrlEncode(
    JSON.stringify({
      iss: serviceAccount.client_email,
      scope: 'https://www.googleapis.com/auth/drive.file',
      aud: 'https://oauth2.googleapis.com/token',
      exp: nowSec + 3600,
      iat: nowSec
    })
  );

  const signingInput = `${header}.${claimSet}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = base64UrlEncode(signer.sign(serviceAccount.private_key));
  const assertion = `${signingInput}.${signature}`;

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    signal: AbortSignal.timeout(15000),
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion
    }).toString()
  });

  const tokenJson = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokenJson.access_token) {
    throw new Error(tokenJson.error_description || tokenJson.error || 'Failed to authenticate Google Service Account.');
  }
  return tokenJson.access_token;
}

async function uploadViaServiceAccount({ folderId, fileName, jsonContent, serviceAccountJsonRaw }) {
  const raw = serviceAccountJsonRaw || process.env.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON || '';
  if (!raw) {
    throw new Error('Google Service Account JSON is not configured. Add it in Render env GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON or switch to Apps Script mode.');
  }

  let sa;
  try {
    sa = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    throw new Error('Invalid Google Service Account JSON.');
  }
  if (!sa?.client_email || !sa?.private_key) {
    throw new Error('Service Account JSON must include client_email and private_key.');
  }

  const accessToken = await getServiceAccountAccessToken(sa);
  const metadata = {
    name: fileName,
    mimeType: 'application/json',
    ...(folderId ? { parents: [String(folderId).trim()] } : {})
  };

  const boundary = `martgpt_${Date.now().toString(16)}`;
  const multipartBody = [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    JSON.stringify(metadata),
    `--${boundary}`,
    'Content-Type: application/json',
    '',
    jsonContent,
    `--${boundary}--`,
    ''
  ].join('\r\n');

  const uploadRes = await fetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': `multipart/related; boundary=${boundary}`
      },
      signal: AbortSignal.timeout(30000),
      body: multipartBody
    }
  );

  const uploaded = await uploadRes.json().catch(() => ({}));
  if (!uploadRes.ok || !uploaded.id) {
    throw new Error(uploaded?.error?.message || `Google Drive API upload failed (HTTP ${uploadRes.status}).`);
  }

  return {
    fileId: uploaded.id,
    fileUrl: uploaded.webViewLink || `https://drive.google.com/file/d/${uploaded.id}/view`,
    fileName: uploaded.name || fileName
  };
}

async function runDriveBackupForShop(db, shopId, { trigger = 'manual' } = {}) {
  const shop = await db.collection('shops').findOne({ shopId });
  if (!shop) {
    throw new Error('Shop not found.');
  }

  const cfg = shop.googleDriveBackup || {};
  const mode = cfg.mode === 'service_account' ? 'service_account' : 'apps_script';
  const { dateKey } = getIstParts();
  const nowIso = new Date().toISOString();
  const shopSlug = sanitizeFileSlug(shop.name || shopId);
  const fileName = `MartGPT_Backup_${shopSlug}_${dateKey}.json`;

  try {
    const payload = await buildShopBackupPayload(db, shopId);
    const jsonContent = JSON.stringify(payload);
    const sizeBytes = Buffer.byteLength(jsonContent, 'utf8');

    const result = mode === 'service_account'
      ? await uploadViaServiceAccount({
          folderId: cfg.folderId,
          fileName,
          jsonContent,
          serviceAccountJsonRaw: cfg.serviceAccountJson
        })
      : await uploadViaAppsScript({
          webhookUrl: cfg.webhookUrl,
          webhookSecret: cfg.webhookSecret,
          folderName: cfg.folderName || DEFAULT_FOLDER_NAME,
          fileName,
          jsonContent
        });

    const updateFields = {
      'googleDriveBackup.lastBackupAt': nowIso,
      'googleDriveBackup.lastBackupDate': dateKey,
      'googleDriveBackup.lastBackupFileName': result.fileName || fileName,
      'googleDriveBackup.lastBackupFileId': result.fileId || null,
      'googleDriveBackup.lastBackupFileUrl': result.fileUrl || null,
      'googleDriveBackup.lastBackupStatus': 'success',
      'googleDriveBackup.lastBackupError': null,
      'googleDriveBackup.lastBackupSizeBytes': sizeBytes,
      'googleDriveBackup.lastTrigger': trigger
    };
    await db.collection('shops').updateOne({ shopId }, { $set: updateFields });

    await db.collection('notifications').insertOne({
      id: crypto.randomUUID(),
      shopId,
      title: 'Google Drive Daily Backup Uploaded',
      message: `${result.fileName || fileName} (${(sizeBytes / 1024).toFixed(1)} KB) saved safely to Google Drive.`,
      type: 'drive_backup_success',
      channel: 'in_app',
      actionUrl: '/settings',
      isRead: 0,
      createdAt: nowIso
    }).catch(() => {});

    return {
      success: true,
      fileName: result.fileName || fileName,
      fileId: result.fileId || null,
      fileUrl: result.fileUrl || null,
      sizeBytes,
      uploadedAt: nowIso,
      date: dateKey
    };
  } catch (err) {
    const errMsg = err?.message || 'Google Drive upload failed.';
    await db.collection('shops').updateOne(
      { shopId },
      {
        $set: {
          'googleDriveBackup.lastBackupAt': nowIso,
          'googleDriveBackup.lastBackupStatus': 'error',
          'googleDriveBackup.lastBackupError': errMsg,
          'googleDriveBackup.lastTrigger': trigger
        }
      }
    ).catch(() => {});

    if (trigger === 'scheduled') {
      await db.collection('notifications').insertOne({
        id: crypto.randomUUID(),
        shopId,
        title: 'Google Drive Backup Failed',
        message: `Daily backup could not upload: ${errMsg}`,
        type: 'drive_backup_error',
        channel: 'in_app',
        actionUrl: '/settings',
        isRead: 0,
        createdAt: nowIso
      }).catch(() => {});
    }

    throw err;
  }
}

function getSafeDriveConfigResponse(shop) {
  const cfg = shop?.googleDriveBackup || {};
  const hasServiceAccountEnv = Boolean(process.env.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON);
  return {
    enabled: Boolean(cfg.enabled),
    mode: cfg.mode === 'service_account' ? 'service_account' : 'apps_script',
    time: normalizeTimeHHMM(cfg.time, DEFAULT_BACKUP_TIME),
    folderName: cfg.folderName || DEFAULT_FOLDER_NAME,
    folderId: cfg.folderId || '',
    webhookUrl: cfg.webhookUrl || '',
    hasWebhookSecret: Boolean(cfg.webhookSecret),
    hasServiceAccount: Boolean(cfg.serviceAccountJson || hasServiceAccountEnv),
    lastBackupAt: cfg.lastBackupAt || null,
    lastBackupDate: cfg.lastBackupDate || null,
    lastBackupFileName: cfg.lastBackupFileName || null,
    lastBackupFileUrl: cfg.lastBackupFileUrl || null,
    lastBackupStatus: cfg.lastBackupStatus || null,
    lastBackupError: cfg.lastBackupError || null,
    lastBackupSizeBytes: cfg.lastBackupSizeBytes || null,
    lastTrigger: cfg.lastTrigger || null
  };
}

const activeDriveRuns = new Set();
const RETRY_COOLDOWN_MS = 30 * 60 * 1000;

async function checkAndRunDailyDriveBackups(db) {
  try {
    const { dateKey, hhmm } = getIstParts();
    const nowMs = Date.now();
    const shops = await db
      .collection('shops')
      .find(
        { 'googleDriveBackup.enabled': true },
        { projection: { _id: 0, shopId: 1, name: 1, googleDriveBackup: 1 } }
      )
      .toArray();

    for (const shop of shops) {
      const sid = shop?.shopId;
      const cfg = shop?.googleDriveBackup || {};
      if (!sid || !cfg.enabled) continue;
      if (cfg.lastBackupDate === dateKey && cfg.lastBackupStatus === 'success') continue;
      if (activeDriveRuns.has(sid)) continue;

      // Avoid hammering Drive and spamming error notifications every 60s when misconfigured
      if (cfg.lastBackupStatus === 'error' && cfg.lastBackupAt) {
        const lastAttemptMs = new Date(cfg.lastBackupAt).getTime();
        if (Number.isFinite(lastAttemptMs) && nowMs - lastAttemptMs < RETRY_COOLDOWN_MS) {
          continue;
        }
      }

      const targetTime = normalizeTimeHHMM(cfg.time, DEFAULT_BACKUP_TIME);
      if (hhmm < targetTime) continue;

      activeDriveRuns.add(sid);
      try {
        console.log(`[Drive Backup] Running daily backup for ${shop.name || sid} (${dateKey} @ ${hhmm} IST)...`);
        await runDriveBackupForShop(db, sid, { trigger: 'scheduled' });
      } catch (err) {
        console.warn(`[Drive Backup] Failed for ${sid}:`, err.message);
      } finally {
        activeDriveRuns.delete(sid);
      }
    }
  } catch (err) {
    console.warn('[Drive Backup] Scheduler notice:', err.message);
  }
}

module.exports = {
  buildShopBackupPayload,
  runDriveBackupForShop,
  getSafeDriveConfigResponse,
  checkAndRunDailyDriveBackups,
  normalizeTimeHHMM,
  DEFAULT_BACKUP_TIME,
  DEFAULT_FOLDER_NAME
};
