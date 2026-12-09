import crypto from 'node:crypto';

const baseUrl = () => String(process.env.NAKAMA_PAY_BASE_URL || 'https://pay.nakamastore.my.id').replace(/\/$/, '');

async function request(path, options = {}) {
  const key = String(process.env.NAKAMA_PAY_LICENSE_KEY || '').trim();
  if (!key) throw new Error('NAKAMA_PAY_LICENSE_KEY belum dikonfigurasi');
  const maxAttempts = String(options.method || 'GET').toUpperCase() === 'GET' ? 3 : 1;
  let response = null;
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      response = await fetch(`${baseUrl()}${path}`, {
        ...options,
        signal: controller.signal,
        headers: { Accept: 'application/json', Authorization: `Bearer ${key}`, ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) },
      });
      if ((response.status === 429 || response.status >= 500) && attempt < maxAttempts) {
        await new Promise(resolve => setTimeout(resolve, 400 * attempt));
        continue;
      }
      break;
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts) await new Promise(resolve => setTimeout(resolve, 400 * attempt));
    } finally { clearTimeout(timeout); }
  }
  if (!response) throw new Error(`NAKAMA Pay network error: ${[lastError?.message, lastError?.cause?.code, lastError?.cause?.message].filter(Boolean).join(' | ') || 'fetch failed'}`);
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error?.message || data?.message || `NAKAMA Pay HTTP ${response.status}`);
  return data;
}

export async function createNakamaCharge({ order_id, gross_amount, description, customer_name, ttl_ms }) {
  const upstream = String(process.env.NAKAMA_PAY_UPSTREAM || '').trim();
  const data = await request('/api/v1/payments', {
    method: 'POST',
    body: JSON.stringify({ externalRef: order_id, amount: Math.round(gross_amount), description, customerLabel: customer_name, expiresInMinutes: Math.max(1, Math.min(1440, Math.ceil(ttl_ms / 60000))), ...(upstream ? { upstream } : {}) }),
  });
  return {
    transaction_id: data.id,
    gross_amount: Number(data.chargedAmount ?? data.amount ?? gross_amount),
    admin_fee: Math.max(0, Number(data.chargedAmount ?? data.amount ?? gross_amount) - Number(gross_amount)),
    qr_string: String(data.qrString || ''),
    qr_url: String(data.qrImageUrl || ''),
    payment_url: String(data.paymentUrl || ''),
    expired_at: data.expiresAt,
  };
}

export async function nakamaStatus(paymentId) {
  const data = await request(`/api/v1/payments/${encodeURIComponent(paymentId)}`, { method: 'GET' });
  const status = String(data.status || '').toLowerCase();
  return { transaction_id: data.id || paymentId, transaction_status: status === 'paid' ? 'settlement' : ['expired', 'failed'].includes(status) ? 'cancel' : 'pending', gross_amount: Number(data.chargedAmount ?? data.amount ?? 0), raw: data };
}

export function verifyNakamaSignature(rawBody, signature) {
  const secret = String(process.env.NAKAMA_PAY_WEBHOOK_SECRET || '').trim();
  const given = String(signature || '').trim().replace(/^sha256=/i, '');
  if (!secret || !given) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
