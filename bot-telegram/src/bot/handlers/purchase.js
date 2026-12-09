// src/bot/handlers/purchase.js
import QRCode from 'qrcode';
import { BOT_CONFIG } from '../config.js';
import { ACTIVE_ORDERS, recordOrder, getUserSession } from '../state.js';

// Map untuk menyimpan timer polling per orderId
const ACTIVE_POLLING_TIMERS = new Map();

// Debounce: prevent double-tap on buy button (per-user, 3 second window)
const PURCHASE_DEBOUNCE = new Map(); // userId -> timestamp
const PURCHASE_DEBOUNCE_MS = 3000;
import { formatProductDetail, formatPendingPayment, formatOrderReceipt, formatCurrency, formatDateTime, formatPaymentSuccess, formatDigitalItems, formatProductNotes, formatThankYou } from '../formatters.js';
import { productDetailKeyboard, orderStatusKeyboard } from '../keyboards.js';
import { byKode, getAll as getAllProducts, loadProducts } from '../../data/products.js';
import { reserveStock, finalizeStock, releaseStock } from '../../database/stock.js';
import { upsertUser } from '../../database/users.js';
import { createOrder, createOrderItems, updateOrderStatus, markItemsAsSent } from '../../database/orders.js';
import { createMidtransQRISCharge, midtransStatus } from '../../payments/midtrans.js';
import { createTokopayCharge, tokopayStatus } from '../../payments/tokopay.js';
import { createNakamaCharge, nakamaStatus } from '../../payments/nakama.js';
import { createBayarGgCharge, bayarGgStatus } from '../../payments/bayargg.js';
import { supabase } from '../../database/supabase.js';

function getBotPrice(product) {
  const value = Number(product?.harga_bot ?? product?.harga_web ?? 0);
  return Number.isFinite(value) ? value : 0;
}

async function notifyAdminsNewTelegramOrder(telegram, payload) {
  try {
    const adminIds = BOT_CONFIG.TELEGRAM_ADMIN_IDS || [];
    if (!adminIds.length) return;

    const text = [
      '🆕 ORDER BARU MASUK',
      '',
      'Sumber: TELEGRAM BOT',
      `Order ID: ${payload.orderId}`,
      `User: ${payload.userName}`,
      `User ID: ${payload.userId}`,
      `Produk: ${payload.productName}`,
      `Kode: ${payload.productCode}`,
      `Qty: ${payload.quantity}`,
      `Total: Rp ${Number(payload.totalAmount || 0).toLocaleString('id-ID')}`,
      'Status: pending',
    ].join('\n');

    await Promise.all(
      adminIds.map(async (chatId) => {
        try {
          await telegram.sendMessage(chatId, text, { disable_web_page_preview: true });
        } catch (err) {
          console.warn('[ADMIN NOTIFY] Failed to notify admin', chatId, err?.message || err);
        }
      })
    );
  } catch (err) {
    console.warn('[ADMIN NOTIFY] Error:', err?.message || err);
  }
}

async function notifyAdminsTelegramOrderEvent(telegram, payload) {
  try {
    const adminIds = BOT_CONFIG.TELEGRAM_ADMIN_IDS || [];
    if (!adminIds.length) return;

    const text = [
      payload.title || '📢 UPDATE ORDER',
      '',
      'Sumber: TELEGRAM BOT',
      `Order ID: ${payload.orderId || '-'}`,
      payload.userName ? `User: ${payload.userName}` : null,
      payload.userId ? `User ID: ${payload.userId}` : null,
      payload.productName ? `Produk: ${payload.productName}` : null,
      payload.productCode ? `Kode: ${payload.productCode}` : null,
      payload.quantity ? `Qty: ${payload.quantity}` : null,
      payload.totalAmount !== undefined ? `Total: Rp ${Number(payload.totalAmount || 0).toLocaleString('id-ID')}` : null,
      payload.status ? `Status: ${payload.status}` : null,
      payload.reason ? `Reason: ${payload.reason}` : null,
      payload.details ? `Detail: ${payload.details}` : null,
    ]
      .filter(Boolean)
      .join('\n');

    await Promise.all(
      adminIds.map(async (chatId) => {
        try {
          await telegram.sendMessage(chatId, text, { disable_web_page_preview: true });
        } catch (err) {
          console.warn('[ADMIN NOTIFY] Failed to notify admin', chatId, err?.message || err);
        }
      })
    );
  } catch (err) {
    console.warn('[ADMIN NOTIFY] Error:', err?.message || err);
  }
}

/**
 * Handle purchase flow
 */
