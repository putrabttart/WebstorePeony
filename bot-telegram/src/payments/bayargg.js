const DEFAULT_BASE_URL = 'https://www.bayar.gg/api';

function config() {
  const apiKey = String(process.env.BAYAR_GG_API_KEY || '').trim();
  const baseUrl = String(process.env.BAYAR_GG_BASE_URL || DEFAULT_BASE_URL).replace(/\/$/, '');
  if (!apiKey) throw new Error('BAYAR_GG_API_KEY belum dikonfigurasi');
  return { apiKey, baseUrl };
}

async function request(path, options = {}) {
  const { apiKey, baseUrl } = config();
  const method = String(options.method || 'GET').toUpperCase();
  const maxAttempts = method === 'GET' ? 3 : 1;
  let response = null;
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      response = await fetch(`${baseUrl}${path}`, {
        ...options,
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          'X-API-Key': apiKey,
          ...(options.body ? { 'Content-Type': 'application/json' } : {}),
          ...(options.headers || {}),
        },
      });
      if ((response.status === 429 || response.status >= 500) && attempt < maxAttempts) {
        await new Promise(resolve => setTimeout(resolve, 400 * attempt));
        continue;
      }
      break;
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) {
        await new Promise(resolve => setTimeout(resolve, 400 * attempt));
        continue;
      }
    } finally {
      clearTimeout(timeout);
    }
  }
  if (!response) {
    const cause = lastError?.cause;
    const detail = [lastError?.message, cause?.code, cause?.message].filter(Boolean).join(' | ');
    throw new Error(`Bayar.gg network error: ${detail || 'fetch failed'}`);
  }
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { throw new Error(`Bayar.gg response bukan JSON (HTTP ${response.status})`); }
  if (!response.ok || json?.success === false) throw new Error(json?.error || json?.message || `Bayar.gg HTTP ${response.status}`);
  return json;
}

export async function createBayarGgCharge({ order_id, gross_amount, customer_name, customer_phone, callback_url, redirect_url, ttl_ms }) {
  const paymentMethod = String(process.env.BAYAR_GG_PAYMENT_METHOD || 'qris').trim();
  const paymentUrl = String(process.env.BAYAR_GG_PAYMENT_URL || 'https://www.bayar.gg/pay').trim();
  const json = await request('/create-payment.php', {
    method: 'POST',
    body: JSON.stringify({
      amount: Math.round(gross_amount),
      description: `Order Telegram ${order_id}`,
      customer_name: customer_name || 'Telegram Customer',
      callback_url,
      payment_url: paymentUrl,
      payment_method: paymentMethod,
      use_qris_converter: process.env.BAYAR_GG_USE_QRIS_CONVERTER === 'true',
      ...(customer_phone ? { customer_phone: String(customer_phone) } : {}),
      ...(redirect_url ? { redirect_url } : {}),
    }),
  });
  const data = json?.data || json;
  const invoiceId = String(data?.invoice_id || '').trim();
  if (!invoiceId) throw new Error('Bayar.gg tidak mengembalikan invoice_id');
  const rawExpiresAt = String(data?.expires_at || '').trim();
  const normalizedExpiresAt = rawExpiresAt && /(Z|[+-]\d{2}:?\d{2})$/i.test(rawExpiresAt)
    ? rawExpiresAt
    : rawExpiresAt ? `${rawExpiresAt.replace(' ', 'T')}+07:00` : '';
  const expiresAt = normalizedExpiresAt
    ? new Date(normalizedExpiresAt).getTime()
    : Date.now() + (Number(ttl_ms) || 15 * 60 * 1000);
  return {
    transaction_status: 'pending',
    transaction_id: invoiceId,
    order_id,
    gross_amount: Number(data?.final_amount || data?.amount || gross_amount),
    base_amount: Number(data?.amount || gross_amount),
    admin_fee: Math.max(0, Number(data?.final_amount || 0) - Number(data?.amount || gross_amount)),
    payment_type: 'bayargg',
    payment_url: String(data?.payment_url || ''),
    qr_string: String(data?.qris_string || ''),
    qr_url: null,
    expired_at: Number.isFinite(expiresAt) ? expiresAt : Date.now() + (Number(ttl_ms) || 15 * 60 * 1000),
  };
}

export async function bayarGgStatus(invoiceId) {
  const json = await request(`/check-payment.php?invoice=${encodeURIComponent(invoiceId)}`, { method: 'GET' });
  const data = json?.data || json;
  const rawStatus = String(data?.status || '').toLowerCase();
  let transactionStatus = 'pending';
  if (['paid', 'success', 'completed'].includes(rawStatus)) transactionStatus = 'settlement';
  if (['expired', 'cancelled', 'canceled', 'failed'].includes(rawStatus)) transactionStatus = 'cancel';
  return {
    transaction_status: transactionStatus,
    transaction_id: String(data?.invoice_id || invoiceId),
    order_id: null,
    gross_amount: Number(data?.final_amount || data?.amount || 0),
    payment_type: 'bayargg',
    _raw: data,
  };
}
