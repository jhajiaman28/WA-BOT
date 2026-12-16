const { formatISTDate } = require('./config');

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
  last10,
  escHtml,
  isSameCalendarDate,
  unwrapBaileysMessage,
  extractBaileysText,
};
