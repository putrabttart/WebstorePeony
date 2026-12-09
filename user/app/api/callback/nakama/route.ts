import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { verifyNakamaSignature } from '@/lib/payments/nakama'
import { settlePaidOrder } from '@/lib/orders/settle-order'
import { logError, logInfo, logWarn } from '@/lib/logging/terminal-log'

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL || '',
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_KEY || ''
)

export async function POST(request: NextRequest) {
  try {
    const rawBody = await request.text()
    if (!verifyNakamaSignature(rawBody, request.headers.get('x-nakama-signature') || '')) {
      return NextResponse.json({ success: false, error: 'Invalid signature' }, { status: 401 })
    }
    const body = JSON.parse(rawBody)
    const event = String(request.headers.get('x-nakama-event') || body?.event || '')
    const payment = body?.payment || {}
    logInfo('NAKAMA CALLBACK', 'Verified webhook received', {
      event,
      paymentId: String(payment.id || ''),
      externalRef: String(payment.externalRef || ''),
      status: String(payment.status || ''),
      hasSignature: Boolean(request.headers.get('x-nakama-signature')),
    })
    if (event !== 'payment.paid') return NextResponse.json({ success: true, message: 'Event acknowledged' })

    const orderId = String(payment.externalRef || '')
    const paymentId = String(payment.id || '')
    if (orderId.startsWith('TOPUP-')) {
      const { data: topup } = await supabase.from('saldo_topup_orders')
        .select('topup_id,total_amount,status,midtrans_snap_token')
        .eq('topup_id', orderId).eq('midtrans_snap_token', paymentId).maybeSingle()
      if (!topup) {
        logWarn('NAKAMA CALLBACK', 'Paid topup not found', { orderId, paymentId })
        return NextResponse.json({ success: false, error: 'Topup not found' }, { status: 404 })
      }
      const expectedAmount = Math.round(Number(topup.total_amount || 0))
      const paidAmount = Math.round(Number(payment.chargedAmount ?? payment.amount ?? 0))
      if (paidAmount !== expectedAmount || String(payment.status || '') !== 'paid') return NextResponse.json({ success: false, error: 'Topup mismatch' }, { status: 409 })
      const { settleTopupOrder } = await import('@/lib/orders/settle-topup')
      const result = await settleTopupOrder(orderId)
      if (!result.completed) return NextResponse.json({ success: false, error: 'Topup settlement incomplete' }, { status: 503 })
      return NextResponse.json({ success: true, completed: result.completed })
    }
    const { data: order } = await supabase.from('orders')
      .select('order_id,total_amount,status,transaction_id,user_web_id')
      .eq('payment_provider', 'nakama').eq('order_id', orderId).eq('transaction_id', paymentId)
      .not('user_web_id', 'is', null).maybeSingle()
    if (!order) {
      logWarn('NAKAMA CALLBACK', 'Paid order not found', { orderId, paymentId })
      return NextResponse.json({ success: false, error: 'Order not found' }, { status: 404 })
    }

    const expectedAmount = Math.round(Number(order.total_amount || 0))
    const paidAmount = Math.round(Number(payment.chargedAmount ?? payment.amount ?? 0))
    if (paidAmount !== expectedAmount || String(payment.status || '') !== 'paid') {
      logWarn('NAKAMA CALLBACK', 'Payment data mismatch', { orderId, paymentId, expectedAmount, paidAmount })
      return NextResponse.json({ success: false, error: 'Payment mismatch' }, { status: 409 })
    }
    const result = await settlePaidOrder(orderId, expectedAmount)
    if (!result.completed || !result.itemsReady) {
      logError('NAKAMA CALLBACK', 'Payment paid but delivery incomplete', {
        orderId, paymentId, completed: result.completed, itemsReady: result.itemsReady,
      })
      return NextResponse.json({ success: false, error: 'Delivery incomplete' }, { status: 503 })
    }
    logInfo('NAKAMA CALLBACK', 'Payment processed', { orderId, paymentId, completed: result.completed, itemsReady: result.itemsReady })
    return NextResponse.json({ success: true, completed: result.completed })
  } catch (error: any) {
    logError('NAKAMA CALLBACK', 'Webhook failed', { error: error?.message || String(error) })
    return NextResponse.json({ success: false, error: 'Webhook processing failed' }, { status: 500 })
  }
}