export async function handlePurchase(ctx, productCode, quantity = 1) {
  const userId = ctx.from.id;
  const userRef = `tg:${userId}`;

  // Debounce: ignore if same user triggered purchase within 3 seconds
  const now = Date.now();
  const lastPurchaseTime = PURCHASE_DEBOUNCE.get(userId);
  if (lastPurchaseTime && (now - lastPurchaseTime) < PURCHASE_DEBOUNCE_MS) {
    // Silently ignore duplicate tap
    if (ctx.callbackQuery) {
      try { await ctx.answerCbQuery('⏳ Pesanan sedang diproses...'); } catch {}
    }
    return;
  }
  PURCHASE_DEBOUNCE.set(userId, now);

  // Cleanup old debounce entries periodically (prevent memory leak)
  if (PURCHASE_DEBOUNCE.size > 1000) {
    for (const [uid, ts] of PURCHASE_DEBOUNCE.entries()) {
      if (now - ts > PURCHASE_DEBOUNCE_MS * 2) PURCHASE_DEBOUNCE.delete(uid);
    }
  }
  
  // Find product
  const product = byKode(productCode);
  if (!product) {
    return ctx.reply(
      `❌ Produk dengan kode *${productCode}* tidak ditemukan.\n\n` +
      `Gunakan /search atau /menu untuk mencari produk.`,
      { parse_mode: 'Markdown' }
    );
  }
  
  // Validate quantity
  if (quantity < 1 || quantity > 999) {
    return ctx.reply('❌ Jumlah harus antara 1 - 999');
  }
  
  // Check stock if available
  if (product.stok !== null && product.stok !== undefined && product.stok !== '') {
    const availableStock = Number(product.stok);
    if (availableStock < quantity) {
      return ctx.reply(
        `❌ Stok tidak cukup!\n\n` +
        `Stok tersedia: ${availableStock}\n` +
        `Anda minta: ${quantity}`,
        { parse_mode: 'Markdown' }
      );
    }
  }
  
  // Show processing message
  const processingMsg = await ctx.reply('⏳ Memproses pesanan Anda...');
  
  try {
    // Generate unique order ID (RAIN-XXXXXXXX)
    const timestamp = Date.now();
    const hash = (timestamp + userId).toString(36).toUpperCase().slice(-8);
    const orderId = `RAIN-${hash}`;
    
    // Step 1: Reserve stock
    const reserveResult = await reserveStock({
      order_id: orderId,
      kode: productCode,
      qty: quantity,
      userRef,
    });
    
    if (!reserveResult?.ok) {
      await ctx.telegram.deleteMessage(ctx.chat.id, processingMsg.message_id);

      await notifyAdminsTelegramOrderEvent(ctx.telegram, {
        title: '⚠️ RESERVE STOCK GAGAL',
        orderId,
        userId,
        userName: `${ctx.from.first_name || '-'}${ctx.from.username ? ` (@${ctx.from.username})` : ''}`,
        productName: product.nama,
        productCode,
        quantity,
        totalAmount: getBotPrice(product) * quantity,
        status: 'reserve_failed',
        reason: reserveResult?.msg || 'unknown',
        details: reserveResult?.available !== undefined ? `available=${reserveResult.available}` : undefined,
      });
      
      const errorMsg = reserveResult?.msg === 'insufficient_stock' && reserveResult?.available !== undefined
        ? `❌ Stok tidak cukup!\n\nStok tersedia: ${reserveResult.available}\nAnda minta: ${quantity}`
        : `❌ Gagal memesan produk: ${reserveResult?.msg || 'Stok tidak tersedia'}\n\nSilakan coba lagi atau hubungi admin.`;
      
      return ctx.reply(errorMsg);
    }
    
    const unitPrice = getBotPrice(product);
    const totalAmount = unitPrice * quantity;
    
    // Get active payment gateway
    let activeGateway = 'midtrans';
    try {
      const { data: settingsData } = await supabase
        .from('settings')
        .select('value')
        .eq('key', 'active_payment_gateway')
        .single();
      if (settingsData && settingsData.value) {
        activeGateway = settingsData.value.toLowerCase();
      }
    } catch (err) {
      console.warn('[CHECKOUT] Failed to get active_payment_gateway, defaulting to midtrans', err.message);
    }

    let chargeResult;
    let paymentProvider = activeGateway;
    
    if (activeGateway === 'bayargg') {
      paymentProvider = 'bayargg';
      try {
        const publicBaseUrl = String(BOT_CONFIG.PUBLIC_BASE_URL || '').replace(/\/$/, '');
        const webhookSecret = String(process.env.BAYAR_GG_WEBHOOK_SECRET || '').trim();
        if (!publicBaseUrl || !webhookSecret) throw new Error('PUBLIC_BASE_URL/BAYAR_GG_WEBHOOK_SECRET belum dikonfigurasi');
        chargeResult = await createBayarGgCharge({
          order_id: orderId,
          gross_amount: totalAmount,
          customer_name: ctx.from.first_name || 'Telegram Customer',
          customer_phone: '',
          callback_url: `${publicBaseUrl}/webhook/bayargg/${encodeURIComponent(webhookSecret)}`,
          redirect_url: ctx.botInfo?.username ? `https://t.me/${ctx.botInfo.username}` : '',
          ttl_ms: BOT_CONFIG.PAYMENT_TTL_MS,
        });
      } catch (err) {
        console.error('[BAYARGG ERROR]', err);
        chargeResult = null;
      }
    } else if (activeGateway === 'nakama') {
      paymentProvider = 'nakama';
      try {
        chargeResult = await createNakamaCharge({
          order_id: orderId,
          gross_amount: totalAmount,
          description: `Order Telegram ${orderId} - ${product.nama}`,
          customer_name: ctx.from.first_name || 'Telegram Customer',
          ttl_ms: BOT_CONFIG.PAYMENT_TTL_MS,
        });
      } catch (err) {
        console.error('[NAKAMA PAY ERROR]', err);
        chargeResult = null;
      }
    } else if (activeGateway === 'tokopay') {
      try {
        chargeResult = await createTokopayCharge({
          order_id: orderId,
          gross_amount: totalAmount,
          customer_name: ctx.from.first_name || 'Customer',
          customer_email: 'telegram-user@local.domain',
          customer_phone: '08000000000',
          ttl_ms: BOT_CONFIG.PAYMENT_TTL_MS,
        });
      } catch (err) {
        console.error('[TOKOPAY ERROR]', err);
        chargeResult = null;
      }
    } else {
      // Default to Midtrans
      paymentProvider = 'midtrans';
      try {
        chargeResult = await createMidtransQRISCharge({
          order_id: orderId,
          gross_amount: totalAmount,
          product_name: product.nama,
          customer_name: ctx.from.first_name || 'Customer',
        });
      } catch (err) {
        console.error('[MIDTRANS ERROR]', err);
        chargeResult = null;
      }
    }
    
    if (!chargeResult || (!chargeResult.qr_string && !chargeResult.qr_url && !chargeResult.payment_url)) {
      // Release stock if payment creation fails
      await releaseStock({ order_id: orderId, reason: 'payment_creation_failed' });
      await ctx.telegram.deleteMessage(ctx.chat.id, processingMsg.message_id);
      return ctx.reply('❌ Gagal membuat pembayaran. Silakan coba lagi.');
    }
    
    // Delete processing message
    await ctx.telegram.deleteMessage(ctx.chat.id, processingMsg.message_id);

    // Persist user and order in Supabase
    try {
      await upsertUser({
        user_id: String(userId),
        username: ctx.from.username,
        first_name: ctx.from.first_name,
        last_name: ctx.from.last_name,
        language: ctx.from.language_code || 'id',
      });

      const chargedTotal = Number(chargeResult.gross_amount || totalAmount);
      await createOrder({
        order_id: orderId,
        user_id: userId,  // Keep as number (BIGINT)
        total_amount: chargedTotal,
        payment_url: chargeResult.payment_url || chargeResult.qr_url || null,
        transaction_id: chargeResult.transaction_id,
        payment_provider: paymentProvider,
        midtrans_token: chargeResult.token || null,
        user_ref: userRef,
        expired_at: new Date(chargeResult.expired_at || Date.now() + BOT_CONFIG.PAYMENT_TTL_MS).toISOString(),
        items: [{
          product_id: product.id || null,
          product_code: productCode,
          product_name: product.nama,
          quantity,
          price: unitPrice,
        }],
      });

      await notifyAdminsNewTelegramOrder(ctx.telegram, {
        orderId,
        userId,
        userName: `${ctx.from.first_name || '-'}${ctx.from.username ? ` (@${ctx.from.username})` : ''}`,
        productName: product.nama,
        productCode,
        quantity,
        totalAmount: chargedTotal,
      });
    } catch (persistErr) {
      console.error('[ORDER PERSIST ERROR] Could not persist order/user:', persistErr?.message);
      await releaseStock({ order_id: orderId, reason: 'order_persist_failed' });
      await ctx.reply('❌ Gagal menyimpan pesanan. Stok sudah dikembalikan, silakan coba lagi.');
      return;
    }
    
    // Step 3: Generate and send QR code
    const chargedTotal = Number(chargeResult.gross_amount || totalAmount);
    const gatewayFee = Number(chargeResult.admin_fee || 0);
    const caption = `
🛒 *ORDER PEMBAYARAN*

📝 Order ID: \`${orderId}\`
Produk: ${product.nama}
📦 Jumlah: ${quantity}
💰 Total: Rp ${chargedTotal.toLocaleString('id-ID')}
${gatewayFee > 0 ? `Kode unik pembayaran: Rp ${gatewayFee.toLocaleString('id-ID')}` : ''}

⏱️ QR Code valid 15 menit
💳 Scan QRIS untuk melakukan pembayaran!
${chargeResult.payment_url ? `\n🔗 Link Payment: ${chargeResult.payment_url}` : ''}
`.trim();
    
    let qrMessage;
    if (chargeResult.qr_string) {
      const qrBuffer = await QRCode.toBuffer(chargeResult.qr_string);
      
      // Build keyboard buttons
      const buttons = [];
      if (chargeResult.payment_url) {
        buttons.push([{ text: '🔗 Open Payment Link', url: chargeResult.payment_url }]);
      }
      buttons.push([{ text: '🔄 Check Status', callback_data: `check_payment:${orderId}` }]);
      
      qrMessage = await ctx.replyWithPhoto(
        { source: qrBuffer },
        {
          caption,
          parse_mode: 'Markdown',
          reply_markup: {
            inline_keyboard: buttons,
          },
        }
      );
    } else {
      // Build keyboard buttons
      const buttons = [];
      if (chargeResult.payment_url) {
        buttons.push([{ text: '🔗 Open Payment Link', url: chargeResult.payment_url }]);
      }
      buttons.push([{ text: '🔄 Check Status', callback_data: `check_payment:${orderId}` }]);
      
      qrMessage = await ctx.reply(caption + `\n\n🔗 ${chargeResult.payment_url || 'N/A'}`, {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: buttons,
        },
      });
    }
    
    // Store order in memory
    ACTIVE_ORDERS.set(orderId, {
      orderId,
      userId,
      chatId: ctx.chat.id,
      productCode,
      productName: product.nama,
      quantity,
      unitPrice,
      total: chargedTotal,
      baseTotal: totalAmount,
      adminFee: gatewayFee,
      status: 'pending',
      paymentProvider: paymentProvider,
      transactionId: chargeResult.transaction_id || null,
      qrMessageId: qrMessage.message_id,
      processingMessageId: processingMsg.message_id,
      createdAt: Date.now(),
      expiresAt: Date.now() + BOT_CONFIG.PAYMENT_TTL_MS,
    });
    
    // Start polling for payment status (fallback)
    // Mulai polling dan simpan timer id
    startPollingPaymentStatus(ctx.telegram, orderId);
    
  } catch (error) {
    console.error('[PURCHASE ERROR]', error);
    try {
      await ctx.telegram.deleteMessage(ctx.chat.id, processingMsg.message_id);
    } catch {}
    
    await ctx.reply(
      '❌ Terjadi kesalahan saat memproses pesanan.\n\n' +
      'Silakan coba lagi atau hubungi admin jika masalah berlanjut.'
    );
  }
}

