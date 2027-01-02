const express = require('express');
const cors = require('cors');
const axios = require('axios');
const crypto = require('crypto');

const {
  initializeApp,
  cert,
  getApps
} = require('firebase-admin/app');

const {
  getFirestore,
  FieldValue
} = require('firebase-admin/firestore');

const app = express();

const allowedOrigins = String(process.env.FRONTEND_ORIGINS || '').split(',').map(v => v.trim()).filter(Boolean);
if (allowedOrigins.length) {
  app.use(cors({ origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error('Origin not allowed by CORS.'));
  }}));
} else {
  console.warn('WARNING: FRONTEND_ORIGINS is unset; CORS allows all origins.');
  app.use(cors());
}
app.use(express.json({
  limit: '8mb',
  verify: (req, res, buffer) => { req.rawBody = Buffer.from(buffer); }
}));

// Deployment diagnostic: open /api/health to confirm which backend build is live.
const ATWOK_API_BUILD = 'atwok-meta-hold-template-v1';
app.get('/api/health', (req, res) => {
  res.status(200).json({
    success: true,
    service: 'ATWOK Backend',
    build: ATWOK_API_BUILD,
    metaWhatsAppSendRoute: 'POST /api/meta/whatsapp/send-text', metaOrderConfirmationTemplate: META_ORDER_CONFIRMATION_TEMPLATE, metaOrderDispatchTemplate: META_ORDER_DISPATCH_TEMPLATE, trackingWhatsAppRoute: 'POST /api/whatsapp/tracking/send', rtoWhatsAppRoute: 'POST /api/whatsapp/rto/send', automationRoutes: true, trackingFirebaseReady, telegramExpenseCaptureConfigured: telegramConfigured()
  });
});

// ============================================================
// FIREBASE
// ============================================================

// Main Firebase project: atwokcaller.
// Render currently stores this JSON in the environment variable named
// `serviceAccountKey.json`. The conventional variable name is also supported.
const mainServiceAccountJson =
  process.env.FIREBASE_SERVICE_ACCOUNT_JSON ||
  process.env['serviceAccountKey.json'];

const serviceAccount = mainServiceAccountJson
  ? JSON.parse(mainServiceAccountJson)
  : require('./serviceAccountKey.json');

if (serviceAccount.project_id !== 'atwokcaller') {
  throw new Error('Main Firebase service account must belong to atwokcaller.');
}

const defaultFirebaseApp = getApps().find(firebaseApp => firebaseApp.name === '[DEFAULT]');
if (!defaultFirebaseApp) {
  initializeApp({
    credential: cert(serviceAccount),
    projectId: 'atwokcaller'
  });
}

const db = getFirestore();

// ============================================================
// META WHATSAPP CLOUD API WEBHOOK
// ============================================================
// GET: Meta webhook verification handshake.
// POST: Verify Meta's signature and acknowledge incoming WhatsApp events.
const META_WHATSAPP_VERIFY_TOKEN = process.env.META_WHATSAPP_VERIFY_TOKEN || '';
const META_APP_SECRET = process.env.META_APP_SECRET || '';

app.get('/api/meta/whatsapp/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (!META_WHATSAPP_VERIFY_TOKEN) {
    console.error('META_WHATSAPP_VERIFY_TOKEN is missing; Meta webhook verification cannot complete.');
    return res.status(503).send('Webhook verification token is not configured.');
  }

  if (mode === 'subscribe' && safeStringEqual(token, META_WHATSAPP_VERIFY_TOKEN) && challenge !== undefined) {
    console.log('Meta WhatsApp webhook verification successful.');
    return res.status(200).type('text/plain').send(String(challenge));
  }

  console.warn('Meta WhatsApp webhook verification rejected: mode/token mismatch.');
  return res.sendStatus(403);
});

app.post('/api/meta/whatsapp/webhook', async (req, res) => {
  try {
    if (!META_APP_SECRET) {
      console.error('META_APP_SECRET is missing; Meta webhook signature verification is disabled.');
      return res.status(503).send('Webhook app secret is not configured.');
    }

    const signature = String(req.get('x-hub-signature-256') || '').trim();
    if (!signature.startsWith('sha256=') || !req.rawBody) {
      return res.status(401).send('Missing or invalid webhook signature.');
    }

    const suppliedDigest = signature.slice('sha256='.length);
    const expectedDigest = crypto
      .createHmac('sha256', META_APP_SECRET)
      .update(req.rawBody)
      .digest('hex');

    if (!safeStringEqual(suppliedDigest, expectedDigest)) {
      console.warn('Rejected Meta WhatsApp webhook with invalid signature.');
      return res.status(401).send('Invalid webhook signature.');
    }

    const body = req.body || {};
    if (body.object !== 'whatsapp_business_account') {
      return res.status(404).send('Unsupported webhook object.');
    }

    // Persist incoming message and status events independently for diagnostics
    // and future automation. Keep the existing WACRM queue and routes untouched.
    const entries = Array.isArray(body.entry) ? body.entry : [];
    const writes = [];

    for (const entry of entries) {
      const changes = Array.isArray(entry.changes) ? entry.changes : [];
      for (const change of changes) {
        const value = change.value || {};
        const messages = Array.isArray(value.messages) ? value.messages : [];
        const statuses = Array.isArray(value.statuses) ? value.statuses : [];

        for (const message of messages) {
          writes.push(db.collection('metaWhatsAppMessages').add({
            message,
            metadata: value.metadata || null,
            contacts: value.contacts || [],
            phoneNumberId: value.metadata?.phone_number_id || '',
            wabaId: entry.id || '',
            receivedAt: FieldValue.serverTimestamp()
          }));
          // Keep order quick-replies separate from ordinary customer messages.
          // Button/list replies continue through the existing order workflow only.
          writes.push(processMetaOrderButtonReply(message, value.metadata || null));
          if (!message?.button?.payload && !message?.interactive?.button_reply?.id && !message?.interactive?.list_reply?.id) {
            writes.push(processMetaCustomerMessageAcknowledgement(message));
          }
        }

        for (const status of statuses) {
          writes.push(db.collection('metaWhatsAppStatuses').add({
            status,
            phoneNumberId: value.metadata?.phone_number_id || '',
            wabaId: entry.id || '',
            receivedAt: FieldValue.serverTimestamp()
          }));
        }
      }
    }

    if (writes.length) await Promise.all(writes);
    console.log(`Meta WhatsApp webhook received: ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}, ${writes.length} event(s).`);
    return res.sendStatus(200);
  } catch (error) {
    console.error('Meta WhatsApp webhook handler failed:', error?.message || error);
    return res.sendStatus(500);
  }
});


// ============================================================
// FIREBASE ORDER UPSERT
// ============================================================

async function saveOrUpdateOrder(newOrder) {
  const ordersRef = db.collection('orders');

  const snapshot = await ordersRef
    .where('shopifyOrderId', '==', newOrder.shopifyOrderId)
    .limit(1)
    .get();

  if (!snapshot.empty) {
    const existingDoc = snapshot.docs[0];
    const existingDocId = existingDoc.id;
    const existingOrder = existingDoc.data() || {};
    const hasManualEdits = Boolean(existingOrder.updatedAt);

    // IMPORTANT:
    // Don't overwrite the existing indiaPost object.
    // Preserve manual edits if the order was already edited in Label Studio.
    await ordersRef.doc(existingDocId).update({
      customerName: hasManualEdits ? existingOrder.customerName : newOrder.customerName,
      phone: hasManualEdits ? existingOrder.phone : newOrder.phone,
      address: hasManualEdits ? existingOrder.address : newOrder.address,
      receiverAddress1: hasManualEdits ? (existingOrder.receiverAddress1 ?? newOrder.receiverAddress1 ?? '') : (newOrder.receiverAddress1 || ''),
      receiverAddress2: hasManualEdits ? (existingOrder.receiverAddress2 ?? newOrder.receiverAddress2 ?? '') : (newOrder.receiverAddress2 || ''),
      receiverCity: hasManualEdits ? (existingOrder.receiverCity ?? newOrder.receiverCity ?? '') : (newOrder.receiverCity || ''),
      receiverState: hasManualEdits ? (existingOrder.receiverState ?? newOrder.receiverState ?? '') : (newOrder.receiverState || ''),
      receiverPincode: hasManualEdits ? (existingOrder.receiverPincode ?? newOrder.receiverPincode ?? '') : (newOrder.receiverPincode || ''),
      product: hasManualEdits ? existingOrder.product : newOrder.product,
      lineItems: hasManualEdits && Array.isArray(existingOrder.lineItems) && existingOrder.lineItems.length
        ? existingOrder.lineItems
        : (newOrder.lineItems || []),
      amount: newOrder.amount,
      paymentMode: hasManualEdits ? existingOrder.paymentMode : newOrder.paymentMode,
      createdAt: existingOrder.createdAt || newOrder.createdAt,
      status: existingOrder.status || newOrder.status,
      remarks: existingOrder.remarks || newOrder.remarks
    });

    console.log(
      `🔄 Duplicate Guard: Updated existing record for ${newOrder.shopifyOrderId}`
    );

    return {
      success: true,
      status: 'updated',
      orderDocId: existingDocId
    };
  }

  const createdRef = await ordersRef.add(newOrder);

  console.log(
    `⚡ Duplicate Guard: Created new entry for ${newOrder.shopifyOrderId}`
  );

  return {
    success: true,
    status: 'created',
    orderDocId: createdRef.id
  };
}

// ============================================================
// LEGACY HEALTH PING (kept for compatibility; this does not fetch orders).
// The authenticated POST /api/shopify/sync-new-orders route below performs a real sync.
app.get('/api/sync-last-order', (req, res) => {
  return res.status(200).json({ success: true, message: 'Backend is awake. Use POST /api/shopify/sync-new-orders to fetch new orders.' });
});

// ============================================================
// SHOPIFY WEBHOOK
// ============================================================
const SHOPIFY_WEBHOOK_SECRET = process.env.SHOPIFY_WEBHOOK_SECRET || '';

function verifyShopifyWebhook(req) {
  const supplied = String(req.get('x-shopify-hmac-sha256') || '').trim();
  if (!SHOPIFY_WEBHOOK_SECRET || !req.rawBody || !supplied) return false;
  const expected = crypto.createHmac('sha256', SHOPIFY_WEBHOOK_SECRET).update(req.rawBody).digest('base64');
  return safeStringEqual(supplied, expected);
}

function getShopifyPaymentMode(order) {
  const financial = String(order.financial_status || '').toLowerCase();
  const gatewayText = [
    ...(Array.isArray(order.payment_gateway_names) ? order.payment_gateway_names : []),
    order.gateway, order.processing_method
  ].filter(Boolean).join(' ').toLowerCase();
  if (financial === 'paid' || financial === 'partially_paid') return 'Prepaid';
  if (/cash on delivery|\bcod\b|collect on delivery/.test(gatewayText)) return 'COD';
  if (['pending', 'authorized', 'unpaid'].includes(financial)) return 'Unpaid';
  return 'Unknown';
}


app.post('/api/shopify-webhook', async (req, res) => {
  try {
    if (!SHOPIFY_WEBHOOK_SECRET) {
      console.error('SHOPIFY_WEBHOOK_SECRET is missing; webhook rejected.');
      return res.status(503).send('Webhook signing secret is not configured.');
    }
    if (!verifyShopifyWebhook(req)) {
      console.warn('Rejected Shopify webhook with invalid HMAC.');
      return res.status(401).send('Invalid Shopify webhook signature.');
    }
    const order = req.body || {};

    // ======================================================
    // SHIPPING ADDRESS
    // ======================================================

    const shipping =
      order.shipping_address ||
      order.billing_address ||
      {};

    const addressParts = [
      shipping.address1,
      shipping.address2,
      shipping.city,
      shipping.province,
      shipping.zip
    ].filter(Boolean);

    const fullAddress = addressParts.join(', ');

    // ======================================================
    // PRODUCT
    // ======================================================

    const lineItems = (Array.isArray(order.line_items) ? order.line_items : []).map(item => ({
      id: item.id || null,
      title: item.title || item.name || item.sku || 'Shopify Item',
      variantTitle: item.variant_title || '',
      quantity: Math.max(1, Number(item.quantity || 1)),
      price: Number(item.price || 0),
      sku: item.sku || ''
    }));

    const productTitle = lineItems.length
      ? lineItems
          .map(item => `${item.title}${item.variantTitle ? ` - ${item.variantTitle}` : ''} × ${item.quantity}`)
          .join(', ')
      : 'Shopify Item';

    // ======================================================
    // PHONE
    // ======================================================

    const mainPhone =
      shipping.phone ||
      order.phone ||
      order.billing_address?.phone ||
      '';

    let extraPhone = '';

    if (Array.isArray(order.note_attributes) && order.note_attributes.length > 0) {
      const extraPhoneAttribute = order.note_attributes.find(attr => {
        const name = String(attr.key || attr.name || '').toLowerCase();
        return (
          name.includes('phone') ||
          name.includes('mobile') ||
          name.includes('extra')
        );
      });

      if (extraPhoneAttribute) {
        extraPhone = extraPhoneAttribute.value;
      }
    }

    let displayPhone = mainPhone;

    if (extraPhone && extraPhone !== mainPhone) {
      displayPhone = `${mainPhone} / ${extraPhone}`;
    }

    // ======================================================
    // PAYMENT MODE & CUSTOMER
    // ======================================================

    const paymentMode = getShopifyPaymentMode(order);
    const exactShopifyTime = order.created_at || new Date().toISOString();

    const customerName =
      `${shipping.first_name || ''} ${shipping.last_name || ''}`.trim() ||
      order.customer?.first_name ||
      'Guest Customer';

    // ======================================================
    // FIREBASE ORDER
    // ======================================================

    const newOrder = {
      shopifyOrderId: order.name || `#${order.order_number}`,
      customerName,
      phone: displayPhone,
      address: fullAddress,
      receiverAddress1: shipping.address1 || '',
      receiverAddress2: shipping.address2 || '',
      receiverCity: shipping.city || '',
      receiverState: shipping.province || '',
      receiverPincode: shipping.zip || '',
      email: order.email || order.customer?.email || '',
      product: productTitle,
      lineItems,
      quantity: lineItems[0]?.quantity || 1,
      amount: String(order.total_price || '0'),
      paymentMode,
      createdAt: exactShopifyTime,
      status: 'Pending',
      remarks: '',
      indiaPost: {
        status: 'NOT_BOOKED',
        articleNumber: '',
        barcode: '',
        bookingReference: '',
        batchId: '',
        mailBookingDomId: null,
        correlationId: '',
        calculatedTariff: null,
        currency: 'INR',
        bookedAt: null,
        errorMessage: ''
      }
    };

    const saved = await saveOrUpdateOrder(newOrder);
    if (saved.orderDocId) {
      // The transaction inside this sender prevents duplicates. This also covers
      // orders that were imported by manual sync just before the create webhook arrived.
      setImmediate(() => {
        sendAutomaticOrderConfirmation(saved.orderDocId).catch(error => {
          console.error('Automatic Shopify order-confirmation task failed:', error?.message || error);
        });
      });
    }

    console.log(`⚡ Shopify Webhook Success: ${newOrder.shopifyOrderId}`);

    return res.status(200).send('Webhook Processed Successfully');
  } catch (error) {
    console.error('❌ Shopify webhook error:', error);
    return res.status(500).send('Webhook Handler Failed');
  }
});

// ============================================================
// WHATSAPP CRM CONFIGURATION
// ============================================================

const WACRM_API_BASE_URL = 'https://api-whatsapp.wacrmpro.in';
const WACRM_API_TOKEN = process.env.WACRM_API_TOKEN || '';
const WACRM_TEST_API_KEY = process.env.WACRM_TEST_API_KEY || '';

function normalizeWhatsAppPhone(phone) {
  const firstPhone = String(phone || '').split(/[\/,;|]+/)[0].trim();
  let value = firstPhone.replace(/\D/g, '');

  if (value.length === 10) {
    value = `91${value}`;
  }

  if (value.length < 11 || value.length > 15) {
    throw new Error('Invalid phone number.');
  }

  return value;
}

// ============================================================
// GLOBAL WHATSAPP AUTOMATION CONTROL + SHARED DYNAMIC SEND QUEUE
// ============================================================
// All WhatsApp automations send without a scheduled inter-message gap.
// Keep the shared Firestore in-flight lock and duplicate protections intact.
const WHATSAPP_GLOBAL_GAP_MS = 0;
const WHATSAPP_BACKLOG_EXTRA_MS = 0;
// Short stale-lock recovery window; the active sender renews this lease while
// its provider request is running, so long requests remain protected.
const WHATSAPP_SEND_LOCK_LEASE_MS = 15000;
const WHATSAPP_SEND_LOCK_RENEW_MS = 5000;
const whatsappControlRef = db.collection('systemSettings').doc('whatsappAutomationControl');
const whatsappQueueRef = db.collection('systemSettings').doc('whatsappGlobalSendQueue');
const whatsappQueueTicketsRef = whatsappQueueRef.collection('tickets');

async function getWhatsAppAutomationControl() {
  const snap = await whatsappControlRef.get();
  const data = snap.exists ? snap.data() : {};
  return { enabled: data.enabled !== false, updatedAt: data.updatedAt || null, updatedBy: data.updatedBy || '' };
}

