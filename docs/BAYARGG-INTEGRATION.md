# Integrasi Bayar.gg

Implementasi Bayar.gg tersedia untuk **Web User** dan **Bot Telegram**. Integrasi mengikuti dokumentasi resmi:

- API Docs: <https://www.bayar.gg/api-docs>
- Official examples: <https://github.com/bayar-global-gateway/bayargg-api-integrations>

## Arsitektur

```text
Checkout
  -> POST https://www.bayar.gg/api/create-payment.php
  -> simpan invoice_id pada orders.transaction_id
  -> tampilkan qris_string atau arahkan ke payment_url

Verifikasi
  -> callback Bayar.gg (unsigned)
  -> GET /check-payment.php?invoice=...
  -> cocokkan status paid + final_amount
  -> settlement idempotent + finalize item + delivery

Fallback
  -> halaman pending / bot polling check-payment.php
```

Tidak ada migrasi database baru. Field yang digunakan:

- `orders.payment_provider = bayargg`
- `orders.transaction_id = invoice_id`
- `orders.total_amount = final_amount`
- `orders.payment_url = hosted payment URL`

## Environment Variables

Tambahkan ke service **Web User** dan **Bot Telegram**:

```env
BAYAR_GG_API_KEY=YOUR_API_KEY_HERE
BAYAR_GG_BASE_URL=https://www.bayar.gg/api
BAYAR_GG_PAYMENT_METHOD=qris
BAYAR_GG_PAYMENT_URL=https://www.bayar.gg/pay
BAYAR_GG_WEBHOOK_SECRET=generate_a_long_random_secret
BAYAR_GG_USE_QRIS_CONVERTER=false
```

Web User juga membutuhkan URL publik untuk membentuk callback dan redirect:

```env
BAYAR_GG_APP_URL=https://<domain-user>
```

Jika `BAYAR_GG_APP_URL` kosong, checkout mencoba memakai `NEXT_PUBLIC_APP_URL`.

Bot membutuhkan:

```env
PUBLIC_BASE_URL=https://<domain-bot>
```

## Memilih Gateway

Di Admin Dashboard:

```text
Settings -> Payment Settings -> Active Payment Gateway -> Bayar.gg
```

Setting database yang tersimpan:

```text
active_payment_gateway=bayargg
```

Metode QRIS/Saldo tetap dikontrol terpisah melalui `active_payment_methods`.

## Payment Method Bayar.gg

Default implementasi:

```env
BAYAR_GG_PAYMENT_METHOD=qris
```

Nilai lain yang didukung Bayar.gg bergantung akun dan fitur merchant:

- `qris`
- `qris_bayar_gg`
- `qris_user`
- `qris_livin`
- `gopay_qris`
- `ovo`
- `global_card`

Gunakan endpoint resmi `GET /get-payment-methods.php` untuk memastikan metode tersedia. Untuk UI QRIS internal Peony, pilih metode yang mengembalikan `qris_string`. Jika metode hanya mengembalikan hosted checkout, frontend akan membuka `payment_url`.

## Callback URLs

Callback URL dikirim otomatis per invoice saat create payment.

Web User:

```text
https://<domain-user>/api/callback/bayargg/<BAYAR_GG_WEBHOOK_SECRET>
```

Bot Telegram:

```text
https://<domain-bot>/webhook/bayargg/<BAYAR_GG_WEBHOOK_SECRET>
```

Tidak perlu menetapkan satu callback global yang sama untuk web dan bot karena callback dikirim pada request create invoice.

## Keamanan Webhook

Menurut dokumentasi resmi, callback Bayar.gg **tidak ditandatangani**. Implementasi tidak pernah mempercayai `status` dari body callback.

Setiap callback:

1. Memvalidasi secret pada path callback.
2. Membaca `invoice_id`.
3. Memanggil `GET /check-payment.php` menggunakan server-side API key.
4. Memastikan status adalah `paid`.
5. Memastikan `final_amount` sama dengan `orders.total_amount`.
6. Menjalankan settlement idempotent.

API key tidak pernah dikirim ke browser.

## Web User Flow

File penting:

- `user/lib/payments/bayargg.ts`
- `user/app/api/checkout/route.ts`
- `user/app/api/payment-status/route.ts`
- `user/app/api/callback/bayargg/[secret]/route.ts`