/**
 * Poll payment status (fallback if webhook fails)
 */

function startPollingPaymentStatus(telegram, orderId) {
  if (ACTIVE_POLLING_TIMERS.has(orderId)) return;
  const intervals = [5000, 10000, 15000, 30000]; // 5s, 10s, 15s, 30s intervals
  let attempts = 0;

  async function poll() {
    const activeOrder = ACTIVE_ORDERS.get(orderId);
    if (!activeOrder) {
      clearPollingTimer(orderId);
      return;
    }

    const remainingMs = Number(activeOrder.expiresAt || 0) - Date.now();
    if (remainingMs <= 0) {
      clearPollingTimer(orderId);
      await handlePaymentTimeout(telegram, orderId);
      return;
    }

    const waitTime = Math.min(
      intervals[Math.min(attempts, intervals.length - 1)],
      remainingMs
    );
    attempts++;
    try {
      const status = await getProviderPaymentStatus(orderId);
      const transactionStatus = (status.transaction_status || '').toLowerCase();
      console.log(`[POLL] ${orderId} - Attempt ${attempts} - Status: ${transactionStatus}`);

      // Cek status order di database sebelum memproses sukses
      const { getOrder } = await import('../../database/orders.js');
      let orderDb = null;
      try {
        orderDb = await getOrder(orderId);
      } catch {}
      const isAlreadyCompleted = orderDb && ['completed', 'paid', 'settlement', 'capture', 'success'].includes((orderDb.status || '').toLowerCase());

      if ((transactionStatus === 'settlement' || transactionStatus === 'capture') && !isAlreadyCompleted) {
        clearPollingTimer(orderId);
        await handlePaymentSuccess(telegram, orderId, status);
        return;
      }

      if (['expire', 'cancel', 'deny'].includes(transactionStatus)) {
        clearPollingTimer(orderId);
        await handlePaymentFailed(telegram, orderId, transactionStatus);
        return;
      }

      // Schedule next poll
      ACTIVE_POLLING_TIMERS.set(orderId, setTimeout(poll, waitTime));
    } catch (error) {
      console.error(`[POLL ERROR] ${orderId}:`, error);

      const currentOrder = ACTIVE_ORDERS.get(orderId);
      if (!currentOrder) {
        clearPollingTimer(orderId);
        return;
      }

      const retryRemainingMs = Number(currentOrder.expiresAt || 0) - Date.now();
      if (retryRemainingMs <= 0) {
        clearPollingTimer(orderId);
        await handlePaymentTimeout(telegram, orderId);
        return;
      }

      // Schedule next poll even on error
      ACTIVE_POLLING_TIMERS.set(orderId, setTimeout(poll, Math.min(waitTime, retryRemainingMs)));
    }
  }

  // Start polling
  ACTIVE_POLLING_TIMERS.set(orderId, setTimeout(poll, intervals[0]));
}

