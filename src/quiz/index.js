const { SheetsClient } = require('./sheets');
const { PermissionManager } = require('./permissions');
const { handlePollControlMessage } = require('./commands');
const { submitCandidatePost, handleEmojiReaction } = require('./pipeline');
const { lintPostPackage } = require('./linter');
const { shiftDateDDMMYY, getTodayISTStr } = require('./dayx');
const {
  recordVote,
  buildWeeklyRankings,
  buildSundaySummaryMessage,
  dispatchMorningQuiz,
  dispatchEveningQuiz,
  extractTenDigitPhone,
} = require('./dispatch');
const { generateWeeklyPdf } = require('./pdf');
const { AUDIENCE_GROUPS, PIPELINE_GROUPS } = require('./config');
let dbRef = null;
try { dbRef = require('../db'); } catch {}

const sheets = new SheetsClient();
const permissions = new PermissionManager(sheets);
let initialized = false;

// In-memory recent message maps for Post Selection & Review reaction tracking (capped at 500)
const postSelectionMsgs = new Map(); // msgId -> { senderName, text, topic }
const trackedPostMsgs = new Map();   // msgId -> postId
const recentReactionKeys = new Map(); // dedupKey -> timestampMs (prevents upsert + messages.reaction double-fire)
const inFlightReactions = new Set();  // serializes concurrent 1ms reaction events

function rememberCapped(map, key, value, max = 500) {
  if (!key) return;
  map.set(key, value);
  if (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest) map.delete(oldest);
  }
}

function getPostSelectionJid() {
  const settings = sheets.getSettingsMap();
  return settings.POST_SELECTION_JID || PIPELINE_GROUPS.POST_SELECTION;
}

function getPipelineGroupLabel(chatJid) {
  if (chatJid === getPostSelectionJid()) return 'WA-Post Selection';
  if (chatJid === PIPELINE_GROUPS.QUESTION_REVIEW) return 'WA- Question Review';
  if (chatJid === PIPELINE_GROUPS.FINAL_REVIEW) return 'WA- Final Review';
  if (chatJid === PIPELINE_GROUPS.SPARE_POST) return 'WA- Spare Post';
  for (const [name, jid] of Object.entries(PIPELINE_GROUPS.NAME_GROUPS || {})) {
    if (jid === chatJid) return `WA- ${name} Post`;
  }
  return null;
}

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

async function handlePipelineMessage({ chatJid, msgId, senderName, text, quotedId, sendPollAlert }) {
  const groupLabel = getPipelineGroupLabel(chatJid);
  if (!groupLabel) return false;
  if (!initialized) await initQuizModule();

  const cleanText = (text || '').trim();
  if (!cleanText) return true;

  // Never swallow # sandbox commands in Spark Control / Post Selection
  if (cleanText.startsWith('#')) return false;

  // Track any message containing [P-XX] across review/spare groups so emoji reactions map cleanly
  const pidMatch = cleanText.match(/\b(P-\d+)\b/i);
  if (pidMatch) {
    const pid = pidMatch[1].toUpperCase();
    rememberCapped(trackedPostMsgs, msgId, pid);
    if (dbRef?.isDbReady?.()) await dbRef.saveQuizMsgMap(msgId, 'tracked_post', { postId: pid });
  }

  // WA-Post Selection intake + quote-reply proposed plan selection
  if (chatJid === getPostSelectionJid()) {
    let origQuoted = quotedId ? postSelectionMsgs.get(quotedId) : null;
    if (!origQuoted && quotedId && dbRef?.isDbReady?.()) {
      const savedQ = await dbRef.getQuizMsgMap(quotedId);
      if (savedQ?.kind === 'post_selection') origQuoted = savedQ.payload;
    }
    if (quotedId && origQuoted) {
      // A team member replied with a proposed plan / add-on prompt -> select post & lock prompt
      const orig = origQuoted;
      const res = await submitCandidatePost(sheets, {
        senderName: orig.senderName,
        topic: orig.topic,
        sourcePost: orig.text,
        addOnPrompt: cleanText,
      });
      if (!res.duplicate) {
        rememberCapped(trackedPostMsgs, quotedId, res.postId);
        if (dbRef?.isDbReady?.()) await dbRef.saveQuizMsgMap(quotedId, 'tracked_post', { postId: res.postId });
        if (sendPollAlert && res.pollControlReminder) {
          await sendPollAlert(`📌 <b>Post Selected via Proposed Plan</b> (by ${senderName})\n\n${res.pollControlReminder}`);
        }
      }
      return true;
    }

    // Store candidate post in memory + Supabase so ✅ reaction or quote-reply survives restarts
    const firstLine = cleanText.split(/\r?\n/)[0].slice(0, 60);
    const candidate = {
      senderName: senderName || 'Team Member',
      topic: firstLine,
      text: cleanText,
    };
    console.log(`[QUIZ:Intake] Stored candidate post ${msgId} from ${candidate.senderName} (${firstLine})`);
    rememberCapped(postSelectionMsgs, msgId, candidate);
    if (dbRef?.isDbReady?.()) await dbRef.saveQuizMsgMap(msgId, 'post_selection', candidate);
    return true;
  }

  return true;
}

