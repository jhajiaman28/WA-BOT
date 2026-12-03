const { getISTTimestamp, getTodayISTStr } = require('./dayx');
const { AUDIENCE_GROUPS } = require('./config');
const { stripPostId } = require('./linter');

const MORNING_POLL_HOOKS = [
  (d) => `📊 Day ${d} Poll — Tap your answer below (Closes 8:00 PM)`,
  (d) => `🧠 Day ${d} Quiz — Lock your choice before 8:00 PM`,
  (d) => `🎯 Day ${d} — What's your pick? (Closes 8:00 PM)`,
  (d) => `💭 Day ${d} — Think twice, then vote below (Closes 8:00 PM)`,
];

const EVENING_FOOTERS = [
  '💡 See you tomorrow morning at 8:00 AM for the next puzzle.',
  '🌱 Every wrong guess teaches more than a lucky guess — see you at 8:00 AM!',
  '🏆 Weekly standings update every Sunday (Monthly winners rewarded at month-end).',
  '🔥 Keep your streak alive — tomorrow’s Day drops at 8:00 AM sharp.',
  '🎯 Did today’s trap catch you, or did you spot it early? Next quiz at 8:00 AM!',
];

function extractTenDigitPhone(jidOrPhone) {
  if (!jidOrPhone) return null;
  const raw = String(jidOrPhone).trim();
  if (raw.includes('@lid')) return null; // Strict BAN on @lid in ledger/PDF
  const digits = raw.split('@')[0].split(':')[0].replace(/\D/g, '');
  if (digits.length < 10) return null;
  return digits.slice(-10);
}

function normalizeCorrectIndex(correctOption, options = []) {
  const raw = String(correctOption || '').trim().toUpperCase();
  if (/^[1-5]$/.test(raw)) return Number(raw);
  const letterMap = { A: 1, B: 2, C: 3, D: 4, E: 5 };
  const m = raw.match(/^(?:OPTION\s+)?([A-E])\b/);
  if (m && letterMap[m[1]]) return letterMap[m[1]];
  const idx = options.findIndex((o) => String(o).trim().toUpperCase() === raw);
  return idx >= 0 ? idx + 1 : 0;
}

async function recordVote(sheets, { pollId, dayX, groupJid, voterJidOrPhone, pushName = '', selectedOption, isCorrect }) {
  const phone = extractTenDigitPhone(voterJidOrPhone);
  if (!phone) {
    return { rejected: true, reason: 'Strict @lid ban: unresolved @lid or invalid phone rejected from ledger.' };
  }

  // Upsert per (Day_X + Group_JID + Phone) so changing a vote doesn't create duplicate ledger rows
  const ledgerKey = `${dayX}:${groupJid}:${phone}`;
  const existing = sheets.getTabRows('Quiz_Vote_Ledger');
  const idx = existing.findIndex(
    (r) => String(r.Day_X) === String(dayX) && r.Group_JID === groupJid && extractTenDigitPhone(r.Phone) === phone
  );

  const rowObj = {
    Poll_ID: pollId,
    Day_X: String(dayX),
    Group_JID: groupJid,
    Phone: phone,
    Selected_Option: String(selectedOption),
    Is_Correct: isCorrect ? 'TRUE' : 'FALSE',
    Voted_At_IST: getISTTimestamp(),
  };

  if (idx >= 0) {
    const rawRows = sheets.cache.Quiz_Vote_Ledger;
    const headers = rawRows[0];
    rawRows[idx + 1] = headers.map((h) => (rowObj[h] !== undefined ? String(rowObj[h]) : ''));
    await sheets.pushTabToSheet('Quiz_Vote_Ledger');
  } else {
    await sheets.appendRowObj('Quiz_Vote_Ledger', rowObj);
  }

  // Auto-populate Participant_Names if new phone appears
  if (pushName) {
    const names = sheets.getTabRows('Participant_Names');
    const hasName = names.some((n) => extractTenDigitPhone(n.Phone) === phone);
    if (!hasName) {
      await sheets.appendRowObj('Participant_Names', {
        Phone: phone,
        WhatsApp_Name: pushName.trim(),
        Clean_PDF_Name: '',
      });
    }
  }

  return { recorded: true, phone, ledgerKey };
}

