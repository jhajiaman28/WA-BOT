try { require('dotenv').config(); } catch {}

const TZ = 'Asia/Kolkata';

function getISTNow() {
  return new Date(new Date().toLocaleString('en-US', { timeZone: TZ }));
}

function formatISTDate(date = getISTNow()) {
  const d = String(date.getDate()).padStart(2, '0');
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const y = String(date.getFullYear()).slice(-2);
  return `${d}/${m}/${y}`;
}

function formatISTTimestamp(date = new Date()) {
  return date.toLocaleString('en-IN', { timeZone: TZ, hour12: true });
}

function normalizePhone(jidOrNum = '') {
  return String(jidOrNum).split('@')[0].split(':')[0].replace(/\D/g, '');
}

const TELEGRAM_ADMIN_IDS = (process.env.TELEGRAM_ADMIN_IDS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

module.exports = {
  TZ,
  PORT: process.env.PORT || 3000,
  RENDER_EXTERNAL_URL: (process.env.RENDER_EXTERNAL_URL || 'https://wa-bot-cypk.onrender.com').replace(/\/$/, ''),
  MASTER_SHEET_ID: process.env.MASTER_SHEET_ID || '1jRRJDoNyRNPJStRaSwZm5EKUQPmm1Kpv3dFtYsm5L5E',
  DRIVE_SESSION_FOLDER_ID: process.env.DRIVE_SESSION_FOLDER_ID || '',
  GEMINI_API_KEY: process.env.GEMINI_API_KEY || '',
  OWNER_PHONE: normalizePhone(process.env.OWNER_PHONE || ''),
  GOOGLE_SERVICE_ACCOUNT_JSON: process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '',
  GOOGLE_OAUTH_CLIENT_ID: process.env.GOOGLE_OAUTH_CLIENT_ID || '',
  GOOGLE_OAUTH_CLIENT_SECRET: process.env.GOOGLE_OAUTH_CLIENT_SECRET || '',
  GOOGLE_OAUTH_REFRESH_TOKEN: process.env.GOOGLE_OAUTH_REFRESH_TOKEN || '',
  DATABASE_URL: process.env.DATABASE_URL || '',
  TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN || '',
  TELEGRAM_ADMIN_IDS,
  AUTH_DIR: '/tmp/wa_auth_info',
  getISTNow,
  formatISTDate,
  formatISTTimestamp,
  normalizePhone,
};

