const { formatISTDate } = require('./config');

const DEFAULT_MASTER_OUTREACH_ID = '1PhV_QxyRAt1CkMr1CHRndl8DkAZMueId5vq221R6H9g';
const DEFAULT_TEAM_DASHBOARD_ID = '1VDxAor3uOcIVAi37DVgqOMiGMUBlAS8d5qH_N90rYtU';
const CALL_LOG_FORM_BASE = 'https://docs.google.com/forms/d/e/1FAIpQLSfux-1dgHHAH2NAPxj_lfC6AH1yJsTar6VOQMZAu028I4Y9Zw/viewform?usp=pp_url';
const FORM_ENTRIES = {
  caller: 'entry.509972065',
  name: 'entry.1334767494',
  phone: 'entry.1695730974',
  event: 'entry.303972880',
};

function getSettingsSafe() {
  try {
    return require('./state').state?.settings || {};
  } catch {
    return {};
  }
}

function getOutreachSheetId() {
  const s = getSettingsSafe();
  return s.MASTER_OUTREACH_SHEET_ID || s.OUTREACH_MASTER_SHEET_ID || DEFAULT_MASTER_OUTREACH_ID;
}

function getDashboardSheetId() {
  const s = getSettingsSafe();
  return s.TEAM_DASHBOARD_SHEET_ID || s.OUTREACH_DASHBOARD_SHEET_ID || DEFAULT_TEAM_DASHBOARD_ID;
}

function last10(phone = '') {
  const d = String(phone || '').replace(/\D/g, '');
  return d.length >= 10 ? d.slice(-10) : d;
}

function escHtml(s = '') {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function isSameCalendarDate(rawVal = '', targetDDMMYY = formatISTDate()) {
  const s = String(rawVal || '').trim();
  if (!s || !targetDDMMYY) return false;
  const tp = targetDDMMYY.split('/');
  if (tp.length !== 3) return false;
  const td = Number(tp[0]);
  const tm = Number(tp[1]);
  const ty = tp[2].length === 2 ? 2000 + Number(tp[2]) : Number(tp[2]);
  if (s.includes(targetDDMMYY)) return true;

  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return Number(iso[1]) === ty && Number(iso[2]) === tm && Number(iso[3]) === td;

  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?:\s+(\d{1,2}):\d{2})?/);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  if (y !== ty) return false;

  if (m[3].length === 2 && !m[4]) return a === td && b === tm;
  if (!m[4]) return a === td && b === tm;
  if (a > 12) return a === td && b === tm;
  if (b > 12) return a === tm && b === td;
  return (a === td && b === tm) || (a === tm && b === td);
}

function shortEventLabel(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return 'General';
  const low = s.toLowerCase();
  if (low.includes('post event priority')) return 'Post Event Priority';
  if (low.includes('atal ghat')) return 'Atal Ghat Priority';
  if (low.includes('sanjay van')) return 'Sanjay Van';
  if (low.includes('readspace')) return 'ReadSpace';
  if (low.includes('csjm')) return 'CSJM Meet';
  if (low.includes('utsarg')) return 'Utsarg Sports';
  if (low.includes('medicos')) return 'Medicos';
  if (low.includes('sunday ragging')) return 'Sunday Ragging';
  if (low.includes('gita')) return 'Gita';
  if (low.includes('climate countdown')) return 'Climate Countdown';
  if (low.includes('climate within')) return 'Climate Within';
  if (low.includes('vsc')) return 'VSC';
  return s.split(',')[0].trim().slice(0, 24);
}

function buildPrefilledFormUrl({ caller = '', name = '', phone = '', event = '' }) {
  const params = new URLSearchParams();
  if (caller) params.set(FORM_ENTRIES.caller, caller);
  if (name) params.set(FORM_ENTRIES.name, name);
  if (phone) params.set(FORM_ENTRIES.phone, phone);
  if (event) params.set(FORM_ENTRIES.event, event);
  const base = getSettingsSafe().OUTREACH_FORM_PREFILL_URL || CALL_LOG_FORM_BASE;
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}${params.toString()}`;
}


function unwrapBaileysMessage(rawMsg) {
  let cur = rawMsg;
  for (let i = 0; i < 6 && cur && typeof cur === 'object'; i++) {
    const next = cur.ephemeralMessage?.message
      || cur.deviceSentMessage?.message
      || cur.viewOnceMessage?.message
      || cur.viewOnceMessageV2?.message
      || cur.viewOnceMessageV2Extension?.message
      || cur.documentWithCaptionMessage?.message
      || cur.editedMessage?.message?.protocolMessage?.editedMessage
      || cur.editedMessage?.message;
    if (!next) break;
    cur = next;
  }
  return cur;
}

function extractBaileysText(inner) {
  if (!inner || typeof inner !== 'object') return '';
  return inner.conversation
    || inner.extendedTextMessage?.text
    || inner.imageMessage?.caption
    || inner.videoMessage?.caption
    || inner.documentMessage?.caption
    || inner.buttonsResponseMessage?.selectedDisplayText
    || inner.listResponseMessage?.title
    || '';
}

module.exports = {
  DEFAULT_MASTER_OUTREACH_ID,
  DEFAULT_TEAM_DASHBOARD_ID,
  CALL_LOG_FORM_BASE,
  FORM_ENTRIES,
  getOutreachSheetId,
  getDashboardSheetId,
  last10,
  escHtml,
  isSameCalendarDate,
  shortEventLabel,
  buildPrefilledFormUrl,
  unwrapBaileysMessage,
  extractBaileysText,
};
