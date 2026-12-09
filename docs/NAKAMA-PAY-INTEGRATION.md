# Integrasi NAKAMA Pay — Peony Store

Referensi resmi:

- Dokumentasi: <https://pay.nakamastore.my.id/docs>
- Contoh integrasi: <https://github.com/sextella586/nakama-pay-contoh-integrasi>

## Arsitektur

NAKAMA Pay dipakai oleh web store, deposit saldo, dan bot Telegram. Gateway aktif dipilih dari Dashboard melalui setting `active_payment_gateway=nakama`.

Alur order:

1. Server menghitung harga dari tabel produk.
2. Stok di-reserve.
3. Server membuat payment dengan `externalRef=order_id`.
4. `payment.id` disimpan ke `orders.transaction_id` dan `chargedAmount` ke `orders.total_amount`.
5. Customer membayar melalui `qrString` atau `paymentUrl`.
6. Webhook bertanda tangan atau polling status memverifikasi payment ID, `externalRef`, status, dan `chargedAmount`.
7. Settlement idempoten memfinalisasi stok dan mengirim produk.

Tidak ada migration baru untuk order. Deposit menyimpan payment ID pada kolom existing `saldo_topup_orders.midtrans_snap_token` untuk kompatibilitas skema lama.

## Environment variables

Pasang pada service **user** dan **bot-telegram**:

```env
NAKAMA_PAY_LICENSE_KEY=nk_live_xxxxxxxxx
NAKAMA_PAY_BASE_URL=https://pay.nakamastore.my.id
NAKAMA_PAY_WEBHOOK_SECRET=whsec_xxxxxxxxx

# Opsional. Kosongkan agar mengikuti rel di dashboard merchant.
# Isi ownqris untuk memaksa QRIS statis milik merchant.
NAKAMA_PAY_UPSTREAM=
```

License Key dan Webhook Secret hanya boleh berada di server. Jangan memakai prefix `NEXT_PUBLIC_` dan jangan commit nilainya.

## Webhook

NAKAMA Pay memiliki satu Webhook URL per merchant. Pilih URL sesuai channel yang menerima pembayaran:

- Web store dan deposit: `https://<domain-user>/api/callback/nakama`
- Bot Telegram: `https://<domain-bot>/webhook/nakama`

Jika web dan bot memakai merchant/API key yang sama tetapi konsol hanya menyediakan satu URL, arahkan webhook ke channel utama; channel lain tetap melakukan polling status sebagai fallback. Alternatif terbaik adalah memakai merchant/key terpisah per service.

Handler memverifikasi `x-nakama-signature` menggunakan HMAC-SHA256 atas **raw request body** dan `NAKAMA_PAY_WEBHOOK_SECRET`. Event selain `payment.paid` diakui tanpa settlement. Settlement juga memeriksa:

- `payment.id` sama dengan transaction ID tersimpan
- `payment.externalRef` sama dengan order/topup ID
- `payment.status` adalah `paid`
- `payment.chargedAmount` sama dengan total tersimpan

## Dashboard Peony Store

Pilih:

```text
Dashboard → Settings → Active Payment Gateway → NAKAMA Pay
```

Nilai database yang tersimpan adalah `nakama`.

## Nominal dan fee

Selalu gunakan `chargedAmount` sebagai nominal yang dibayar customer. Pada rel QRIS statis, NAKAMA Pay dapat menambahkan kode unik. `feeAmount` adalah biaya gateway yang dipotong dari merchant; jangan menambahkan nilai itu sendiri ke harga customer kecuali `chargedAmount` memang mengandung selisih.

## Testing lokal

Webhook membutuhkan URL HTTPS publik. Jalankan user store di port 3001, lalu gunakan tunnel:

```powershell
cloudflared tunnel --url http://localhost:3001
```

Daftarkan URL berikut di konsol merchant:

```text
https://<tunnel>.trycloudflare.com/api/callback/nakama
```

Checklist transaksi kecil:

1. Aktifkan `nakama` di dashboard Peony Store.
2. Buat order dan pastikan QR/payment URL tampil.
3. Pastikan order menyimpan provider `nakama` dan transaction ID `PAY-...`.
4. Bayar tepat sesuai `chargedAmount`.
5. Pastikan webhook mendapat HTTP 200 dan order menjadi completed satu kali.
6. Ulangi untuk deposit saldo dan bot bila digunakan.
7. Uji tombol/status polling ketika webhook sengaja dinonaktifkan.

## Keamanan dan operasi

- `externalRef` idempoten, sehingga retry create dengan order ID sama tidak membuat pembayaran ganda. Client tetap tidak mengulang POST otomatis jika response jaringan hilang.
- Polling GET memiliki timeout dan retry untuk gangguan transport, HTTP 429, dan HTTP 5xx.
- Jangan menyelesaikan order hanya dari nominal QRIS.
- Putar License Key/Webhook Secret segera jika pernah terekspos.
- File `nakama.txt` di-ignore Git dan tidak digunakan saat runtime.

## Troubleshooting

### `401 Unauthorized`

Pastikan `NAKAMA_PAY_LICENSE_KEY` benar, aktif, tidak memiliki spasi, dan service sudah direstart setelah env berubah.

### `Invalid signature`

Pastikan Webhook Secret sesuai merchant/key dan proxy tidak mengubah body. Route bot memasang `express.raw()` sebelum `express.json()` khusus untuk webhook NAKAMA Pay.

### Payment tetap pending

Periksa `GET /api/v1/payments/:id`, payment ID tersimpan, `externalRef`, expiry, serta rel pembayaran di dashboard NAKAMA Pay. Polling hanya mempercayai status API resmi.

### QR tidak tampil

Frontend menggunakan `qrString`; jika kosong, gunakan `paymentUrl`. Pastikan rel merchant aktif dan respons create payment memiliki salah satu field tersebut.
