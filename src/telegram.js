const { TELEGRAM_BOT_TOKEN, TELEGRAM_ADMIN_IDS, RENDER_EXTERNAL_URL, formatISTDate } = require('./config');
const db = require('./db');
const google = require('./google');
const { state, loadMasterState, saveSetting } = require('./state');
const gita = require('./categories/gitaAttendance');
const dailyPosts = require('./categories/dailyPosts');
const reminders = require('./reminders');
const outreachMaster = require('./outreachMaster');
const memberTracker = require('./memberTracker');
const quiz = require('./quiz');
const { generateTauntOption } = require('./ai');

let polling = false;
let lastUpdateId = 0;
let waBridge = null; // injected by index.js
const pendingActions = new Map(); // actionId -> { fn, summaryHtml, createdAt }

function isTelegramConfigured() {
  return Boolean(TELEGRAM_BOT_TOKEN && TELEGRAM_ADMIN_IDS.length);
}

function isAdmin(userId) {
  return TELEGRAM_ADMIN_IDS.includes(String(userId));
}

async function tgApi(method, body = {}) {
  if (!TELEGRAM_BOT_TOKEN) return null;
  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!data?.ok) {
    console.error(`[TG ${method}]`, data?.description || res.status);
  }
  return data;
}

async function sendText(chatId, text, replyMarkup = null) {
  const payload = {
    chat_id: chatId,
    text: String(text).slice(0, 4000),
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return tgApi('sendMessage', payload);
}

async function sendAdminAlert(text) {
  if (!isTelegramConfigured()) return;
  for (const adminId of TELEGRAM_ADMIN_IDS) {
    await sendText(adminId, text).catch(() => {});
  }
}

function esc(s = '') {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function registerConfirm(chatId, summaryHtml, fn) {
  const id = `act_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  pendingActions.set(id, { fn, summaryHtml, createdAt: Date.now() });
  for (const [k, v] of pendingActions.entries()) {
    if (Date.now() - v.createdAt > 15 * 60 * 1000) pendingActions.delete(k);
  }
  return sendText(chatId, summaryHtml, {
    inline_keyboard: [[
      { text: 'Confirm & Send', callback_data: `confirm:${id}` },
      { text: 'Cancel', callback_data: `cancel:${id}` },
    ]],
  });
}

const TG_HELP = `<b>WA-BOT v2 — Telegram Control Plane</b>

<b>Status &amp; System</b>
/status — Live health, DB, WhatsApp &amp; LID stats
/qr — WhatsApp QR link (if disconnected)
/reconnect — Retry WhatsApp connection
/reset_auth — Clear session &amp; generate fresh QR
/sync — Reload Master Sheet &amp; state
/sync_votes — Re-sync cached Gita votes
/schedules — View bound crons &amp; custom schedules
/lid_stats — Central Supabase LID map stats
/pause [key] — Pause all or one schedule
/resume [key] — Resume schedules
/cancel — Clear pending prompts &amp; active jobs
/kill — Full Emergency Stop
/wake — Resume from Emergency Stop

<b>Polls, Reports &amp; Reminders</b>
/gita [test] [DD/MM/YY] [Session]
/daily [test] [DD/MM/YY]
/weekly [test] [DD/MM/YY]
/study [test] [DD/MM/YY]
/vidya [test] [DD/MM/YY]
/reminders — Run Gita non-voter reminder check
/quiz [cmd] — Run Poll Preparation command (e.g. /quiz #status)

<b>Outreach &amp; Callers</b>
/outreach_sync — Sync Master Outreach Sheet
/outreach_assign — Assign daily calls (with confirm)
/outreach_report — Sync Form Responses &amp; send report
/outreach_poll — Send weekly caller availability poll
/outreach_clean [group|all] — Clean exited members

<b>Groups &amp; Tracking</b>
/find [keyword] — Search WhatsApp groups &amp; JIDs
/tracked — List tracked groups &amp; status
/untrack [keyword] — Pause tracking for a group`;

async function handleCommand(chatId, rawText) {
  const parts = rawText.trim().split(/\s+/);
  const cmd = parts[0].toLowerCase().split('@')[0];
  const args = parts.slice(1);
  console.log(`[CMD:Telegram] ${rawText.slice(0, 60)}`);

  if (cmd === '/start' || cmd === '/help') {
    return sendText(chatId, TG_HELP);
  }

  if (cmd === '/status') {
    const waStatus = waBridge?.getStatus?.() || { isConnected: false };
    const emergency = state.settings.EMERGENCY_STOP === 'TRUE';
    const paused = state.settings.SCHEDULE_PAUSED === 'TRUE' ? 'PAUSED' : 'ACTIVE';
    const sandbox = state.settings.CONTROL_GROUP_JID || 'Not set';
    const activeTracked = state.trackedGroups.filter((t) => t.status === 'ACTIVE').length;
    return sendText(chatId, [
      emergency ? '<b>EMERGENCY STOP ACTIVE</b> (/wake to resume)' : '<b>WA-BOT v2 Status</b>',
      `WhatsApp: <b>${waStatus.isConnected ? 'Connected' : `Disconnected${waStatus.lastDisconnectCode ? ` (code: ${esc(waStatus.lastDisconnectCode)}${waStatus.reconnectPaused ? ', paused' : ''})` : ''}`}</b>`,
      `Supabase DB: <b>${db.isDbReady() ? `Connected (${db.getAuthKeyCount()} keys)` : 'Off (Legacy mode)'}</b>`,
      `Central LID Map: <b>${db.getLidCount()}</b> entries`,
      `Schedule: <b>${paused}</b>`,
      `Active Polls (30d): <b>${state.activePolls.size}</b>`,
      `Registered Members: <b>${state.members.length}</b>`,
      `Tracked Groups (Active): <b>${activeTracked}/${state.trackedGroups.length}</b>`,
      `WA Test Sandbox: <code>${esc(sandbox)}</code>`,
      `Retry Queue: <b>${google.getRetryCount()}</b>`,
      `Last Sync: ${esc(state.lastSyncAt || 'N/A')}`,
    ].join('\n'));
  }

  if (cmd === '/reconnect') {
    await sendText(chatId, 'Retrying WhatsApp connection...');
    waBridge?.startWhatsApp?.({ manual: true }).catch((e) => sendText(chatId, `Reconnect error: <code>${esc(e.message)}</code>`));
    return;
  }

  if (cmd === '/reset_auth') {
    return registerConfirm(
      chatId,
      'Confirm clearing the current WhatsApp session in Supabase and generating a <b>fresh QR code</b>? (You will need to scan once at /qr.)',
      async () => {
        await sendText(chatId, 'Clearing session &amp; starting fresh QR login...');
        await waBridge?.resetAuthAndReconnect?.();
        await sendText(chatId, `Open your QR page to scan:
${RENDER_EXTERNAL_URL}/qr`);
      }
    );
  }

  if (cmd === '/qr') {
    const waStatus = waBridge?.getStatus?.() || { isConnected: false };
    if (waStatus.isConnected) return sendText(chatId, 'WhatsApp is already connected.');
    return sendText(chatId, `Open your QR page to link WhatsApp:\n${RENDER_EXTERNAL_URL}/qr`);
  }

  if (cmd === '/kill') {
    state.dmJobCancel = true;
    state.pendingPrompts.clear();
    pendingActions.clear();
    await saveSetting('EMERGENCY_STOP', 'TRUE', 'Full bot shutdown');
    return sendText(chatId, '<b>EMERGENCY STOP ACTIVATED.</b> All polls, jobs, syncs &amp; schedules halted. Send /wake to resume.');
  }

  if (cmd === '/wake') {
    await saveSetting('EMERGENCY_STOP', 'FALSE', 'Full bot shutdown');
    return sendText(chatId, '<b>Bot Resumed.</b> All commands and schedules are active again.');
  }

  if (state.settings.EMERGENCY_STOP === 'TRUE') {
    return sendText(chatId, 'Bot is in <b>EMERGENCY STOP</b> mode. Send /wake to resume.');
  }

  if (cmd === '/cancel') {
    state.dmJobCancel = true;
    const n = state.pendingPrompts.size + pendingActions.size;
    state.pendingPrompts.clear();
    pendingActions.clear();
    return sendText(chatId, `Cancelled active jobs and cleared ${n} pending prompt(s).`);
  }

  if (cmd === '/sync') {
    await loadMasterState();
    return sendText(chatId, `Reloaded Master Sheet (${state.bindings.length} bindings, ${state.members.length} members, ${state.activePolls.size} active polls, ${state.trackedGroups.length} tracked groups).`);
  }

  if (cmd === '/sync_votes') {
    await gita.syncCachedVotes((msg) => sendText(chatId, esc(msg)));
    return;
  }

  if (cmd === '/schedules') {
    const globalPaused = state.settings.SCHEDULE_PAUSED === 'TRUE';
    const lines = [`<b>Schedules</b> (Global: <b>${globalPaused ? 'PAUSED' : 'ACTIVE'}</b>)\n`];
    for (const b of state.bindings) {
      const p = state.settings[`PAUSED_${b.bindKey}`] === 'TRUE' ? 'PAUSED' : 'ACTIVE';
      lines.push(`• <b>${esc(b.bindKey)}</b> (${p}) — <code>${esc(b.scheduleCron || 'N/A')}</code>\n  ${esc(b.groupName || b.groupJid)}`);
    }
    const pendingCustom = (state.customSchedules || []).filter((s) => s.status === 'PENDING');
    if (pendingCustom.length) {
      lines.push('\n<b>Pending Custom Schedules</b>');
      for (const s of pendingCustom) {
        lines.push(`• <code>${esc(s.id)}</code> — ${esc(s.runAt)} (${esc(s.repeat)}): ${esc(s.payload)}`);
      }
    }
    return sendText(chatId, lines.join('\n'));
  }

  if (cmd === '/lid_stats') {
    const withPhone = state.members.filter((m) => m.phoneJid && !String(m.phoneJid).includes('@lid')).length;
    const withLid = state.members.filter((m) => m.lid).length;
    return sendText(chatId, [
      '<b>Central LID Resolution Stats</b>',
      `Supabase <code>wa_lid_map</code>: <b>${db.getLidCount()}</b> entries`,
      `Registered Members: <b>${state.members.length}</b>`,
      `Members with Phone JID: <b>${withPhone}</b>`,
      `Members with Saved LID: <b>${withLid}</b>`,
    ].join('\n'));
  }

  if (cmd === '/tracked') {
    if (!state.trackedGroups.length) return sendText(chatId, 'No groups listed in <code>Tracked_Groups</code>.');
    const lines = ['<b>Tracked Groups</b>'];
    for (const t of state.trackedGroups) {
      lines.push(`• <b>${esc(t.groupName)}</b> — <b>${esc(t.status)}</b> (Notify: ${t.notifyControl ? 'ON' : 'OFF'})\n  <code>${esc(t.groupJid)}</code>`);
    }
    return sendText(chatId, lines.join('\n'));
  }

  if (cmd === '/untrack') {
    const query = args.join(' ').trim();
    if (!query) return sendText(chatId, 'Usage: <code>/untrack &lt;group keyword&gt;</code>');
    await memberTracker.untrackGroup({ query, sendControlMsg: (m) => sendText(chatId, esc(m)) });
    return;
  }

  if (cmd === '/pause') {
    const key = args[0];
    if (key) {
      await saveSetting(`PAUSED_${key}`, 'TRUE', `Pause schedule for ${key}`);
      return sendText(chatId, `Paused schedule for <b>${esc(key)}</b>.`);
    }
    await saveSetting('SCHEDULE_PAUSED', 'TRUE');
    return sendText(chatId, 'All scheduled jobs paused.');
  }

  if (cmd === '/resume') {
    const key = args[0];
    if (key) {
      await saveSetting(`PAUSED_${key}`, 'FALSE', `Pause schedule for ${key}`);
      return sendText(chatId, `Resumed schedule for <b>${esc(key)}</b>.`);
    }
    await saveSetting('SCHEDULE_PAUSED', 'FALSE');
    return sendText(chatId, 'All scheduled jobs resumed.');
  }

  if (cmd === '/find') {
    const sock = waBridge?.getSock?.();
    if (!sock || !waBridge.getStatus().isConnected) {
      return sendText(chatId, 'WhatsApp is disconnected. Cannot search groups right now.');
    }
    await sendText(chatId, 'Searching WhatsApp groups...');
    const query = args.join(' ').toLowerCase();
    const raw = await Promise.race([
      sock.groupFetchAllParticipating(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('Group fetch timed out')), 15000)),
    ]);
    const list = Object.values(raw)
      .filter((g) => !query || query === 'all' || (g.subject || '').toLowerCase().includes(query))
      .slice(0, 20);
    if (!list.length) return sendText(chatId, `No groups matched "${esc(query)}".`);
    const lines = list.map((g, i) => `${i + 1}. <b>${esc(g.subject)}</b> (${g.participants?.length || 0})\n<code>${esc(g.id)}</code>`);
    return sendText(chatId, lines.join('\n\n'));
  }

  if (cmd === '/reminders') {
    const binding = state.bindings.find((b) => b.bindKey === 'gita_attendance');
    if (!binding) return sendText(chatId, 'No <code>gita_attendance</code> binding found.');
    await sendText(chatId, 'Running Gita non-voter reminder check...');
    await reminders.runDailyReminderCheck({
      sendControlMsg: (m) => sendText(chatId, esc(m)),
      binding,
    });
    return;
  }

  if (cmd === '/quiz') {
    const qText = args.join(' ').trim() || '#help';
    const pollCtrlJid = quiz.getPollControlJid?.() || state.settings.CONTROL_GROUP_JID;
    const ownerJid = `${require('./config').OWNER_PHONE || 'owner'}@s.whatsapp.net`;
    const fakeSock = {
      sendMessage: async (_jid, payload) => {
        if (payload?.text) await sendText(chatId, esc(payload.text));
      },
      groupFetchAllParticipating: () => waBridge?.getSock?.()?.groupFetchAllParticipating?.() || {},
    };
    const handled = await quiz.handleIncoming({
      sock: fakeSock,
      chatJid: pollCtrlJid,
      senderJid: ownerJid,
      text: qText,
      globalEmergencyStop: state.settings.EMERGENCY_STOP === 'TRUE',
    });
    if (!handled) await sendText(chatId, `Quiz command not recognized: <code>${esc(qText)}</code>`);
    return;
  }

  if (cmd === '/outreach_sync') {
    await sendText(chatId, 'Syncing Master Outreach Sheet...');
    await outreachMaster.syncMasterOutreach({
      forceDir: true,
      sendNotice: (m) => sendText(chatId, esc(m)),
    });
    return;
  }

  if (cmd === '/outreach_report') {
    await sendText(chatId, 'Syncing Form Responses &amp; building Outreach report...');
    await outreachMaster.syncFormResponsesAndReport({
      sendNotice: (m) => sendText(chatId, esc(m)),
      sendReport: true,
    });
    return;
  }

  if (cmd === '/outreach_assign') {
    return registerConfirm(
      chatId,
      'Confirm running <b>Daily Outreach Call Assignment</b> and posting assignments to the Callers WhatsApp group?',
      async () => {
        await outreachMaster.assignDailyCalls({
          sendGroupMentionText: waBridge.sendGroupMentionText || waBridge.sendGroupText,
          sendNotice: (m) => sendText(chatId, esc(m)),
        });
      }
    );
  }

  if (cmd === '/outreach_poll') {
    return registerConfirm(
      chatId,
      'Confirm sending the <b>Weekly Caller Availability Poll</b> to the Callers WhatsApp group?',
      async () => {
        await outreachMaster.sendWeeklyAvailabilityPoll({
          sendPoll: waBridge.sendPoll,
          sendNotice: (m) => sendText(chatId, esc(m)),
        });
      }
    );
  }

  if (cmd === '/outreach_clean') {
    const target = args.join(' ').trim() || 'all';
    return registerConfirm(
      chatId,
      `Confirm cleaning exited members from Outreach for target: <b>${esc(target)}</b>?`,
      async () => {
        await outreachMaster.cleanExitedMembers({
          target,
          sendNotice: (m) => sendText(chatId, esc(m)),
        });
      }
    );
  }

  if (cmd === '/gita') {
    const isTest = args[0]?.toLowerCase() === 'test';
    const rest = isTest ? args.slice(1) : args;
    const hasDate = /^\d{2}\/\d{2}\/\d{2}$/.test(rest[0] || '');
    const targetDate = hasDate ? rest[0] : formatISTDate();
    const sessionOverride = (hasDate ? rest.slice(1) : rest).join(' ').trim();
    const baseBinding = state.bindings.find((b) => b.bindKey === 'gita_attendance');
    if (!baseBinding) return sendText(chatId, 'No <code>gita_attendance</code> binding found in Master Sheet.');
    const sandboxJid = state.settings.CONTROL_GROUP_JID;
    const binding = isTest ? { ...baseBinding, groupJid: sandboxJid, groupName: 'WA Test Sandbox' } : baseBinding;

    const run = async () => {
      await sendText(chatId, `Preparing Gita poll (${esc(targetDate)})...`);
      const fourth = await generateTauntOption(sessionOverride || 'Today');
      const res = await gita.dispatchGitaPoll({
        sendPoll: waBridge.sendPoll,
        sendControlMsg: (t) => sendText(chatId, esc(t)),
        binding,
        targetDate,
        sessionOverride: sessionOverride || undefined,
        fourthOptionOverride: fourth,
        force: true,
        isTest,
      });
      if (res.status === 'SENT') {
        await sendText(chatId, `Sent Gita poll (<b>${esc(res.dateStr)}</b> — ${esc(res.sessionName || 'Session')}) to <b>${esc(binding.groupName)}</b>.`);
      } else {
        await sendText(chatId, `Poll result: <b>${esc(res.status)}</b>`);
      }
    };

    if (isTest) return run();
    return registerConfirm(chatId, `Confirm sending <b>LIVE Gita Poll</b> for <b>${esc(targetDate)}</b> to <b>${esc(binding.groupName)}</b>?`, run);
  }

  if (cmd === '/daily' || cmd === '/weekly') {
    const isTest = args[0]?.toLowerCase() === 'test';
    const targetDate = (isTest ? args[1] : args[0]) || undefined;
    const binding = state.bindings.find((b) => b.bindKey === 'gita_attendance');
    if (!binding) return sendText(chatId, 'No <code>gita_attendance</code> binding found.');
    const targetJid = isTest ? state.settings.CONTROL_GROUP_JID : binding.groupJid;
    const targetName = isTest ? 'WA Test Sandbox' : (binding.groupName || binding.groupJid);

    const run = async () => {
      const res = cmd === '/daily'
        ? await gita.buildDailyReport(binding, targetDate)
        : await gita.buildWeeklyReport(binding, targetDate);
      if (!res.text) return sendText(chatId, `Could not build report: ${esc(res.error || 'No data')}`);
      await waBridge.sendGroupText(targetJid, res.text);
      await sendText(chatId, `Sent ${cmd.slice(1)} report to <b>${esc(targetName)}</b>.`);
    };

    if (isTest) return run();
    return registerConfirm(chatId, `Confirm sending <b>LIVE ${cmd.slice(1)} report</b> to <b>${esc(targetName)}</b>?`, run);
  }

  if (cmd === '/study' || cmd === '/vidya') {
    const isTest = args[0]?.toLowerCase() === 'test';
    const targetDate = (isTest ? args[1] : args[0]) || undefined;
    const key = cmd === '/study' ? 'study_tracker' : 'vidya_avidya';
    const bindings = isTest
      ? [{ groupJid: state.settings.CONTROL_GROUP_JID, groupName: 'WA Test Sandbox' }]
      : state.bindings.filter((b) => (b.bindKey === key || b.category === key) && b.groupJid);
    if (!bindings.length) return sendText(chatId, `No group bound for <code>${key}</code>.`);

    const run = async () => {
      for (const b of bindings) {
        if (cmd === '/study') {
          await waBridge.sendGroupText(b.groupJid, dailyPosts.buildStudyTrackerText(targetDate));
        } else {
          await waBridge.sendPoll(b.groupJid, dailyPosts.buildVidyaPollPayload(targetDate));
        }
      }
      await sendText(chatId, `Dispatched <b>${cmd.slice(1)}</b> to ${bindings.length} group(s).`);
    };

    if (isTest) return run();
    return registerConfirm(chatId, `Confirm sending <b>LIVE ${cmd.slice(1)}</b> to <b>${bindings.length}</b> bound group(s)?`, run);
  }

  return sendText(chatId, `Unknown command <code>${esc(cmd)}</code>. Send /help to see available commands.`);
}

async function handleCallback(cb) {
  const fromId = cb.from?.id;
  const chatId = cb.message?.chat?.id;
  const msgId = cb.message?.message_id;
  if (!isAdmin(fromId)) {
    return tgApi('answerCallbackQuery', { callback_query_id: cb.id, text: 'Unauthorized.' });
  }
  const [action, actionId] = String(cb.data || '').split(':');
  const entry = pendingActions.get(actionId);
  pendingActions.delete(actionId);

  await tgApi('answerCallbackQuery', { callback_query_id: cb.id });
  if (!entry) {
    return tgApi('editMessageText', { chat_id: chatId, message_id: msgId, text: 'Action expired or already handled.' });
  }
  if (action === 'cancel') {
    return tgApi('editMessageText', { chat_id: chatId, message_id: msgId, text: 'Cancelled.' });
  }
  await tgApi('editMessageText', { chat_id: chatId, message_id: msgId, text: 'Confirmed. Executing...' });
  try {
    await entry.fn();
  } catch (e) {
    console.error('[TG Action Error]', e);
    await sendText(chatId, `Error: <code>${esc(e.message)}</code>`);
  }
}

async function pollLoop() {
  while (polling) {
    try {
      const res = await fetch(
        `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates?timeout=25&offset=${lastUpdateId + 1}`,
        { signal: AbortSignal.timeout(35000) }
      );
      const data = await res.json();
      if (data?.ok && Array.isArray(data.result)) {
        for (const u of data.result) {
          lastUpdateId = Math.max(lastUpdateId, u.update_id);
          if (u.callback_query) {
            await handleCallback(u.callback_query).catch((e) => console.error('[TG CB]', e.message));
          } else if (u.message?.text) {
            const fromId = u.message.from?.id;
            const chatId = u.message.chat?.id;
            if (!isAdmin(fromId)) continue;
            await handleCommand(chatId, u.message.text).catch((e) => {
              console.error('[TG Cmd Error]', e);
              sendText(chatId, `Error: <code>${esc(e.message)}</code>`).catch(() => {});
            });
          }
        }
      }
    } catch (e) {
      if (polling) await new Promise((r) => setTimeout(r, 4000));
    }
  }
}

function startTelegram(bridge) {
  waBridge = bridge;
  if (!isTelegramConfigured()) {
    console.log('[TG] TELEGRAM_BOT_TOKEN or TELEGRAM_ADMIN_IDS not set. Telegram control disabled.');
    return;
  }
  if (polling) return;
  polling = true;
  console.log(`[TG] Telegram Control Plane active (${TELEGRAM_ADMIN_IDS.length} admin(s)).`);
  pollLoop();
}

function stopTelegram() {
  polling = false;
}

module.exports = {
  startTelegram,
  stopTelegram,
  sendAdminAlert,
  isTelegramConfigured,
};