async function setWhatsAppAutomationControl(enabled, updatedBy = 'dashboard') {
  await whatsappControlRef.set({ enabled: Boolean(enabled), updatedAt: FieldValue.serverTimestamp(), updatedBy: String(updatedBy).slice(0, 120) }, { merge: true });
  return getWhatsAppAutomationControl();
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function safeQueueText(value, max = 120) {
  return String(value || '').trim().slice(0, max);
}

// Every WACRM send reserves a shared Firestore slot and can send immediately.
// There is no scheduled inter-message gap or backlog delay. The in-flight lock
// only prevents overlapping provider requests across backend instances.
async function sendWhatsAppThroughGlobalQueue(url, payload, config = {}) {
  const queueMeta = config.queueMeta || {};
  const requestConfig = { ...config };
  delete requestConfig.queueMeta;
  const ticketRef = whatsappQueueTicketsRef.doc();
  let ticketCreated = false;

  while (!ticketCreated) {
    const control = await getWhatsAppAutomationControl();
    if (!control.enabled) { await sleep(2000); continue; }

    const slot = await db.runTransaction(async transaction => {
      const [controlSnap, queueSnap] = await Promise.all([
        transaction.get(whatsappControlRef), transaction.get(whatsappQueueRef)
      ]);
      const enabled = !controlSnap.exists || controlSnap.data()?.enabled !== false;
      if (!enabled) return { paused: true };

      const now = Date.now();
      const queueData = queueSnap.exists ? queueSnap.data() || {} : {};
      // Queue gap is disabled: every new message reserves an immediate send slot.
      // Keep the in-flight lease below only as a concurrency/duplicate-send guard.
      const nextAt = Number(queueData.nextSendAtMs || 0);
      const sendAt = WHATSAPP_GLOBAL_GAP_MS === 0
        ? now
        : Math.max(now, nextAt);
      const waitingCount = Math.max(0, Number(queueData.pendingCount || 0));
      const gapForFollowingJob = WHATSAPP_GLOBAL_GAP_MS + (waitingCount * WHATSAPP_BACKLOG_EXTRA_MS);
      const isWaiting = sendAt > now;

      transaction.set(whatsappQueueRef, {
        nextSendAtMs: sendAt + gapForFollowingJob,
        pendingCount: waitingCount + (isWaiting ? 1 : 0),
        reservedAt: FieldValue.serverTimestamp(),
        lastGapMs: isWaiting ? gapForFollowingJob : WHATSAPP_GLOBAL_GAP_MS
      }, { merge: true });
      transaction.set(ticketRef, {
        automationType: safeQueueText(queueMeta.type || 'WHATSAPP', 40),
        barcodeId: safeQueueText(queueMeta.barcodeId || queueMeta.trackingId, 80),
        orderId: safeQueueText(queueMeta.orderId, 80),
        customerName: safeQueueText(queueMeta.customerName, 100),
        status: isWaiting ? 'WAITING' : 'SENDING',
        active: true,
        createdAt: FieldValue.serverTimestamp(),
        createdAtMs: now,
        sendAtMs: sendAt,
        waitMs: Math.max(0, sendAt - now)
      });
      return { sendAt, isWaiting };
    });

    if (slot.paused) continue;
    ticketCreated = true;

    if (slot.isWaiting) {
      while (Date.now() < slot.sendAt) {
        const latestControl = await getWhatsAppAutomationControl();
        if (!latestControl.enabled) { await sleep(2000); continue; }
        await sleep(Math.min(1000, Math.max(50, slot.sendAt - Date.now())));
      }
    }

    // A Firestore lease ensures only one provider request is active at a time,
    // even if multiple Render instances wake up together or a request runs long.
    let acquiredSendLock = false;
    while (!acquiredSendLock) {
      while (!(await getWhatsAppAutomationControl()).enabled) await sleep(2000);
      acquiredSendLock = await db.runTransaction(async transaction => {
        const [ticketSnap, queueSnap] = await Promise.all([
          transaction.get(ticketRef), transaction.get(whatsappQueueRef)
        ]);
        if (!ticketSnap.exists) return false;
        const queueData = queueSnap.exists ? queueSnap.data() || {} : {};
        const activeTicketId = String(queueData.inFlightTicketId || '');
        const leaseUntil = Number(queueData.inFlightLeaseUntilMs || 0);
        const now = Date.now();
        if (activeTicketId && activeTicketId !== ticketRef.id && leaseUntil > now) return false;
        const ticketData = ticketSnap.data() || {};
        if (ticketData.status === 'WAITING') {
          const pendingCount = Math.max(0, Number(queueData.pendingCount || 0));
          transaction.set(whatsappQueueRef, { pendingCount: Math.max(0, pendingCount - 1) }, { merge: true });
        }
        transaction.set(whatsappQueueRef, {
          inFlightTicketId: ticketRef.id,
          inFlightLeaseUntilMs: now + WHATSAPP_SEND_LOCK_LEASE_MS,
          inFlightStartedAtMs: now
        }, { merge: true });
        transaction.set(ticketRef, { status: 'SENDING', startedAt: FieldValue.serverTimestamp() }, { merge: true });
        return true;
      });
      if (!acquiredSendLock) await sleep(500);
    }

    let leaseRenewalTimer = null;
    let stopLeaseRenewal = false;
    const renewSendLease = async () => {
      if (stopLeaseRenewal) return;
      try {
        await db.runTransaction(async transaction => {
          const queueSnap = await transaction.get(whatsappQueueRef);
          if (String(queueSnap.data()?.inFlightTicketId || '') !== ticketRef.id) return;
          transaction.set(whatsappQueueRef, {
            inFlightLeaseUntilMs: Date.now() + WHATSAPP_SEND_LOCK_LEASE_MS
          }, { merge: true });
        });
      } catch (renewError) {
        console.error('WhatsApp send-lock renewal failed:', renewError?.message || renewError);
      }
      if (!stopLeaseRenewal) {
        leaseRenewalTimer = setTimeout(renewSendLease, WHATSAPP_SEND_LOCK_RENEW_MS);
      }
    };
    leaseRenewalTimer = setTimeout(renewSendLease, WHATSAPP_SEND_LOCK_RENEW_MS);

    try {
      // Once this worker owns the global send lock, let this in-flight request
      // finish even if the pause toggle changes; subsequent jobs remain paused.
      // Renew the lease while sending so a legitimate slow request is not
      // mistaken for a dead worker. If the process crashes, the lease expires
      // after 15 seconds instead of leaving the queue blocked for 60 seconds.
      const response = await axios.post(url, payload, requestConfig);
      stopLeaseRenewal = true;
      if (leaseRenewalTimer) clearTimeout(leaseRenewalTimer);
      if (response.data?.success !== true) {
        const providerError = new Error(response.data?.message || 'WhatsApp provider rejected the message.');
        providerError.response = { data: response.data, status: response.status };
        throw providerError;
      }
      await db.runTransaction(async transaction => {
        const queueSnap = await transaction.get(whatsappQueueRef);
        if (String(queueSnap.data()?.inFlightTicketId || '') === ticketRef.id) {
          transaction.set(whatsappQueueRef, { inFlightTicketId: '', inFlightLeaseUntilMs: 0, inFlightStartedAtMs: 0 }, { merge: true });
        }
        transaction.set(ticketRef, { status: 'SENT', active: false, finishedAt: FieldValue.serverTimestamp() }, { merge: true });
      }).catch(() => {});
      return response;
    } catch (error) {
      stopLeaseRenewal = true;
      if (leaseRenewalTimer) clearTimeout(leaseRenewalTimer);
      await db.runTransaction(async transaction => {
        const queueSnap = await transaction.get(whatsappQueueRef);
        if (String(queueSnap.data()?.inFlightTicketId || '') === ticketRef.id) {
          transaction.set(whatsappQueueRef, { inFlightTicketId: '', inFlightLeaseUntilMs: 0, inFlightStartedAtMs: 0 }, { merge: true });
        }
        transaction.set(ticketRef, { status: 'FAILED', active: false, error: safeQueueText(error?.response?.data?.message || error?.message || 'WhatsApp send failed.', 300), finishedAt: FieldValue.serverTimestamp() }, { merge: true });
      }).catch(() => {});
      throw error;
    }
  }
}

// ============================================================
// WHATSAPP TEST MESSAGE API
// ============================================================

app.post('/api/whatsapp/test', async (req, res) => {
  try {
    if (!WACRM_TEST_API_KEY) {
      return res.status(503).json({
        success: false,
        message: 'Test API key is missing.'
      });
    }

    if (req.get('x-atwok-test-key') !== WACRM_TEST_API_KEY) {
      return res.status(401).json({
        success: false,
        message: 'Unauthorized request.'
      });
    }

    if (!WACRM_API_TOKEN) {
      return res.status(503).json({
        success: false,
        message: 'WhatsApp CRM token is missing.'
      });
    }

    const { phone, message } = req.body || {};

    if (!phone || !message || !String(message).trim()) {
      return res.status(400).json({
        success: false,
        message: 'Phone and message are required.'
      });
    }

    const response = await sendWhatsAppThroughGlobalQueue(
      `${WACRM_API_BASE_URL}/api/enviar-texto/${encodeURIComponent(WACRM_API_TOKEN)}`,
      {
        phone: normalizeWhatsAppPhone(phone),
        message: String(message).trim()
      },
      {
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        timeout: 30000,
        queueMeta: { type: 'TEST', customerName: 'Test message' }
      }
    );

    if (response.data?.success !== true) {
      return res.status(502).json({
        success: false,
        message: response.data?.message || 'WhatsApp sending failed.'
      });
    }

    return res.json({
      success: true,
      message: 'WhatsApp message sent successfully.'
    });
  } catch (error) {
    console.error(
      'WhatsApp CRM Error:',
      error.response?.data || error.message
    );

    return res.status(error.response?.status || 502).json({
      success: false,
      message:
        error.response?.data?.message ||
        'Unable to send WhatsApp message.'
    });
  }
});

// ============================================================
// WHATSAPP HUB — SECURE LOGIN, ORDER LOOKUP & BACKGROUND BULK SEND
// ============================================================

const ATWOK_HUB_LOGIN_CODE = process.env.ATWOK_HUB_LOGIN_CODE || '';
const ATWOK_HUB_SESSION_SECRET = process.env.ATWOK_HUB_SESSION_SECRET || '';

function safeStringEqual(left, right) {
  const a = Buffer.from(String(left || ''), 'utf8');
  const b = Buffer.from(String(right || ''), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function createWhatsAppHubSession() {
  const payload = Buffer.from(JSON.stringify({
    scope: 'whatsapp-hub',
    exp: Date.now() + (8 * 60 * 60 * 1000)
  })).toString('base64url');

  const signature = crypto
    .createHmac('sha256', ATWOK_HUB_SESSION_SECRET)
    .update(payload)
    .digest('base64url');

  return `${payload}.${signature}`;
}

function verifyWhatsAppHubSession(token) {
  if (!ATWOK_HUB_SESSION_SECRET || !token) return false;
  const parts = String(token).split('.');
  if (parts.length !== 2) return false;

  const [payload, suppliedSignature] = parts;
  const expectedSignature = crypto
    .createHmac('sha256', ATWOK_HUB_SESSION_SECRET)
    .update(payload)
    .digest('base64url');

  if (!safeStringEqual(suppliedSignature, expectedSignature)) return false;

  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return data.scope === 'whatsapp-hub' && Number(data.exp) > Date.now();
  } catch {
    return false;
  }
}

const hubLoginAttempts = new Map();
const HUB_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const HUB_LOGIN_MAX_ATTEMPTS = 8;

app.post('/api/whatsapp/hub/login', (req, res) => {
  const clientKey = String(req.ip || req.socket?.remoteAddress || 'unknown');
  const now = Date.now();
  let attempt = hubLoginAttempts.get(clientKey);
  if (!attempt || now - attempt.startedAt > HUB_LOGIN_WINDOW_MS) {
    attempt = { startedAt: now, count: 0 };
  }
  if (attempt.count >= HUB_LOGIN_MAX_ATTEMPTS) {
    res.set('Retry-After', String(Math.max(1, Math.ceil((HUB_LOGIN_WINDOW_MS - (now - attempt.startedAt)) / 1000))));
    return res.status(429).json({ success: false, message: 'Too many login attempts. Please try again later.' });
  }
  attempt.count += 1;
  hubLoginAttempts.set(clientKey, attempt);
  if (hubLoginAttempts.size > 5000) {
    for (const [key, value] of hubLoginAttempts) {
      if (now - value.startedAt > HUB_LOGIN_WINDOW_MS) hubLoginAttempts.delete(key);
    }
  }
  if (!ATWOK_HUB_LOGIN_CODE || !ATWOK_HUB_SESSION_SECRET) {
    return res.status(503).json({ success: false, message: 'Secure login is not configured on the server.' });
  }

  const passcode = String(req.body?.passcode || '');
  if (!safeStringEqual(passcode, ATWOK_HUB_LOGIN_CODE)) {
    return res.status(401).json({ success: false, message: 'Incorrect access code.' });
  }

  return res.json({
    success: true,
    token: createWhatsAppHubSession(),
    expiresIn: 8 * 60 * 60
  });
});

function requireWhatsAppHubSession(req, res, next) {
  const authorization = String(req.get('authorization') || '');
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';

  if (!verifyWhatsAppHubSession(token)) {
    return res.status(401).json({ success: false, message: 'Your secure session has expired. Please log in again.' });
  }
  if (!WACRM_API_TOKEN) {
    return res.status(503).json({ success: false, message: 'WhatsApp CRM token is missing.' });
  }
  return next();
}


// ============================================================
// META WHATSAPP CLOUD API — SEND A TEXT MESSAGE
// ============================================================
// Uses the existing ATWOK WhatsApp Hub session, but does not depend on
// WACRM_API_TOKEN and does not enter or modify the legacy WACRM send queue.
const META_WHATSAPP_ACCESS_TOKEN = process.env.META_WHATSAPP_ACCESS_TOKEN || '';
const META_WHATSAPP_PHONE_NUMBER_ID = process.env.META_WHATSAPP_PHONE_NUMBER_ID || '';
const META_GRAPH_API_VERSION = String(process.env.META_GRAPH_API_VERSION || 'v23.0').trim();

function requireWhatsAppHubSessionOnly(req, res, next) {
  const authorization = String(req.get('authorization') || '');
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  if (!verifyWhatsAppHubSession(token)) {
    return res.status(401).json({ success: false, message: 'Your secure session has expired. Please log in again.' });
  }
  return next();
}


// ============================================================
// META WHATSAPP CLOUD API — SECURE MEDIA DOWNLOAD
// Meta media URLs require the server-side access token. The browser
// authenticates with its ATWOK Hub session and receives the media bytes.
// ============================================================
app.get('/api/meta/whatsapp/media/:mediaId', requireWhatsAppHubSessionOnly, async (req, res) => {
  try {
    if (!META_WHATSAPP_ACCESS_TOKEN) {
      return res.status(503).json({ success: false, message: 'Meta WhatsApp access token is not configured.' });
    }

    const mediaId = String(req.params.mediaId || '').trim();
    if (!/^[A-Za-z0-9_-]{5,256}$/.test(mediaId)) {
      return res.status(400).json({ success: false, message: 'Invalid Meta media ID.' });
    }

    const graphVersion = META_GRAPH_API_VERSION.replace(/^\/+|\/+$/g, '');
    const metadataResponse = await axios.get(
      `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(mediaId)}`,
      {
        headers: { Authorization: `Bearer ${META_WHATSAPP_ACCESS_TOKEN}` },
        timeout: 30000
      }
    );

    const mediaUrl = String(metadataResponse.data?.url || '');
    if (!mediaUrl) {
      return res.status(502).json({ success: false, message: 'Meta did not return a media download URL.' });
    }

    const mediaResponse = await axios.get(mediaUrl, {
      responseType: 'arraybuffer',
      headers: { Authorization: `Bearer ${META_WHATSAPP_ACCESS_TOKEN}` },
      timeout: 60000,
      maxContentLength: 25 * 1024 * 1024,
      maxBodyLength: 25 * 1024 * 1024
    });

    const bytes = Buffer.from(mediaResponse.data);
    const contentType = String(
      mediaResponse.headers?.['content-type'] || metadataResponse.data?.mime_type || 'application/octet-stream'
    ).split(';')[0].trim();

    res.set('Content-Type', contentType);
    res.set('Content-Length', String(bytes.length));
    res.set('Content-Disposition', 'inline');
    res.set('Cache-Control', 'private, no-store');
    return res.status(200).send(bytes);
  } catch (error) {
    const metaError = error.response?.data?.error;
    console.error('Meta WhatsApp media download failed:', metaError?.message || error.message || error);
    const status = Number(error.response?.status);
    return res.status(status >= 400 && status < 500 ? status : 502).json({
      success: false,
      message: metaError?.message || 'WhatsApp media could not be retrieved from Meta.'
    });
  }
});

async function saveMetaOutgoingMessage({ to, messageId, type = 'text', body = '', source = 'META_WHATSAPP_HUB', templateName = '', templateButtonText = '', templateButtonUrl = '', templateParameters = [] }) {
  if (!to || !messageId) return;
  const timestamp = String(Math.floor(Date.now() / 1000));
  const message = {
    id: messageId,
    from: META_WHATSAPP_PHONE_NUMBER_ID,
    to,
    timestamp,
    type,
    ...(type === 'text' || type === 'template' ? { text: { body: String(body || '') } } : {}),
    ...(type === 'template' ? {
      template: {
        name: templateName,
        bodyParameters: templateParameters.map(value => String(value)),
        buttonText: templateButtonText
      },
      templateButtonText,
      templateButtonUrl
    } : {})
  };
  await db.collection('metaWhatsAppMessages').add({
    direction: 'outgoing',
    to,
    phone: to,
    messageId,
    message,
    ...(templateName ? { templateName } : {}),
    ...(templateButtonText ? { templateButtonText } : {}),
    ...(templateButtonUrl ? { templateButtonUrl } : {}),
    phoneNumberId: META_WHATSAPP_PHONE_NUMBER_ID,
    source,
    receivedAt: FieldValue.serverTimestamp()
  });
}

app.post('/api/meta/whatsapp/send-text', requireWhatsAppHubSessionOnly, async (req, res) => {
  try {
    if (!META_WHATSAPP_ACCESS_TOKEN || !META_WHATSAPP_PHONE_NUMBER_ID) {
      return res.status(503).json({
        success: false,
        message: 'Meta WhatsApp is not configured. Add META_WHATSAPP_ACCESS_TOKEN and META_WHATSAPP_PHONE_NUMBER_ID in Render.'
      });
    }

    const rawPhone = String(req.body?.phone || '').trim();
    const message = String(req.body?.message || '').trim();
    if (!rawPhone || !message) {
      return res.status(400).json({ success: false, message: 'Phone and message are required.' });
    }
    if (message.length > 4096) {
      return res.status(400).json({ success: false, message: 'Text messages must be 4,096 characters or fewer.' });
    }

    const to = normalizeWhatsAppPhone(rawPhone);
    const graphVersion = META_GRAPH_API_VERSION.replace(/^\/+|\/+$/g, '');
    const endpoint = `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(META_WHATSAPP_PHONE_NUMBER_ID)}/messages`;

    const response = await axios.post(endpoint, {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'text',
      text: { preview_url: false, body: message }
    }, {
      headers: {
        Authorization: `Bearer ${META_WHATSAPP_ACCESS_TOKEN}`,
        'Content-Type': 'application/json'
      },
      timeout: 30000
    });

    const messageId = response.data?.messages?.[0]?.id || '';
    if (!messageId) {
      console.error('Meta WhatsApp API returned no message ID:', response.data);
      return res.status(502).json({ success: false, message: 'Meta did not confirm the message send.' });
    }

    await saveMetaOutgoingMessage({
      to,
      messageId,
      type: 'text',
      body: message,
      source: 'META_WHATSAPP_HUB_MANUAL_TEXT'
    });

    console.log(`Meta WhatsApp text accepted: recipient=${to}, messageId=${messageId}`);
    return res.status(200).json({
      success: true,
      provider: 'meta',
      to,
      messageId,
      message: 'Message accepted by Meta WhatsApp Cloud API.'
    });
  } catch (error) {
    const metaError = error.response?.data?.error;
    console.error('Meta WhatsApp text send failed:', metaError || error.message || error);
    const status = Number(error.response?.status) || 502;
    return res.status(status).json({
      success: false,
      message: metaError?.message || error.message || 'Meta WhatsApp message could not be sent.',
      code: metaError?.code || null,
      errorSubcode: metaError?.error_subcode || null
    });
  }
});


// ============================================================
// META WHATSAPP CLOUD API — BUSINESS PROFILE
// Uses the same secure ATWOK Hub session as the Meta send route.
// This route is independent of the retired WACRM integration.
// ============================================================
const META_WHATSAPP_PROFILE_FIELDS = 'about,address,description,email,profile_picture_url,websites,vertical';
const META_APP_ID = String(process.env.META_APP_ID || '').trim();


// ============================================================
// META WHATSAPP CLOUD API — BUSINESS PROFILE PICTURE
// Uses Meta's official resumable upload flow. The browser sends
// base64 only to this authenticated backend; Meta credentials stay server-side.
// Requires META_APP_ID + whatsapp_business_management permission.
// ============================================================
app.post('/api/meta/whatsapp/business-profile-picture', requireWhatsAppHubSessionOnly, async (req, res) => {
  try {
    if (!META_WHATSAPP_ACCESS_TOKEN || !META_WHATSAPP_PHONE_NUMBER_ID || !META_APP_ID) {
      return res.status(503).json({
        success: false,
        message: 'Profile photo upload is not configured. Add META_APP_ID, META_WHATSAPP_ACCESS_TOKEN and META_WHATSAPP_PHONE_NUMBER_ID in Render.'
      });
    }

    const mimeType = String(req.body?.mimeType || '').toLowerCase().trim();
    const fileName = String(req.body?.fileName || 'atwok-profile.jpg').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100);
    const base64 = String(req.body?.fileBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();

    if (!['image/jpeg', 'image/png'].includes(mimeType)) {
      return res.status(400).json({ success: false, message: 'Choose a JPG or PNG image.' });
    }
    if (!base64 || base64.length > 7 * 1024 * 1024) {
      return res.status(400).json({ success: false, message: 'Image is missing or too large. Maximum upload size is 5 MB.' });
    }

    const fileBuffer = Buffer.from(base64, 'base64');
    if (!fileBuffer.length || fileBuffer.length > 5 * 1024 * 1024) {
      return res.status(400).json({ success: false, message: 'Image must be 5 MB or smaller.' });
    }

    // Verify file signature instead of trusting the browser-supplied MIME type.
    const isJpeg = fileBuffer.length >= 3 && fileBuffer[0] === 0xff && fileBuffer[1] === 0xd8 && fileBuffer[2] === 0xff;
    const isPng = fileBuffer.length >= 8 && fileBuffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    if ((mimeType === 'image/jpeg' && !isJpeg) || (mimeType === 'image/png' && !isPng)) {
      return res.status(400).json({ success: false, message: 'The selected file does not match its image format.' });
    }

    const graphVersion = META_GRAPH_API_VERSION.replace(/^\/+|\/+$/g, '');
    const createSessionUrl = `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(META_APP_ID)}/uploads`;

    // Step 1: create a resumable upload session.
    const sessionResponse = await axios.post(createSessionUrl, null, {
      params: {
        file_length: fileBuffer.length,
        file_type: mimeType,
        file_name: fileName
      },
      headers: { Authorization: `OAuth ${META_WHATSAPP_ACCESS_TOKEN}` },
      timeout: 30000
    });

    const uploadSessionId = sessionResponse.data?.id;
    if (!uploadSessionId) {
      throw new Error('Meta did not return an upload session ID.');
    }

    // Step 2: upload the raw binary file data and receive a profile-picture handle.
    const uploadResponse = await axios.post(
      `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(uploadSessionId)}`,
      fileBuffer,
      {
        headers: {
          Authorization: `OAuth ${META_WHATSAPP_ACCESS_TOKEN}`,
          'Content-Type': mimeType,
          file_offset: '0'
        },
        maxBodyLength: 6 * 1024 * 1024,
        timeout: 60000
      }
    );

    const profilePictureHandle = uploadResponse.data?.h || uploadResponse.data?.handle;
    if (!profilePictureHandle) {
      console.error('Meta resumable upload returned no picture handle:', uploadResponse.data);
      return res.status(502).json({ success: false, message: 'Meta uploaded the image but did not return a profile-picture handle.' });
    }

    // Step 3: apply the handle to this WhatsApp Business phone number.
    const profileEndpoint = `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(META_WHATSAPP_PHONE_NUMBER_ID)}/whatsapp_business_profile`;
    const updateResponse = await axios.post(profileEndpoint, {
      messaging_product: 'whatsapp',
      profile_picture_handle: profilePictureHandle
    }, {
      headers: {
        Authorization: `Bearer ${META_WHATSAPP_ACCESS_TOKEN}`,
        'Content-Type': 'application/json'
      },
      timeout: 30000
    });

    console.log('Meta WhatsApp business profile picture update accepted.');
    return res.json({
      success: true,
      result: updateResponse.data,
      message: 'ATWOK profile picture update accepted by Meta.'
    });
  } catch (error) {
    const metaError = error.response?.data?.error;
    console.error('Meta WhatsApp profile picture upload failed:', metaError || error.message || error);
    return res.status(Number(error.response?.status) || 502).json({
      success: false,
      message: metaError?.message || error.message || 'Could not update the WhatsApp business profile picture.',
      code: metaError?.code || null,
      errorSubcode: metaError?.error_subcode || null
    });
  }
});

app.get('/api/meta/whatsapp/business-profile', requireWhatsAppHubSessionOnly, async (req, res) => {
  try {
    if (!META_WHATSAPP_ACCESS_TOKEN || !META_WHATSAPP_PHONE_NUMBER_ID) {
      return res.status(503).json({ success: false, message: 'Meta WhatsApp is not configured. Check the Meta access token and phone number ID in Render.' });
    }
    const graphVersion = META_GRAPH_API_VERSION.replace(/^\/+|\/+$/g, '');
    const endpoint = `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(META_WHATSAPP_PHONE_NUMBER_ID)}/whatsapp_business_profile`;
    const response = await axios.get(endpoint, {
      params: { fields: META_WHATSAPP_PROFILE_FIELDS },
      headers: { Authorization: `Bearer ${META_WHATSAPP_ACCESS_TOKEN}` },
      timeout: 30000
    });
    const profile = Array.isArray(response.data?.data) ? (response.data.data[0] || {}) : (response.data || {});
    return res.json({ success: true, profile });
  } catch (error) {
    const metaError = error.response?.data?.error;
    console.error('Meta WhatsApp business profile lookup failed:', metaError || error.message || error);
    return res.status(Number(error.response?.status) || 502).json({
      success: false,
      message: metaError?.message || 'Could not load the Meta WhatsApp business profile.',
      code: metaError?.code || null
    });
  }
});

app.post('/api/meta/whatsapp/business-profile', requireWhatsAppHubSessionOnly, async (req, res) => {
  try {
    if (!META_WHATSAPP_ACCESS_TOKEN || !META_WHATSAPP_PHONE_NUMBER_ID) {
      return res.status(503).json({ success: false, message: 'Meta WhatsApp is not configured. Check the Meta access token and phone number ID in Render.' });
    }
    const body = req.body || {};
    const profile = { messaging_product: 'whatsapp' };
    const limits = { about: 139, address: 256, description: 512, email: 128, vertical: 128 };
    for (const [field, max] of Object.entries(limits)) {
      if (body[field] !== undefined) {
        const value = String(body[field] ?? '').trim();
        if (value.length > max) return res.status(400).json({ success: false, message: `${field} must be ${max} characters or fewer.` });
        if (field === 'email' && value && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
          return res.status(400).json({ success: false, message: 'Enter a valid business email address.' });
        }
        profile[field] = value;
      }
    }
    if (body.websites !== undefined) {
      if (!Array.isArray(body.websites)) return res.status(400).json({ success: false, message: 'websites must be an array of URLs.' });
      const websites = body.websites.map(value => String(value || '').trim()).filter(Boolean);
      if (websites.length > 2) return res.status(400).json({ success: false, message: 'You can add up to 2 website URLs.' });
      for (const website of websites) {
        if (website.length > 256 || !/^https?:\/\//i.test(website)) {
          return res.status(400).json({ success: false, message: 'Each website must be a valid http:// or https:// URL of 256 characters or fewer.' });
        }
      }
      profile.websites = websites;
    }
    if (Object.keys(profile).length === 1) return res.status(400).json({ success: false, message: 'Provide at least one business profile field to update.' });

    const graphVersion = META_GRAPH_API_VERSION.replace(/^\/+|\/+$/g, '');
    const endpoint = `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(META_WHATSAPP_PHONE_NUMBER_ID)}/whatsapp_business_profile`;
    const response = await axios.post(endpoint, profile, {
      headers: {
        Authorization: `Bearer ${META_WHATSAPP_ACCESS_TOKEN}`,
        'Content-Type': 'application/json'
      },
      timeout: 30000
    });
    return res.json({ success: true, result: response.data, message: 'Business profile update accepted by Meta.' });
  } catch (error) {
    const metaError = error.response?.data?.error;
    console.error('Meta WhatsApp business profile update failed:', metaError || error.message || error);
    return res.status(Number(error.response?.status) || 502).json({
      success: false,
      message: metaError?.message || 'Could not update the Meta WhatsApp business profile.',
      code: metaError?.code || null,
      errorSubcode: metaError?.error_subcode || null
    });
  }
});


app.get('/api/whatsapp/automation-control', requireWhatsAppHubSession, async (req, res) => {
  try { return res.json({ success: true, control: await getWhatsAppAutomationControl(), minimumGapMs: WHATSAPP_GLOBAL_GAP_MS, backlogExtraMs: WHATSAPP_BACKLOG_EXTRA_MS }); }
  catch (error) { return res.status(500).json({ success: false, message: error.message || 'Could not load WhatsApp control.' }); }
});

app.get('/api/whatsapp/queue', requireWhatsAppHubSession, async (req, res) => {
  try {
    const snapshot = await whatsappQueueTicketsRef.where('active', '==', true).limit(100).get();
    const items = snapshot.docs.map(item => ({ id: item.id, ...item.data() }))
      .sort((a, b) => Number(a.sendAtMs || 0) - Number(b.sendAtMs || 0));
    return res.json({ success: true, items, pendingCount: items.filter(item => item.status === 'WAITING').length });
  } catch (error) {
    console.error('WhatsApp queue lookup failed:', error?.message || error);
    return res.status(500).json({ success: false, message: 'Could not load the WhatsApp queue.' });
  }
});

app.post('/api/whatsapp/automation-control', requireWhatsAppHubSession, async (req, res) => {
  try {
    if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ success: false, message: 'enabled must be true or false.' });
    const control = await setWhatsAppAutomationControl(req.body.enabled, 'ATWOK Automation Centre');
    return res.json({ success: true, control, message: control.enabled ? 'WhatsApp automations enabled. Waiting messages will resume.' : 'WhatsApp automations paused. No new messages will be sent.' });
  } catch (error) { return res.status(500).json({ success: false, message: error.message || 'Could not update WhatsApp control.' }); }
});

