import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { getSessionUser } from '@/lib/auth'
import { createNakamaPayment, checkNakamaPayment, mapNakamaStatus } from '@/lib/payments/nakama'
import { logError, logInfo, logWarn } from '@/lib/logging/terminal-log'
import { formatTelegramCurrency, sendTelegramToAdmins } from '@/lib/telegram-admin'

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL || '',
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_KEY || ''
)
const MIN_TOPUP = 1000
const MAX_TOPUP = 10000000

export async function POST(request: NextRequest) {
  try {
    const session = await getSessionUser(request)
    if (!session) return NextResponse.json({ error: 'Anda harus login untuk deposit saldo.', requireAuth: true }, { status: 401 })
    const amount = Math.round(Number((await request.json().catch(() => ({}))).amount))
    if (!Number.isFinite(amount) || amount < MIN_TOPUP) return NextResponse.json({ error: `Minimal deposit Rp ${MIN_TOPUP.toLocaleString('id-ID')}` }, { status: 400 })
    if (amount > MAX_TOPUP) return NextResponse.json({ error: `Maksimal deposit Rp ${MAX_TOPUP.toLocaleString('id-ID')}` }, { status: 400 })

    const { data: setting } = await supabase.from('settings').select('value').eq('key', 'active_payment_gateway').maybeSingle()
    if (String(setting?.value || '').toLowerCase() !== 'nakama') return NextResponse.json({ error: 'Deposit saldo saat ini hanya tersedia via NAKAMA Pay.' }, { status: 400 })

    const topupId = `TOPUP-${Date.now()}`
    const payment = await createNakamaPayment({ externalRef: topupId, amount, description: `Deposit saldo ${topupId}`, customerLabel: session.nama, expiresInMinutes: 15 })
    const chargedAmount = Math.round(Number(payment.chargedAmount ?? payment.amount ?? amount))
    const adminFee = Math.max(0, chargedAmount - amount)
    const { error } = await supabase.from('saldo_topup_orders').insert({
      topup_id: topupId, user_id: session.userId, amount, gateway_fee: adminFee, total_amount: chargedAmount,
      status: 'pending', payment_method: 'nakama', midtrans_snap_token: payment.id,
      midtrans_redirect_url: payment.paymentUrl || null, qr_code_url: payment.qrString || payment.qrImageUrl || null,
    })
    if (error) throw error
    logInfo('TOPUP', 'NAKAMA Pay topup created', { topupId, paymentId: payment.id, amount, chargedAmount })
    try {
      await sendTelegramToAdmins(`💰 DEPOSIT BARU MASUK\n\nTopup ID: ${topupId}\nUser: ${session.nama}\nNominal Saldo: ${formatTelegramCurrency(amount)}\nTotal Bayar: ${formatTelegramCurrency(chargedAmount)}\nStatus: pending`, 'TOPUP:new-deposit')
    } catch (notifyError: any) { logWarn('TOPUP', 'Admin notification failed', { error: notifyError?.message }) }
    return NextResponse.json({ success: true, topupId, transactionId: payment.id, qrString: payment.qrString || '', qrUrl: payment.qrImageUrl || '', checkoutUrl: payment.paymentUrl || '', amount: chargedAmount, baseAmount: amount, adminFee })
  } catch (error: any) {
    logError('TOPUP', 'Create topup failed', { error: error?.message })
    return NextResponse.json({ error: error?.message || 'Gagal membuat deposit' }, { status: 500 })
  }
}

export async function GET(request: NextRequest) {
  try {
    const session = await getSessionUser(request)
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    const topupId = String(new URL(request.url).searchParams.get('topup_id') || '')
    const { data: topup } = await supabase.from('saldo_topup_orders').select('topup_id,user_id,status,total_amount,midtrans_snap_token').eq('topup_id', topupId).maybeSingle()
    if (!topup || topup.user_id !== session.userId) return NextResponse.json({ error: 'Topup tidak ditemukan' }, { status: 404 })
    if (topup.status === 'completed' || topup.status === 'expired' || topup.status === 'failed') return NextResponse.json({ success: true, status: topup.status })

    const payment = await checkNakamaPayment(String(topup.midtrans_snap_token || ''))
    const mapped = mapNakamaStatus(payment.status)
    if (mapped === 'settlement' && String(payment.externalRef) === topupId && Math.round(Number(payment.chargedAmount ?? payment.amount)) === Math.round(Number(topup.total_amount))) {
      const { settleTopupOrder } = await import('@/lib/orders/settle-topup')
      const result = await settleTopupOrder(topupId)
      return NextResponse.json({ success: true, status: result.completed ? 'completed' : 'pending' })
    }
    return NextResponse.json({ success: true, status: mapped === 'cancel' ? String(payment.status) : 'pending' })
  } catch (error: any) {
    logWarn('TOPUP', 'Status poll failed', { error: error?.message })
    return NextResponse.json({ success: true, status: 'pending' })
  }
}
