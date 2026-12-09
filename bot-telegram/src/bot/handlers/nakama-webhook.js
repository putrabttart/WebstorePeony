import { verifyNakamaSignature } from '../../payments/nakama.js';
import { handlePaymentSuccess, recoverActiveOrder } from './purchase.js';

export async function handleNakamaWebhook(req, res, telegram) {
  try {
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
    if (!verifyNakamaSignature(rawBody, req.get('x-nakama-signature') || '')) {
      return res.status(401).json({ success: false, error: 'Invalid signature' });
    }
    const body = JSON.parse(rawBody.toString('utf8'));
    const event = String(req.get('x-nakama-event') || body?.event || '');
    if (event !== 'payment.paid') return res.json({ success: true, message: 'Event acknowledged' });

    const payment = body?.payment || {};
    const orderId = String(payment.externalRef || '');
    const paymentId = String(payment.id || '');
    const { supabase } = await import('../../database/supabase.js');
    const { data: row } = await supabase.from('orders').select('order_id,total_amount,user_id')
      .eq('payment_provider', 'nakama').eq('order_id', orderId).eq('transaction_id', paymentId)
      .not('user_id', 'is', null).maybeSingle();
    if (!row) return res.json({ success: true, message: 'Order not found' });
    if (String(payment.status || '') !== 'paid' || Math.round(Number(row.total_amount)) !== Math.round(Number(payment.chargedAmount ?? payment.amount ?? 0))) {
      return res.status(409).json({ success: false, error: 'Payment mismatch' });
    }
    await recoverActiveOrder(orderId);
    await handlePaymentSuccess(telegram, orderId, { transaction_id: paymentId, transaction_status: 'settlement', gross_amount: Number(payment.chargedAmount ?? payment.amount) });
    return res.json({ success: true });
  } catch (error) {
    return res.status(500).json({ success: false, error: error?.message || 'Webhook failed' });
  }
}