// ============================================================
// SHOPIFY NEW-ORDER MANUAL SYNC (NO HISTORICAL IMPORT)
// ============================================================
// Uses the Dev Dashboard client-credentials grant. Credentials remain server-side.
const SHOPIFY_SHOP = String(process.env.SHOPIFY_SHOP || 'atwok-store').trim().replace(/^https?:\/\//, '').replace(/\.myshopify\.com\/?$/i, '');
const SHOPIFY_CLIENT_ID = process.env.SHOPIFY_CLIENT_ID || '';
const SHOPIFY_CLIENT_SECRET = process.env.SHOPIFY_CLIENT_SECRET || '';
const SHOPIFY_API_VERSION = process.env.SHOPIFY_API_VERSION || '2026-10';
let shopifyAccessTokenCache = null;
let shopifyAccessTokenExpiresAt = 0;
let shopifySyncInProgress = false;
const SHOPIFY_SYNC_STATE_REF = db.collection('integrations').doc('shopifyNewOrderSync');

async function getShopifyAdminAccessToken() {
  if (shopifyAccessTokenCache && Date.now() < shopifyAccessTokenExpiresAt - 5 * 60 * 1000) {
    return shopifyAccessTokenCache;
  }
  if (!SHOPIFY_SHOP || !SHOPIFY_CLIENT_ID || !SHOPIFY_CLIENT_SECRET) {
    throw new Error('Shopify connection is not configured. Add SHOPIFY_SHOP, SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET in Render.');
  }
  const tokenResponse = await axios.post(
    `https://${SHOPIFY_SHOP}.myshopify.com/admin/oauth/access_token`,
    { client_id: SHOPIFY_CLIENT_ID, client_secret: SHOPIFY_CLIENT_SECRET, grant_type: 'client_credentials' },
    { headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, timeout: 20000 }
  );
  const token = tokenResponse.data?.access_token;
  if (!token) throw new Error('Shopify did not return an Admin API access token. Check the app credentials and installation.');
  shopifyAccessTokenCache = token;
  shopifyAccessTokenExpiresAt = Date.now() + (Number(tokenResponse.data.expires_in || 86400) * 1000);
  return token;
}

async function shopifyGraphql(query, variables = {}) {
  const token = await getShopifyAdminAccessToken();
  const response = await axios.post(
    `https://${SHOPIFY_SHOP}.myshopify.com/admin/api/${SHOPIFY_API_VERSION}/graphql.json`,
    { query, variables },
    { headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token, Accept: 'application/json' }, timeout: 30000 }
  );
  if (Array.isArray(response.data?.errors) && response.data.errors.length) {
    throw new Error(response.data.errors.map(item => item.message).join('; '));
  }
  return response.data?.data;
}

function shopifyGraphqlOrderToFirebaseOrder(order) {
  const shipping = order.shippingAddress || order.billingAddress || {};
  const lineItems = (order.lineItems?.nodes || []).map(item => ({
    id: item.id || null,
    title: item.title || item.sku || 'Shopify Item',
    variantTitle: item.variantTitle || '',
    quantity: Math.max(1, Number(item.quantity || 1)),
    price: Number(item.originalUnitPriceSet?.shopMoney?.amount || 0),
    sku: item.sku || ''
  }));
  const productTitle = lineItems.length
    ? lineItems.map(item => `${item.title}${item.variantTitle ? ` - ${item.variantTitle}` : ''} × ${item.quantity}`).join(', ')
    : 'Shopify Item';
  const mainPhone = shipping.phone || order.phone || order.billingAddress?.phone || '';
  const extraPhoneAttribute = (order.customAttributes || order.noteAttributes || []).find(attr => {
    const name = String(attr.key || attr.name || '').toLowerCase();
    return name.includes('phone') || name.includes('mobile') || name.includes('extra');
  });
  const extraPhone = extraPhoneAttribute?.value || '';
  const displayPhone = extraPhone && extraPhone !== mainPhone ? `${mainPhone} / ${extraPhone}` : mainPhone;
  const financial = String(order.displayFinancialStatus || '').toUpperCase();
  const gatewayText = (order.paymentGatewayNames || []).join(' ').toLowerCase();
  const paymentMode = ['PAID', 'PARTIALLY_PAID'].includes(financial) ? 'Prepaid'
    : (/cash on delivery|\bcod\b|collect on delivery/.test(gatewayText) ? 'COD'
    : (['PENDING', 'AUTHORIZED', 'UNPAID'].includes(financial) ? 'Unpaid' : 'Unknown'));
  const customerName = `${shipping.firstName || ''} ${shipping.lastName || ''}`.trim()
    || `${order.customer?.firstName || ''} ${order.customer?.lastName || ''}`.trim()
    || 'Guest Customer';
  const address = [shipping.address1, shipping.address2, shipping.city, shipping.province, shipping.zip].filter(Boolean).join(', ');
  return {
    shopifyOrderId: order.name || order.id,
    shopifyNumericId: String(order.id || '').split('/').pop(),
    customerName, phone: displayPhone, address,
    receiverAddress1: shipping.address1 || '', receiverAddress2: shipping.address2 || '',
    receiverCity: shipping.city || '', receiverState: shipping.province || shipping.provinceCode || '',
    receiverPincode: shipping.zip || '', email: order.email || order.customer?.email || '',
    product: productTitle, lineItems, quantity: lineItems[0]?.quantity || 1,
    amount: String(order.totalPriceSet?.shopMoney?.amount || '0'), paymentMode,
    createdAt: order.createdAt || new Date().toISOString(), status: 'Pending', remarks: '',
    indiaPost: { status: 'NOT_BOOKED', articleNumber: '', barcode: '', bookingReference: '', batchId: '', mailBookingDomId: null, correlationId: '', calculatedTariff: null, currency: 'INR', bookedAt: null, errorMessage: '' }
  };
}

function requireShopifySyncSession(req, res, next) {
  const authorization = String(req.get('authorization') || '');
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  if (!verifyWhatsAppHubSession(token)) {
    return res.status(401).json({ success: false, message: 'Your secure session has expired. Please log in again.' });
  }
  return next();
}