function clearPollingTimer(orderId) {
  const timer = ACTIVE_POLLING_TIMERS.get(orderId);
  if (timer) {
    clearTimeout(timer);
    ACTIVE_POLLING_TIMERS.delete(orderId);
  }
}

export async function recoverActiveOrder(orderId) {
  const existing = ACTIVE_ORDERS.get(orderId);
  if (existing) return existing;

  const { getOrder } = await import('../../database/orders.js');
  const row = await getOrder(orderId);
  const snapshot = Array.isArray(row?.items) ? row.items[0] : null;
  if (!row || !row.user_id || !snapshot) return null;

  const quantity = Number(snapshot.quantity || 1);
  const unitPrice = Number(snapshot.price || 0);
  const recovered = {
    orderId,
    userId: Number(row.user_id),
    // Telegram private chat IDs match the user's Telegram ID in this bot flow.
    chatId: Number(row.user_id),
    productCode: snapshot.product_code || snapshot.productCode,
    productName: snapshot.product_name || snapshot.name || snapshot.product_code,
    quantity,
    unitPrice,
    total: Number(row.total_amount || 0),
    baseTotal: unitPrice * quantity,
    adminFee: Math.max(0, Number(row.total_amount || 0) - unitPrice * quantity),
    status: row.status || 'pending',
    paymentProvider: row.payment_provider || 'midtrans',
    transactionId: row.transaction_id || null,
    createdAt: new Date(row.created_at).getTime(),
    expiresAt: row.expired_at ? new Date(row.expired_at).getTime() : new Date(row.created_at).getTime() + BOT_CONFIG.PAYMENT_TTL_MS,
  };
  ACTIVE_ORDERS.set(orderId, recovered);
  return recovered;
}

