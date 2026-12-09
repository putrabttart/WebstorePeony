import crypto from 'crypto'

const DEFAULT_BASE_URL = 'https://pay.nakamastore.my.id'

function config() {
  const licenseKey = String(process.env.NAKAMA_PAY_LICENSE_KEY || '').trim()
  const baseUrl = String(process.env.NAKAMA_PAY_BASE_URL || DEFAULT_BASE_URL).replace(/\/$/, '')
  if (!licenseKey) throw new Error('NAKAMA_PAY_LICENSE_KEY belum dikonfigurasi')
  return { licenseKey, baseUrl }
}

async function request(path: string, options: RequestInit = {}) {
  const { licenseKey, baseUrl } = config()
  const method = String(options.method || 'GET').toUpperCase()
  const maxAttempts = method === 'GET' ? 3 : 1
  let response: Response | null = null
  let lastError: any = null

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 15_000)
    try {
      response = await fetch(`${baseUrl}${path}`, {
        ...options,
        signal: controller.signal,
        cache: 'no-store',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${licenseKey}`,
          ...(options.body ? { 'Content-Type': 'application/json' } : {}),
          ...(options.headers || {}),
        },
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
    throw new Error(`NAKAMA Pay network error: ${detail || 'fetch failed'}`)
  }
  const text = await response.text()
  let json: any
  try { json = JSON.parse(text) } catch { throw new Error(`NAKAMA Pay response bukan JSON (HTTP ${response.status})`) }
  if (!response.ok) throw new Error(String(json?.error?.message || json?.message || `NAKAMA Pay HTTP ${response.status}`))
  return json
}

export async function createNakamaPayment(payload: {
  externalRef: string
  amount: number
  description: string
  customerLabel?: string
  expiresInMinutes?: number
}) {
  const upstream = String(process.env.NAKAMA_PAY_UPSTREAM || '').trim()
  const data = await request('/api/v1/payments', {
    method: 'POST',
    body: JSON.stringify({
      externalRef: payload.externalRef,
      amount: Math.round(payload.amount),
      description: payload.description,
      ...(payload.customerLabel ? { customerLabel: payload.customerLabel } : {}),
      ...(payload.expiresInMinutes ? { expiresInMinutes: payload.expiresInMinutes } : {}),
      ...(upstream ? { upstream } : {}),
    }),
  })
  if (!data?.id) throw new Error('NAKAMA Pay tidak mengembalikan payment id')
  return data
}

export async function checkNakamaPayment(paymentId: string) {
  return request(`/api/v1/payments/${encodeURIComponent(paymentId)}`, { method: 'GET' })
}

export function mapNakamaStatus(status: string) {
  const normalized = String(status || '').toLowerCase()
  if (normalized === 'paid') return 'settlement'
  if (['expired', 'failed'].includes(normalized)) return 'cancel'
  return 'pending'
}

export function verifyNakamaSignature(rawBody: string | Buffer, signature: string) {
  const secret = String(process.env.NAKAMA_PAY_WEBHOOK_SECRET || '').trim()
  const given = String(signature || '').trim().replace(/^sha256=/i, '')
  if (!secret || !given) return false
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex')
  const a = Buffer.from(given, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}