async function handlePipelineReaction({ chatJid, targetMsgId, emoji, reviewerName, sendPollAlert }) {
  const groupLabel = getPipelineGroupLabel(chatJid);
  if (!groupLabel || !emoji) return false;
  if (!initialized) await initQuizModule();

  const settings = sheets.getSettingsMap();

  const normEmoji = (e) => String(e || '').replace(/\uFE0F/g, '').trim();
  const dedupKey = `${chatJid}:${targetMsgId}:${normEmoji(emoji)}`;
  const now = Date.now();
  const prevAt = recentReactionKeys.get(dedupKey);
  if (inFlightReactions.has(dedupKey) || (prevAt && now - prevAt < 15000)) {
    return true;
  }
  inFlightReactions.add(dedupKey);
  recentReactionKeys.set(dedupKey, now);
  if (recentReactionKeys.size > 500) {
    const oldest = recentReactionKeys.keys().next().value;
    if (oldest) recentReactionKeys.delete(oldest);
  }
  try {
  console.log(`[QUIZ:Reaction] ${groupLabel} | msg=${targetMsgId} | emoji=${emoji} | by=${reviewerName}`);

  // 1. Reaction in WA-Post Selection with ✅ selects the candidate post
  if (chatJid === getPostSelectionJid() && normEmoji(emoji) === normEmoji(settings.EMOJI_APPROVE)) {
    let orig = postSelectionMsgs.get(targetMsgId);
    if (!orig && dbRef?.isDbReady?.()) {
      const saved = await dbRef.getQuizMsgMap(targetMsgId);
      if (saved?.kind === 'post_selection') orig = saved.payload;
    }
    if (!orig) {
      console.warn(`[QUIZ:ReactionMiss] Post Selection ${emoji} on uncached msg=${targetMsgId} by=${reviewerName}`);
      return true;
    }
    const res = await submitCandidatePost(sheets, {
      senderName: orig.senderName,
      topic: orig.topic,
      sourcePost: orig.text,
    });
    if (res.duplicate) {
      if (sendPollAlert) {
        await sendPollAlert(`⚠️ <b>Duplicate Post Blocked</b> in WA-Post Selection (matches <code>${res.existingPostId}</code>, sent by ${orig.senderName}).`);
      }
    } else {
      rememberCapped(trackedPostMsgs, targetMsgId, res.postId);
      if (dbRef?.isDbReady?.()) await dbRef.saveQuizMsgMap(targetMsgId, 'tracked_post', { postId: res.postId });
      if (sendPollAlert && res.pollControlReminder) {
        await sendPollAlert(res.pollControlReminder);
      }
    }
    return true;
  }

  // 2. Reaction in Name Groups / Question Review / Final Review / Spare Post
  let postId = trackedPostMsgs.get(targetMsgId);
  if (!postId && dbRef?.isDbReady?.()) {
    const saved = await dbRef.getQuizMsgMap(targetMsgId);
    if (saved?.kind === 'tracked_post') postId = saved.payload?.postId;
  }
  if (!postId) {
    console.warn(`[QUIZ:ReactionMiss] ${groupLabel} ${emoji} on uncached msg=${targetMsgId} by=${reviewerName}`);
    return true;
  }

  const res = await handleEmojiReaction(sheets, {
    postId,
    emoji,
    groupName: groupLabel,
    reviewer: reviewerName || 'Reviewer',
  });

  if (res && !res.ignored && !res.error && sendPollAlert) {
    const baseNote = `🔄 <b>${postId}</b> updated via ${emoji} in <b>${groupLabel}</b> (${res.action})`;
    const body = res.pollControlReminder ? `${baseNote}\n\n${res.pollControlReminder}` : baseNote;
    await sendPollAlert(body);
  }
  return true;
  } finally {
    inFlightReactions.delete(dedupKey);
  }
}