Jika callback terlambat, halaman order-pending melakukan fallback status check. Item hanya difinalisasi setelah API Bayar.gg sendiri menyatakan pembayaran paid.

## Bot Telegram Flow

File penting:

- `bot-telegram/src/payments/bayargg.js`
- `bot-telegram/src/bot/handlers/bayargg-webhook.js`
- `bot-telegram/src/bot/handlers/purchase.js`
- `bot-telegram/index.js`

Bot mendukung:

- create invoice
- QRIS atau hosted payment URL
- polling status provider-aware
- tombol Check Status
- callback terverifikasi ulang
- recovery order pending setelah restart
- reserve/finalize/release stok
- pengiriman item dan SnK ke Telegram

## Pengujian Sebelum Produksi

1. Ambil API key dari dashboard Bayar.gg.
2. Isi env pada user dan bot.
3. Cek metode tersedia:

```bash
curl https://www.bayar.gg/api/get-payment-methods.php \
  -H "X-API-Key: $BAYAR_GG_API_KEY" \
  -H "Accept: application/json"
```

4. Set gateway ke Bayar.gg di dashboard.
5. Buat satu order nominal kecil di web.
6. Pastikan order menyimpan `transaction_id` berformat invoice Bayar.gg.
7. Bayar QRIS dan verifikasi callback/polling mengubah status menjadi completed.
8. Pastikan item hanya terkirim satu kali.
9. Ulangi dari bot Telegram.
10. Uji callback duplicate; item tidak boleh terkirim dua kali.
11. Uji callback palsu/status palsu; fulfilment harus ditolak karena check-payment bukan paid.
12. Uji nominal tidak cocok; callback harus menghasilkan HTTP 409 dan order tetap pending.

## Troubleshooting

### API key belum dikonfigurasi

```text
BAYAR_GG_API_KEY belum dikonfigurasi
```

Pastikan key ada pada service yang membuat/mengecek invoice.

### Payment method tidak tersedia

Cek endpoint `get-payment-methods.php`. Beberapa metode memerlukan Premium, KYC, grant, atau koneksi merchant.

### Callback tidak masuk

- Pastikan URL HTTPS publik.
- Pastikan `BAYAR_GG_APP_URL` / `PUBLIC_BASE_URL` benar.
- Pastikan secret tersedia di service.
- Periksa log endpoint callback.
- Fallback polling tetap dapat menyelesaikan order.

### Status tetap pending

- Cek `orders.transaction_id` berisi invoice ID.
- Panggil `check-payment.php` secara manual.
- Pastikan `final_amount` sama dengan `orders.total_amount`.
- Pastikan API key milik owner invoice.

### QRIS Livin dibayar tetapi invoice tetap pending

Periksa `GET /get-payment-methods.php` dan `GET /accounts-connect.php?provider=livin&action=history`.

Jika history menunjukkan pembayaran sukses tetapi:

- `paymentName` masih `QRIS Statis`
- `gateway` adalah `mti_static`
- `orderId`, `merchantTransactionId`, dan `mandiriTransactionId` kosong
- `check-payment.php` masih mengembalikan `pending`

maka transaksi merchant belum ditautkan oleh Bayar.gg ke invoice. Jangan menyelesaikan order hanya dengan mencocokkan nominal karena dapat salah mengaitkan transaksi lain dengan nominal sama. Kirim invoice ID, transaction ID/RRN, waktu, dan respons metode/history ke support Bayar.gg agar konfigurasi Generate QRIS High Risk atau matching provider diperiksa.

Pastikan `BAYAR_GG_WEBHOOK_SECRET` adalah secret nyata, bukan placeholder seperti `<random-secret-kuat>`.

### Response bukan JSON

Pastikan base URL tepat:

```text
https://www.bayar.gg/api
```

## Batasan

- QRIS Admin `qris` mengikuti limit resmi Bayar.gg (saat dokumentasi ditulis: Rp5.000–Rp500.000).
- Gateway lain memiliki requirement dan limit berbeda.
- Implementasi tidak mengirim data kartu; metode `global_card` selalu menggunakan hosted checkout Bayar.gg/PayPal.
- Live end-to-end payment test membutuhkan API key Bayar.gg aktif dan transaksi pembayaran nyata.