app.post('/api/shopify/sync-new-orders', requireShopifySyncSession, async (req, res) => {
  if (shopifySyncInProgress) {
    return res.status(409).json({ success: false, message: 'A Shopify sync is already running. Please wait.' });
  }
  shopifySyncInProgress = true;
  try {
    const stateSnapshot = await SHOPIFY_SYNC_STATE_REF.get();
    const savedLastSync = stateSnapshot.exists ? stateSnapshot.data()?.lastSuccessfulSyncAt : null;
    // First run checks only about 15 minutes (including the overlap), never historical orders.
    const sinceDate = savedLastSync?.toDate ? savedLastSync.toDate() : new Date(Date.now() - 13 * 60 * 1000);
    const overlapDate = new Date(sinceDate.getTime() - 2 * 60 * 1000);
    const search = `created_at:>'${overlapDate.toISOString()}'`;
    const query = `query NewOrders($cursor: String, $search: String!) {
      orders(first: 100, after: $cursor, query: $search, sortKey: CREATED_AT) {
        edges { cursor node { id name createdAt email phone displayFinancialStatus paymentGatewayNames
          totalPriceSet { shopMoney { amount currencyCode } }
          customer { firstName lastName email }
          shippingAddress { firstName lastName phone address1 address2 city province provinceCode zip }
          billingAddress { firstName lastName phone address1 address2 city province provinceCode zip }
          customAttributes { key value }
          lineItems(first: 100) { nodes { id title variantTitle quantity sku originalUnitPriceSet { shopMoney { amount } } } }
        } }
        pageInfo { hasNextPage endCursor }
      }
    }`;
    let cursor = null;
    let pages = 0;
    let fetched = 0;
    let created = 0;
    let updated = 0;
    do {
      const data = await shopifyGraphql(query, { cursor, search });
      const connection = data?.orders;
      if (!connection) throw new Error('Shopify returned an empty orders response.');
      const edges = connection.edges || [];
      for (const edge of edges) {
        const firebaseOrder = shopifyGraphqlOrderToFirebaseOrder(edge.node);
        if (!firebaseOrder.shopifyOrderId) continue;
        const result = await saveOrUpdateOrder(firebaseOrder);
        fetched += 1;
        if (result.status === 'created') {
          created += 1;
          if (result.orderDocId) {
            setImmediate(() => {
              sendAutomaticOrderConfirmation(result.orderDocId).catch(error => {
                console.error('Automatic Shopify sync confirmation task failed:', error?.message || error);
              });
            });
          }
        } else updated += 1;
      }
      pages += 1;
      cursor = connection.pageInfo?.endCursor || null;
      if (!connection.pageInfo?.hasNextPage) break;
      if (pages >= 10) throw new Error('Safety limit reached while paging Shopify orders. Run sync again to continue.');
    } while (cursor);

    const completedAt = new Date();
    await SHOPIFY_SYNC_STATE_REF.set({
      lastSuccessfulSyncAt: completedAt,
      lastFetchedCount: fetched,
      lastCreatedCount: created,
      lastUpdatedCount: updated,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
    return res.json({
      success: true, message: fetched ? `Fetched ${fetched} new/recent order(s).` : 'You are up to date. No new Shopify orders found.',
      fetched, created, updated, lastSuccessfulSyncAt: completedAt.toISOString()
    });
  } catch (error) {
    console.error('Shopify manual new-order sync failed:', error.response?.data || error.message);
    return res.status(502).json({ success: false, message: error.response?.data?.errors?.[0]?.message || error.message || 'Shopify sync failed.' });
  } finally {
    shopifySyncInProgress = false;
  }
});


// ============================================================
// SHOPIFY ORDER CALLING: FETCH AN EXPLICIT SHOPIFY ID RANGE
// ============================================================
app.post('/api/shopify/orders-by-id-range', requireShopifySyncSession, async (req, res) => {
  const fromId = String(req.body?.fromId || '').trim().toUpperCase();
  const toId = String(req.body?.toId || '').trim().toUpperCase();
  const parseId = value => {
    const match = value.match(/^#?([A-Z]+)-?(\d+)$/);
    return match ? { prefix: match[1], number: Number(match[2]) } : null;
  };
  const from = parseId(fromId);
  const to = parseId(toId);

  if (!from || !to || from.prefix !== to.prefix || from.number > to.number) {
    return res.status(400).json({ success: false, message: 'Enter valid Shopify IDs with the same prefix and an ascending numeric range (for example AS4200 to AS4280).' });
  }
  if (to.number - from.number > 5000) {
    return res.status(400).json({ success: false, message: 'The selected range is too large. Please request a maximum of 5,001 order numbers at a time.' });
  }

  try {
    // Use explicit order-name searches. Shopify's wildcard name search can
    // return no matches for valid order names, so avoid name:PREFIX* here.
    const requestedNames = [];
    for (let number = from.number; number <= to.number; number += 1) requestedNames.push(`${from.prefix}-${number}`);

    const query = `query OrderCallingRange($cursor: String, $search: String!) {
      orders(first: 250, after: $cursor, query: $search) {
        edges { node {
          id name createdAt email phone displayFinancialStatus paymentGatewayNames
          totalPriceSet { shopMoney { amount currencyCode } }
          customer { firstName lastName email }
          shippingAddress { firstName lastName phone address1 address2 city province provinceCode zip }
          billingAddress { firstName lastName phone address1 address2 city province provinceCode zip }
          customAttributes { key value }
          lineItems(first: 100) { nodes { id title variantTitle quantity sku originalUnitPriceSet { shopMoney { amount } } } }
        } }
        pageInfo { hasNextPage endCursor }
      }
    }`;

    const foundByName = new Map();
    let created = 0;
    let updated = 0;
    let fetched = 0;
    let queryGroups = 0;

    for (let offset = 0; offset < requestedNames.length; offset += 40) {
      const group = requestedNames.slice(offset, offset + 40);
      const search = group.map(name => `name:${JSON.stringify(name)}`).join(' OR ');
      let cursor = null;
      let pages = 0;
      do {
        const data = await shopifyGraphql(query, { cursor, search });
        const connection = data?.orders;
        if (!connection) throw new Error(`Shopify returned an empty orders response while checking ${group[0]}–${group[group.length - 1]}.`);

        for (const edge of connection.edges || []) {
          const node = edge.node || {};
          const normalizedName = String(node.name || '').trim().replace(/^#/, '').replace(/-/g, '').toUpperCase();
          const match = normalizedName.match(/^([A-Z]+)(\d+)$/);
          if (!match || match[1] !== from.prefix) continue;
          const orderNumber = Number(match[2]);
          if (orderNumber < from.number || orderNumber > to.number || foundByName.has(normalizedName)) continue;

          const firebaseOrder = shopifyGraphqlOrderToFirebaseOrder(node);
          if (!firebaseOrder.shopifyOrderId) continue;
          const saved = await saveOrUpdateOrder(firebaseOrder);
          const orderDoc = await db.collection('orders').doc(saved.orderDocId).get();
          if (!orderDoc.exists) continue;
          foundByName.set(normalizedName, { id: orderDoc.id, ...orderDoc.data() });
          fetched += 1;
          if (saved.status === 'created') created += 1;
          else updated += 1;
        }

        pages += 1;
        cursor = connection.pageInfo?.endCursor || null;
        if (!connection.pageInfo?.hasNextPage) break;
        if (pages >= 5) throw new Error(`Safety limit reached while checking Shopify order names beginning at ${group[0]}. Try a smaller range.`);
      } while (cursor);
      queryGroups += 1;
    }

    const orders = [...foundByName.values()].sort((a, b) => {
      const getNumber = value => Number(String(value || '').replace(/^#?[A-Z]+-?/i, '')) || 0;
      return getNumber(a.shopifyOrderId) - getNumber(b.shopifyOrderId);
    });
    console.log(`Order Calling Shopify range ${fromId}–${toId}: ${orders.length} matching orders across ${queryGroups} search group(s).`);
    return res.json({ success: true, fromId, toId, fetched, created, updated, orders });
  } catch (error) {
    console.error('Shopify Order Calling range fetch failed:', error.response?.data || error.message);
    return res.status(502).json({ success: false, message: error.response?.data?.errors?.[0]?.message || error.message || 'Could not fetch this order range from Shopify.' });
  }
});

// ============================================================
// SHOPIFY DATE-WISE ORDER COUNT ONLY (NO ORDER RECORD FETCH)
// ============================================================
app.get('/api/shopify/orders-count', requireShopifySyncSession, async (req, res) => {
  const date = String(req.query.date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ success: false, message: 'Provide date in YYYY-MM-DD format.' });
  }
  try {
    const [year, month, day] = date.split('-').map(Number);
    const startLocal = new Date(Date.UTC(year, month - 1, day, -5, -30, 0, 0));
    const endLocal = new Date(startLocal.getTime() + 24 * 60 * 60 * 1000);
    const search = `created_at:>=${startLocal.toISOString()} created_at:<${endLocal.toISOString()}`;
    const query = `query ShopifyOrdersCount($search: String!) {
      ordersCount(query: $search) { count precision }
    }`;
    const data = await shopifyGraphql(query, { search });
    const result = data?.ordersCount;
    if (!result || typeof result.count !== 'number') {
      throw new Error('Shopify did not return an order count.');
    }
    return res.json({
      success: true,
      date,
      timezone: 'Asia/Kolkata',
      count: result.count,
      precision: result.precision || 'EXACT'
    });
  } catch (error) {
    console.error('Shopify date-wise order count failed:', error.response?.data || error.message);
    return res.status(502).json({
      success: false,
      message: error.response?.data?.errors?.[0]?.message || error.message || 'Could not retrieve Shopify order count.'
    });
  }
});


// ============================================================
// AUTOMATIC SHOPIFY FULFILMENT AFTER INDIA POST BARCODE ALLOCATION
// ============================================================
// The frontend calls this only after the barcode has been committed to Firestore.
// This route is protected by the existing ATWOK secure session and does not
// depend on the WhatsApp CRM provider/token.
app.post('/api/shopify/fulfill-with-tracking', requireShopifySyncSession, async (req, res) => {
  const orderDocId = String(req.body?.orderDocId || '').trim();
  const requestedShopifyOrderId = String(req.body?.shopifyOrderId || '').trim();
  const trackingNumber = String(req.body?.trackingNumber || '').trim().toUpperCase();

  if (!orderDocId || !requestedShopifyOrderId || !/^(EL|EY)\d{9,10}IN$/.test(trackingNumber)) {
    return res.status(400).json({ success: false, message: 'A valid order document, Shopify order ID and India Post tracking number are required.' });
  }

  const orderRef = db.collection('orders').doc(orderDocId);
  try {
    const orderSnapshot = await orderRef.get();
    if (!orderSnapshot.exists) {
      return res.status(404).json({ success: false, message: 'The allocated order was not found in Firebase.' });
    }
    const orderData = orderSnapshot.data() || {};
    const savedShopifyOrderId = String(orderData.shopifyOrderId || orderData.orderId || '').trim();
    if (!savedShopifyOrderId || savedShopifyOrderId !== requestedShopifyOrderId) {
      return res.status(409).json({ success: false, message: 'The Shopify order ID does not match the selected Firebase order.' });
    }
    const savedBarcode = String(orderData.indiaPost?.articleNumber || '').trim().toUpperCase();
    if (savedBarcode !== trackingNumber) {
      return res.status(409).json({ success: false, message: 'The tracking number does not match the barcode saved on this order.' });
    }

    const existingSync = orderData.shopifyFulfillment || {};
    if (existingSync.status === 'SUCCESS' && existingSync.trackingNumber === trackingNumber && existingSync.fulfillmentId) {
      return res.json({ success: true, alreadySynced: true, fulfillmentId: existingSync.fulfillmentId, message: 'This barcode is already synced to Shopify.' });
    }

    await orderRef.set({ shopifyFulfillment: {
      status: 'PROCESSING', trackingNumber, startedAt: FieldValue.serverTimestamp(), error: ''
    } }, { merge: true });

    const orderSearchName = savedShopifyOrderId.startsWith('#') ? savedShopifyOrderId : `#${savedShopifyOrderId}`;
    const shopifyOrderQuery = `query FindOrderForFulfillment($search: String!) {
      orders(first: 5, query: $search) {
        nodes {
          id name displayFulfillmentStatus
          fulfillments(first: 30) { id status trackingInfo { company number url } }
          fulfillmentOrders(first: 30) {
            nodes {
              id status
              lineItems(first: 100) { nodes { id remainingQuantity } }
            }
          }
        }
      }
    }`;
    const found = await shopifyGraphql(shopifyOrderQuery, { search: `name:${JSON.stringify(orderSearchName)}` });
    const candidates = found?.orders?.nodes || [];
    const shopifyOrder = candidates.find(item => String(item.name || '').trim() === orderSearchName)
      || candidates.find(item => String(item.name || '').trim() === savedShopifyOrderId);
    if (!shopifyOrder) throw new Error(`Shopify order ${savedShopifyOrderId} could not be found. Check that this order belongs to the configured store.`);

    const existingFulfillments = shopifyOrder.fulfillments || [];
    const sameTrackingFulfillment = existingFulfillments.find(fulfillment =>
      (fulfillment.trackingInfo || []).some(info => String(info.number || '').trim().toUpperCase() === trackingNumber)
    );
    if (sameTrackingFulfillment) {
      await orderRef.set({ shopifyFulfillment: {
        status: 'SUCCESS', trackingNumber, fulfillmentId: sameTrackingFulfillment.id,
        syncedAt: FieldValue.serverTimestamp(), error: '', alreadyExistedInShopify: true
      }, 'indiaPost.shopifySyncStatus': 'SYNCED' }, { merge: true });
      return res.json({ success: true, alreadySynced: true, fulfillmentId: sameTrackingFulfillment.id, message: 'This tracking number already exists in Shopify.' });
    }

    const openFulfillmentOrders = (shopifyOrder.fulfillmentOrders?.nodes || []).filter(fo => {
      const status = String(fo.status || '').toUpperCase();
      const hasRemaining = (fo.lineItems?.nodes || []).some(line => Number(line.remainingQuantity || 0) > 0);
      return ['OPEN', 'IN_PROGRESS'].includes(status) && hasRemaining;
    });
    if (!openFulfillmentOrders.length) {
      throw new Error(`Shopify has no unfulfilled items remaining for ${savedShopifyOrderId}. No duplicate fulfilment was created.`);
    }

    const fulfillmentMutation = `mutation CreateIndiaPostFulfillment($fulfillment: FulfillmentInput!) {
      fulfillmentCreate(fulfillment: $fulfillment) {
        fulfillment { id status trackingInfo { company number url } }
        userErrors { field message }
      }
    }`;
    const trackingUrl = `https://speedpost.live/track?n=${encodeURIComponent(trackingNumber)}`;
    const mutationResult = await shopifyGraphql(fulfillmentMutation, {
      fulfillment: {
        lineItemsByFulfillmentOrder: openFulfillmentOrders.map(fo => ({ fulfillmentOrderId: fo.id })),
        trackingInfo: { company: 'India Post', number: trackingNumber, url: trackingUrl },
        notifyCustomer: false
      }
    });
    const payload = mutationResult?.fulfillmentCreate;
    if (payload?.userErrors?.length) {
      throw new Error(payload.userErrors.map(item => item.message).join('; '));
    }
    if (!payload?.fulfillment?.id) throw new Error('Shopify did not return a fulfilment ID.');

    await orderRef.set({ shopifyFulfillment: {
      status: 'SUCCESS', trackingNumber, trackingUrl,
      fulfillmentId: payload.fulfillment.id,
      fulfillmentStatus: payload.fulfillment.status || 'SUCCESS',
      syncedAt: FieldValue.serverTimestamp(), error: ''
    }, 'indiaPost.shopifySyncStatus': 'SYNCED' }, { merge: true });

    console.log(`📦 Shopify fulfilment created: order=${savedShopifyOrderId}, tracking=${trackingNumber}, fulfillment=${payload.fulfillment.id}`);
    return res.json({ success: true, fulfillmentId: payload.fulfillment.id, trackingNumber, trackingUrl, message: 'India Post tracking number added and Shopify fulfilment created.' });
  } catch (error) {
    console.error('Shopify fulfilment/tracking sync failed:', error.response?.data || error.message || error);
    try {
      await orderRef.set({ shopifyFulfillment: {
        status: 'FAILED', trackingNumber, failedAt: FieldValue.serverTimestamp(),
        error: String(error.response?.data?.errors?.[0]?.message || error.message || 'Shopify fulfilment failed.').slice(0, 1000)
      }, 'indiaPost.shopifySyncStatus': 'FAILED' }, { merge: true });
    } catch (saveError) {
      console.error('Could not save Shopify fulfilment failure state:', saveError.message || saveError);
    }
    return res.status(502).json({ success: false, message: error.response?.data?.errors?.[0]?.message || error.message || 'Shopify fulfilment failed.' });
  }
});

function normalizeHubShopifyOrderId(value) {
  return String(value || '').trim();
}

function getExactWhatsAppProductName(order) {
  if (!order || typeof order !== 'object') return '';

  const isPlaceholder = value => {
    const text = String(value ?? '').trim();
    return !text || /^(shopify product|shopify item|product|ordered item|unnamed product|item|your order)$/i.test(text);
  };

  const asTitle = value => {
    if (typeof value === 'string' || typeof value === 'number') {
      const text = String(value).trim();
      return isPlaceholder(text) ? '' : text;
    }
    if (value && typeof value === 'object') {
      return asTitle(
        value.title || value.name || value.product_title ||
        value.productName || value.product_name
      );
    }
    return '';
  };

  const titlesFrom = collection => {
    const items = Array.isArray(collection)
      ? collection
      : (collection && typeof collection === 'object' ? Object.values(collection) : []);
    return items
      .map(item => item?.title || item?.name || item?.product_title || item?.productName || item?.product_name)
      .map(asTitle)
      .filter(Boolean)
      .join(' + ');
  };

  const originalCandidates = [
    order.originalShopifyProductName,
    order.shopifyProductTitle,
    titlesFrom(order.line_items),
    titlesFrom(order.lineItems),
    titlesFrom(order.items),
    titlesFrom(order.orderItems),
    titlesFrom(order.products)
  ];

  for (const candidate of originalCandidates) {
    const title = asTitle(candidate);
    if (title) return title;
  }

  const directCandidates = [
    order.product,
    order.productName,
    order.product_name,
    order.productTitle,
    order.product_title,
    order.title,
    order.name,
    order.productDetailsSnapshot?.productName,
    order.productDetailsSnapshot?.title,
    order.productDetails?.productName,
    order.productDetails?.title,
    order.productInfo?.productName,
    order.productInfo?.title,
    order.line_items?.[0]?.product?.title,
    order.line_items?.[0]?.product?.name,
    order.lineItems?.[0]?.product?.title,
    order.lineItems?.[0]?.product?.name,
    order.items?.[0]?.product?.title,
    order.items?.[0]?.product?.name
  ];

  for (const candidate of directCandidates) {
    const title = asTitle(candidate);
    if (title) return title;
  }

  return '';
}

function getWhatsAppOrderPhone(order) {
  return normalizeWhatsAppPhone(order.phone || order.mobile || order.customerPhone || '');
}

function scoreWhatsAppOrderDocument(docSnap) {
  const data = docSnap.data() || {};
  let score = 0;
  const productTitle = getExactWhatsAppProductName(data);
  if (productTitle) score += 100 + Math.min(productTitle.length, 80) / 100;
  if (data.customerName) score += 10;
  if (data.phone || data.mobile || data.customerPhone) score += 10;
  if (data.amount !== undefined || data.price !== undefined) score += 5;
  if (data.createdAt || data.created_at) score += 1;
  return score;
}

function selectPreferredWhatsAppOrderDoc(docs) {
  if (!Array.isArray(docs) || docs.length === 0) return null;
  return [...docs].sort((a, b) => {
    const scoreDifference = scoreWhatsAppOrderDocument(b) - scoreWhatsAppOrderDocument(a);
    if (scoreDifference !== 0) return scoreDifference;
    return String(a.id).localeCompare(String(b.id));
  })[0];
}

async function resolveOrdersByShopifyIds(orderIds) {
  const ordersRef = db.collection('orders');
  const variantsById = new Map();
  const allVariants = [];

  for (const requestedId of orderIds) {
    const variants = [...new Set([
      requestedId,
      requestedId.replace(/^#+/, ''),
      requestedId.startsWith('#') ? requestedId : `#${requestedId}`
    ].filter(Boolean))];
    variantsById.set(requestedId, variants);
    allVariants.push(...variants);
  }

  const uniqueVariants = [...new Set(allVariants)];
  const docsByRequestedId = new Map(orderIds.map(id => [id, new Map()]));

  const readFieldInBatches = async (field, values) => {
    for (let i = 0; i < values.length; i += 30) {
      const chunk = values.slice(i, i + 30);
      const snapshot = await ordersRef.where(field, 'in', chunk).get();
      snapshot.forEach(docSnap => {
        const data = docSnap.data() || {};
        const storedId = normalizeHubShopifyOrderId(data[field]);
        for (const requestedId of orderIds) {
          if (variantsById.get(requestedId).some(v => normalizeHubShopifyOrderId(v) === storedId)) {
            docsByRequestedId.get(requestedId).set(docSnap.id, docSnap);
          }
        }
      });
    }
  };

  await readFieldInBatches('shopifyOrderId', uniqueVariants);

  const missingIds = orderIds.filter(id => docsByRequestedId.get(id).size === 0);
  if (missingIds.length) {
    const missingVariants = [...new Set(missingIds.flatMap(id => variantsById.get(id)))];
    for (const legacyField of ['orderId', 'shopify_order_id']) {
      await readFieldInBatches(legacyField, missingVariants);
      if (missingIds.some(id => docsByRequestedId.get(id).size > 0)) break;
    }
  }

  const resolvedMap = new Map();
  for (const requestedId of orderIds) {
    const chosenDoc = selectPreferredWhatsAppOrderDoc([...docsByRequestedId.get(requestedId).values()]);
    if (chosenDoc) resolvedMap.set(requestedId, chosenDoc);
  }
  return resolvedMap;
}

function buildWhatsAppConfirmationMessage(order, template, requestedOrderId = '') {
  const customerName = String(order.customerName || 'Customer').trim();
  const productName = getExactWhatsAppProductName(order) || 'your order';
  const rawAmount = String(order.amount ?? order.price ?? '0').replace(/[₹,\s]/g, '');
  const numericAmount = Number(rawAmount);
  const price = Number.isFinite(numericAmount)
    ? numericAmount.toLocaleString('en-IN', { maximumFractionDigits: 2 })
    : String(order.amount ?? order.price ?? '0');
  const orderId = String(order.shopifyOrderId || order.orderId || order.shopify_order_id || requestedOrderId || '').trim();
  const paymentMode = String(order.paymentMode || (order.isPrepaid ? 'Prepaid' : 'COD')).trim();
  const address = String(order.address || [
    order.receiverAddress1, order.receiverAddress2, order.receiverCity,
    order.receiverState, order.receiverPincode
  ].filter(Boolean).join(', ')).trim();

  return String(template)
    .replace(/\{name\}/gi, customerName)
    .replace(/\{product\}/gi, productName)
    .replace(/\{price\}/gi, price)
    .replace(/\{orderId\}/gi, orderId)
    .replace(/\{paymentMode\}/gi, paymentMode)
    .replace(/\{address\}/gi, address);
}

const AUTO_ORDER_CONFIRMATION_TEMPLATE =
  `📦 ATWOK – ORDER RECEIVED\n\n` +
  `Hello {name}! 👋\n\n` +
  `We have received your order.\n\n` +
  `Product: {product}\n` +
  `Order ID: {orderId}\n` +
  `Order Amount: ₹{price}\n` +
  `Payment Mode: {paymentMode}\n` +
  `Delivery Address: {address}\n\n` +
  `🚚 Your order is expected to be delivered within 2–3 days through India Post after dispatch.\n\n` +
  `*PLEASE CONFIRM YOUR ORDER BY REPLYING YES*\n\n` +
  `After your confirmation, we will prepare and dispatch your parcel. Your tracking ID will be shared after dispatch.\n\n` +
  `Thank you for choosing ATWOK! ❤️`;

const META_ORDER_CONFIRMATION_TEMPLATE = 'atwok_order_confirmation';
const META_ORDER_CONFIRMATION_LANGUAGE = 'en';

// Sends the approved Meta template. Body variables:
// {{1}} customer name, {{2}} Shopify order ID, {{3}} product name.
// The Meta template must be approved with all three body placeholders,
// plus the existing two quick-reply buttons. Other automations remain unchanged.
async function sendMetaOrderConfirmationTemplate(phone, customerName, orderId, productName) {
  if (!META_WHATSAPP_ACCESS_TOKEN || !META_WHATSAPP_PHONE_NUMBER_ID) {
    throw new Error('Meta WhatsApp is not configured. Add META_WHATSAPP_ACCESS_TOKEN and META_WHATSAPP_PHONE_NUMBER_ID in Render.');
  }

  const to = normalizeWhatsAppPhone(phone);
  const graphVersion = META_GRAPH_API_VERSION.replace(/^\/+|\/+$/g, '');
  const endpoint = `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(META_WHATSAPP_PHONE_NUMBER_ID)}/messages`;
  const response = await axios.post(endpoint, {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'template',
    template: {
      name: META_ORDER_CONFIRMATION_TEMPLATE,
      language: { code: META_ORDER_CONFIRMATION_LANGUAGE },
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: String(customerName || 'Customer') },
            { type: 'text', text: String(orderId || '') },
            { type: 'text', text: String(productName || 'Product') }
          ]
        },
        {
          type: 'button',
          sub_type: 'quick_reply',
          index: '0',
          parameters: [{ type: 'payload', payload: 'CONFIRM_ORDER' }]
        },
        {
          type: 'button',
          sub_type: 'quick_reply',
          index: '1',
          parameters: [{ type: 'payload', payload: 'CANCEL_ORDER' }]
        }
      ]
    }
  }, {
    headers: {
      Authorization: `Bearer ${META_WHATSAPP_ACCESS_TOKEN}`,
      'Content-Type': 'application/json'
    },
    timeout: 30000
  });

  const messageId = response.data?.messages?.[0]?.id || '';
  if (!messageId) throw new Error('Meta did not confirm the template message send.');
  await saveMetaOutgoingMessage({
    to,
    messageId,
    type: 'template',
    body: `ATWOK order confirmation\\nCustomer: ${String(customerName || 'Customer')}\\nOrder: ${String(orderId || '')}\\nProduct: ${String(productName || 'Product')}`,
    templateName: META_ORDER_CONFIRMATION_TEMPLATE,
    templateParameters: [customerName || 'Customer', orderId || '', productName || 'Product'],
    source: 'META_ORDER_CONFIRMATION_TEMPLATE'
  });
  return { messageId, to, response: response.data };
}

const META_ORDER_HOLD_TEMPLATE = 'atwok_order_on_hold';
const META_ORDER_HOLD_LANGUAGE = 'en';

// Sends the approved Meta Hold template. Body variables:
// {{1}} customer name, {{2}} Shopify order ID, {{3}} product name.
// The approved URL button uses https://speedpost.live/track?n={{1}};
// Meta receives the India Post tracking ID as the dynamic URL parameter.
async function sendMetaOrderHoldTemplate(phone, customerName, orderId, productName, trackingId) {
  if (!META_WHATSAPP_ACCESS_TOKEN || !META_WHATSAPP_PHONE_NUMBER_ID) {
    throw new Error('Meta WhatsApp is not configured. Add META_WHATSAPP_ACCESS_TOKEN and META_WHATSAPP_PHONE_NUMBER_ID in Render.');
  }

  const safeTrackingId = String(trackingId || '').trim();
  if (!safeTrackingId) throw new Error('Tracking ID is required for the Hold template.');

  const to = normalizeWhatsAppPhone(phone);
  const graphVersion = META_GRAPH_API_VERSION.replace(/^\/+|\/+$/g, '');
  const endpoint = `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(META_WHATSAPP_PHONE_NUMBER_ID)}/messages`;
  const response = await axios.post(endpoint, {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'template',
    template: {
      name: META_ORDER_HOLD_TEMPLATE,
      language: { code: META_ORDER_HOLD_LANGUAGE },
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: String(customerName || 'Customer') },
            { type: 'text', text: String(orderId || '') },
            { type: 'text', text: String(productName || 'Product') }
          ]
        },
        {
          type: 'button',
          sub_type: 'url',
          index: '0',
          parameters: [{ type: 'text', text: safeTrackingId }]
        }
      ]
    }
  }, {
    headers: {
      Authorization: `Bearer ${META_WHATSAPP_ACCESS_TOKEN}`,
      'Content-Type': 'application/json'
    },
    timeout: 30000
  });

  const messageId = response.data?.messages?.[0]?.id || '';
  if (!messageId) throw new Error('Meta did not confirm the Hold template send.');
  const renderedBody = `⚠️ Hi ${String(customerName || 'Customer')},\n\nYour ATWOK order ${String(orderId || '')} is currently on hold at your local post office.\n\n📦 Product: ${String(productName || 'Product')}\n\n🚨 We kindly request you to collect your parcel from the post office as soon as possible.\n\n🔗 You can track your shipment using the button below to check the post office details.\n\nIf you need any assistance, please reply to this message.\n\nThank you,\nATWOK Team`;
  await saveMetaOutgoingMessage({
    to,
    messageId,
    type: 'template',
    body: renderedBody,
    templateName: META_ORDER_HOLD_TEMPLATE,
    templateParameters: [customerName || 'Customer', orderId || '', productName || 'Product'],
    templateButtonText: 'Track your order',
    templateButtonUrl: `https://speedpost.live/track?n=${encodeURIComponent(safeTrackingId)}`,
    source: 'META_ORDER_HOLD_TEMPLATE'
  });
  return { messageId, to, response: response.data };
}

