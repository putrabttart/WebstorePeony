import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { checkBayarGgPayment, mapBayarGgStatus } from '@/lib/payments/bayargg'
import { settlePaidOrder } from '@/lib/orders/settle-order'
import { logError, logInfo, logWarn } from '@/lib/logging/terminal-log'

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL || '',
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_KEY || ''
)

export async function POST(request: NextRequest, { params }: { params: { secret: string } }) {
  try {
    const expectedSecret = String(process.env.BAYAR_GG_WEBHOOK_SECRET || '').trim()
    if (!expectedSecret || params.secret !== expectedSecret) {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 })
    }

    const body = await request.json().catch(() => ({}))
    const invoiceId = String(body?.invoice_id || '').trim()
    if (!invoiceId) return NextResponse.json({ success: true, message: 'Ignored' })

    // Bayar.gg callbacks are unsigned. Never trust callback status; verify with API.
    const verified = await checkBayarGgPayment(invoiceId)
    const mappedStatus = mapBayarGgStatus(verified.status)
    if (mappedStatus !== 'settlement') {
      return NextResponse.json({ success: true, message: 'Payment not paid yet' }, { status: 202 })
    }

    const { data: order } = await supabase
      .from('orders')
      .select('order_id, total_amount, status, payment_provider, user_web_id')
      .eq('payment_provider', 'bayargg')
      .eq('transaction_id', invoiceId)
      .not('user_web_id', 'is', null)
      .maybeSingle()

    if (!order) return NextResponse.json({ success: true, message: 'Order not found' })
    const expectedAmount = Math.round(Number(order.total_amount || 0))
    if (Math.round(verified.finalAmount) !== expectedAmount) {
      logWarn('BAYARGG CALLBACK', 'Amount mismatch', { invoiceId, expectedAmount, paidAmount: verified.finalAmount })
      return NextResponse.json({ success: false, error: 'Amount mismatch' }, { status: 409 })
    }

    const result = await settlePaidOrder(order.order_id, expectedAmount)
    logInfo('BAYARGG CALLBACK', 'Payment processed', { invoiceId, orderId: order.order_id, completed: result.completed })
    return NextResponse.json({ success: true, completed: result.completed })
  } catch (error: any) {
    logError('BAYARGG CALLBACK', 'Callback failed', { error: error?.message || String(error) })
    return NextResponse.json({ success: false, error: 'Callback processing failed' }, { status: 500 })
  }
}
