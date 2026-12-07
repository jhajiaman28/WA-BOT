const express = require('express');
const cron = require('node-cron');
const { PORT, TZ, MASTER_SHEET_ID, getISTNow, formatISTDate } = require('./config');
const db = require('./db');
const google = require('./google');
const { state, loadMasterState, saveSetting, isPaused } = require('./state');
const wa = require('./whatsapp');
const telegram = require('./telegram');
const gita = require('./categories/gitaAttendance');
const dailyPosts = require('./categories/dailyPosts');
const reminders = require('./reminders');
const memberTracker = require('./memberTracker');
const quiz = require('./quiz');
const outreachMaster = require('./outreachMaster');
const outreachWeb = require('./outreachWeb');
const { processIncomingMessage } = require('./commands');
const { generateTauntOption } = require('./ai');

const app = express();
app.use(express.json());

app.get('/health', (_req, res) => {
  const { isConnected } = wa.getStatus();
  res.json({
    ok: true,
    version: '2.0.0',
    whatsapp: isConnected ? 'connected' : 'disconnected',
    postgres: db.isDbReady() ? 'connected' : 'disabled',
    telegram: telegram.isTelegramConfigured() ? 'active' : 'disabled',
    activePolls: state.activePolls.size,
    lidMap: db.getLidCount(),
  });
});

app.get('/calls', async (req, res) => {
  const callsKey = (process.env.OUTREACH_CALLS_KEY || '').trim();
  if (callsKey && String(req.query.key || '').trim() !== callsKey) {
    return res.status(403).send('<h3>403 Forbidden</h3><p>Valid key required to view Today\'s Calls.</p>');
  }
  try {
    const html = await outreachWeb.renderCallsPage({
      selectedCaller: String(req.query.caller || '').trim(),
      forceRefresh: req.query.refresh === '1',
      syncFn: outreachMaster.syncFormResponsesAndReport,
      buildFormUrlFn: outreachMaster.buildPrefilledFormUrl,
    });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(html);
  } catch (err) {
    res.status(500).send(`<h3>Could not load Today's Calls</h3><pre>${err.message}</pre>`);
  }
});

app.get('/admin', async (req, res) => {
  if (String(req.query.key || '').trim() !== outreachWeb.ADMIN_KEY) {
    return res.status(403).send('<h3>403 Forbidden</h3><p>Valid admin key required. Run /o_admin in Telegram to get your direct link.</p>');
  }
  try {
    const html = await outreachWeb.renderAdminPage({
      forceRefresh: req.query.refresh === '1',
      syncFn: outreachMaster.syncFormResponsesAndReport,
    });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(html);
  } catch (err) {
    res.status(500).send(`<h3>Could not load Admin Center</h3><pre>${err.message}</pre>`);
  }
});