const META_ORDER_DISPATCH_TEMPLATE = 'atwok_order_dispatched';
const META_ORDER_DISPATCH_LANGUAGE = 'en';

// Sends the approved dispatch template. Body variables:
// {{1}} customer name, {{2}} Shopify order number, {{3}} India Post tracking ID.
// The approved URL button is https://speedpost.live/s/{{1}}, so Meta receives
// only the dynamic tracking-ID suffix as the button parameter.
async function sendMetaOrderDispatchTemplate(phone, customerName, orderId, trackingId) {
  if (!META_WHATSAPP_ACCESS_TOKEN || !META_WHATSAPP_PHONE_NUMBER_ID) {
    throw new Error('Meta WhatsApp is not configured. Add META_WHATSAPP_ACCESS_TOKEN and META_WHATSAPP_PHONE_NUMBER_ID in Render.');
  }

  const safeTrackingId = String(trackingId || '').trim();
  if (!safeTrackingId) throw new Error('Tracking ID is required for the dispatch template.');

  const to = normalizeWhatsAppPhone(phone);
  const graphVersion = META_GRAPH_API_VERSION.replace(/^\/+|\/+$/g, '');
  const endpoint = `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(META_WHATSAPP_PHONE_NUMBER_ID)}/messages`;
  const response = await axios.post(endpoint, {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to,
    type: 'template',
    template: {
      name: META_ORDER_DISPATCH_TEMPLATE,
      language: { code: META_ORDER_DISPATCH_LANGUAGE },
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: String(customerName || 'Customer') },
            { type: 'text', text: String(orderId || '') },
            { type: 'text', text: safeTrackingId }
          ]
        },
        {
          type: 'button',
          sub_type: 'url',
          index: '0',
          parameters: [{ type: 'text', text: safeTrackingId }]
        }
      ]
    }
  }, {
    headers: {
      Authorization: `Bearer ${META_WHATSAPP_ACCESS_TOKEN}`,
      'Content-Type': 'application/json'
    },
    timeout: 30000
  });

  const messageId = response.data?.messages?.[0]?.id || '';
  if (!messageId) throw new Error('Meta did not confirm the dispatch template send.');
  const renderedBody = `Hi ${String(customerName || 'Customer')},\\n\\nGood news! Your ATWOK order ${String(orderId || '')} has just been dispatched! 🎉\\n\\nYour tracking ID is ${safeTrackingId}.\\n\\nPlease note: Tracking information may take up to 24 hours to become available after dispatch.\\n\\nYou can track your shipment using the button below.\\n\\nThank you for shopping with ATWOK!`;
  await saveMetaOutgoingMessage({
    to,
    messageId,
    type: 'template',
    body: renderedBody,
    templateName: META_ORDER_DISPATCH_TEMPLATE,
    templateParameters: [customerName || 'Customer', orderId || '', safeTrackingId],
    templateButtonText: 'Track your order',
    templateButtonUrl: `https://speedpost.live/s/${encodeURIComponent(safeTrackingId)}`,
    source: 'META_ORDER_DISPATCH_TEMPLATE'
  });
  return { messageId, to, response: response.data };
}

const META_ORDER_BUTTON_REPLIES = {
  CONFIRM_ORDER: `Your order has been confirmed successfully! 🎉\n\nYour parcel is expected to be delivered within 2–3 days.\n\nThank you for choosing ATWOK! ❤️`,
  CANCEL_ORDER: `We're sorry to hear that you'd like to cancel your order. ❤️\n\nYour cancellation request has been received.\n\nMay we know if there's any particular reason for cancelling? Is there anything we can help you with?\n\nWe're always happy to assist you!\n\nThank you for considering ATWOK. 🙏`
};

async function sendMetaOrderButtonReply(phone, body) {
  if (!META_WHATSAPP_ACCESS_TOKEN || !META_WHATSAPP_PHONE_NUMBER_ID) throw new Error('Meta WhatsApp is not configured.');
  const to = normalizeWhatsAppPhone(phone);
  const graphVersion = META_GRAPH_API_VERSION.replace(/^\/+|\/+$/g, '');
  const endpoint = `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(META_WHATSAPP_PHONE_NUMBER_ID)}/messages`;
  const response = await axios.post(endpoint, {
    messaging_product: 'whatsapp', recipient_type: 'individual', to,
    type: 'text', text: { preview_url: false, body }
  }, {
    headers: { Authorization: `Bearer ${META_WHATSAPP_ACCESS_TOKEN}`, 'Content-Type': 'application/json' }, timeout: 30000
  });
  const messageId = response.data?.messages?.[0]?.id || '';
  if (!messageId) throw new Error('Meta did not confirm the button-reply message send.');
  await db.collection('metaWhatsAppMessages').add({
    direction: 'outgoing', to, phone: to, messageId,
    message: { id: messageId, from: META_WHATSAPP_PHONE_NUMBER_ID, to,
      timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body } },
    phoneNumberId: META_WHATSAPP_PHONE_NUMBER_ID,
    source: 'META_ORDER_QUICK_REPLY_AUTOMATION', receivedAt: FieldValue.serverTimestamp()
  });
  return { messageId, to };
}

const META_CUSTOMER_AUTO_ACK_TEXT = `👋 Thank you for contacting ATWOK!\n\n🤖 This is an automated response.\n\nWe've received your message. Our team will review it and get back to you shortly.\n\nPlease don't worry if you don't receive an immediate reply. We're here to help! ❤️\n\nThank you for choosing ATWOK!`;
const META_CUSTOMER_AUTO_ACK_WINDOW_MS = 5 * 60 * 1000;