export async function getProviderPaymentStatus(orderId) {
  const order = ACTIVE_ORDERS.get(orderId) || await recoverActiveOrder(orderId);
  if (!order) throw new Error('Order not found');
  if (order.paymentProvider === 'bayargg') {
    if (!order.transactionId) throw new Error('Invoice Bayar.gg tidak ditemukan');
    return bayarGgStatus(order.transactionId);
  }
  if (order.paymentProvider === 'nakama') {
    if (!order.transactionId) throw new Error('Payment ID NAKAMA Pay tidak ditemukan');
    return nakamaStatus(order.transactionId);
  }
  if (order.paymentProvider === 'tokopay') return tokopayStatus(orderId);
  return midtransStatus(orderId);
}

export async function restorePendingGatewayOrders(telegram) {
  const nowIso = new Date().toISOString();
  const { data, error } = await supabase
    .from('orders')
    .select('order_id')
    .in('payment_provider', ['nakama', 'bayargg'])
    .eq('status', 'pending')
    .not('user_id', 'is', null)
    .gt('expired_at', nowIso)
    .order('created_at', { ascending: false })
    .limit(100);
  if (error) throw error;

  let restored = 0;
  for (const row of data || []) {
    const order = await recoverActiveOrder(row.order_id);
    if (!order) continue;
    startPollingPaymentStatus(telegram, row.order_id);
    restored++;
  }
  return restored;
}

/**
 * Handle successful payment
 */