function computeDeduplicatedDayStats(sheets, dayX) {
  const votes = sheets.getTabRows('Quiz_Vote_Ledger').filter((v) => String(v.Day_X) === String(dayX));
  const byPhone = new Map();

  for (const v of votes) {
    const phone = extractTenDigitPhone(v.Phone);
    if (!phone) continue;
    const isRight = String(v.Is_Correct).toUpperCase() === 'TRUE';
    const opt = String(v.Selected_Option || '').trim();
    const prev = byPhone.get(phone);
    if (!prev) {
      byPhone.set(phone, { phone, isCorrect: isRight, option: opt });
    } else if (isRight) {
      prev.isCorrect = true;
      prev.option = opt;
    }
  }

  const uniqueVoters = byPhone.size;
  let correctCount = 0;
  const wrongOptionCounts = new Map();

  for (const entry of byPhone.values()) {
    if (entry.isCorrect) {
      correctCount += 1;
    } else if (entry.option) {
      wrongOptionCounts.set(entry.option, (wrongOptionCounts.get(entry.option) || 0) + 1);
    }
  }

  let biggestTrap = null;
  for (const [opt, count] of wrongOptionCounts.entries()) {
    if (!biggestTrap || count > biggestTrap.count) {
      biggestTrap = { option: opt, count, pct: uniqueVoters > 0 ? Math.round((count / uniqueVoters) * 100) : 0 };
    }
  }

  const correctPct = uniqueVoters > 0 ? Math.round((correctCount / uniqueVoters) * 100) : 0;
  return { dayX, uniqueVoters, correctCount, correctPct, biggestTrap, byPhone };
}

function buildWeeklyRankings(sheets, dayXList) {
  const nameRows = sheets.getTabRows('Participant_Names');
  const nameMap = new Map();
  for (const n of nameRows) {
    const phone = extractTenDigitPhone(n.Phone);
    if (phone) {
      const clean = (n.Clean_PDF_Name || '').trim();
      const wa = (n.WhatsApp_Name || '').trim();
      nameMap.set(phone, clean || wa || `Unknown (+91 ${phone.slice(0, 5)} ${phone.slice(5)})`);
    }
  }

  const totals = new Map();
  let toughest = null;

  for (const dayX of dayXList) {
    const dayStats = computeDeduplicatedDayStats(sheets, dayX);
    if (dayStats.uniqueVoters > 0) {
      if (!toughest || dayStats.correctPct < toughest.correctPct) {
        toughest = { dayX, correctPct: dayStats.correctPct, uniqueVoters: dayStats.uniqueVoters };
      }
    }
    for (const [phone, info] of dayStats.byPhone.entries()) {
      // Verified Week 7 scoring: 3 pts for correct, 1 pt for participation (wrong)
      const pts = info.isCorrect ? 3 : 1;
      totals.set(phone, (totals.get(phone) || 0) + pts);
    }
  }

  // Detect duplicate display names so we disambiguate with (+91 ...) only when needed
  const rawList = Array.from(totals.entries()).map(([phone, points]) => ({
    phone,
    name: nameMap.get(phone) || `Unknown (+91 ${phone.slice(0, 5)} ${phone.slice(5)})`,
    points,
  }));

  const nameFreq = new Map();
  for (const r of rawList) {
    const key = r.name.toLowerCase();
    nameFreq.set(key, (nameFreq.get(key) || 0) + 1);
  }

  const sorted = rawList
    .map((r) => {
      const isDup = (nameFreq.get(r.name.toLowerCase()) || 0) > 1 && !r.name.includes('+91');
      return {
        ...r,
        displayName: isDup ? `${r.name} (+91 ${r.phone.slice(0, 5)} ${r.phone.slice(5)})` : r.name,
      };
    })
    .sort((a, b) => b.points - a.points || a.displayName.localeCompare(b.displayName));

  // Standard competition ranking (1, 1, ..., 9)
  let currentRank = 1;
  const ranked = sorted.map((item, idx) => {
    if (idx > 0 && item.points < sorted[idx - 1].points) {
      currentRank = idx + 1;
    }
    return { rank: currentRank, ...item };
  });

  return { ranked, toughest, pollsCount: dayXList.length, maxScore: dayXList.length * 3 };
}

function buildMorningPollPrompt(dayX) {
  const idx = Math.abs(Number(dayX) || 0) % MORNING_POLL_HOOKS.length;
  return MORNING_POLL_HOOKS[idx](dayX || '?');
}