async function processMetaCustomerMessageAcknowledgement(message) {
  // Only acknowledge actual customer messages, not delivery/read/status events
  // or interactive order actions. Ignore unsupported event types safely.
  const type = String(message?.type || '').toLowerCase();
  if (!['text', 'image', 'audio', 'video', 'document', 'sticker', 'location', 'contacts'].includes(type)) return;
  if (message?.button?.payload || message?.interactive?.button_reply?.id || message?.interactive?.list_reply?.id) return;
  if (!META_WHATSAPP_ACCESS_TOKEN || !META_WHATSAPP_PHONE_NUMBER_ID) {
    console.warn('Skipping customer auto-acknowledgement: Meta WhatsApp is not configured.');
    return;
  }

  let to;
  try { to = normalizeWhatsAppPhone(message?.from || ''); }
  catch { console.warn('Skipping customer auto-acknowledgement: invalid sender phone.'); return; }

  const inboundMessageId = String(message?.id || '').trim();
  if (!inboundMessageId) return;
  const stateRef = db.collection('metaWhatsAppAutoAcknowledgements').doc(to);
  const now = Date.now();
  const claim = await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(stateRef);
    const state = snapshot.exists ? snapshot.data() || {} : {};
    // Meta can retry the same webhook. Never process the same inbound ID twice.
    if (state.lastInboundMessageId === inboundMessageId) return false;
    const lastSentAtMs = Number(state.lastSentAtMs || 0);
    if (lastSentAtMs && now - lastSentAtMs < META_CUSTOMER_AUTO_ACK_WINDOW_MS) {
      transaction.set(stateRef, { lastInboundMessageId: inboundMessageId, lastInboundAt: FieldValue.serverTimestamp() }, { merge: true });
      return false;
    }
    transaction.set(stateRef, {
      lastInboundMessageId: inboundMessageId,
      lastSentAtMs: now,
      lastInboundAt: FieldValue.serverTimestamp(),
      status: 'SENDING'
    }, { merge: true });
    return true;
  });
  if (!claim) return;

  try {
    const graphVersion = META_GRAPH_API_VERSION.replace(/^\/+|\/+$/g, '');
    const endpoint = `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(META_WHATSAPP_PHONE_NUMBER_ID)}/messages`;
    const response = await axios.post(endpoint, {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'text',
      text: { preview_url: false, body: META_CUSTOMER_AUTO_ACK_TEXT }
    }, {
      headers: { Authorization: `Bearer ${META_WHATSAPP_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
      timeout: 30000
    });
    const messageId = response.data?.messages?.[0]?.id || '';
    if (!messageId) throw new Error('Meta did not confirm the automated acknowledgement.');
    await db.collection('metaWhatsAppMessages').add({
      direction: 'outgoing', to, phone: to, messageId,
      message: { id: messageId, from: META_WHATSAPP_PHONE_NUMBER_ID, to,
        timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: META_CUSTOMER_AUTO_ACK_TEXT } },
      phoneNumberId: META_WHATSAPP_PHONE_NUMBER_ID,
      source: 'META_CUSTOMER_AUTO_ACKNOWLEDGEMENT', receivedAt: FieldValue.serverTimestamp()
    });
    await stateRef.set({ status: 'SENT', lastSentAtMs: now, lastOutboundMessageId: messageId, sentAt: FieldValue.serverTimestamp() }, { merge: true });
    console.log(`ATWOK customer auto-acknowledgement sent: ${to}, inbound=${inboundMessageId}`);
  } catch (error) {
    // Allow a later customer message to retry immediately after a send failure.
    await db.runTransaction(async transaction => {
      const snapshot = await transaction.get(stateRef);
      if (snapshot.exists && snapshot.data()?.lastInboundMessageId === inboundMessageId) {
        transaction.set(stateRef, { status: 'FAILED', lastSentAtMs: 0, error: String(error?.response?.data?.error?.message || error?.message || 'Acknowledgement failed.').slice(0, 300) }, { merge: true });
      }
    }).catch(() => {});
    console.error('ATWOK customer auto-acknowledgement failed:', error?.response?.data?.error?.message || error?.message || error);
  }
}

async function processMetaOrderButtonReply(message) {
  const payload = String(message?.button?.payload || message?.interactive?.button_reply?.id || '').trim().toUpperCase();
  if (!Object.prototype.hasOwnProperty.call(META_ORDER_BUTTON_REPLIES, payload)) return;
  const originalTemplateMessageId = String(message?.context?.id || '').trim();
  if (!originalTemplateMessageId) { console.warn(`Ignoring ${payload}: original template message context is missing.`); return; }
  let customerPhone;
  try { customerPhone = normalizeWhatsAppPhone(message?.from || ''); }
  catch { console.warn(`Ignoring ${payload}: invalid customer phone.`); return; }

  const matches = await db.collection('orders').where('whatsappConfirmation.metaMessageId', '==', originalTemplateMessageId).limit(5).get();
  const orderDoc = matches.docs.find(doc => {
    try { return getWhatsAppOrderPhone(doc.data() || {}) === customerPhone; } catch { return false; }
  });
  if (!orderDoc) { console.warn(`No matching order for ${payload}, template ${originalTemplateMessageId}.`); return; }

  const orderRef = orderDoc.ref;
  const claimed = await db.runTransaction(async transaction => {
    const fresh = await transaction.get(orderRef);
    if (!fresh.exists) return false;
    const data = fresh.data() || {};
    const confirmation = data.whatsappConfirmation || {};
    const previous = confirmation.buttonReply || {};
    if (previous.status === 'SENDING' || previous.status === 'SENT' || confirmation.metaMessageId !== originalTemplateMessageId) return false;
    transaction.set(orderRef, { whatsappConfirmation: {
      ...confirmation,
      status: payload === 'CONFIRM_ORDER' ? 'CONFIRMED' : 'CANCELLATION_REQUESTED',
      buttonReply: { payload, status: 'SENDING', receivedAt: FieldValue.serverTimestamp(), inboundMessageId: String(message?.id || '') }
    } }, { merge: true });
    return true;
  });
  if (!claimed) return;

  try {
    const sent = await sendMetaOrderButtonReply(customerPhone, META_ORDER_BUTTON_REPLIES[payload]);
    await orderRef.set({ whatsappConfirmation: { buttonReply: {
      payload, status: 'SENT', sentAt: FieldValue.serverTimestamp(),
      inboundMessageId: String(message?.id || ''), metaMessageId: sent.messageId
    } } }, { merge: true });
    console.log(`ATWOK order button reply sent: ${payload}, order=${orderDoc.id}`);
  } catch (error) {
    await orderRef.set({ whatsappConfirmation: { buttonReply: {
      payload, status: 'FAILED', failedAt: FieldValue.serverTimestamp(),
      error: error?.response?.data?.error?.message || error?.message || 'Reply send failed.'
    } } }, { merge: true });
    console.error(`ATWOK order button reply failed for ${orderDoc.id}:`, error?.response?.data || error?.message || error);
    throw error;
  }
}

async function sendAutomaticOrderConfirmation(orderDocId) {
  const orderRef = db.collection('orders').doc(String(orderDocId));
  let order = null;
  let phone = '';
  const claim = await db.runTransaction(async transaction => {
    const fresh = await transaction.get(orderRef);
    if (!fresh.exists) return { allowed: false, reason: 'Order not found.' };
    const current = fresh.data() || {};
    const previous = current.whatsappConfirmation || {};
    if (previous.status === 'SENT' || previous.status === 'SENDING' || previous.status === 'UNKNOWN') {
      return { allowed: false, reason: `Confirmation status is ${previous.status}.` };
    }
    if (getAssignedTrackingId(current)) {
      return { allowed: false, reason: 'Tracking ID is already allocated.' };
    }
    const product = getExactWhatsAppProductName(current);
    if (!product) return { allowed: false, reason: 'Product name is missing.' };
    try {
      phone = getWhatsAppOrderPhone(current);
    } catch {
      return { allowed: false, reason: 'Customer phone number is missing or invalid.' };
    }
    order = current;
    transaction.set(orderRef, {
      whatsappConfirmation: {
        ...previous, status: 'SENDING', startedAt: FieldValue.serverTimestamp(),
        source: 'SHOPIFY_NEW_ORDER_WEBHOOK', error: ''
      }
    }, { merge: true });
    return { allowed: true, product };
  });

  if (!claim.allowed) {
    console.log(`Automatic confirmation skipped for ${orderDocId}: ${claim.reason}`);
    return { success: false, skipped: true, reason: claim.reason };
  }

  const orderId = String(order.shopifyOrderId || order.orderId || orderDocId);
  try {
    const sent = await sendMetaOrderConfirmationTemplate(phone, order.customerName || 'Customer', orderId, claim.product);
    await orderRef.set({
      whatsappConfirmation: {
        status: 'SENT', sentAt: FieldValue.serverTimestamp(),
        lastSentPhone: phone, metaMessageId: sent.messageId,
        templateName: META_ORDER_CONFIRMATION_TEMPLATE,
        source: 'META_TEMPLATE_SHOPIFY_NEW_ORDER_WEBHOOK', error: ''
      }
    }, { merge: true });
    await saveWhatsAppAutomationLog('ORDER_CONFIRMATION', {
      status: 'SENT', orderDocId, shopifyOrderId: order.shopifyOrderId || order.orderId || '',
      customerName: order.customerName || '', phone, product: claim.product
    });
    return { success: true };
  } catch (error) {
    // Meta Graph API puts its useful validation details under response.data.error.
    // Keep the full provider response in Render logs so template mismatches are diagnosable.
    const metaError = error?.response?.data?.error || null;
    const detail = metaError?.message
      || error?.response?.data?.message
      || error?.message
      || 'Automatic confirmation send failed.';
    const diagnostic = {
      httpStatus: error?.response?.status || null,
      code: metaError?.code || null,
      errorSubcode: metaError?.error_subcode || null,
      type: metaError?.type || null,
      message: detail,
      fbtraceId: metaError?.fbtrace_id || null
    };
    console.error(`Meta order-confirmation template request failed for ${orderDocId}:`, JSON.stringify({
      ...diagnostic,
      response: error?.response?.data || null
    }));

    await orderRef.set({
      whatsappConfirmation: {
        status: error?.code === 'ECONNABORTED' ? 'UNKNOWN' : 'FAILED',
        failedAt: FieldValue.serverTimestamp(), error: detail,
        metaHttpStatus: diagnostic.httpStatus,
        metaErrorCode: diagnostic.code,
        metaErrorSubcode: diagnostic.errorSubcode,
        metaErrorType: diagnostic.type,
        metaFbtraceId: diagnostic.fbtraceId,
        source: 'SHOPIFY_NEW_ORDER_WEBHOOK'
      }
    }, { merge: true }).catch(saveError => console.error('Could not save automatic confirmation failure:', saveError?.message || saveError));
    await saveWhatsAppAutomationLog('ORDER_CONFIRMATION', {
      status: 'FAILED', orderDocId, shopifyOrderId: order.shopifyOrderId || order.orderId || '',
      customerName: order.customerName || '', phone, product: claim.product, error: detail,
      metaHttpStatus: diagnostic.httpStatus,
      metaErrorCode: diagnostic.code,
      metaErrorSubcode: diagnostic.errorSubcode
    });
    console.error(`Automatic confirmation failed for ${orderDocId}:`, detail);
    return { success: false, error: detail };
  }
}

const WHATSAPP_BULK_SEND_DELAY_MS = 0; // No intentional delay between bulk messages.

const whatsappJobs = new Map();

function createWhatsAppJob(type, total) {
  if (whatsappJobs.size > 100) {
    const oldestKey = whatsappJobs.keys().next().value;
    if (oldestKey) whatsappJobs.delete(oldestKey);
  }

  const jobId = `wa_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  whatsappJobs.set(jobId, {
    id: jobId,
    type,
    status: 'RUNNING',
    total,
    completed: 0,
    sent: 0,
    failed: 0,
    skipped: 0,
    remaining: total,
    results: [],
    createdAt: Date.now(),
    finishedAt: null,
    error: ''
  });
  return jobId;
}

async function saveWhatsAppAutomationLog(type, entry = {}) {
  try {
    const now = new Date();
    const dateKey = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(now);
    await db.collection('whatsappAutomationLogs').add({
      type,
      status: String(entry.status || 'FAILED').toUpperCase(),
      orderDocId: String(entry.orderDocId || ''),
      orderId: String(entry.shopifyOrderId || entry.orderId || ''),
      customerName: String(entry.customerName || ''),
      phone: String(entry.phone || ''),
      product: String(entry.product || ''),
      trackingId: String(entry.trackingId || ''),
      error: String(entry.error || ''),
      dateKey,
      createdAt: FieldValue.serverTimestamp()
    });
  } catch (error) {
    console.error('Could not save WhatsApp automation report row:', error?.message || error);
  }
}

app.get('/api/whatsapp/jobs/:jobId', requireWhatsAppHubSession, (req, res) => {
  const job = whatsappJobs.get(String(req.params.jobId || ''));
  if (!job) {
    return res.status(404).json({ success: false, message: 'WhatsApp job not found or expired.' });
  }
  return res.json({
    success: true,
    job: {
      ...job,
      remaining: Math.max(0, job.total - job.completed)
    }
  });
});

const whatsAppOrderLookupCache = new Map();
const WHATSAPP_ORDER_LOOKUP_CACHE_TTL_MS = 5000;

// POST /api/whatsapp/orders/lookup
app.post('/api/whatsapp/orders/lookup', requireWhatsAppHubSession, async (req, res) => {
  try {
    const rawOrderIds = req.body?.orderIds;
    if (!Array.isArray(rawOrderIds) || rawOrderIds.length === 0) {
      return res.status(400).json({ success: false, message: 'Please provide at least one Shopify order ID.' });
    }

    const orderIds = [...new Set(rawOrderIds.map(normalizeHubShopifyOrderId).filter(Boolean))];
    if (orderIds.length > 100) {
      return res.status(400).json({ success: false, message: 'A maximum of 100 order IDs can be fetched at once.' });
    }

    const cacheKey = orderIds.slice().sort().join('|');
    const cachedLookup = whatsAppOrderLookupCache.get(cacheKey);
    if (cachedLookup && Date.now() - cachedLookup.cachedAt < WHATSAPP_ORDER_LOOKUP_CACHE_TTL_MS) {
      return res.json({ ...cachedLookup.payload, cached: true });
    }

    const resolvedDocs = await resolveOrdersByShopifyIds(orderIds);
    const foundById = new Map();

    for (const [requestedId, chosenDoc] of resolvedDocs.entries()) {
      const data = chosenDoc.data() || {};
      foundById.set(requestedId, {
        id: chosenDoc.id,
        shopifyOrderId: normalizeHubShopifyOrderId(
          data.shopifyOrderId || data.orderId || data.shopify_order_id || requestedId
        ),
        customerName: data.customerName || data.customer_name || '',
        phone: data.phone || data.mobile || data.customerPhone || '',
        product: getExactWhatsAppProductName(data),
        amount: data.amount ?? data.price ?? data.sellingPrice ?? data.totalPrice ?? '',
        createdAt: data.createdAt || data.created_at || null
      });
    }

    const orders = orderIds.map(id => foundById.get(id)).filter(Boolean);
    const notFound = orderIds.filter(id => !foundById.has(id));
    const payload = { success: true, requested: orderIds.length, found: orders.length, notFound, orders };

    whatsAppOrderLookupCache.set(cacheKey, { cachedAt: Date.now(), payload });
    if (whatsAppOrderLookupCache.size > 250) {
      const oldestKey = whatsAppOrderLookupCache.keys().next().value;
      if (oldestKey) whatsAppOrderLookupCache.delete(oldestKey);
    }

    return res.json(payload);
  } catch (error) {
    console.error('WhatsApp Hub order lookup error:', error?.stack || error?.message || error);
    const detail = String(error?.message || 'Unknown Firestore lookup error').slice(0, 240);
    return res.status(500).json({
      success: false,
      message: `Order lookup failed: ${detail}`
    });
  }
});

async function processWhatsAppBulkConfirmationQueue(jobId, orderIds, template) {
  const job = whatsappJobs.get(jobId);
  if (!job) return;

  const resolvedDocs = await resolveOrdersByShopifyIds(orderIds);
  let attemptedProviderSend = false;

  const recordResult = entry => {
    job.results.push(entry);
    if (entry.status === 'SENT') job.sent += 1;
    else if (entry.status === 'SKIPPED') job.skipped += 1;
    else job.failed += 1;
    job.completed += 1;
    job.remaining = Math.max(0, job.total - job.completed);
    void saveWhatsAppAutomationLog('ORDER_CONFIRMATION', entry);
  };

  for (const requestedId of orderIds) {
    try {
      const orderDoc = resolvedDocs.get(requestedId);
      if (!orderDoc) {
        recordResult({ shopifyOrderId: requestedId, status: 'FAILED', error: 'Order not found in Firestore.' });
        continue;
      }

      const order = orderDoc.data() || {};
      if (getAssignedTrackingId(order)) {
        recordResult({ shopifyOrderId: requestedId, orderDocId: orderDoc.id, status: 'SKIPPED', error: 'Barcode already allocated; confirmation message is not needed.' });
        continue;
      }
      const productName = getExactWhatsAppProductName(order);
      if (!productName) {
        console.error(`WhatsApp send blocked: no real product title found for ${requestedId}. Document: ${orderDoc.id}`);
        recordResult({
          shopifyOrderId: requestedId,
          status: 'FAILED',
          error: 'Product name is missing in the selected Firestore order. No message was sent.'
        });
        continue;
      }

      let phone;
      try {
        phone = getWhatsAppOrderPhone(order);
      } catch {
        recordResult({
          shopifyOrderId: requestedId,
          status: 'FAILED',
          error: 'Missing or invalid customer phone number.'
        });
        continue;
      }

      // Firestore transaction prevents parallel requests/tabs from sending
      // the same order-confirmation message more than once.
      const claim = await db.runTransaction(async transaction => {
        const fresh = await transaction.get(orderDoc.ref);
        if (!fresh.exists) return { allowed: false, reason: 'Order no longer exists.' };
        const previous = fresh.data()?.whatsappConfirmation || {};
        if (previous.status === 'SENT') return { allowed: false, reason: 'Confirmation already sent.' };
        if (previous.status === 'SENDING') return { allowed: false, reason: 'Confirmation is already being sent.' };
        transaction.set(orderDoc.ref, { whatsappConfirmation: {
          ...previous, status: 'SENDING', startedAt: FieldValue.serverTimestamp(),
          requestedOrderId: requestedId, error: ''
        } }, { merge: true });
        return { allowed: true };
      });
      if (!claim.allowed) {
        recordResult({ shopifyOrderId: requestedId, status: 'SKIPPED', error: claim.reason });
        continue;
      }

      console.log(`Meta template confirmation: order=${requestedId}, firestoreDoc=${orderDoc.id}, product="${productName}"`);

      attemptedProviderSend = true;
      const sent = await sendMetaOrderConfirmationTemplate(phone, order.customerName || 'Customer', requestedId, productName);

      await orderDoc.ref.set({
        whatsappConfirmation: {
          lastSentAt: FieldValue.serverTimestamp(),
          lastSentPhone: phone,
          metaMessageId: sent.messageId,
          templateName: META_ORDER_CONFIRMATION_TEMPLATE,
          lastProductName: productName,
          status: 'SENT',
          error: ''
        }
      }, { merge: true });

      recordResult({
        shopifyOrderId: requestedId,
        status: 'SENT',
        customerName: order.customerName || '',
        phone,
        product: productName
      });
    } catch (error) {
      console.error(`WhatsApp send failed for ${requestedId}:`, error?.response?.data || error?.message || error);
      // A timeout may mean the provider accepted the message but its response was lost.
      // Keep UNKNOWN in that case so an operator checks before retrying.
      try {
        const failedDoc = resolvedDocs.get(requestedId);
        if (failedDoc) await failedDoc.ref.set({ whatsappConfirmation: {
          status: error?.code === 'ECONNABORTED' ? 'UNKNOWN' : 'FAILED',
          failedAt: FieldValue.serverTimestamp(),
          error: error?.response?.data?.message || error?.message || 'Unable to send this WhatsApp message.'
        } }, { merge: true });
      } catch (saveError) {
        console.error('Could not save WhatsApp failure state:', saveError?.message || saveError);
      }
      recordResult({
        shopifyOrderId: requestedId,
        status: 'FAILED',
        error: error?.response?.data?.message || error?.message || 'Unable to send this WhatsApp message.'
      });
    }
  }

  job.status = 'COMPLETED';
  job.finishedAt = Date.now();
}

// POST /api/whatsapp/orders/send-bulk — responds 202 and sends in background
app.post('/api/whatsapp/orders/send-bulk', requireWhatsAppHubSession, async (req, res) => {
  const rawOrderIds = req.body?.orderIds;
  const template = String(req.body?.template || '').trim();

  if (!Array.isArray(rawOrderIds) || rawOrderIds.length === 0) {
    return res.status(400).json({ success: false, message: 'Please provide at least one Shopify order ID.' });
  }
  if (rawOrderIds.length > 50) {
    return res.status(400).json({ success: false, message: 'A maximum of 50 messages can be sent in one batch.' });
  }
  if (!template) {
    return res.status(400).json({ success: false, message: 'WhatsApp message template is required.' });
  }

  const orderIds = [...new Set(rawOrderIds.map(normalizeHubShopifyOrderId).filter(Boolean))];
  if (!orderIds.length) {
    return res.status(400).json({ success: false, message: 'No valid Shopify order IDs were provided.' });
  }

  const jobId = createWhatsAppJob('order-confirmation', orderIds.length);

  processWhatsAppBulkConfirmationQueue(jobId, orderIds, template).catch(err => {
    console.error('Unhandled error in WhatsApp bulk confirmation queue:', err);
    const job = whatsappJobs.get(jobId);
    if (job) {
      job.status = 'FAILED';
      job.error = err.message || 'Background job failed.';
      job.finishedAt = Date.now();
    }
  });

  return res.status(202).json({
    success: true,
    queued: true,
    jobId,
    total: orderIds.length,
    delayBetweenMessagesMs: WHATSAPP_BULK_SEND_DELAY_MS
  });
});

// ============================================================
// AUTOMATION: UNALLOCATED ORDERS, REPORTS & HOLD NOTIFICATIONS
// ============================================================

// Aggregated counts for the Automation Centre overview; no order documents are downloaded.
app.get('/api/whatsapp/automation/overview', requireWhatsAppHubSession, async (req, res) => {
  try {
    const ordersRef = db.collection('orders');
    const count = async queryRef => {
      const snapshot = await queryRef.count().get();
      return Number(snapshot.data()?.count || 0);
    };
    const [totalOrders, confirmationSent, followupSent, dispatchSent, rtoSent, holdSent] = await Promise.all([
      count(ordersRef),
      count(ordersRef.where('whatsappConfirmation.status', '==', 'SENT')),
      count(ordersRef.where('whatsappFollowUp.status', '==', 'SENT')),
      count(ordersRef.where('trackingWhatsApp.status', '==', 'SENT')),
      count(ordersRef.where('rtoWhatsApp.status', '==', 'SENT')),
      count(db.collection('whatsappHoldEvents').where('status', '==', 'SENT'))
    ]);
    return res.json({
      success: true,
      counts: { backendOrders: totalOrders, confirmationSent, followupSent, dispatchSent, rtoSent, holdSent }
    });
  } catch (error) {
    console.error('Automation overview counts failed:', error?.message || error);
    return res.status(500).json({ success: false, message: 'Could not load automation totals.' });
  }
});

// Recent order confirmation status. Bounded to the latest 100 orders.
app.get('/api/whatsapp/automation/confirmation-status', requireWhatsAppHubSession, async (req, res) => {
  try {
    const snapshot = await db.collection('orders').orderBy('createdAt', 'desc').limit(100).get();
    const orders = snapshot.docs.map(orderDoc => {
      const data = orderDoc.data() || {};
      return {
        id: orderDoc.id,
        shopifyOrderId: String(data.shopifyOrderId || data.orderId || data.shopify_order_id || orderDoc.id),
        customerName: data.customerName || data.customer_name || '',
        phone: data.phone || data.mobile || data.customerPhone || '',
        product: getExactWhatsAppProductName(data),
        amount: data.amount ?? data.price ?? data.sellingPrice ?? data.totalPrice ?? '',
        paymentMode: data.paymentMode || '',
        createdAt: data.createdAt || data.created_at || null,
        confirmationStatus: data.whatsappConfirmation?.status || 'NOT SENT',
        confirmationError: data.whatsappConfirmation?.error || ''
      };
    });
    return res.json({ success: true, orders });
  } catch (error) {
    console.error('Confirmation status lookup failed:', error?.message || error);
    return res.status(500).json({ success: false, message: 'Could not load recent confirmation statuses.' });
  }
});

async function processWhatsAppFollowUpQueue(jobId, orderDocIds, template, allowResend = false) {
  const job = whatsappJobs.get(jobId);
  if (!job) return;
  let attemptedProviderSend = false;
  const recordResult = entry => {
    job.results.push(entry);
    if (entry.status === 'SENT') job.sent += 1;
    else if (entry.status === 'SKIPPED') job.skipped += 1;
    else job.failed += 1;
    job.completed += 1;
    job.remaining = Math.max(0, job.total - job.completed);
    void saveWhatsAppAutomationLog('FOLLOW_UP', entry);
  };

  for (const orderDocId of orderDocIds) {
    const orderRef = db.collection('orders').doc(orderDocId);
    let order = null;
    let phone = '';
    let product = '';
    try {
      const claim = await db.runTransaction(async transaction => {
        const fresh = await transaction.get(orderRef);
        if (!fresh.exists) return { allowed: false, reason: 'Order not found.' };
        const current = fresh.data() || {};
        if (getAssignedTrackingId(current)) {
          return { allowed: false, skipped: true, reason: 'Tracking ID has already been allocated; follow-up is no longer needed.' };
        }
        const previous = current.whatsappFollowUp || {};
        // A normal send cannot duplicate a completed follow-up. An explicit
        // user-triggered resend may send again for this same order only.
        if (previous.status === 'SENT' && !allowResend) {
          return { allowed: false, skipped: true, reason: 'Follow-up message already sent. Use Resend to send it again.' };
        }
        if (previous.status === 'SENDING') return { allowed: false, skipped: true, reason: 'Follow-up message is already being sent.' };
        product = getExactWhatsAppProductName(current);
        if (!product) return { allowed: false, reason: 'Product name is missing.' };
        try { phone = getWhatsAppOrderPhone(current); }
        catch { return { allowed: false, reason: 'Customer phone number is missing or invalid.' }; }
        order = current;
        transaction.set(orderRef, {
          whatsappFollowUp: { ...previous, status: 'SENDING', startedAt: FieldValue.serverTimestamp(), error: '' }
        }, { merge: true });
        return { allowed: true };
      });

      if (!claim.allowed) {
        recordResult({
          orderDocId, shopifyOrderId: order?.shopifyOrderId || '',
          status: claim.skipped ? 'SKIPPED' : 'FAILED', error: claim.reason || 'Follow-up could not be claimed.'
        });
        continue;
      }

      const message = buildWhatsAppConfirmationMessage(order, template, order.shopifyOrderId || order.orderId || '');
      attemptedProviderSend = true;
      const response = await sendWhatsAppThroughGlobalQueue(
        `${WACRM_API_BASE_URL}/api/enviar-texto/${encodeURIComponent(WACRM_API_TOKEN)}`,
        { phone, message },
        { headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, timeout: 30000, queueMeta: { type: 'FOLLOW_UP', orderId: order.shopifyOrderId || order.orderId || orderDocId, customerName: order.customerName } }
      );
      if (response.data?.success !== true) throw new Error(response.data?.message || 'WhatsApp provider rejected the follow-up message.');

      await orderRef.set({
        whatsappFollowUp: { status: 'SENT', sentAt: FieldValue.serverTimestamp(), lastSentPhone: phone, lastMessage: message, error: '' }
      }, { merge: true });
      recordResult({
        orderDocId, shopifyOrderId: order.shopifyOrderId || order.orderId || '',
        status: 'SENT', customerName: order.customerName || '', phone, product
      });
    } catch (error) {
      const detail = error?.response?.data?.message || error?.message || 'Follow-up send failed.';
      await orderRef.set({
        whatsappFollowUp: { status: error?.code === 'ECONNABORTED' ? 'UNKNOWN' : 'FAILED', failedAt: FieldValue.serverTimestamp(), error: detail }
      }, { merge: true }).catch(saveError => console.error('Could not save follow-up failure:', saveError?.message || saveError));
      recordResult({
        orderDocId, shopifyOrderId: order?.shopifyOrderId || '',
        status: 'FAILED', customerName: order?.customerName || '', phone, product, error: detail
      });
    }
  }
  job.status = 'COMPLETED';
  job.finishedAt = Date.now();
}

app.post('/api/whatsapp/automation/followup/send', requireWhatsAppHubSession, async (req, res) => {
  const rawIds = req.body?.orderDocIds;
  const allowResend = req.body?.allowResend === true;
  const template = String(req.body?.template || '').trim();
  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    return res.status(400).json({ success: false, message: 'Select at least one unallocated order.' });
  }
  if (rawIds.length > 50) {
    return res.status(400).json({ success: false, message: 'A maximum of 50 follow-up messages can be sent in one batch.' });
  }
  if (!template) return res.status(400).json({ success: false, message: 'Follow-up message template is required.' });
  const orderDocIds = [...new Set(rawIds.map(value => String(value || '').trim()).filter(Boolean))];
  if (!orderDocIds.length) return res.status(400).json({ success: false, message: 'No valid order document IDs were provided.' });

  const jobId = createWhatsAppJob('missed-call-follow-up', orderDocIds.length);
  processWhatsAppFollowUpQueue(jobId, orderDocIds, template, allowResend).catch(error => {
    console.error('Follow-up queue failed:', error?.message || error);
    const job = whatsappJobs.get(jobId);
    if (job) { job.status = 'FAILED'; job.error = error.message || 'Follow-up queue failed.'; job.finishedAt = Date.now(); }
  });
  return res.status(202).json({ success: true, queued: true, jobId, total: orderDocIds.length, delayBetweenMessagesMs: WHATSAPP_BULK_SEND_DELAY_MS });
});

app.get('/api/whatsapp/automation/unallocated', requireWhatsAppHubSession, async (req, res) => {
  try {
    // Always display the newest 200 orders, regardless of barcode allocation.
    // Sending still re-checks tracking allocation inside the per-order transaction.
    const snapshot = await db.collection('orders')
      .orderBy('createdAt', 'desc')
      .limit(200)
      .get();

    const orders = snapshot.docs
      .map(orderDoc => {
        const data = orderDoc.data() || {};
        return {
          id: orderDoc.id,
          shopifyOrderId: String(data.shopifyOrderId || data.orderId || data.shopify_order_id || orderDoc.id),
          customerName: data.customerName || data.customer_name || '',
          phone: data.phone || data.mobile || data.customerPhone || '',
          product: getExactWhatsAppProductName(data),
          amount: data.amount ?? data.price ?? data.sellingPrice ?? data.totalPrice ?? '',
          paymentMode: data.paymentMode || '',
          createdAt: data.createdAt || data.created_at || null,
          confirmationStatus: data.whatsappConfirmation?.status || 'PENDING',
          followupStatus: data.whatsappFollowUp?.status || 'READY'
        };
      });
    return res.json({ success: true, orders, limit: 200, hasMore: snapshot.size === 200 });
  } catch (error) {
    console.error('Unallocated WhatsApp orders lookup failed:', error?.message || error);
    return res.status(500).json({ success: false, message: 'Could not load unallocated orders.' });
  }
});

app.get('/api/whatsapp/automation/reports', requireWhatsAppHubSession, async (req, res) => {
  try {
    const requestedDate = String(req.query.date || '').trim();
    const requestedType = String(req.query.type || '').trim().toUpperCase();
    let queryRef = db.collection('whatsappAutomationLogs');
    if (requestedDate) queryRef = queryRef.where('dateKey', '==', requestedDate);
    if (requestedType) queryRef = queryRef.where('type', '==', requestedType);
    queryRef = queryRef.orderBy('createdAt', 'desc').limit(100);
    const snapshot = await queryRef.get();
    const reports = snapshot.docs.map(item => ({ id: item.id, ...item.data() }));
    return res.json({ success: true, reports, hasMore: reports.length === 100 });
  } catch (error) {
    console.error('WhatsApp automation reports failed:', error?.message || error);
    return res.status(500).json({ success: false, message: 'Could not load automation reports.' });
  }
});

app.post('/api/whatsapp/hold/send', requireWhatsAppHubSession, async (req, res) => {
  const eventId = String(req.body?.eventId || '').trim();
  const order = req.body?.order || {};
  if (!eventId || !order.phone) {
    return res.status(400).json({ success: false, message: 'Hold event ID and customer phone are required.' });
  }

  const trackingId = String(order.trackingId || getAssignedTrackingId(order) || '').trim().toUpperCase();
  if (!trackingId) {
    return res.status(400).json({ success: false, message: 'A tracking ID is required before sending a Hold notification.' });
  }

  const eventRef = db.collection('whatsappHoldEvents').doc(crypto.createHash('sha256').update(eventId).digest('hex'));
  try {
    const claim = await db.runTransaction(async transaction => {
      const existing = await transaction.get(eventRef);
      const previous = existing.exists ? (existing.data() || {}) : {};
      if (previous.status === 'SENT') return { allowed: false, alreadySent: true };
      if (previous.status === 'SENDING') return { allowed: false, inProgress: true };
      transaction.set(eventRef, {
        eventId, status: 'SENDING', startedAt: FieldValue.serverTimestamp(),
        orderDocId: String(order.id || ''), trackingId
      }, { merge: true });
      return { allowed: true };
    });

    if (!claim.allowed) {
      if (claim.alreadySent) return res.json({ success: true, alreadySent: true, message: 'Hold notification already sent.' });
      return res.status(409).json({ success: false, message: 'This Hold notification is already being sent.' });
    }

    const phone = getWhatsAppOrderPhone(order);
    const customerName = String(order.customerName || 'Customer').trim();
    const product = getExactWhatsAppProductName(order) || 'your order';
    const orderId = String(order.orderId || order.shopifyOrderId || '').trim();
    const sent = await sendMetaOrderHoldTemplate(phone, customerName, orderId, product, trackingId);
    const message =
      `⚠️ Hi ${customerName},\n\n` +
      `Your ATWOK order ${orderId} is currently on hold at your local post office.\n\n` +
      `📦 Product: ${product}\n\n` +
      `🚨 We kindly request you to collect your parcel from the post office as soon as possible.\n\n` +
      `🔗 You can track your shipment using the button below to check the post office details.\n\n` +
      `If you need any assistance, please reply to this message.\n\n` +
      `Thank you,\nATWOK Team`;

    await eventRef.set({
      status: 'SENT', phone, message, trackingId,
      sentAt: FieldValue.serverTimestamp(), error: '',
      provider: 'META', messageId: sent.messageId, templateName: META_ORDER_HOLD_TEMPLATE
    }, { merge: true });
    await saveWhatsAppAutomationLog('HOLD', {
      status: 'SENT', orderDocId: String(order.id || ''), shopifyOrderId: String(order.orderId || ''),
      customerName, phone, product, trackingId
    });
    return res.json({ success: true, provider: 'meta', messageId: sent.messageId, message: 'Hold notification sent.' });
  } catch (error) {
    const detail = error?.response?.data?.message || error.message || 'Hold notification failed.';
    await eventRef.set({ status: error?.code === 'ECONNABORTED' ? 'UNKNOWN' : 'FAILED', error: detail, failedAt: FieldValue.serverTimestamp() }, { merge: true }).catch(() => {});
    await saveWhatsAppAutomationLog('HOLD', {
      status: 'FAILED', orderDocId: String(order.id || ''), shopifyOrderId: String(order.orderId || ''),
      customerName: String(order.customerName || ''), phone: String(order.phone || ''),
      product: getExactWhatsAppProductName(order), trackingId, error: detail
    });
    return res.status(502).json({ success: false, message: detail });
  }
});

// ============================================================
// AUTOMATIC TRACKING WHATSAPP UPDATE
// ============================================================

function getAssignedTrackingId(order) {
  const candidates = [
    order?.trackingId,
    order?.trackingNumber,
    order?.tracking_id,
    order?.articleNumber,
    order?.barcode,
    order?.barcodeNo,
    order?.indiaPost?.articleNumber,
    order?.indiaPost?.barcode,
    order?.indiaPost?.trackingId
  ];

  for (const value of candidates) {
    const trackingId = String(value || '').trim();
    if (trackingId) return trackingId;
  }
  return '';
}

function formatTrackingAmount(value) {
  const raw = String(value ?? '').replace(/[₹,\s]/g, '');
  const amount = Number(raw);
  return Number.isFinite(amount)
    ? amount.toLocaleString('en-IN', { maximumFractionDigits: 2 })
    : String(value ?? '');
}

function buildTrackingDispatchMessage(order, trackingId) {
  const customerName = String(order.customerName || 'Customer').trim();
  const productName = getExactWhatsAppProductName(order);
  const amount = formatTrackingAmount(order.amount ?? order.revenue ?? order.price ?? '');
  const paymentMode = String(order.paymentMode || (order.isPrepaid ? 'Prepaid' : 'COD')).trim();
  const address = String(order.address || [
    order.receiverAddress1, order.receiverAddress2, order.receiverCity,
    order.receiverState, order.receiverPincode
  ].filter(Boolean).join(', ')).trim();
  const supportPhone = String(process.env.ATWOK_SUPPORT_PHONE || '').trim();
  const trackingLink = `https://speedpost.live/track?n=${encodeURIComponent(trackingId)}`;

  const startDate = new Date();
  startDate.setDate(startDate.getDate() + 3);
  const endDate = new Date();
  endDate.setDate(endDate.getDate() + 4);
  const dateFormat = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric'
  });
  const expectedDelivery = `${dateFormat.format(startDate)} – ${dateFormat.format(endDate)}`;

  return (
    `📦 ATWOK – ORDER DISPATCH UPDATE\n\n` +
    `Hello ${customerName}! 👋\n\n` +
    `Your order has been dispatched!\n\n` +
    `Product: ${productName}\n` +
    `Tracking ID: ${trackingId}\n` +
    `Amount: ₹${amount}\n` +
    `Payment Mode: ${paymentMode}\n` +
    (address ? `Delivery Address: ${address}\n` : '') +
    `\n🚚 Expected delivery: ${expectedDelivery} (estimated, through India Post Speed Post).\n\n` +
    `Thank you for choosing ATWOK! ❤️\n` +
    (supportPhone ? `For support: ${supportPhone}\n` : '') +
    `\n📍 Track Your Order:\n${trackingLink}\n\n` +
    `– Team ATWOK`
  );
}