async function runNightBeforeReadinessCheck({ db, sendPollAlert }) {
  if (!initialized) await initQuizModule();
  if (isEventPaused()) return;

  const tomorrow = shiftDateDDMMYY(getTodayISTStr(), 1);
  // Skip check if tomorrow is Sunday (UTC day 0)
  const [dd, mm, yy] = tomorrow.split('/').map(Number);
  const tomorrowDate = new Date(Date.UTC(2000 + yy, mm - 1, dd));
  if (tomorrowDate.getUTCDay() === 0) return;

  const rows = sheets.getTabRows('Post_Pipeline');
  const settings = sheets.getSettingsMap();
  const readyCount = rows.filter((r) => r.Stage === 'Scheduled').length;
  const lowThresh = Number(settings.LOW_QUEUE_THRESHOLD || 3);
  const post = rows.find((r) => r.Scheduled_Date === tomorrow && r.Stage === 'Scheduled');

  if (!post) {
    const autoPickCount = rows.filter((r) => r.Stage === 'Spare' && String(r.Auto_Pick).toUpperCase() === 'TRUE').length;
    await sendPollAlert(
      `⚠️ <b>Night-Before Readiness Alert (${tomorrow})</b>\nNo post scheduled for tomorrow!\n• Auto-Pick Queue: <b>${autoPickCount}</b> | Auto-Fallback: <code>${settings.AUTO_FALLBACK}</code>\nUse <code>/q_promote P-XX ${tomorrow}</code> or <code>/q_calendar</code>.`
    );
    return;
  }

  const lint = lintPostPackage(post);
  const mPoster = db?.isDbReady?.() ? await db.getQuizPoster(post.Post_ID, 'morning') : null;
  const ePoster = db?.isDbReady?.() ? await db.getQuizPoster(post.Post_ID, 'evening') : null;

  const issues = [...lint.errors];
  if (!mPoster) issues.push('Morning poster not uploaded to Supabase (/q_poster)');
  if (!ePoster) issues.push('Evening poster not uploaded to Supabase (/q_poster)');

  const bufferLine = readyCount < lowThresh ? `\n⚠️ <b>Low Queue Warning:</b> Only ${readyCount} scheduled post(s) ready.` : '';
  if (issues.length) {
    await sendPollAlert(
      `⚠️ <b>Night-Before Check — Issues Found (${tomorrow} | Day ${post.Day_X} | ${post.Post_ID})</b>\n• ${issues.join('\n• ')}${bufferLine}`
    );
  } else {
    await sendPollAlert(
      `✅ <b>Tomorrow's Quiz Ready (${tomorrow} | Day ${post.Day_X} | ${post.Post_ID})</b>\n• Topic: <b>${post.Topic}</b>\n• Posters: Morning ✅ | Evening ✅\n• Linter: Passed${bufferLine}`
    );
  }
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
  handlePipelineMessage,
  handlePipelineReaction,
  runNightBeforeReadinessCheck,
  handleQuizVote,
  dispatchMorningQuiz: (opts) => dispatchMorningQuiz({ sheets, ...opts }),
  dispatchEveningQuiz: (opts) => dispatchEveningQuiz({ sheets, ...opts }),
  generateWeeklyReportPackage,
  broadcastWeeklyReport,
};