app.post('/api/admin/review', async (req, res) => {
  if (String(req.body?.key || '').trim() !== outreachWeb.ADMIN_KEY) {
    return res.status(403).json({ ok: false, error: 'Unauthorized' });
  }
  try {
    const result = await outreachWeb.handleAdminReviewAction({
      rowNum: req.body?.rowNum,
      phone: req.body?.phone,
      action: req.body?.action,
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/qr', (req, res) => {
  if (String(req.query.key || '').trim() !== outreachWeb.ADMIN_KEY) {
    return res.status(403).send('<h3>403 Forbidden</h3><p>Valid admin key required (?key=...).</p>');
  }
  const { isConnected, latestQRDataUrl } = wa.getStatus();
  if (isConnected) return res.send('<h2>WhatsApp is connected!</h2>');
  if (!latestQRDataUrl) return res.send('<h2>Waiting for QR code... refresh in 5 seconds.</h2>');
  res.send(`<html><body style="display:flex;justify-content:center;align-items:center;height:100vh;flex-direction:column;font-family:sans-serif"><h3>Scan WhatsApp QR</h3><img src="${latestQRDataUrl}"/></body></html>`);
});

async function recoverMissedDispatches() {
  if (!wa.getStatus().isConnected || state.settings.EMERGENCY_STOP === 'TRUE') return;
  const now = getISTNow();
  const today = formatISTDate(now);
  const mins = now.getHours() * 60 + now.getMinutes();

  if (mins >= 605 && !isPaused('gita_attendance') && state.settings.LAST_SENT_daily_report !== today) {
    const b = state.bindings.find((x) => x.bindKey === 'gita_attendance');
    if (b?.groupJid) {
      await saveSetting('LAST_SENT_daily_report', today);
      const res = await gita.buildDailyReport(b);
      if (res.text) {
        await wa.sendGroupText(b.groupJid, res.text);
        await wa.sendControlMsg('Recovered missed 10:00 AM daily report.');
      }
    }
  }

  if (now.getDay() === 1 && mins >= 845 && !isPaused('gita_attendance') && state.settings.LAST_SENT_weekly_report !== today) {
    const b = state.bindings.find((x) => x.bindKey === 'gita_attendance');
    if (b?.groupJid) {
      await saveSetting('LAST_SENT_weekly_report', today);
      const res = await gita.buildWeeklyReport(b);
      if (res.text) {
        await wa.sendGroupText(b.groupJid, res.text);
        await wa.sendControlMsg('Recovered missed Monday weekly report.');
      }
    }
  }

  if (mins >= 1085 && !isPaused('vidya_avidya') && state.settings.LAST_SENT_vidya_avidya !== today) {
    const vidyaBindings = state.bindings.filter((b) => (b.bindKey === 'vidya_avidya' || b.category === 'vidya_avidya') && b.groupJid);
    if (vidyaBindings.length) {
      await saveSetting('LAST_SENT_vidya_avidya', today);
      const payload = dailyPosts.buildVidyaPollPayload();
      for (const b of vidyaBindings) {
        wa.enqueuePoll(async () => {
          const sent = await wa.sendPoll(b.groupJid, payload);
          if (sent?.key?.id) await wa.sendControlMsg(`Recovered missed Vidya-Avidya poll for ${b.groupName || b.groupJid}.`);
        });
      }
    }
  }

  if (mins >= 1325 && !isPaused('gita_attendance') && !state.dailySentFlags.has(`gita_attendance:${today}`)) {
    const b = state.bindings.find((x) => x.bindKey === 'gita_attendance');
    if (b?.groupJid) {
      const sessionOverride = state.settings[`SESSION_OVERRIDE_${today}`];
      const fourth = await generateTauntOption(sessionOverride || 'Today');
      wa.enqueuePoll(() => gita.dispatchGitaPoll({
        sendPoll: wa.sendPoll,
        sendControlMsg: wa.sendControlMsg,
        binding: b,
        targetDate: today,
        sessionOverride,
        fourthOptionOverride: fourth,
      }));
      await wa.sendControlMsg('Recovering missed 10:00 PM Gita attendance poll.');
    }
  }
}

function setupCrons() {
  cron.schedule('0 6 * * *', async () => {
    const { isConnected } = wa.getStatus();
    const paused = state.settings.SCHEDULE_PAUSED === 'TRUE' ? 'PAUSED' : 'ACTIVE';
    await wa.sendControlMsg(
      `Daily 6:00 AM Health Report\nWhatsApp: ${isConnected ? 'Connected' : 'Disconnected'}\nSupabase DB: ${db.isDbReady() ? 'Connected' : 'Legacy'}\nSchedule: ${paused}\nActive Polls (30d): ${state.activePolls.size}\nLID Map: ${db.getLidCount()}\nRetry Queue: ${google.getRetryCount()}`
    );
  }, { timezone: TZ });

  cron.schedule('0 21 * * *', async () => {
    if (isPaused('gita_attendance')) return;
    const binding = state.bindings.find((b) => b.bindKey === 'gita_attendance');
    if (!binding?.groupJid) return;
    if (telegram.isTelegramConfigured()) {
      await telegram.sendGitaSessionCheck(binding);
    } else {
      await gita.askSessionConfirmation(wa.sendControlMsg, binding);
    }
  }, { timezone: TZ });

  cron.schedule('0 22 * * *', async () => {
    if (isPaused('gita_attendance')) return;
    const binding = state.bindings.find((b) => b.bindKey === 'gita_attendance');
    if (!binding?.groupJid) return;
    const today = formatISTDate();
    const sessionOverride = state.settings[`SESSION_OVERRIDE_${today}`];
    const fourth = await generateTauntOption(sessionOverride || 'Today');
    wa.enqueuePoll(() => gita.dispatchGitaPoll({
      sendPoll: wa.sendPoll,
      sendControlMsg: wa.sendControlMsg,
      binding,
      targetDate: today,
      sessionOverride,
      fourthOptionOverride: fourth,
    }));
  }, { timezone: TZ });

  cron.schedule('0 10 * * *', async () => {
    if (isPaused('gita_attendance')) return;
    const binding = state.bindings.find((b) => b.bindKey === 'gita_attendance');
    if (!binding?.groupJid) return;
    await saveSetting('LAST_SENT_daily_report', formatISTDate());
    const res = await gita.buildDailyReport(binding);
    if (res.text) await wa.sendGroupText(binding.groupJid, res.text);
  }, { timezone: TZ });

  cron.schedule('0 14 * * 1', async () => {
    if (isPaused('gita_attendance')) return;
    const binding = state.bindings.find((b) => b.bindKey === 'gita_attendance');
    if (!binding?.groupJid) return;
    await saveSetting('LAST_SENT_weekly_report', formatISTDate());
    const res = await gita.buildWeeklyReport(binding);
    if (res.text) await wa.sendGroupText(binding.groupJid, res.text);
  }, { timezone: TZ });

  cron.schedule('0 0 * * *', async () => {
    if (isPaused('study_tracker')) return;
    const bindings = state.bindings.filter((b) => (b.bindKey === 'study_tracker' || b.category === 'study_tracker') && b.groupJid);
    for (const b of bindings) {
      wa.enqueuePoll(async () => {
        const sent = await wa.sendGroupText(b.groupJid, dailyPosts.buildStudyTrackerText());
        if (!sent?.key?.id) await wa.sendControlMsg(`Failed to send Study Tracker to ${b.groupName || b.groupJid}.`);
      });
    }
  }, { timezone: TZ });

  cron.schedule('30 9 * * *', async () => {
    if (isPaused('gita_reminders')) return;
    const gitaBinding = state.bindings.find((b) => b.bindKey === 'gita_attendance');
    if (gitaBinding?.targetSheetId) await reminders.runDailyReminderCheck({ sendControlMsg: (m) => telegram.isTelegramConfigured() ? telegram.sendTopicAlert('gita', m) : wa.sendControlMsg(m), binding: gitaBinding });
  }, { timezone: TZ });

  cron.schedule('0 18 * * *', async () => {
    if (isPaused('vidya_avidya')) return;
    const vidyaBindings = state.bindings.filter((b) => (b.bindKey === 'vidya_avidya' || b.category === 'vidya_avidya') && b.groupJid);
    const payload = dailyPosts.buildVidyaPollPayload();
    for (const b of vidyaBindings) {
      wa.enqueuePoll(async () => {
        const sent = await wa.sendPoll(b.groupJid, payload);
        if (!sent?.key?.id) await wa.sendControlMsg(`Failed to send 6:00 PM Vidya-Avidya poll to ${b.groupName || b.groupJid}.`);
      });
    }
  }, { timezone: TZ });

  // Quiz / Poll Pipeline crons (respects both global pause & WA-POLL-BOT EVENT_PAUSED)
  cron.schedule('30 21 * * *', async () => {
    if (isPaused('quiz') || quiz.isEventPaused()) return;
    await quiz.runNightBeforeReadinessCheck({
      db,
      sendPollAlert: (html) => telegram.sendTopicAlert('poll', html),
    }).catch((e) => console.error('[QUIZ READINESS]', e.message));
  }, { timezone: TZ });

  cron.schedule('0 8 * * 1-6', async () => {
    if (isPaused('quiz') || quiz.isEventPaused()) return;
    const res = await quiz.dispatchMorningQuiz({ db, wa }).catch((e) => ({ ok: false, reason: e.message }));
    if (res?.ok) {
      await telegram.sendTopicAlert('poll', `✅ <b>Morning Quiz Dispatched</b> (Day ${res.dayX} | ${res.postId}) to ${res.sentGroups.join(', ')}`).catch(() => {});
    } else if (res?.reason) {
      await telegram.sendTopicAlert('poll', `⚠️ <b>Morning Quiz Skipped:</b> ${res.reason}`).catch(() => {});
    }
  }, { timezone: TZ });

  cron.schedule('0 20 * * 1-6', async () => {
    if (isPaused('quiz') || quiz.isEventPaused()) return;
    const res = await quiz.dispatchEveningQuiz({ db, wa }).catch((e) => ({ ok: false, reason: e.message }));
    if (res?.ok) {
      await telegram.sendTopicAlert('poll', `✅ <b>Evening Quiz Answer Dispatched</b> (Day ${res.dayX} | ${res.postId})`).catch(() => {});
    } else if (res?.reason) {
      await telegram.sendTopicAlert('poll', `⚠️ <b>Evening Quiz Skipped:</b> ${res.reason}`).catch(() => {});
    }
  }, { timezone: TZ });

  cron.schedule('0 19 * * 0', async () => {
    if (isPaused('quiz') || quiz.isEventPaused()) return;
    const pkg = await quiz.generateWeeklyReportPackage().catch(() => null);
    if (pkg) {
      const sent = await quiz.broadcastWeeklyReport({ wa, pkg }).catch(() => []);
      await telegram.sendTopicAlert('poll', `🏆 <b>Weekly Quiz Leaderboard Sent</b> to ${sent.join(', ') || 'none'}`).catch(() => {});
    }
  }, { timezone: TZ });

  cron.schedule('0 3 * * *', async () => {
    await gita.pruneOldLogs();
    await db.pruneOldSentMessages();
    await db.pruneOldQuizPosters();
    await db.pruneOldQuizPolls();
  }, { timezone: TZ });

  cron.schedule('0 0 * * 0', async () => {
    if (isPaused('outreach')) return;
    await outreachMaster.sendWeeklyAvailabilityPoll({
      sendPoll: wa.sendPoll,
      sendNotice: (t) => telegram.sendTopicAlert('outreach', t),
    });
  }, { timezone: TZ });

  cron.schedule('0 7 * * *', async () => {
    if (isPaused('outreach')) return;
    await outreachMaster.assignDailyCalls({
      sendGroupMentionText: wa.sendGroupMentionText,
      sendNotice: (t) => telegram.sendTopicAlert('outreach', t),
    });
  }, { timezone: TZ });

  cron.schedule('45 21 * * *', async () => {
    if (isPaused('outreach')) return;
    await outreachMaster.syncFormResponsesAndReport({
      sendNotice: (t) => telegram.sendTopicAlert('outreach', t),
      sendReport: true,
      sendForward: wa.sendDM,
    });
  }, { timezone: TZ });

  cron.schedule('* * * * *', async () => {
    if (state.settings.EMERGENCY_STOP === 'TRUE' || !state.customSchedules.length) return;
    const now = getISTNow();
    const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const todayHHMM = `${formatISTDate(now)} ${hhmm}`;

    for (const s of [...state.customSchedules]) {
      if (s.status !== 'ACTIVE') continue;
      const match = s.repeat === 'DAILY' ? s.runAtIST === hhmm : s.runAtIST === todayHHMM;
      if (!match) continue;

      if (s.payload.startsWith('#')) {
        await processIncomingMessage({
          sock: { sendMessage: (jid, body) => wa.sendGroupText(jid, body.text) },
          chatJid: s.targetJid,
          senderJid: process.env.OWNER_PHONE || '',
          text: s.payload,
          quotedId: null,
          sendControlMsg: wa.sendControlMsg,
          sendPoll: wa.sendPoll,
          enqueuePoll: wa.enqueuePoll,
          sendDM: wa.sendDM,
          editControlMsg: wa.editControlMsg,
        }).catch(console.error);
      } else {
        const msgText = s.payload.startsWith('@')
          ? reminders.getTemplateText(s.payload.slice(1).trim())
          : s.payload;
        await wa.sendGroupText(s.targetJid, msgText).catch(console.error);
      }

      if (s.repeat === 'ONCE') {
        s.status = 'DONE';
        const rows = await google.getRows(MASTER_SHEET_ID, 'Custom_Schedules!A2:F');
        const idx = rows.findIndex((r) => (r[0] || '').trim() === s.id);
        if (idx >= 0) await google.updateRange(MASTER_SHEET_ID, `Custom_Schedules!F${idx + 2}`, [['DONE']]);
      }
    }
  }, { timezone: TZ });

  // Background 30-min sync — strictly respects EMERGENCY_STOP and connection state
  setInterval(() => {
    if (state.settings.EMERGENCY_STOP === 'TRUE' || !wa.getStatus().isConnected) return;
    memberTracker.syncOfflineChanges(wa.getSock()).catch((e) => console.error('[MEMBER SYNC]', e.message));
  }, 1800000);

  // Sync Outreach Google Form responses every 2 minutes so Todays Calls Status updates promptly
  setInterval(() => {
    if (state.settings.EMERGENCY_STOP === 'TRUE') return;
    outreachMaster.syncFormResponsesAndReport({ sendNotice: null, sendReport: false, onPositiveAlert: (html) => telegram.sendTopicAlert('outreach', html) }).catch((e) => console.error('[FORM SYNC]', e.message));
  }, 120000);

  setInterval(() => {
    if (state.settings.EMERGENCY_STOP === 'TRUE') return;
    google.processRetryQueue(wa.sendControlMsg).catch(console.error);
  }, 120000);


}

async function main() {
  app.listen(PORT, () => console.log(`[BOOT] HTTP listening on port ${PORT}`));

  try {
    await db.initDb();
  } catch (err) {
    console.error('[BOOT] Postgres init error (falling back):', err.message);
  }

  try {
    await loadMasterState();
    await quiz.initQuizModule?.().catch(console.error);
  } catch (err) {
    console.error('[BOOT] Master state error:', err.stack || err.message);
  }

  telegram.startTelegram(wa);
  setupCrons();
  setTimeout(() => recoverMissedDispatches().catch(console.error), 15000);
  await wa.startWhatsApp();
}

main().catch((err) => {
  console.error('[BOOT] Fatal:', err.stack || err.message);
  setTimeout(() => process.exit(1), 1000);
});

async function gracefulShutdown(sig) {
  console.log(`[SHUTDOWN] ${sig} received, closing services cleanly...`);
  try { telegram.stopTelegram(); } catch {}
  try { wa.stopWhatsApp(); } catch {}
  try { await db.closeDb(); } catch {}
  process.exit(0);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