export async function handlePaymentSuccess(telegram, orderId, paymentData = null) {
  const order = ACTIVE_ORDERS.get(orderId) || await recoverActiveOrder(orderId);
  if (!order) {
    console.warn(`[PAYMENT SUCCESS] Order ${orderId} not found in memory`);
    return;
  }

  // 🛡️ IDEMPOTENCY GUARD: Cegah double processing dari webhook + polling
  if (order.__paidProcessed) {
    console.warn(`[PAYMENT SUCCESS] ⚠️ Order ${orderId} sudah diproses sebelumnya, skipping duplicate call`);
    return;
  }
  
  // Mark immediately to prevent concurrent calls
  order.__paidProcessed = true;
  console.log(`[PAYMENT SUCCESS] 🔒 Order ${orderId} marked as processing`);
  
  // Stop polling timer immediately
  clearPollingTimer(orderId);

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const sendMarkdownMessageWithFallback = async (text, label) => {
    try {
      await telegram.sendMessage(order.chatId, text, { parse_mode: 'Markdown' });
      return true;
    } catch (markdownErr) {
      console.warn(`[PAYMENT SUCCESS] Markdown send failed (${label}), retrying plain text:`, markdownErr?.message);

      try {
        await telegram.sendMessage(order.chatId, text);
        return true;
      } catch (plainErr) {
        console.error(`[PAYMENT SUCCESS] Plain send failed (${label}):`, plainErr?.message);
        return false;
      }
    }
  };

  const normalizeItemDetails = (item) => String(item?.item_data || item?.data || '')
    .split('||')
    .map((detail) => detail.trim())
    .filter(Boolean);

  const buildItemsPlainText = (items = []) => {
    const fileLines = [];

    items.forEach((item, index) => {
      const details = normalizeItemDetails(item);
      if (details.length === 0) return;

      fileLines.push(`=== ITEM ${index + 1} ===`);
      details.forEach((detail) => fileLines.push(detail));
      fileLines.push('');
    });

    return fileLines.join('\n').trim();
  };

  const sendDigitalItemsAsDocument = async (items, reason = 'fallback') => {
    try {
      const txtBody = buildItemsPlainText(items);
      const txtBuffer = Buffer.from(txtBody || 'Tidak ada item digital.', 'utf-8');

      await telegram.sendDocument(
        order.chatId,
        { source: txtBuffer, filename: `items-${orderId}.txt` },
        { caption: '🎁 Item digital Anda (lihat file)' }
      );
      return true;
    } catch (docErr) {
      console.error(`[PAYMENT SUCCESS] Failed to send digital item document (${reason}):`, docErr?.message);
      return false;
    }
  };
  
  try {
    console.log(`[PAYMENT SUCCESS] ✅ Processing payment untuk ${orderId}`);
    
    // Delete QR code message
    if (order.qrMessageId) {
      try {
        await telegram.deleteMessage(order.chatId, order.qrMessageId);
      } catch {}
    }
    
    // Finalize stock and get digital items
    console.log(`[PAYMENT SUCCESS] 📦 Finalizing stock untuk ${orderId}...`);
    const finalizeResult = await finalizeStock({
      order_id: orderId,
      total: order.total,
      user_id: order.userId,
    });
    
    // DEBUG: Log hasil finalize
    console.log(`[FINALIZE DEBUG] Order: ${orderId}`);
    console.log(`[FINALIZE DEBUG] Result:`, JSON.stringify(finalizeResult, null, 2));
    console.log(`[FINALIZE DEBUG] Items count:`, finalizeResult?.items?.length || 0);
    
    if (!finalizeResult?.ok) {
      console.error(`[FINALIZE ERROR] ⚠️ Finalize gagal: ${finalizeResult?.msg}`);
    }
    
    if (!finalizeResult?.items || finalizeResult.items.length === 0) {
      console.error(`[FINALIZE ERROR] ⚠️ No items returned for order ${orderId}!`);
      console.error('[FINALIZE ERROR] Check if product_items table has available items');
    }
    
    // ============================================
    // PESAN 1: DETAIL PESANAN & RINCIAN BIAYA
    // ============================================
    const message1 = formatPaymentSuccess(order, paymentData);
    
    // Kirim pesan 1
    await sendMarkdownMessageWithFallback(message1, 'message1_payment_success');
    
    // Delay 1000ms agar pesan terpisah dengan jelas
    await sleep(1000);
    
    // ============================================
    // PESAN 2: ITEM YANG DIPESAN (PRODUK DIGITAL)
    // ============================================
    if (finalizeResult?.items && finalizeResult.items.length > 0) {
      const items = finalizeResult.items;
      const isLargeBatch = items.length > 5;

      if (isLargeBatch) {
        // Kirim sebagai file teks jika item > 5
        await sendDigitalItemsAsDocument(items, 'large_batch');
      } else {
        // Kirim pesan 2 dalam satu blok untuk item <= 5
        const message2 = formatDigitalItems(items);

        if (message2.length > 3500) {
          console.warn(`[PAYMENT SUCCESS] message2 too long (${message2.length}), sending document fallback`);
          await sendDigitalItemsAsDocument(items, 'message_too_long');
        } else {
          // Kirim pesan 2
          const sentAsMessage = await sendMarkdownMessageWithFallback(message2, 'message2_digital_items');
          if (!sentAsMessage) {
            await sendDigitalItemsAsDocument(items, 'message_send_failed');
          }
        }
      }
      
      // Delay 1000ms sebelum pesan 3
      await sleep(1000);
    }

    // ============================================
    // PESAN 2.5: CATATAN ITEM (JIKA ADA)
    // ============================================
    const itemNotes = (finalizeResult?.items || [])
      .map((item) => (item.notes || '').trim())
      .filter(Boolean);

    const uniqueNotes = [...new Set(itemNotes)];
    if (uniqueNotes.length > 0) {
      const message25 = formatProductNotes(uniqueNotes);

      try {
        // Notes dikirim sebagai plain text agar karakter khusus tidak memicu markdown error.
        await telegram.sendMessage(order.chatId, message25);
      } catch (notesErr) {
        console.warn(`[PAYMENT SUCCESS] Failed to send notes for ${orderId}:`, notesErr?.message);
      }

      // Spacer sebelum pesan berikutnya
      await sleep(600);
    }
    
    // ============================================
    // PESAN 3: TEMPLATE AKHIR & UCAPAN TERIMA KASIH
    // ============================================
    const message3 = formatThankYou(
      finalizeResult?.after_msg || null,
      BOT_CONFIG.SUPPORT_CONTACT || null
    );
    
    // Kirim pesan 3 sebagai plain text agar after_msg dengan karakter khusus tetap aman.
    try {
      await telegram.sendMessage(order.chatId, message3);
    } catch (message3Err) {
      console.warn(`[PAYMENT SUCCESS] Failed to send message3 for ${orderId}:`, message3Err?.message);
    }
    
    // Record analytics
    recordOrder(orderId, order.userId, order.total, order.productCode);

    // Persist order items and status in Supabase
    try {
      await updateOrderStatus(orderId, 'paid');
      if (finalizeResult?.items && finalizeResult.items.length > 0) {
        const itemsForDb = finalizeResult.items.map((it) => ({
          kode: it.product_code || it.kode || order.productCode,
          nama: order.productName,
          qty: 1,
          harga: order.unitPrice,
          product_id: it.product_id || null,
          item_data: it.item_data || it.data || null,
        }));
        await createOrderItems(orderId, itemsForDb);
        await markItemsAsSent(orderId, JSON.stringify(finalizeResult.items));
      }
      await updateOrderStatus(orderId, 'completed');
    } catch (dbErr) {
      console.warn('[ORDER DB WARN] Failed to persist items/status:', dbErr?.message);
    }
    
    // Update order status
    order.status = 'completed';

    try {
      await notifyAdminsTelegramOrderEvent(telegram, {
        title: '✅ PAYMENT COMPLETED',
        orderId,
        userId: order.userId,
        productName: order.productName,
        productCode: order.productCode,
        quantity: order.quantity,
        totalAmount: order.total,
        status: 'completed',
      });
    } catch (notifyErr) {
      console.warn(`[PAYMENT SUCCESS] Failed to notify admins for ${orderId}:`, notifyErr?.message);
    }
    
    // Auto-refresh stok setelah pembayaran sukses.
    // Refresh langsung di proses bot agar tidak bergantung endpoint localhost.
    try {
      const { logger } = await import('../../utils/logger.js');
      logger.info(`[AUTO REFRESH] Reloading product cache after payment ${orderId}`);
      await loadProducts(true, { resetStability: true });
      logger.info(`[AUTO REFRESH] Product cache refreshed for order ${orderId}`);
    } catch (refreshErr) {
      console.warn(`[AUTO REFRESH] Could not refresh stok:`, refreshErr.message);
    }
    
    // Clean up after 1 hour
    setTimeout(() => {
      ACTIVE_ORDERS.delete(orderId);
    }, 60 * 60 * 1000);
    
    console.log(`[PAYMENT SUCCESS] Order ${orderId} completed`);
    
  } catch (error) {
    console.error(`[PAYMENT SUCCESS ERROR] ${orderId}:`, error);
    
    // Reset flag agar bisa di-retry jika error
    if (order) {
      order.__paidProcessed = false;
      console.warn(`[PAYMENT SUCCESS] 🔓 Order ${orderId} flag reset due to error, dapat di-retry`);
    }
    
    try {
      await telegram.sendMessage(
        order.chatId,
        `✅ Pembayaran berhasil untuk Order #${orderId}\n\n` +
        `Namun terjadi kesalahan saat memproses item digital.\n` +
        `Silakan hubungi admin dengan Order ID di atas.`
      );
    } catch {}
  }
}

