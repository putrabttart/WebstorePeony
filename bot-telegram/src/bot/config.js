// src/bot/config.js
import 'dotenv/config';

const bool = (v, def = false) => {
  const s = (v ?? '').toString().trim().toLowerCase();
  return s ? (s === 'true' || s === '1' || s === 'yes') : def;
};

const num = (v, def = 0) => {
  const n = Number(v);
  return isNaN(n) ? def : n;
};

export const BOT_CONFIG = {
  // Telegram
  TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN || '',
  TELEGRAM_ADMIN_IDS: (process.env.TELEGRAM_ADMIN_IDS || '').split(',').map(id => Number(id.trim())).filter(Boolean),
  
  // Supabase Database
  SUPABASE_URL: process.env.SUPABASE_URL || '',
  SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY || '',
  
  // Legacy Google Sheets (optional for migration/backup)
  SHEET_URL: process.env.SHEET_URL || '',
  SHEET_URL_PROMO: process.env.SHEET_URL_PROMO || '',
  SHEET_URL_PAYMENT: process.env.SHEET_URL_PAYMENT || '',
  PRODUCT_TTL_MS: num(process.env.PRODUCT_TTL_MS, 5 * 60 * 1000), // 5 minutes cache
  
  // Legacy Google Apps Script (deprecated)
  GAS_URL: process.env.GAS_WEBHOOK_URL || '',
  GAS_SECRET: process.env.GAS_SECRET || '',
  
  // Midtrans
  MIDTRANS_SERVER_KEY: process.env.MIDTRANS_SERVER_KEY || '',
  MIDTRANS_IS_PRODUCTION: bool(process.env.MIDTRANS_IS_PRODUCTION, false),
  NAKAMA_PAY_LICENSE_KEY: process.env.NAKAMA_PAY_LICENSE_KEY || '',
  NAKAMA_PAY_BASE_URL: process.env.NAKAMA_PAY_BASE_URL || 'https://pay.nakamastore.my.id',
  NAKAMA_PAY_WEBHOOK_SECRET: process.env.NAKAMA_PAY_WEBHOOK_SECRET || '',
  BAYAR_GG_API_KEY: process.env.BAYAR_GG_API_KEY || '',
  BAYAR_GG_BASE_URL: process.env.BAYAR_GG_BASE_URL || 'https://www.bayar.gg/api',
  BAYAR_GG_PAYMENT_METHOD: process.env.BAYAR_GG_PAYMENT_METHOD || 'qris',
  BAYAR_GG_PAYMENT_URL: process.env.BAYAR_GG_PAYMENT_URL || 'https://www.bayar.gg/pay',
  BAYAR_GG_WEBHOOK_SECRET: process.env.BAYAR_GG_WEBHOOK_SECRET || '',
  PAYMENT_TTL_MS: num(process.env.PAYMENT_TTL_MS, 15 * 60 * 1000), // 15 minutes
  
  // Server
  HTTP_PORT: num(process.env.HTTP_PORT, 3000),
  PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL || '',
  USE_POLLING: bool(process.env.USE_POLLING, false),
  WEBHOOK_SECRET: process.env.WEBHOOK_SECRET || 'supersecret-bot',
  
  // Features
  ENABLE_PROMO: bool(process.env.ENABLE_PROMO, true),
  ENABLE_ANALYTICS: bool(process.env.ENABLE_ANALYTICS, true),
  ENABLE_FAVORITES: bool(process.env.ENABLE_FAVORITES, true),
  
  // UI
  ITEMS_PER_PAGE: num(process.env.ITEMS_PER_PAGE, 10),
  GRID_COLS: num(process.env.GRID_COLS, 5),
  
  // Rate Limiting
  USER_COOLDOWN_MS: num(process.env.USER_COOLDOWN_MS, 1000),
  SEARCH_MIN_LENGTH: num(process.env.SEARCH_MIN_LENGTH, 2),
  
  // Store Info
  STORE_NAME: process.env.STORE_NAME || 'Rain Store',
  STORE_DESCRIPTION: process.env.STORE_DESCRIPTION || 'Toko Digital Terpercaya',
  SUPPORT_CONTACT: process.env.SUPPORT_CONTACT || '',
  CATALOG_BANNER_URL: process.env.CATALOG_BANNER_URL || '', // Banner gambar katalog produk
  
  // Currency
  CURRENCY: process.env.CURRENCY || 'IDR',
  LOCALE: process.env.LOCALE || 'id-ID',
};

// Validation
export function validateConfig() {
  const errors = [];
  
  if (!BOT_CONFIG.TELEGRAM_BOT_TOKEN) {
    errors.push('TELEGRAM_BOT_TOKEN is required');
  }
  
  if (!BOT_CONFIG.SUPABASE_URL) {
    errors.push('SUPABASE_URL is required');
  }
  
  if (!BOT_CONFIG.SUPABASE_ANON_KEY) {
    errors.push('SUPABASE_ANON_KEY is required');
  }
  
  const hasMidtrans = Boolean(BOT_CONFIG.MIDTRANS_SERVER_KEY);
  const hasNakama = Boolean(BOT_CONFIG.NAKAMA_PAY_LICENSE_KEY);
  const hasTokopay = Boolean(process.env.TOKOPAY_MERCHANT_ID && process.env.TOKOPAY_SECRET_KEY);
  const hasBayarGg = Boolean(BOT_CONFIG.BAYAR_GG_API_KEY);
  if (!hasMidtrans && !hasNakama && !hasTokopay && !hasBayarGg) {
    errors.push('At least one payment provider (Midtrans, Tokopay, NAKAMA Pay, or Bayar.gg) must be configured');
  }
  
  if (errors.length > 0) {
    throw new Error('Configuration errors:\n' + errors.join('\n'));
  }
  
  return true;
}
