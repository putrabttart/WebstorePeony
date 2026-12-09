const DEFAULT_BASE_URL = 'https://www.bayar.gg/api'

function config() {
  const apiKey = String(process.env.BAYAR_GG_API_KEY || '').trim()
  const baseUrl = String(process.env.BAYAR_GG_BASE_URL || DEFAULT_BASE_URL).replace(/\/$/, '')
  if (!apiKey) throw new Error('BAYAR_GG_API_KEY belum dikonfigurasi')
  return { apiKey, baseUrl }
}

async function request(path: string, options: RequestInit = {}) {
  const { apiKey, baseUrl } = config()
  const method = String(options.method || 'GET').toUpperCase()
  const maxAttempts = method === 'GET' ? 3 : 1 // Never retry create-payment (could duplicate invoices).
  let response: Response | null = null
  let lastError: any = null
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 15_000)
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
        cache: 'no-store',
      })
      if ((response.status === 429 || response.status >= 500) && attempt < maxAttempts) {
        await new Promise(resolve => setTimeout(resolve, 400 * attempt))
        continue
      }
      break
    } catch (error: any) {
      lastError = error
      if (attempt < maxAttempts) {
        await new Promise(resolve => setTimeout(resolve, 400 * attempt))
        continue
      }
    } finally {
      clearTimeout(timeout)
    }
  }
  if (!response) {
    const cause = lastError?.cause
    const detail = [lastError?.message, cause?.code, cause?.message].filter(Boolean).join(' | ')
    throw new Error(`Bayar.gg network error: ${detail || 'fetch failed'}`)
  }
  const text = await response.text()
  let json: any
  try { json = JSON.parse(text) } catch { throw new Error(`Bayar.gg response bukan JSON (HTTP ${response.status})`) }
  if (!response.ok || json?.success === false) {
    throw new Error(String(json?.error || json?.message || `Bayar.gg HTTP ${response.status}`))
  }
  return json
}

export type BayarGgPayment = {
  invoiceId: string
  amount: number
  finalAmount: number
  paymentUrl: string
  qrisString: string
  expiresAt: string | null
  status: string
  paymentMethod: string
}

export async function createBayarGgPayment(payload: {
  amount: number
  description: string
  customerName: string
  customerEmail: string
  customerPhone: string
  callbackUrl: string
  redirectUrl: string
}): Promise<BayarGgPayment> {
  const paymentMethod = String(process.env.BAYAR_GG_PAYMENT_METHOD || 'qris').trim()
  const paymentUrl = String(process.env.BAYAR_GG_PAYMENT_URL || 'https://www.bayar.gg/pay').trim()
  const json = await request('/create-payment.php', {
    method: 'POST',
    body: JSON.stringify({
      amount: Math.round(payload.amount),
      description: payload.description,
      customer_name: payload.customerName,
      customer_email: payload.customerEmail,
      customer_phone: payload.customerPhone,
      callback_url: payload.callbackUrl,
      redirect_url: payload.redirectUrl,
      payment_url: paymentUrl,
      payment_method: paymentMethod,
      use_qris_converter: process.env.BAYAR_GG_USE_QRIS_CONVERTER === 'true',
    }),
  })
  const data = json?.data || json
  const invoiceId = String(data?.invoice_id || '').trim()
  if (!invoiceId) throw new Error('Bayar.gg tidak mengembalikan invoice_id')
  return {
    invoiceId,
    amount: Number(data?.amount || payload.amount),
    finalAmount: Number(data?.final_amount || data?.amount || payload.amount),
    paymentUrl: String(data?.payment_url || ''),
    qrisString: String(data?.qris_string || ''),
    expiresAt: data?.expires_at ? String(data.expires_at) : null,
    status: String(data?.status || 'pending').toLowerCase(),
    paymentMethod: String(data?.payment_method || paymentMethod),
  }
}

export async function checkBayarGgPayment(invoiceId: string) {
  const json = await request(`/check-payment.php?invoice=${encodeURIComponent(invoiceId)}`, { method: 'GET' })
  const data = json?.data || json
  return {
    invoiceId: String(data?.invoice_id || invoiceId),
    status: String(data?.status || '').toLowerCase(),
    amount: Number(data?.amount || 0),
    finalAmount: Number(data?.final_amount || data?.amount || 0),
    paymentMethod: String(data?.payment_method || ''),
    paidAt: data?.paid_at ? String(data.paid_at) : null,
    expiresAt: data?.expires_at ? String(data.expires_at) : null,
    raw: data,
  }
}

export function mapBayarGgStatus(status: string) {
  const normalized = String(status || '').toLowerCase()
  if (['paid', 'success', 'completed'].includes(normalized)) return 'settlement'
  if (['expired', 'cancelled', 'canceled', 'failed'].includes(normalized)) return 'cancel'
  return 'pending'
}