async function processTrackingWhatsAppQueue(jobId, orderDocIds) {
  const job = whatsappJobs.get(jobId);
  if (!job) return;

  let attemptedProviderSend = false;

  const recordResult = entry => {
    job.results.push(entry);
    if (entry.status === 'SENT') job.sent += 1;
    else if (entry.status === 'SKIPPED') job.skipped += 1;
    else job.failed += 1;
    job.completed += 1;
    job.remaining = Math.max(0, job.total - job.completed);
    void saveWhatsAppAutomationLog('DISPATCH', entry);
  };

  for (const orderDocId of orderDocIds) {
    let orderRef = null;
    let trackingId = '';

    try {
      orderRef = db.collection('orders').doc(orderDocId);

      // One transactional read validates the current order and claims the send.
      // This avoids a separate orderRef.get() immediately before transaction.get().
      const claim = await db.runTransaction(async transaction => {
        const freshSnapshot = await transaction.get(orderRef);
        if (!freshSnapshot.exists) return { allowed: false, reason: 'Order not found in the backend Firestore orders collection.' };

        const freshOrder = freshSnapshot.data() || {};
        const freshTrackingId = getAssignedTrackingId(freshOrder);
        if (!freshTrackingId) return { allowed: false, reason: 'Tracking ID is missing. No WhatsApp message was sent.' };
        const freshProductName = getExactWhatsAppProductName(freshOrder);
        if (!freshProductName) return { allowed: false, reason: 'Product name is missing. No WhatsApp message was sent.' };
        let freshPhone;
        try {
          freshPhone = getWhatsAppOrderPhone(freshOrder);
        } catch {
          return { allowed: false, reason: 'Customer phone number is missing or invalid.' };
        }

        trackingId = freshTrackingId;
        const previous = freshOrder.trackingWhatsApp || {};
        if (previous.lastSentTrackingId === trackingId && previous.status === 'SENT') {
          return { allowed: false, reason: 'Already sent for this tracking ID.', alreadySent: true };
        }
        if (previous.pendingTrackingId === trackingId && previous.status === 'SENDING') {
          return { allowed: false, reason: 'A message for this tracking ID is already being sent.', inProgress: true };
        }

        transaction.set(orderRef, {
          trackingWhatsApp: {
            ...previous,
            pendingTrackingId: trackingId,
            status: 'SENDING',
            startedAt: FieldValue.serverTimestamp(),
            error: ''
          }
        }, { merge: true });

        return { allowed: true, order: freshOrder, phone: freshPhone, productName: freshProductName };
      });

      if (!claim.allowed) {
        recordResult({
          orderDocId,
          trackingId,
          status: claim.alreadySent || claim.inProgress ? 'SKIPPED' : 'FAILED',
          error: claim.reason
        });
        continue;
      }

      const order = claim.order;
      const phone = claim.phone;
      const productName = claim.productName;

      attemptedProviderSend = true;
      const orderId = String(order.shopifyOrderId || order.orderId || orderDocId).trim();
      const sent = await sendMetaOrderDispatchTemplate(
        phone,
        order.customerName || 'Customer',
        orderId,
        trackingId
      );

      await orderRef.set({
        trackingWhatsApp: {
          lastSentTrackingId: trackingId,
          pendingTrackingId: '',
          lastSentAt: FieldValue.serverTimestamp(),
          lastSentPhone: phone,
          lastMessage: `Meta template: ${META_ORDER_DISPATCH_TEMPLATE}`,
          lastProductName: productName,
          templateName: META_ORDER_DISPATCH_TEMPLATE,
          metaMessageId: sent.messageId,
          provider: 'meta',
          status: 'SENT',
          error: ''
        }
      }, { merge: true });

      recordResult({
        orderDocId,
        trackingId,
        status: 'SENT',
        provider: 'meta',
        templateName: META_ORDER_DISPATCH_TEMPLATE,
        metaMessageId: sent.messageId,
        customerName: order.customerName || '',
        phone,
        product: productName
      });
    } catch (error) {
      console.error(
        `Automatic tracking WhatsApp failed for ${orderDocId}:`,
        error?.response?.data || error?.message || error
      );

      if (orderRef && trackingId) {
        try {
          await orderRef.set({
            trackingWhatsApp: {
              pendingTrackingId: '',
              failedTrackingId: trackingId,
              failedAt: FieldValue.serverTimestamp(),
              status: 'FAILED',
              error: error?.response?.data?.message || error?.message || 'WhatsApp send failed.'
            }
          }, { merge: true });
        } catch (saveError) {
          console.error('Could not save tracking WhatsApp failure status:', saveError?.message || saveError);
        }
      }

      recordResult({
        orderDocId,
        trackingId,
        status: 'FAILED',
        error: error?.response?.data?.message || error?.message || 'Unable to send tracking WhatsApp message.'
      });
    }
  }

  job.status = 'COMPLETED';
  job.finishedAt = Date.now();
}

// POST /api/whatsapp/tracking/send
app.post('/api/whatsapp/tracking/send', requireWhatsAppHubSession, async (req, res) => {
  const rawOrderDocIds = req.body?.orderDocIds;

  if (!Array.isArray(rawOrderDocIds) || rawOrderDocIds.length === 0) {
    return res.status(400).json({
      success: false,
      message: 'Please provide at least one order document ID.'
    });
  }

  const orderDocIds = [...new Set(
    rawOrderDocIds.map(value => String(value || '').trim()).filter(Boolean)
  )];

  if (orderDocIds.length > 100) {
    return res.status(400).json({
      success: false,
      message: 'A maximum of 100 tracking updates can be processed at once.'
    });
  }

  const jobId = createWhatsAppJob('tracking-dispatch', orderDocIds.length);

  processTrackingWhatsAppQueue(jobId, orderDocIds).catch(err => {
    console.error('Unhandled error in tracking WhatsApp queue:', err);
    const job = whatsappJobs.get(jobId);
    if (job) {
      job.status = 'FAILED';
      job.error = err.message || 'Background job failed.';
      job.finishedAt = Date.now();
    }
  });

  return res.status(202).json({
    success: true,
    queued: true,
    jobId,
    total: orderDocIds.length,
    delayBetweenMessagesMs: WHATSAPP_BULK_SEND_DELAY_MS
  });
});

// ============================================================
// RTO RECEIVED -> CUSTOMER WHATSAPP MESSAGE
// Triggered only by a successful RTO barcode scan from the frontend.
// ============================================================
app.post('/api/whatsapp/rto/send', requireWhatsAppHubSession, async (req, res) => {
  const orderDocId = String(req.body?.orderDocId || '').trim();
  const requestedTrackingId = String(req.body?.trackingId || '').trim().toUpperCase();
  if (!orderDocId || !requestedTrackingId) {
    return res.status(400).json({ success: false, message: 'Order document ID and tracking ID are required.' });
  }

  const orderRef = db.collection('orders').doc(orderDocId);
  try {
    const claim = await db.runTransaction(async transaction => {
      const fresh = await transaction.get(orderRef);
      if (!fresh.exists) return { allowed: false, reason: 'RTO order was not found.', notFound: true };
      const current = fresh.data() || {};
      const savedTrackingId = getAssignedTrackingId(current).toUpperCase();
      if (!savedTrackingId || savedTrackingId !== requestedTrackingId) {
        return { allowed: false, reason: 'Scanned barcode does not match the tracking ID allocated to this order.', mismatch: true };
      }
      let phone;
      try {
        phone = getWhatsAppOrderPhone(current);
      } catch {
        return { allowed: false, reason: 'Customer phone number is missing or invalid.', invalidPhone: true };
      }
      const previous = current.rtoWhatsApp || {};
      if (previous.status === 'SENT' && previous.trackingId === requestedTrackingId) {
        return { allowed: false, alreadySent: true, reason: 'RTO message already sent for this barcode.' };
      }
      if (previous.status === 'SENDING' && previous.trackingId === requestedTrackingId) {
        return { allowed: false, inProgress: true, reason: 'RTO message is already being sent for this barcode.' };
      }
      transaction.set(orderRef, {
        rtoWhatsApp: {
          ...previous, status: 'SENDING', trackingId: requestedTrackingId,
          startedAt: FieldValue.serverTimestamp(), error: ''
        }
      }, { merge: true });
      return { allowed: true, order: current, phone };
    });

    if (!claim.allowed) {
      if (claim.alreadySent) return res.json({ success: true, alreadySent: true, message: claim.reason });
      if (claim.notFound) return res.status(404).json({ success: false, message: claim.reason });
      return res.status(409).json({ success: false, message: claim.reason });
    }

    const order = claim.order;
    const phone = claim.phone;
    const customerName = String(order.customerName || 'Customer').trim();
    const productName = getExactWhatsAppProductName(order) || 'your product';
    const orderId = String(order.shopifyOrderId || order.orderId || orderDocId).trim();
    const supportPhone = String(process.env.ATWOK_SUPPORT_PHONE || '').trim();
    const message =
      `↩️ ATWOK – RETURNED PARCEL UPDATE\n\n` +
      `Hello ${customerName}! 👋\n\n` +
      `Your parcel for ${productName} (Order ${orderId}) has been returned to us by the delivery service.\n\n` +
      `Would you like us to send the product again?\n\n` +
      `Please reply with:\n` +
      `1️⃣ YES, please resend my order.\n` +
      `2️⃣ NO, I don't need it.\n\n` +
      `Also, please tell us the reason you could not receive the parcel so we can help you better.\n\n` +
      `Thank you,\nTeam ATWOK ❤️` +
      (supportPhone ? `\nSupport: ${supportPhone}` : '');

    // Queue the RTO message in the background. The scanner gets an immediate
    // acknowledgement and can accept the next barcode without waiting for WhatsApp.
    setImmediate(async () => {
      try {
        const response = await sendWhatsAppThroughGlobalQueue(
          `${WACRM_API_BASE_URL}/api/enviar-texto/${encodeURIComponent(WACRM_API_TOKEN)}`,
          { phone, message },
          { headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, timeout: 30000, queueMeta: { type: 'RTO', barcodeId: requestedTrackingId, orderId, customerName } }
        );
        if (response.data?.success !== true) throw new Error(response.data?.message || 'WhatsApp provider rejected the RTO message.');
        await orderRef.set({
          rtoWhatsApp: { status: 'SENT', trackingId: requestedTrackingId, phone, message, sentAt: FieldValue.serverTimestamp(), error: '' }
        }, { merge: true });
        await saveWhatsAppAutomationLog('RTO', {
          status: 'SENT', orderDocId, shopifyOrderId: order.shopifyOrderId || order.orderId || '',
          customerName, phone, product: productName, trackingId: requestedTrackingId
        });
      } catch (error) {
        const detail = error?.response?.data?.message || error?.message || 'RTO WhatsApp send failed.';
        console.error('Background RTO WhatsApp send failed:', detail);
        await orderRef.set({
          rtoWhatsApp: { status: error?.code === 'ECONNABORTED' ? 'UNKNOWN' : 'FAILED', trackingId: requestedTrackingId, failedAt: FieldValue.serverTimestamp(), error: detail }
        }, { merge: true }).catch(saveError => console.error('Could not save RTO failure:', saveError?.message || saveError));
        await saveWhatsAppAutomationLog('RTO', {
          status: 'FAILED', orderDocId, shopifyOrderId: order.shopifyOrderId || order.orderId || '',
          customerName, phone, product: productName, trackingId: requestedTrackingId, error: detail
        });
      }
    });
    return res.status(202).json({ success: true, queued: true, alreadySent: false, trackingId: requestedTrackingId, message: 'RTO scan accepted. WhatsApp message added to the shared queue.' });
  } catch (error) {
    console.error('RTO WhatsApp send failed:', error?.response?.data || error?.message || error);
    await orderRef.set({
      rtoWhatsApp: {
        status: error?.code === 'ECONNABORTED' ? 'UNKNOWN' : 'FAILED',
        trackingId: requestedTrackingId, failedAt: FieldValue.serverTimestamp(),
        error: error?.response?.data?.message || error?.message || 'RTO WhatsApp send failed.'
      }
    }, { merge: true }).catch(saveError => console.error('Could not save RTO send failure:', saveError?.message || saveError));
    return res.status(error?.response?.status || 502).json({
      success: false, message: error?.response?.data?.message || error?.message || 'Could not send RTO WhatsApp message.'
    });
  }
});

