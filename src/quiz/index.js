const { SheetsClient } = require('./sheets');
const { PermissionManager } = require('./permissions');
const { handlePollControlMessage } = require('./commands');
const {
  recordVote,
  buildWeeklyRankings,
  buildSundaySummaryMessage,
  dispatchMorningQuiz,
  dispatchEveningQuiz,
  extractTenDigitPhone,
} = require('./dispatch');
const { generateWeeklyPdf } = require('./pdf');
const { AUDIENCE_GROUPS } = require('./config');

const sheets = new SheetsClient();
const permissions = new PermissionManager(sheets);
let initialized = false;

async function initQuizModule() {
  try {
    const res = await sheets.syncFromSheet();
    initialized = true;
    console.log(`[POLL-CTRL] Initialized (${res.mode}, ${res.tabsLoaded} tabs)`);
  } catch (err) {
    console.error('[POLL-CTRL] Init error:', err.message);
  }
}

function getPollControlJid() {
  const settings = sheets.getSettingsMap();
  return settings.POLL_CONTROL_JID || '';
}

function isEventPaused() {
  const settings = sheets.getSettingsMap();
  return String(settings.EVENT_PAUSED).toUpperCase() === 'TRUE'
    || String(settings.EMERGENCY_STOP).toUpperCase() === 'TRUE';
}

async function handleQuizVote({ poll, voterJid, resolvedPhone = '', pushName = '', selectedOptions = [] }) {
  if (!initialized) await initQuizModule();
  const phone = extractTenDigitPhone(resolvedPhone) || extractTenDigitPhone(voterJid);
  if (!phone) {
    console.warn(`[POLL-VOTE] Skipped unresolved @lid voter (${voterJid}) on Day ${poll.dayX}`);
    return { rejected: true };
  }
  const picked = String(selectedOptions[0] || '').trim();
  if (!picked || picked === '__UNVOTE__') return { ignored: true };
  const isCorrect = picked.toUpperCase() === String(poll.correctOption || '').trim().toUpperCase();

  return recordVote(sheets, {
    pollId: poll.pollMsgId,
    dayX: poll.dayX,
    groupJid: poll.groupJid,
    voterJidOrPhone: phone,
    pushName,
    selectedOption: picked,
    isCorrect,
  });
}

async function generateWeeklyReportPackage({ dayList = null, weekLabel = 'Weekly Leaderboard', subtitle = '' } = {}) {
  if (!initialized) await initQuizModule();
  const settings = sheets.getSettingsMap();
  const days = (dayList && dayList.length)
    ? dayList
    : [...new Set(sheets.getTabRows('Quiz_Vote_Ledger').map((v) => v.Day_X).filter(Boolean))];
  const { ranked, toughest, pollsCount, maxScore } = buildWeeklyRankings(sheets, days);
  const topCutoff = Number(settings.TOP_SCORER_COUNT || 5);
  const toughestLine = toughest ? `Day ${toughest.dayX} (${toughest.correctPct}% correct out of ${toughest.uniqueVoters} voters)` : '';

  const pdf = generateWeeklyPdf(null, {
    weekLabel,
    subtitle: subtitle || `Days: ${days.join(', ') || 'None'} • VSC + Climate Within`,
    pollsCount,
    maxScore,
    rows: ranked,
    toughestLine,
  });

  const summaryText = buildSundaySummaryMessage({ weekLabel, ranked, toughest, topCutoff, maxScore });
  return {
    buffer: pdf.buffer,
    filename: `${weekLabel.replace(/\s+/g, '_')}_Combined.pdf`,
    summaryText,
    ranked,
    toughest,
    pollsCount,
    maxScore,
  };
}

async function broadcastWeeklyReport({ wa, pkg, isTest = false, sandboxJid = '' }) {
  const targets = isTest ? [{ name: 'WA Test Sandbox', jid: sandboxJid }] : AUDIENCE_GROUPS;
  const sent = [];
  for (let i = 0; i < targets.length; i++) {
    const g = targets[i];
    if (!g.jid) continue;
    await wa.sendGroupText(g.jid, pkg.summaryText);
    await new Promise((r) => setTimeout(r, 1500));
    await wa.sendGroupDocument(g.jid, pkg.buffer, pkg.filename, 'application/pdf', '');
    sent.push(g.name);
    if (i + 1 < targets.length) {
      await new Promise((r) => setTimeout(r, 3000 + Math.floor(Math.random() * 4000)));
    }
  }
  return sent;
}

async function handleIncoming({ sock, chatJid, senderJid, text, globalEmergencyStop = false }) {
  if (!initialized) await initQuizModule();

  const trimmed = (text || '').trim();
  const isSetCmd = /^#set_poll_control(\s|$)/i.test(trimmed);
  const pollControlJid = getPollControlJid();

  if (!isSetCmd && chatJid !== pollControlJid) {
    return false;
  }

  const parts = trimmed.split(/\s+/);
  const cmd = parts[0].toLowerCase();

  if (cmd === '#find' && sock) {
    const perm = permissions.isAllowed(senderJid, cmd, 'POLL_CTRL');
    if (!perm.allowed) {
      await sock.sendMessage(chatJid, { text: `⛔ ${perm.reason}` });
      return true;
    }
    const query = parts.slice(1).join(' ').toLowerCase();
    await sock.sendMessage(chatJid, { text: '🔍 Searching groups...' });
    const rawGroups = await sock.groupFetchAllParticipating();
    const all = Object.values(rawGroups);
    const matches = (!query || query === 'all') ? all : all.filter((g) => (g.subject || '').toLowerCase().includes(query));
    const lines = matches.slice(0, 25).map((g, i) => `${i + 1}. *${g.subject}* (\`${g.id}\`)`);
    await sock.sendMessage(chatJid, { text: lines.length ? `*Groups Found:*\n${lines.join('\n')}` : 'No matching groups found.' });
    return true;
  }

  const res = await handlePollControlMessage({
    remoteJid: chatJid,
    senderJid,
    text,
    sheets,
    permissions,
    globalEmergencyStop,
  });

  if (res.ignored) return false;
  if (res.reply && sock) {
    await sock.sendMessage(chatJid, { text: res.reply });
  }
  return true;
}

module.exports = {
  sheets,
  initQuizModule,
  getPollControlJid,
  isEventPaused,
  handleIncoming,
  handleQuizVote,
  dispatchMorningQuiz: (opts) => dispatchMorningQuiz({ sheets, ...opts }),
  dispatchEveningQuiz: (opts) => dispatchEveningQuiz({ sheets, ...opts }),
  generateWeeklyReportPackage,
  broadcastWeeklyReport,
};