/**
 * Handle failed payment
 */
async function handlePaymentFailed(telegram, orderId, reason) {
  const order = ACTIVE_ORDERS.get(orderId);
  if (!order) return;
  
  try {
    // Delete QR code message
    if (order.qrMessageId) {
      try {
        await telegram.deleteMessage(order.chatId, order.qrMessageId);
      } catch {}
    }
    
    // Release stock
    await releaseStock({ order_id: orderId, reason });
    
    // Notify user
    await telegram.sendMessage(
      order.chatId,
      `❌ Pembayaran untuk Order #${orderId} ${reason}.\n\n` +
      `Silakan buat pesanan baru jika masih ingin membeli.`
    );

    await notifyAdminsTelegramOrderEvent(telegram, {
      title: '⌛ ORDER EXPIRED/CANCELLED',
      orderId,
      userId: order.userId,
      productName: order.productName,
      productCode: order.productCode,
      quantity: order.quantity,
      totalAmount: order.total,
      status: reason,
      reason,
    });
    
    // Remove from active orders
    ACTIVE_ORDERS.delete(orderId);
    
    console.log(`[PAYMENT FAILED] Order ${orderId} - ${reason}`);
    
  } catch (error) {
    console.error(`[PAYMENT FAILED ERROR] ${orderId}:`, error);
  }
}