function buildEveningResultMessage(stats, dayX) {
  const footerIdx = Math.abs(Number(dayX) || 0) % EVENING_FOOTERS.length;
  const headline = stats.correctPct <= 35
    ? `🔥 Tough one! Only *${stats.correctPct}%* cracked Day ${dayX} (*${stats.correctCount}/${stats.uniqueVoters}* unique voters across VSC + CW).`
    : `📊 *Day ${dayX} Snapshot:* *${stats.uniqueVoters}* unique voters (VSC + CW) • *${stats.correctCount}* right (*${stats.correctPct}%*).`;

  const lines = [headline];
  if (stats.biggestTrap && stats.biggestTrap.count >= 2) {
    const optLabel = /^[1-5]$/.test(stats.biggestTrap.option)
      ? `Option ${['', 'A', 'B', 'C', 'D', 'E'][Number(stats.biggestTrap.option)]}`
      : stats.biggestTrap.option;
    lines.push(`🎯 Most tempting trap: *${optLabel}* (${stats.biggestTrap.pct}% picked it).`);
  }
  lines.push('', EVENING_FOOTERS[footerIdx]);
  return lines.join('\n');
}

function buildSundaySummaryMessage({ weekLabel, ranked, toughest, topCutoff = 5, maxScore = 18 }) {
  const topScorers = ranked.filter((r) => r.rank <= 1 || ranked.indexOf(r) < topCutoff).slice(0, Math.max(topCutoff, ranked.filter((r) => r.rank === 1).length));
  const lines = [
    `🏆 *${weekLabel} — Combined Results (VSC + Climate Within)*`,
    '',
    `👥 *${ranked.length}* unique participants | Max Score: *${maxScore}*`,
    '',
    '*⭐ Top Scorers:*',
    ...topScorers.map((r) => `• #${r.rank} *${r.displayName}* — ${r.points}/${maxScore}`),
  ];
  if (toughest) {
    lines.push('', `🔥 *Week's Toughest Question:* Day ${toughest.dayX} (only *${toughest.correctPct}%* cracked it)`);
  }
  lines.push('', '📄 Full standings attached in the PDF below 👇');
  return lines.join('\n');
}

function findPostForDate(sheets, targetDate) {
  const rows = sheets.getTabRows('Post_Pipeline');
  const exact = rows.find((r) => r.Scheduled_Date === targetDate && (r.Stage === 'Scheduled' || r.Stage === 'Dispatched'));
  if (exact) return { post: exact, source: 'scheduled' };

  const settings = sheets.getSettingsMap();
  const autoPick = rows.find((r) => r.Stage === 'Spare' && String(r.Auto_Pick).toUpperCase() === 'TRUE');
  if (autoPick) return { post: autoPick, source: 'auto_pick' };

  if (String(settings.AUTO_FALLBACK).toUpperCase() === 'TRUE') {
    const oldestSpare = rows.find((r) => r.Stage === 'Spare');
    if (oldestSpare) return { post: oldestSpare, source: 'spare_fallback' };
  }
  return { post: null, source: 'none' };
}

function formatMorningMessages(post) {
  let options = [];
  try { options = JSON.parse(post.Options_JSON || '[]'); } catch {}
  const numEmojis = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣'];
  const letters = ['A', 'B', 'C', 'D', 'E'];

  const contextMsg = stripPostId(post.Morning_Context);
  const questionMsg = [
    `❓ *Question:*`,
    stripPostId(post.Question),
    '',
    '____________________',
    '',
    `🎯 *Options:*`,
    '',
    ...options.map((o, i) => `${numEmojis[i] || `${i + 1}.`} *${letters[i]})* ${o}`),
  ].join('\n');

  const pollValues = options.map((_, i) => String(i + 1));
  return {
    contextMsg,
    questionMsg,
    pollPayload: {
      question: buildMorningPollPrompt(post.Day_X),
      options: pollValues.length ? pollValues : ['1', '2', '3', '4'],
      selectableCount: 1,
    },
    correctIndex: normalizeCorrectIndex(post.Correct_Option, options),
  };
}