// ============================================================
// SECOND FIREBASE PROJECT + TELEGRAM EXPENSE CAPTURE
// ============================================================
// Existing `db` above remains connected to atwokcaller. Telegram expenses
// use ONLY the separately configured atwokfundtracking project below.
// The Telegram integration stays disabled until its dedicated credential is
// configured, so it can never accidentally write into the Caller database.

let trackingDb = null;
let trackingFirebaseReady = false;
try {
  const trackingServiceAccountJson = process.env.FIREBASE_TRACKING_SERVICE_ACCOUNT_JSON;
  if (trackingServiceAccountJson) {
    const trackingServiceAccount = JSON.parse(trackingServiceAccountJson);
    if (trackingServiceAccount.project_id !== 'atwokfundtracking') {
      throw new Error('Tracking service account must belong to atwokfundtracking.');
    }
    const existingTrackingApp = getApps().find(firebaseApp => firebaseApp.name === 'atwok-fundtracking');
    const trackingApp = existingTrackingApp || initializeApp({
      credential: cert(trackingServiceAccount),
      projectId: 'atwokfundtracking'
    }, 'atwok-fundtracking');
    trackingDb = getFirestore(trackingApp);
    trackingFirebaseReady = true;
    console.log('✅ Tracking Firebase connected: atwokfundtracking');
  } else {
    console.warn('⚠️ Tracking Firebase is not configured. Telegram expense capture is disabled.');
  }
} catch (error) {
  trackingDb = null;
  trackingFirebaseReady = false;
  console.error('❌ Tracking Firebase initialization failed:', error.message);
}

const TELEGRAM_API = 'https://api.telegram.org';
const TELEGRAM_CATEGORIES = ['Food', 'Ads', 'Shipping', 'Rent & Maintenance', 'Products', 'Payout', 'Others'];
const TELEGRAM_ACCOUNTS = [
  { id: 'savings', name: 'Savings Account' },
  { id: 'current', name: 'Current Account' },
  { id: 'cash', name: 'Cash in Hand' }
];
const telegramBotToken = process.env.TELEGRAM_BOT_TOKEN || '';
const telegramGroupChatId = process.env.TELEGRAM_CHAT_ID || '';
const telegramWebhookSecret = process.env.TELEGRAM_WEBHOOK_SECRET || '';
const telegramWebhookAdminSecret = process.env.TELEGRAM_WEBHOOK_ADMIN_SECRET || '';
const telegramAllowedUserIds = new Set(
  String(process.env.TELEGRAM_ALLOWED_USER_IDS || '1891207023')
    .split(',').map(value => value.trim()).filter(Boolean)
);

function telegramConfigured() {
  return Boolean(trackingDb && telegramBotToken && telegramGroupChatId && telegramWebhookSecret);
}

async function telegramCall(method, payload) {
  if (!telegramBotToken) throw new Error('TELEGRAM_BOT_TOKEN is not configured.');
  const response = await axios.post(`${TELEGRAM_API}/bot${telegramBotToken}/${method}`, payload, { timeout: 20000 });
  if (!response.data?.ok) throw new Error(response.data?.description || `Telegram ${method} failed.`);
  return response.data.result;
}

async function telegramSendMessage(chatId, text, replyMarkup) {
  const payload = { chat_id: chatId, text };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return telegramCall('sendMessage', payload);
}

// Acknowledge inline-button taps immediately. A stale callback query must not
// prevent the expense workflow from continuing, so Telegram's expiry response
// is logged and safely ignored.
async function acknowledgeTelegramCallback(callbackQueryId) {
  if (!callbackQueryId) return;
  try {
    // Keep this request short so a network delay cannot consume Telegram's
    // callback-query acknowledgement window.
    const response = await axios.post(
      `${TELEGRAM_API}/bot${telegramBotToken}/answerCallbackQuery`,
      { callback_query_id: callbackQueryId },
      { timeout: 4000 }
    );
    if (!response.data?.ok) {
      throw new Error(response.data?.description || 'Telegram callback acknowledgement failed.');
    }
  } catch (error) {
    const description = error?.response?.data?.description || error?.message || String(error);
    console.warn('Telegram callback acknowledgement could not be completed; continuing update:', description);
  }
}

function telegramSessionId(chatId, userId) {
  return `${String(chatId).replace(/[^0-9-]/g, '_')}_${String(userId).replace(/[^0-9]/g, '')}`;
}

function expenseReferenceSlug(description) {
  const slug = String(description || 'Expense')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return slug || 'Expense';
}

function indiaExpenseDate() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

async function nextExpenseReference() {
  // One global, transaction-safe sequence for all expenses: EXP-000001, EXP-000002, ...
  const counterRef = trackingDb.collection('expenseReferenceCounters').doc('globalFourDigit');
  const nextNumber = await trackingDb.runTransaction(async transaction => {
    const snapshot = await transaction.get(counterRef);
    const next = Number(snapshot.exists ? snapshot.data().lastNumber || 0 : 0) + 1;
    transaction.set(counterRef, { prefix: 'EXP', lastNumber: next, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    return next;
  });
  return `EXP-${String(nextNumber).padStart(6, '0')}`;
}

async function getTelegramSession(chatId, userId) {
  const ref = trackingDb.collection('telegramExpenseSessions').doc(telegramSessionId(chatId, userId));
  const snapshot = await ref.get();
  return { ref, data: snapshot.exists ? snapshot.data() : null };
}

async function handleTelegramExpenseUpdate(update) {
  const callback = update.callback_query;
  const message = update.message || callback?.message;
  const sender = callback?.from || update.message?.from;
  if (!message || !sender || !telegramAllowedUserIds.has(String(sender.id))) return;

  const chatId = message.chat.id;
  const userId = sender.id;
  const sessionResult = await getTelegramSession(chatId, userId);
  const sessionRef = sessionResult.ref;
  let session = sessionResult.data || null;

  if (callback) {
    const callbackData = String(callback.data || '');

    if (callbackData.startsWith('expense_cat:')) {
      const selectedCategory = callbackData.replace(/^expense_cat:/, '');
      if (!session || session.step !== 'category' || !TELEGRAM_CATEGORIES.includes(selectedCategory)) return;
      await sessionRef.set({
        ...session, category: selectedCategory, step: 'account',
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      const accountKeyboard = [
        TELEGRAM_ACCOUNTS.slice(0, 2).map(account => ({
          text: account.name, callback_data: `expense_account:${account.id}`
        })),
        TELEGRAM_ACCOUNTS.slice(2).map(account => ({
          text: account.name, callback_data: `expense_account:${account.id}`
        }))
      ];
      await telegramSendMessage(chatId, 'Which account did you pay from?', { inline_keyboard: accountKeyboard });
      return;
    }

    if (callbackData.startsWith('expense_account:')) {
      const selectedAccountId = callbackData.replace(/^expense_account:/, '');
      const selectedAccount = TELEGRAM_ACCOUNTS.find(account => account.id === selectedAccountId);
      if (!session || session.step !== 'account' || !selectedAccount) return;
      await sessionRef.set({
        ...session, accountId: selectedAccount.id, accountName: selectedAccount.name,
        step: 'profit_exclusion', updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      await telegramSendMessage(
        chatId,
        `Paid from: ${selectedAccount.name}\n\nShould this expense be excluded from Net Profit?\n\nExample: stock purchases are deducted from your account balance but excluded from Net Profit.`,
        { inline_keyboard: [[
          { text: 'Yes — Ignore from Net Profit', callback_data: 'expense_profit:yes' },
          { text: 'No — Include in Net Profit', callback_data: 'expense_profit:no' }
        ]] }
      );
      return;
    }

    if (callbackData.startsWith('expense_profit:')) {
      if (!session || session.step !== 'profit_exclusion') return;
      const choice = callbackData.replace(/^expense_profit:/, '');
      if (!['yes', 'no'].includes(choice)) return;
      const excludeFromProfit = choice === 'yes';
      await sessionRef.set({
        ...session, excludeFromProfit, step: 'receipt',
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      await telegramSendMessage(
        chatId,
        `Net Profit: ${excludeFromProfit ? 'Excluded' : 'Included'}\nAccount balance: This expense will still be deducted.\nNow upload the bill/receipt photo to complete this expense.`
      );
      return;
    }
    return;
  }

  const textValue = String(message.text || '').trim();
  if (textValue === '/cancel') {
    await sessionRef.delete();
    await telegramSendMessage(chatId, 'Expense entry cancelled. Send an amount whenever you are ready.');
    return;
  }
  if (textValue === '/expense' || (!session && /^\d+(?:\.\d{1,2})?$/.test(textValue))) {
    const amountText = textValue === '/expense' ? '' : textValue;
    if (!amountText) {
      await telegramSendMessage(chatId, 'Send the expense amount (numbers only), for example: 250');
      await sessionRef.set({ step: 'amount', updatedAt: FieldValue.serverTimestamp() });
      return;
    }
    const amount = Number(amountText);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000) {
      await telegramSendMessage(chatId, 'Please send a valid amount greater than zero.');
      return;
    }
    session = { amount, step: 'description', createdAt: FieldValue.serverTimestamp() };
    await sessionRef.set(session);
    await telegramSendMessage(chatId, `Amount: ₹${amount.toFixed(2)}\nWhat is this expense for? Send a short description.`);
    return;
  }

  if (!session) {
    await telegramSendMessage(chatId, 'To add an expense, send an amount (example: 250) or type /expense.');
    return;
  }

  if (session.step === 'amount') {
    const amount = Number(textValue);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000) {
      await telegramSendMessage(chatId, 'Please send a valid amount, for example: 250');
      return;
    }
    await sessionRef.set({ ...session, amount, step: 'description', updatedAt: FieldValue.serverTimestamp() });
    await telegramSendMessage(chatId, `Amount: ₹${amount.toFixed(2)}\nWhat is this expense for?`);
    return;
  }

  if (session.step === 'description') {
    if (!textValue || textValue.length > 120) {
      await telegramSendMessage(chatId, 'Please send a short description (maximum 120 characters).');
      return;
    }
    await sessionRef.set({ ...session, description: textValue, step: 'category', updatedAt: FieldValue.serverTimestamp() });
    const keyboard = [];
    for (let i = 0; i < TELEGRAM_CATEGORIES.length; i += 2) {
      keyboard.push(TELEGRAM_CATEGORIES.slice(i, i + 2).map(category => ({
        text: category, callback_data: `expense_cat:${category}`
      })));
    }
    await telegramSendMessage(chatId, 'Choose the expense category:', { inline_keyboard: keyboard });
    return;
  }

  if (session.step === 'receipt') {
    const photos = message.photo;
    if (!Array.isArray(photos) || !photos.length) {
      await telegramSendMessage(chatId, 'Please upload the bill/receipt as a photo. The expense is saved only after the receipt is received.');
      return;
    }

    const photo = photos[photos.length - 1];
    const referenceId = await nextExpenseReference();
    const caption = [
      `🧾 ${referenceId}`,
      `Description: ${session.description}`,
      `Amount: ₹${Number(session.amount).toFixed(2)}`,
      `Category: ${session.category}`,
      `Paid from: ${session.accountName || session.accountId || 'Not selected'}`,
      `Net Profit: ${session.excludeFromProfit ? 'Excluded' : 'Included'}`,
      `Type: Debit`,
      `Date: ${indiaExpenseDate()}`
    ].join('\n');

    // First post the receipt and its reference to the configured group.
    const forwarded = await telegramCall('sendPhoto', {
      chat_id: telegramGroupChatId,
      photo: photo.file_id,
      caption
    });

    // Only after Telegram confirms the receipt post do we create the expense.
    const expense = {
      title: String(session.description).trim(),
      category: session.category,
      amount: Number(session.amount),
      accountId: session.accountId,
      // Always affects account balance; this flag controls Net Profit only.
      excludeFromProfit: session.excludeFromProfit === true,
      isDebt: false,
      debtSettled: false,
      txType: 'Debit',
      date: indiaExpenseDate(),
      referenceId,
      source: 'telegram',
      telegramUserId: String(userId),
      receiptFileId: photo.file_id,
      receiptMessageId: String(forwarded.message_id),
      receiptChatId: String(telegramGroupChatId),
      createdAt: FieldValue.serverTimestamp()
    };
    await trackingDb.collection('expenses').add(expense);
    await sessionRef.delete();
    await telegramSendMessage(chatId, `✅ Expense saved!\nReference: ${referenceId}\n₹${Number(session.amount).toFixed(2)} · ${session.description}\nCategory: ${session.category}\nAccount: ${session.accountName || session.accountId}`);
    return;
  }
}

app.post('/api/telegram/webhook', async (req, res) => {
  if (!telegramConfigured()) {
    return res.status(503).json({ success: false, message: 'Telegram expense capture is not configured. Check Tracking Firebase and Telegram environment variables.' });
  }
  if (req.get('X-Telegram-Bot-Api-Secret-Token') !== telegramWebhookSecret) {
    return res.status(401).json({ success: false, message: 'Unauthorized webhook request.' });
  }
  const update = req.body || {};
  const updateId = update.update_id;
  if (updateId === undefined || updateId === null) return res.status(200).json({ success: true, ignored: true });

  // Telegram requires callback queries to be answered quickly. Do this before
  // duplicate checks, Firestore reads, or any other potentially slow work.
  if (update.callback_query?.id) {
    await acknowledgeTelegramCallback(update.callback_query.id);
  }

  const processedRef = trackingDb.collection('telegramProcessedUpdates').doc(String(updateId));
  try {
    const existing = await processedRef.get();
    if (existing.exists && existing.data()?.status === 'done') return res.status(200).json({ success: true, duplicate: true });
    await processedRef.set({ status: 'processing', updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    await handleTelegramExpenseUpdate(update);
    await processedRef.set({ status: 'done', processedAt: FieldValue.serverTimestamp() }, { merge: true });
    return res.status(200).json({ success: true });
  } catch (error) {
    await processedRef.set({ status: 'failed', error: String(error.message || error).slice(0, 500), updatedAt: FieldValue.serverTimestamp() }, { merge: true }).catch(() => {});
    console.error('Telegram expense update failed:', error?.response?.data || error?.message || error);
    return res.status(500).json({ success: false, message: 'Telegram update could not be processed.' });
  }
});

// Register the webhook automatically after deployment and on manual request.
// No polling/getUpdates is used alongside it.
async function registerTelegramWebhook() {
  const publicBaseUrl = String(process.env.TELEGRAM_WEBHOOK_URL || 'https://shopifycaller.onrender.com').replace(/\/$/, '');
  if (!telegramConfigured()) throw new Error('Telegram is not configured. Check the Telegram and Tracking Firebase environment variables.');
  const result = await telegramCall('setWebhook', {
    url: `${publicBaseUrl}/api/telegram/webhook`,
    secret_token: telegramWebhookSecret,
    allowed_updates: ['message', 'callback_query'],
    drop_pending_updates: false
  });
  console.log('✅ Telegram expense webhook registered:', result);
  return result;
}

// Protected manual trigger. Set TELEGRAM_WEBHOOK_ADMIN_SECRET on Render, then
// POST to this route with the same value in the x-telegram-admin-secret header.
app.post('/api/telegram/register-webhook', async (req, res) => {
  if (!telegramWebhookAdminSecret) {
    return res.status(503).json({ success: false, message: 'Manual webhook registration is disabled. Configure TELEGRAM_WEBHOOK_ADMIN_SECRET on Render.' });
  }
  const suppliedSecret = String(req.get('x-telegram-admin-secret') || '');
  const expected = Buffer.from(telegramWebhookAdminSecret);
  const supplied = Buffer.from(suppliedSecret);
  const secretMatches = expected.length === supplied.length && crypto.timingSafeEqual(expected, supplied);
  if (!secretMatches) {
    return res.status(401).json({ success: false, message: 'Unauthorized.' });
  }
  try {
    const result = await registerTelegramWebhook();
    return res.status(200).json({ success: true, message: 'Telegram webhook registered successfully.', telegram: result });
  } catch (error) {
    console.error('❌ Manual Telegram webhook registration failed:', error?.response?.data || error?.message || error);
    return res.status(502).json({ success: false, message: 'Telegram webhook registration failed.', error: error?.response?.data?.description || error?.message || 'Unknown error' });
  }
});

// Mobile-friendly one-tap registration. Open this URL in a browser:
// GET /api/telegram/register-webhook?key=YOUR_ADMIN_SECRET
// Keep the URL private because the secret is part of the query string.
app.get('/api/telegram/register-webhook', async (req, res) => {
  if (!telegramWebhookAdminSecret) {
    return res.status(503).json({ success: false, message: 'Manual webhook registration is disabled. Configure TELEGRAM_WEBHOOK_ADMIN_SECRET on Render.' });
  }
  const suppliedSecret = String(req.query.key || '');
  const expected = Buffer.from(telegramWebhookAdminSecret);
  const supplied = Buffer.from(suppliedSecret);
  const secretMatches = expected.length === supplied.length && crypto.timingSafeEqual(expected, supplied);
  if (!secretMatches) return res.status(401).json({ success: false, message: 'Unauthorized. Check the secret in your private registration link.' });
  try {
    const result = await registerTelegramWebhook();
    return res.status(200).json({ success: true, message: 'Telegram webhook registered successfully.', telegram: result });
  } catch (error) {
    console.error('❌ Mobile Telegram webhook registration failed:', error?.response?.data || error?.message || error);
    return res.status(502).json({ success: false, message: 'Telegram webhook registration failed.', error: error?.response?.data?.description || error?.message || 'Unknown error' });
  }
});

// Protected status check for Telegram webhook diagnostics.
app.get('/api/telegram/webhook-info', async (req, res) => {
  if (!telegramWebhookAdminSecret) {
    return res.status(503).json({ success: false, message: 'Webhook diagnostics are disabled. Configure TELEGRAM_WEBHOOK_ADMIN_SECRET on Render.' });
  }
  const suppliedSecret = String(req.get('x-telegram-admin-secret') || '');
  const expected = Buffer.from(telegramWebhookAdminSecret);
  const supplied = Buffer.from(suppliedSecret);
  const secretMatches = expected.length === supplied.length && crypto.timingSafeEqual(expected, supplied);
  if (!secretMatches) return res.status(401).json({ success: false, message: 'Unauthorized.' });
  try {
    const info = await telegramCall('getWebhookInfo', {});
    return res.status(200).json({ success: true, webhook: info });
  } catch (error) {
    console.error('❌ Telegram webhook status check failed:', error?.response?.data || error?.message || error);
    return res.status(502).json({ success: false, message: 'Could not retrieve Telegram webhook status.', error: error?.response?.data?.description || error?.message || 'Unknown error' });
  }
});

// ============================================================
// SERVER START
// ============================================================

const PORT = process.env.PORT || 5000;

app.listen(PORT, () => {
  console.log(`🚀 ATWOK Backend running on port ${PORT}`);
  console.log(`🩺 ATWOK API build: ${ATWOK_API_BUILD}`);
  console.log('📲 WhatsApp tracking route: POST /api/whatsapp/tracking/send');
  // Telegram registration is a background task. A temporary network/DNS
  // failure (for example, an unreachable IPv6 route on the host) must not
  // crash the entire ATWOK backend after the HTTP server has started.
  registerTelegramWebhook().catch(error => {
    console.error(
      '⚠️ Automatic Telegram webhook registration failed; backend will stay online. You can retry using the protected registration route:',
      error?.response?.data || error?.message || error
    );
  });
});