/**
 * Handle payment timeout
 */
async function handlePaymentTimeout(telegram, orderId) {
  const order = ACTIVE_ORDERS.get(orderId);
  if (!order) return;
  
  try {
    // Check one more time
    const status = await getProviderPaymentStatus(orderId);
    const transactionStatus = (status.transaction_status || '').toLowerCase();
    
    if (transactionStatus === 'settlement' || transactionStatus === 'capture') {
      return handlePaymentSuccess(telegram, orderId, status);
    }
    
    // Delete QR code message
    if (order.qrMessageId) {
      try {
        await telegram.deleteMessage(order.chatId, order.qrMessageId);
      } catch {}
    }
    
    // Release stock
    await releaseStock({ order_id: orderId, reason: 'timeout' });
    
    // Notify user
    await telegram.sendMessage(
      order.chatId,
      `⌛️ Waktu pembayaran untuk Order #${orderId} telah habis.\n\n` +
      `Silakan buat pesanan baru jika masih ingin membeli.`
    );

    await notifyAdminsTelegramOrderEvent(telegram, {
      title: '⌛ ORDER EXPIRED/CANCELLED',
      orderId,
      userId: order.userId,
      productName: order.productName,
      productCode: order.productCode,
      quantity: order.quantity,
      totalAmount: order.total,
      status: 'timeout',
      reason: 'timeout',
    });
    
    // Remove from active orders
    ACTIVE_ORDERS.delete(orderId);
    
    console.log(`[PAYMENT TIMEOUT] Order ${orderId}`);
    
  } catch (error) {
    console.error(`[PAYMENT TIMEOUT ERROR] ${orderId}:`, error);
  }
}

/**
 * Cancel order
 */
export async function cancelOrder(ctx, orderId) {
  const order = ACTIVE_ORDERS.get(orderId);
  
  if (!order) {
    return ctx.answerCbQuery('Order tidak ditemukan atau sudah selesai');
  }
  
  if (order.userId !== ctx.from.id) {
    return ctx.answerCbQuery('Anda tidak memiliki akses ke order ini');
  }
  
  try {
    // Delete QR message
    if (order.qrMessageId) {
      try {
        await ctx.telegram.deleteMessage(order.chatId, order.qrMessageId);
      } catch {}
    }
    
    // Release stock
    await releaseStock({ order_id: orderId, reason: 'user_cancel' });
    
    // Remove from active orders
    ACTIVE_ORDERS.delete(orderId);
    
    await ctx.answerCbQuery('✅ Order dibatalkan');
    await ctx.reply(`❌ Order #${orderId} telah dibatalkan.`);
    
  } catch (error) {
    console.error('[CANCEL ORDER ERROR]', error);
    await ctx.answerCbQuery('❌ Gagal membatalkan order');
  }
}