async function dispatchMorningQuiz({ sheets, db, wa, targetDate = getTodayISTStr(), isTest = false, sandboxJid = '' }) {
  const { post, source } = findPostForDate(sheets, targetDate);
  if (!post) return { ok: false, reason: `No scheduled or fallback post found for ${targetDate}.` };

  const targets = isTest
    ? [{ key: 'SANDBOX', name: 'WA Test Sandbox', jid: sandboxJid }]
    : AUDIENCE_GROUPS;

  const { contextMsg, questionMsg, pollPayload, correctIndex } = formatMorningMessages(post);
  const poster = db?.isDbReady?.() ? await db.getQuizPoster(post.Post_ID, 'morning') : null;

  const sentGroups = [];
  for (let i = 0; i < targets.length; i++) {
    const g = targets[i];
    if (!g.jid) continue;

    if (poster?.buffer) {
      await wa.sendGroupImage(g.jid, poster.buffer, '');
      await new Promise((r) => setTimeout(r, 1500));
    }
    if (contextMsg) {
      await wa.sendGroupText(g.jid, contextMsg);
      await new Promise((r) => setTimeout(r, 1500));
    }
    await wa.sendGroupText(g.jid, questionMsg);
    await new Promise((r) => setTimeout(r, 1500));

    const pollSent = await wa.sendPoll(g.jid, pollPayload);
    if (!isTest && pollSent?.key?.id && db?.isDbReady?.()) {
      const secretBuf = pollSent.message?.messageContextInfo?.messageSecret;
      const secretB64 = secretBuf ? Buffer.from(secretBuf).toString('base64') : '';
      await db.saveQuizActivePoll({
        pollMsgId: pollSent.key.id,
        dayX: String(post.Day_X || ''),
        postId: post.Post_ID,
        groupJid: g.jid,
        correctOption: String(correctIndex || post.Correct_Option),
        options: pollPayload.options,
        secret: secretB64,
      });
    }
    sentGroups.push(g.name);

    if (i + 1 < targets.length) {
      const stagger = 3000 + Math.floor(Math.random() * 4000);
      await new Promise((r) => setTimeout(r, stagger));
    }
  }

  return { ok: true, postId: post.Post_ID, dayX: post.Day_X, source, sentGroups, hasPoster: Boolean(poster) };
}

async function dispatchEveningQuiz({ sheets, db, wa, targetDate = getTodayISTStr(), isTest = false, sandboxJid = '' }) {
  const { post } = findPostForDate(sheets, targetDate);
  if (!post) return { ok: false, reason: `No post found for ${targetDate}.` };

  const targets = isTest
    ? [{ key: 'SANDBOX', name: 'WA Test Sandbox', jid: sandboxJid }]
    : AUDIENCE_GROUPS;

  const poster = db?.isDbReady?.() ? await db.getQuizPoster(post.Post_ID, 'evening') : null;
  const answerMsg = stripPostId(post.Evening_Answer);
  const stats = computeDeduplicatedDayStats(sheets, post.Day_X);
  const resultMsg = buildEveningResultMessage(stats, post.Day_X);

  const sentGroups = [];
  for (let i = 0; i < targets.length; i++) {
    const g = targets[i];
    if (!g.jid) continue;

    await wa.sendGroupText(g.jid, `⏰ *Day ${post.Day_X} Poll Closed!* Announcing today's answer & combined results shortly...`);
    await new Promise((r) => setTimeout(r, 2000));

    if (poster?.buffer) {
      await wa.sendGroupImage(g.jid, poster.buffer, '');
      await new Promise((r) => setTimeout(r, 1500));
    }
    if (answerMsg) {
      await wa.sendGroupText(g.jid, answerMsg);
      await new Promise((r) => setTimeout(r, 1500));
    }
    await wa.sendGroupText(g.jid, resultMsg);
    sentGroups.push(g.name);

    if (i + 1 < targets.length) {
      const stagger = 3000 + Math.floor(Math.random() * 4000);
      await new Promise((r) => setTimeout(r, stagger));
    }
  }

  if (!isTest) {
    await sheets.upsertRowObj('Post_Pipeline', 'Post_ID', post.Post_ID, {
      Stage: 'Dispatched',
      Last_Updated: getISTTimestamp(),
    });
    await sheets.upsertRowObj('Quiz_Archive', 'Day_X', String(post.Day_X || ''), {
      Date: targetDate,
      Post_ID: post.Post_ID,
      Mode: post.Mode || 'Mode 1',
      Unique_Voters: String(stats.uniqueVoters),
      Correct_Pct: `${stats.correctPct}%`,
    });
    if (db?.isDbReady?.()) {
      await db.markQuizPostersDispatched(post.Post_ID); // Starts 48h auto-purge countdown
    }
  }

  return { ok: true, postId: post.Post_ID, dayX: post.Day_X, stats, sentGroups, hasPoster: Boolean(poster) };
}

module.exports = {
  extractTenDigitPhone,
  normalizeCorrectIndex,
  recordVote,
  computeDeduplicatedDayStats,
  buildWeeklyRankings,
  buildMorningPollPrompt,
  buildEveningResultMessage,
  buildSundaySummaryMessage,
  dispatchMorningQuiz,
  dispatchEveningQuiz,
};
