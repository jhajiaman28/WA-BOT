const { TELEGRAM_BOT_TOKEN, TELEGRAM_ADMIN_IDS, RENDER_EXTERNAL_URL, formatISTDate } = require('./config');
const db = require('./db');
const google = require('./google');
const { state, loadMasterState, saveSetting, setPendingPrompt, deletePendingPrompt } = require('./state');
const gita = require('./categories/gitaAttendance');
const dailyPosts = require('./categories/dailyPosts');
const reminders = require('./reminders');
const outreachMaster = require('./outreachMaster');
const memberTracker = require('./memberTracker');
const quiz = require('./quiz');
const { generateTauntOption } = require('./ai');
const { handleQuoteReply } = require('./commands');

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

async function sendText(chatId, text, replyMarkup = null, threadId = null) {
  const payload = {
    chat_id: chatId,
    text: String(text).slice(0, 4000),
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  if (threadId) payload.message_thread_id = Number(threadId);
  return tgApi('sendMessage', payload);
}

async function sendDocument(chatId, filename, buffer, caption = '', threadId = null) {
  if (!TELEGRAM_BOT_TOKEN) return null;
  const form = new FormData();
  form.append('chat_id', String(chatId));
  if (threadId) form.append('message_thread_id', String(threadId));
  if (caption) form.append('caption', caption.slice(0, 1000));
  form.append('document', new Blob([buffer], { type: 'application/pdf' }), filename);
  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendDocument`, {
    method: 'POST',
    body: form,
  });
  const data = await res.json().catch(() => null);
  if (!data?.ok) console.error('[TG sendDocument]', data?.description || res.status);
  return data;
}

async function editText(chatId, messageId, text, replyMarkup = null, threadId = null) {
  const payload = {
    chat_id: chatId,
    message_id: messageId,
    text: String(text).slice(0, 4000),
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  const res = await tgApi('editMessageText', payload);
  if (!res?.ok) return sendText(chatId, text, replyMarkup, threadId);
  return res;
}

function getTopicTarget(topic) {
  const groupId = (state.settings.TG_TOPIC_GROUP_ID || '').trim();
  const threadId = (state.settings[`TG_TOPIC_${String(topic || '').toUpperCase()}`] || '').trim();
  if (groupId && threadId) return { chatId: groupId, threadId: Number(threadId) };
  return null;
}

function checkWrongTopic(chatId, threadId, expectedTopic) {
  const target = getTopicTarget(expectedTopic);
  if (!target) return null;
  if (String(chatId) === String(target.chatId) && Number(threadId || 0) !== Number(target.threadId)) {
    return `Please run this inside your <b>${esc(expectedTopic)}</b> topic.`;
  }
  return null;
}

async function sendTopicAlert(topic, text, replyMarkup = null) {
  if (!isTelegramConfigured()) return null;
  const target = getTopicTarget(topic);
  if (target) {
    return sendText(target.chatId, text, replyMarkup, target.threadId).catch((e) => { console.error('[TG TopicAlert Error]', e.message); return null; });
  }
  const primaryAdmin = TELEGRAM_ADMIN_IDS[0];
  if (primaryAdmin) return sendText(primaryAdmin, text, replyMarkup).catch((e) => { console.error('[TG TopicAlert Error]', e.message); return null; });
  return null;
}

async function sendGitaSessionCheck(binding) {
  const today = formatISTDate();
  if (state.dailySentFlags.has(`${binding.bindKey}:${today}`)) return;
  const rows = await google.getRows(binding.targetSheetId, `${binding.targetTab}!A1:E`).catch(() => []);
  let session = '';
  let rowNum = null;
  for (let r = 2; r < rows.length; r++) {
    if ((rows[r]?.[1] || '').trim() === today) {
      rowNum = r + 1;
      session = (rows[r]?.[3] || '').trim();
      break;
    }
  }
  const sent = await sendTopicAlert(
    'gita',
    `⏰ <b>9:00 PM Gita Session Check (${esc(today)})</b>
Session in sheet: <b>${esc(session || '(Blank in sheet)')}</b>

↩️ <b>Reply to this message</b> with a new session name to override, <code>OK</code> to confirm, or <code>Cancel</code> to skip tonight's poll.
<i>(Or use <code>/session New Name</code> anytime before 10:00 PM.)</i>`
  );
  setPendingPrompt(sent, {
    type: 'CONFIRM_SESSION',
    bindKey: binding.bindKey,
    targetDate: today,
    sessionName: session,
    targetSheetId: binding.targetSheetId,
    targetTab: binding.targetTab,
    rowNum,
  });
}

async function handleTelegramQuoteReply(chatId, replyToMsgId, rawText, threadId = null, quotedText = '') {
  const key = `tg:${replyToMsgId}`;
  let prompt = state.pendingPrompts.get(key);
  const txt = rawText.trim();
  const reply = (html) => sendText(chatId, html, null, threadId);

  // Fallback for pre-restart "New Member Joined" messages so quote-reply still works
  if (!prompt && quotedText && /New Member Joined/i.test(quotedText)) {
    const jidMatch = quotedText.match(/\(`?([^`\)\s]+@(?:lid|s\.whatsapp\.net))`?\)/i);
    if (jidMatch) {
      const p = jidMatch[1];
      const binding = state.bindings.find((b) => b.bindKey === 'gita_attendance' || (b.groupName && quotedText.includes(b.groupName)));
      if (binding) {
        const isLid = p.endsWith('@lid');
        prompt = { type: 'CONFIRM_JOIN', binding, phoneJid: isLid ? '' : p, lid: isLid ? p : '' };
        state.pendingPrompts.set(key, prompt);
      }
    }
  }

  if (!prompt) return false;

  if (prompt.type === 'CONFIRM_SESSION') {
    deletePendingPrompt(key);
    if (/^cancel$/i.test(txt)) {
      state.dailySentFlags.add(`${prompt.bindKey}:${prompt.targetDate}`);
      await reply(`⏭️ Cancelled tonight's Gita poll (${esc(prompt.targetDate)}).`);
      return true;
    }
    if (/^ok$/i.test(txt)) {
      await reply(`✅ Confirmed session: <b>${esc(prompt.sessionName || "Today's Session")}</b>. Auto-sending at 10:00 PM.`);
      return true;
    }
    await saveSetting(`SESSION_OVERRIDE_${prompt.targetDate}`, txt, 'Session name override');
    if (prompt.targetSheetId && prompt.targetTab && prompt.rowNum) {
      await google.updateRange(prompt.targetSheetId, `${prompt.targetTab}!D${prompt.rowNum}`, [[txt]], 'RAW').catch(() => {});
    }
    await reply(`✅ Updated tonight's session (${esc(prompt.targetDate)}) to: <b>${esc(txt)}</b>`);
    return true;
  }

  if (prompt.type === 'CONFIRM_REMINDERS') {
    deletePendingPrompt(key);
    if (!waBridge?.sendDM) {
      await reply('WhatsApp bridge is not ready yet. Try again in a moment.');
      return true;
    }
    await reminders.processReminderReply({
      prompt,
      replyText: txt,
      sendControlMsg: (m) => reply(esc(m)),
      sendDM: waBridge.sendDM,
      editControlMsg: async (msgObj, m) => {
        const mid = msgObj?.result?.message_id;
        if (!mid) return false;
        const r = await editText(chatId, mid, esc(m)).catch(() => null);
        return Boolean(r?.ok);
      },
    });
    return true;
  }

  // Delegate all other prompt types (CONFIRM_JOIN, CONFIRM_EXIT, RESOLVE_VOTER, RESOLVE_DUPLICATE_COL, TRACK_*, DM_*)
  return handleQuoteReply({
    quotedId: key,
    replyText: txt,
    sendControlMsg: (m) => reply(waToTgHtml(m)),
    enqueuePoll: waBridge?.enqueuePoll || ((fn) => fn()),
    sendDM: waBridge?.sendDM,
    editControlMsg: async (msgObj, m) => {
      const mid = msgObj?.result?.message_id;
      if (!mid) return false;
      const r = await editText(chatId, mid, waToTgHtml(m)).catch(() => null);
      return Boolean(r?.ok);
    },
    deleteControlMsg: async () => false,
  });
}

async function sendAdminAlert(text) {
  return sendTopicAlert('system', text);
}

function esc(s = '') {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function waToTgHtml(s = '') {
  let out = esc(s);
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
  out = out.replace(/\*([^\n*]+)\*/g, '<b>$1</b>');
  return out;
}

function registerConfirm(chatId, summaryHtml, fn, threadId = null) {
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
  }, threadId);
}

async function proposeCallerReassignment(proposal) {
  if (!isTelegramConfigured() || !proposal) return;
  const availList = proposal.available.length
    ? proposal.available.map((c) => `• ${esc(c.name)} (cap ${c.cap})`).join('\n')
    : '• None available today';
  const leaveList = proposal.onLeave.length
    ? `\n\n<b>On Temporary Leave:</b>\n${proposal.onLeave.map((c) => `• ${esc(c.name)} — ${c.leaveDaysLeft}d left (until ${esc(c.leaveUntil)})`).join('\n')}`
    : '';
  const summaryHtml = `<b>Mid-Day Caller Unavailable:</b> ${esc(proposal.callerName)}\nPending calls today: <b>${proposal.pendingCount}</b>\n\n<b>Available Today:</b>\n${availList}${leaveList}\n\nAuto-split pending calls across available callers?`;
  const target = getTopicTarget('outreach');
  const chatId = target ? target.chatId : TELEGRAM_ADMIN_IDS[0];
  const threadId = target ? target.threadId : null;
  if (!chatId) return;

  return registerConfirm(chatId, summaryHtml, async () => {
    await outreachMaster.executeReassignment({
      callerName: proposal.callerName,
      sendGroupMentionText: waBridge.sendGroupMentionText || waBridge.sendGroupText,
      sendNotice: (m) => sendTopicAlert('outreach', esc(m)),
    });
  }, threadId);
}

const OUTREACH_HELP = `📞 <b>Outreach &amp; Callers Menu</b>
<i>Tap any command below (or run in your Outreach topic)</i>

<b>📊 Overview &amp; Focus</b>
/o_admin — Open Admin Review &amp; Overview Dashboard
/o_events — Event counts &amp; active focus
/o_focus — Set focus <i>(e.g. /o_focus priority Sanjay Van, ReadSpace)</i>
/o_cap — Set daily calls/caller <i>(e.g. /o_cap 5)</i>

<b>👥 Callers &amp; Daily Flow</b>
/o_poll — Post poll <i>(or /o_poll status to view votes)</i>
/o_assign — Assign calls <i>(blank = voters | Amit 10, Estuti 5)</i>
/o_add — Assign specific contact(s) <i>(e.g. /o_add Rohan Suman Sharma 9628155942)</i>
/o_swap — Replace/shift calls <i>(e.g. /o_swap Amit 2,3,4 | Amit all | Amit -&gt; Estuti)</i>
/o_hold | /o_unhold — Lock/unlock contacts from assignment <i>(e.g. /o_hold GSVM | 98XXXXXXXX)</i>
/o_prio — Set caller priority event <i>(e.g. /o_prio Himanshu Utsarg Sports)</i>
/o_format — Auto-format Todays Calls now
/o_off — Turn caller off <i>(e.g. /o_off Amit [days, default 1])</i>
/o_on — Mark caller available again <i>(e.g. /o_on Amit)</i>

<b>📑 Sync, Reports &amp; PDF Export</b>
/o_sync — Sync Master Outreach Sheet
/o_resync — Sync Form responses silently (no report)
/o_rm — Remove calls <i>(e.g. /o_rm Amit 2,3 | /o_rm Amit, Diksha | /o_rm all)</i>
/o_report — Sync Form &amp; view daily report
/o_export — Download Interested PDF <i>(or /o_export recall [event])</i>
/o_forward — Auto-forward 9:45 PM report <i>(e.g. /o_forward 98XXXXXXXX)</i>
/o_clean — Archive exited rows`;

const QUIZ_HELP = `📚 <b>Poll Preparation Menu</b>
<i>Tap any command below (no # needed)</i>

<b>📋 Queue &amp; Review</b>
/q_status — Pipeline health &amp; queue summary
/q_calendar — 7–14 day quiz schedule
/q_preview — Preview post <i>(e.g. /q_preview P-01)</i>
/q_contrib — Today's post selections &amp; duplicates
/q_pending — Posts waiting for AI prep

<b>⚙️ Actions &amp; Schedule</b>
/q_save — Validate &amp; queue post <i>(e.g. /q_save P-01)</i>
/q_promote — Move Spare to schedule <i>(e.g. /q_promote P-01)</i>
/q_swap — Emergency swap <i>(e.g. /q_swap P-01)</i>
/q_pdf — Generate weekly result PDF
/q_sync — Reload Poll Master Sheet
/q_backup — Snapshot queue in Sheet`;

const TG_HELP = `🤖 <b>WA-BOT v2 — Control Plane</b>

<b>📌 Daily Polls &amp; Attendance</b>
/gita — Gita Attendance poll <i>(add test for sandbox)</i>
/session — Override tonight's Gita session name
/daily — Daily attendance report
/weekly — Weekly attendance report
/study — Study Tracker post
/vidya — Vidya-Avidya poll
/reminders — Inactive-member reminder check

<b>📞 Outreach &amp; 📚 Poll Prep</b>
/outreach — Open clickable Outreach menu
/quiz — Open clickable Poll Prep menu

<b>📡 Groups &amp; System</b>
/status — Live WhatsApp, DB &amp; LID health
/find — Search WhatsApp groups &amp; JIDs
/tracked — View tracked groups | /untrack
/schedules — View active crons &amp; schedules
/sync — Reload Master Sheet | /sync_votes
/bind_topic — Bind Telegram topic <i>(outreach|poll|gita|system)</i>

<b>🛡️ Safety &amp; WhatsApp Auth</b>
/pause | /resume — Pause or resume schedules
/cancel — Abort active job &amp; clear prompts
/kill | /wake — Emergency Stop / Resume
/qr | /reconnect | /reset_auth`;

async function handleOutreachSubcommand(chatId, args, threadId) {
  const reply = (html, markup = null) => sendText(chatId, html, markup, threadId);
  const sub = (args[0] || 'help').toLowerCase();
  const rest = args.slice(1);

  if (sub === 'help') return reply(OUTREACH_HELP);

  const topicErr = checkWrongTopic(chatId, threadId, 'outreach');
  if (topicErr) return reply(topicErr);

  if (sub === 'events') {
    const prog = await reply('Reading Master Outreach events...');
    const info = await outreachMaster.getEventBreakdown();
    const lines = [
      '<b>Outreach Events &amp; Sources</b>',
      `Focus: <b>${esc(info.focusMode.toUpperCase())}</b>${info.focusEvent ? ` — <code>${esc(info.focusEvent)}</code>` : ''}${info.targetDate ? ` (Target: ${esc(info.targetDate)})` : ''}`,
      `Default Daily Cap: <b>${info.dailyCap}</b> | Pending Review: <b>${info.totalPendingReview}</b>\n`,
      ...info.events.map(([ev, s], i) => `${i + 1}. <b>${esc(ev)}</b> — <b>${s.total}</b> total | 📞 <b>${s.called}</b> called | ⏳ <b>${s.remaining}</b> left (${s.notCalled} new, ${s.recall} recall)`),
    ];
    return prog?.result?.message_id ? editText(chatId, prog.result.message_id, lines.join('\n')) : reply(lines.join('\n'));
  }

  if (sub === 'focus') {
    const mode = rest[0] || '';
    const lastArg = rest[rest.length - 1] || '';
    const hasDate = /^\d{2}\/\d{2}\/\d{2}$/.test(lastArg) && rest.length >= 3;
    const targetDate = hasDate ? lastArg : '';
    const keyword = (hasDate ? rest.slice(1, -1) : rest.slice(1)).join(' ');
    const msg = await outreachMaster.setEventFocus({ mode, keyword, targetDate });
    return reply(esc(msg));
  }

  if (sub === 'cap') {
    const cap = Number(rest[0]);
    if (!cap || cap < 1 || cap > 50) return reply('Usage: <code>/outreach cap &lt;1-50&gt;</code>');
    await saveSetting('OUTREACH_DAILY_CAP', String(cap), 'Default daily calls per caller');
    return reply(`Default daily call cap updated to <b>${cap}</b> (stays active until you change it).`);
  }

  if (sub === 'off') {
    const lastNum = Number(rest[rest.length - 1]);
    const hasDays = rest.length >= 2 && Number.isFinite(lastNum) && lastNum >= 1;
    const days = hasDays ? lastNum : 1;
    const name = (hasDays ? rest.slice(0, -1) : rest).join(' ').trim();
    if (!name) return reply('Usage: <code>/o_off &lt;Caller Name&gt; [days]</code>');
    const res = await outreachMaster.setCallerLeave({ name, days });
    return reply(esc(res.message));
  }

  if (sub === 'on') {
    const name = rest.join(' ').trim();
    if (!name) return reply('Usage: <code>/outreach on &lt;Caller Name&gt;</code>');
    const res = await outreachMaster.setCallerLeave({ name, days: 0 });
    return reply(esc(res.message));
  }

  if (sub === 'forward') {
    const val = (rest[0] || '').trim();
    if (!val) return reply('Usage: <code>/outreach forward &lt;10-digit phone|off&gt;</code>');
    if (val.toLowerCase() === 'off') {
      await saveSetting('OUTREACH_REPORT_FORWARD_JID', '', 'Optional 1-person daily report forward JID');
      return reply('Disabled daily Outreach report auto-forward.');
    }
    const digits = val.replace(/\D/g, '').slice(-10);
    if (digits.length !== 10) return reply('Provide a valid 10-digit Indian phone number or <code>off</code>.');
    await saveSetting('OUTREACH_REPORT_FORWARD_JID', `91${digits}@s.whatsapp.net`, 'Optional 1-person daily report forward JID');
    return reply(`Daily 9:45 PM Outreach report will auto-forward to <code>+91${digits}</code>.`);
  }

  if (sub === 'export') {
    const filter = (rest[0] || 'interested').toLowerCase();
    const eventQuery = rest.slice(1).join(' ').trim();
    const prog = await reply('Generating Outreach PDF...');
    const res = await outreachMaster.generateOutreachExportPdf({ filter, eventQuery });
    if (prog?.result?.message_id) {
      await editText(chatId, prog.result.message_id, `Prepared <b>${esc(res.label)}</b> PDF (${res.count} contact(s)). Sending file...`);
    }
    return sendDocument(
      chatId,
      res.filename,
      res.buffer,
      `${res.label}${eventQuery ? ` (${eventQuery})` : ''}: ${res.count} contact(s)`,
      threadId
    );
  }

  if (sub === 'sync') {
    const prog = await reply('Syncing Master Outreach Sheet...');
    await outreachMaster.syncMasterOutreach({
      forceDir: true,
      sendNotice: (m) => (prog?.result?.message_id ? editText(chatId, prog.result.message_id, esc(m)) : reply(esc(m))),
    });
    return;
  }

  if (sub === 'report') {
    const prog = await reply('Syncing Form Responses &amp; building Outreach report...');
    await outreachMaster.syncFormResponsesAndReport({
      sendNotice: (m) => (prog?.result?.message_id ? editText(chatId, prog.result.message_id, esc(m)) : reply(esc(m))),
      sendReport: true,
      sendForward: waBridge?.sendDM,
    });
    return;
  }

  if (sub === 'swap') {
    const raw = rest.join(' ').trim();
    if (!raw) {
      return reply(
        'Usage:\n' +
        '• <code>/o_swap Amit 2</code> (replace S.No. 2)\n' +
        '• <code>/o_swap Amit all</code> (replace all pending)\n' +
        '• <code>/o_swap Amit -&gt; Estuti</code> (shift all pending)\n' +
        '• <code>/o_swap Amit 2 -&gt; Estuti</code> (shift S.No. 2)'
      );
    }
    const [leftRaw, rightRaw] = raw.split(/->|→/).map((s) => (s || '').trim());
    // Support spaces around commas in number lists like "Amit 2, 3, 4"
    const normalizedLeft = leftRaw
      .replace(/\b(\d+)\s*(?:to|-|–|—)\s*(\d+)\b/gi, (_, a, b) => {
        const s = Math.min(Number(a), Number(b));
        const e = Math.max(Number(a), Number(b));
        if (e - s > 200) return `${a},${b}`;
        return Array.from({ length: e - s + 1 }, (_, idx) => s + idx).join(',');
      })
      .replace(/\s*,\s*/g, ',');
    const leftTokens = normalizedLeft.split(/\s+/).filter(Boolean);
    const lastTok = leftTokens[leftTokens.length - 1] || '';
    const hasSel = leftTokens.length >= 2 && (/^\d+(?:,\d+)*$/.test(lastTok) || lastTok.toLowerCase() === 'all');
    const selector = hasSel ? lastTok : 'all';
    const callerQuery = (hasSel ? leftTokens.slice(0, -1) : leftTokens).join(' ').trim();
    const targetCallerQuery = rightRaw || '';
    await outreachMaster.swapCallerCalls({
      callerQuery,
      selector,
      targetCallerQuery,
      sendGroupMentionText: waBridge.sendGroupMentionText || waBridge.sendGroupText,
      sendNotice: (m) => reply(esc(m)),
    });
    return;
  }

  if (sub === 'prio') {
    const callerQuery = (rest[0] || '').trim();
    const eventsText = rest.slice(1).join(' ').trim();
    if (!callerQuery || !eventsText) {
      return reply('Usage: <code>/o_prio &lt;Caller&gt; &lt;Event1, Event2 | clear&gt;</code>');
    }
    const res = await outreachMaster.setCallerPriorityEvents({ callerQuery, eventsText });
    return reply(esc(res.message));
  }

  if (sub === 'hold' || sub === 'unhold') {
    const query = rest.join(' ').trim();
    if (!query) return reply(`Usage: <code>/o_${sub} &lt;Name | Phone | Event/College Keyword&gt;</code>`);
    const res = await outreachMaster.setContactsHold({ query, hold: sub === 'hold' });
    return reply(esc(res.message));
  }

  if (sub === 'resync' || sub === 'refresh') {
    const prog = await reply('Syncing Form responses silently...');
    await outreachMaster.syncFormResponsesAndReport({
      sendNotice: (m) => (prog?.result?.message_id ? editText(chatId, prog.result.message_id, esc(m)) : reply(esc(m))),
      sendReport: false,
    });
    return;
  }

  if (sub === 'rm' || sub === 'remove') {
    const raw = rest.join(' ').trim();
    if (!raw) {
      return reply(
        'Usage:\n' +
        '• <code>/o_remove all</code> (clear all pending calls today)\n' +
        '• <code>/o_remove Aman all</code> (remove all pending for Aman)\n' +
        '• <code>/o_remove Aman 5 to 10</code> or <code>/o_remove Aman 5 - 10</code>\n' +
        '• <code>/o_remove Amit 2,3,4</code> or <code>/o_remove Amit, Diksha</code>'
      );
    }
    if (raw.toLowerCase() === 'all') {
      return registerConfirm(
        chatId,
        'Confirm removing <b>ALL pending calls</b> from Today\'s Calls?',
        async () => {
          await outreachMaster.removeAssignedCalls({ removeAll: true, sendNotice: (m) => reply(esc(m)) });
        },
        threadId
      );
    }
    const expanded = raw
      .replace(/\b(\d+)\s*(?:to|-|–|—)\s*(\d+)\b/gi, (_, a, b) => {
        const s = Math.min(Number(a), Number(b));
        const e = Math.max(Number(a), Number(b));
        if (e - s > 200) return `${a},${b}`;
        return Array.from({ length: e - s + 1 }, (_, idx) => s + idx).join(',');
      })
      .replace(/\s*,\s*/g, ',');
    const tokens = expanded.split(/\s+/).filter(Boolean);
    const lastTok = tokens[tokens.length - 1] || '';
    const hasSel = tokens.length >= 2 && (lastTok.toLowerCase() === 'all' || /^\d+(?:,\d+)*$/.test(lastTok));
    const selector = hasSel ? lastTok.toLowerCase() : 'all';
    const callersQuery = (hasSel ? tokens.slice(0, -1) : tokens).join(' ').trim();
    await outreachMaster.removeAssignedCalls({
      callersQuery,
      selector,
      removeAll: false,
      sendNotice: (m) => reply(esc(m)),
    });
    return;
  }

  if (sub === 'add') {
    const rawBody = rest.join(' ').trim();
    if (!rawBody) {
      return reply(
        'Usage (single or multiple contacts):\n' +
        '• <code>/o_add Rohan Suman Sharma +91 96281 55942</code>\n' +
        '• <code>/o_add Rohan 9628155942</code> (existing contact)\n' +
        '• <code>/o_add Rohan: Suman 9628155942, Piyush 98XXXXXXXX</code>\n' +
        '• Or put each contact on a new line after <code>/o_add Rohan</code>'
      );
    }
    // Supports:
    // 1) Explicit caller: "/o_add Rohan Suman 9628155942", "/o_add Rohan: ...", "/o_add Rohan\n..."
    // 2) Auto caller: "/o_add auto Suman 9628155942", "/o_add 9628155942"
    let callerQuery = '';
    let contactsText = '';
    const nlIdx = rawBody.indexOf('\n');
    const sepMatch = rawBody.match(/^([^:\|\n]+)\s*[:\|]\s*([\s\S]+)$/);
    if (sepMatch) {
      callerQuery = sepMatch[1].trim();
      contactsText = sepMatch[2].trim();
    } else if (/^(?:\+?91[\s\-]*)?\d[\d\s\-]{8,13}\d/.test(rawBody)) {
      callerQuery = 'auto';
      contactsText = rawBody;
    } else if (nlIdx > 0 && !/\d{7,}/.test(rawBody.slice(0, nlIdx)) && rawBody.slice(0, nlIdx).trim().split(/\s+/).length === 1) {
      callerQuery = rawBody.slice(0, nlIdx).trim();
      contactsText = rawBody.slice(nlIdx + 1).trim();
    } else {
      const spIdx = rawBody.indexOf(' ');
      if (spIdx > 0) {
        callerQuery = rawBody.slice(0, spIdx).trim();
        contactsText = rawBody.slice(spIdx + 1).trim();
      } else {
        callerQuery = 'auto';
        contactsText = rawBody;
      }
    }
    // Merge standalone phone line with previous name-only line (e.g. "Suman Sharma\n+91 96281 55942")
    const rawParts = contactsText.split(/[,\n]+/).map((s) => s.trim()).filter(Boolean);
    const entries = [];
    for (const part of rawParts) {
      const isPhoneOnly = /^(?:\+?91[\s\-]*)?\d[\d\s\-]{8,13}\d$/.test(part);
      if (isPhoneOnly && entries.length && !/\d{8,}/.test(entries[entries.length - 1])) {
        entries[entries.length - 1] = `${entries[entries.length - 1]} ${part}`;
      } else {
        entries.push(part);
      }
    }
    if (!callerQuery || !entries.length) {
      return reply('Specify a caller and at least one contact, e.g. <code>/o_add Rohan Suman Sharma 9628155942</code>');
    }
    await outreachMaster.assignSpecificContacts({
      callerQuery,
      entries,
      sendNotice: (m) => reply(esc(m)),
    });
    return;
  }

  if (sub === 'admin') {
    const { getAdminUrl } = require('./outreachWeb');
    const adminUrl = getAdminUrl();
    const baseUrl = adminUrl.split('/admin')[0];
    return reply(`🛡️ <b>Outreach Admin Command Center:</b>\n<a href="${adminUrl}">Open Admin Dashboard ↗</a>\n\n📞 <b>Callers Page:</b>\n<a href="${baseUrl}/calls">${baseUrl}/calls</a>`);
  }

  if (sub === 'format') {
    const cnt = await outreachMaster.formatDashboardNow();
    return reply(`Formatted <b>Todays Calls</b> (${cnt} active row(s); empty rows cleared).`);
  }

  if (sub === 'assign') {
    const arg = (rest[0] || '').toLowerCase();
    // Manual caller allotment (e.g. "/o_assign Amit 10, Rohan 10, Estuti 5" or "/o_assign Amit, Estuti 5")
    if (arg && !['today', 'tomorrow', 'tom'].includes(arg)) {
      const rawInput = rest.join(' ').trim();
      const segments = rawInput.split(/[,\n]+/).map((s) => s.trim()).filter(Boolean);
      const parsedItems = segments.map((seg) => {
        const m = seg.match(/^(.*?)\s*[:=\-]?\s*(\d+)$/);
        if (m && m[1].trim()) return { callerQuery: m[1].trim(), count: Number(m[2]) };
        return { callerQuery: seg, count: null };
      }).filter((x) => x.callerQuery);
      if (parsedItems.length > 1 && parsedItems[parsedItems.length - 1].count !== null && parsedItems.slice(0, -1).every((x) => x.count === null)) {
        const shared = parsedItems[parsedItems.length - 1].count;
        for (const item of parsedItems) item.count = shared;
      }
      const previewLines = parsedItems.map((x) => `• <b>${esc(x.callerQuery)}</b> — ${x.count || 'default cap'}`).join('\n');
      return registerConfirm(
        chatId,
        `Confirm manually allotting calls:\n${previewLines}`,
        async () => {
          const allottedSummary = [];
          for (const item of parsedItems) {
            const res = await outreachMaster.assignCallsToSingleCaller({
              callerQuery: item.callerQuery,
              count: item.count,
              sendGroupMentionText: waBridge.sendGroupMentionText || waBridge.sendGroupText,
              sendNotice: (m) => reply(esc(m)),
              reason: 'manual',
              suppressGroupPost: true,
            });
            if (res && res.count > 0) allottedSummary.push(res);
          }
          const callersJid = outreachMaster.getCallersGroupJid ? outreachMaster.getCallersGroupJid() : null;
          if (allottedSummary.length && callersJid && (waBridge.sendGroupMentionText || waBridge.sendGroupText)) {
            const sendFn = waBridge.sendGroupMentionText || waBridge.sendGroupText;
            const listLines = allottedSummary.map((x, i) => `${i + 1}. *${x.callerName}* — ${x.count} calls`).join('\n');
            await sendFn(callersJid, `📋 *Calls Allotted:*\n${listLines}\n\nPlease check the pinned /calls link.`, []);
          }
        },
        threadId
      );
    }
    const isTomorrow = arg === 'tomorrow' || arg === 'tom';
    const targetDateObj = isTomorrow ? new Date(require('./config').getISTNow().getTime() + 86400000) : null;
    const label = isTomorrow ? 'Tomorrow' : 'Today';
    return registerConfirm(
      chatId,
      `Confirm running <b>Outreach Call Assignment (${label})</b> and posting assignments to the Callers WhatsApp group?`,
      async () => {
        await outreachMaster.assignDailyCalls({
          sendGroupMentionText: waBridge.sendGroupMentionText || waBridge.sendGroupText,
          sendNotice: (m) => reply(esc(m)),
          targetDateObj,
        });
      },
      threadId
    );
  }

  if (sub === 'status' || (sub === 'poll' && (rest[0] || '').toLowerCase() === 'status')) {
    const st = await outreachMaster.getAvailabilityPollStatus();
    const voted = st.votedLines.length ? st.votedLines.map(esc).join('\n') : '<i>No votes recorded yet</i>';
    const pending = st.notVoted.length ? st.notVoted.map(esc).join(', ') : 'None';
    return reply(
      `<b>📊 Availability Poll Status</b> (Today: ${esc(st.todayLabel)})\n` +
      `<i>Range: ${esc(st.rangeLabel)}</i>\n\n` +
      `<b>Voted (${st.votedLines.length}):</b>\n${voted}\n\n` +
      `<b>Not Voted (${st.notVoted.length}):</b> ${pending}`
    );
  }

  if (sub === 'poll') {
    return registerConfirm(
      chatId,
      'Confirm sending the <b>Weekly Caller Availability Poll</b> to the Callers WhatsApp group?',
      async () => {
        await outreachMaster.sendWeeklyAvailabilityPoll({
          sendPoll: waBridge.sendPoll,
          sendNotice: (m) => reply(esc(m)),
        });
      },
      threadId
    );
  }

  if (sub === 'clean') {
    const target = rest.join(' ').trim() || 'all';
    return registerConfirm(
      chatId,
      `Confirm cleaning exited members from Outreach for target: <b>${esc(target)}</b>?`,
      async () => {
        await outreachMaster.cleanExitedMembers({
          target,
          sendNotice: (m) => reply(esc(m)),
        });
      },
      threadId
    );
  }

  return reply(OUTREACH_HELP);
}

async function handleCommand(chatId, rawText, threadId = null) {
  const parts = rawText.trim().split(/\s+/);
  const cmd = parts[0].toLowerCase().split('@')[0];
  const args = parts.slice(1);
  console.log(`[CMD:Telegram] ${rawText.slice(0, 60)}`);

  const reply = (html, markup = null) => sendText(chatId, html, markup, threadId);

  if (cmd === '/start' || cmd === '/help') return reply(TG_HELP);

  if (cmd === '/bind_topic') {
    const topic = (args[0] || '').toLowerCase();
    if (!['outreach', 'poll', 'gita', 'system'].includes(topic)) {
      return reply('Usage: <code>/bind_topic &lt;outreach|poll|gita|system&gt;</code> inside a Telegram Topics group thread.');
    }
    if (!threadId) return reply('Send this command inside a specific Topic thread in your Telegram group.');
    await saveSetting('TG_TOPIC_GROUP_ID', String(chatId), 'Telegram Topics group ID');
    await saveSetting(`TG_TOPIC_${topic.toUpperCase()}`, String(threadId), `Telegram topic thread for ${topic}`);
    return reply(`Bound this topic to <b>${esc(topic)}</b> alerts.`);
  }

  if (cmd === '/status') {
    const waStatus = waBridge?.getStatus?.() || { isConnected: false };
    const emergency = state.settings.EMERGENCY_STOP === 'TRUE';
    const paused = state.settings.SCHEDULE_PAUSED === 'TRUE' ? 'PAUSED' : 'ACTIVE';
    const sandbox = state.settings.CONTROL_GROUP_JID || 'Not set';
    const activeTracked = state.trackedGroups.filter((t) => t.status === 'ACTIVE').length;
    return reply([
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
    await reply('Retrying WhatsApp connection...');
    waBridge?.startWhatsApp?.({ manual: true }).catch((e) => reply(`Reconnect error: <code>${esc(e.message)}</code>`));
    return;
  }

  if (cmd === '/reset_auth') {
    return registerConfirm(
      chatId,
      'Confirm clearing the current WhatsApp session in Supabase and generating a <b>fresh QR code</b>? (You will need to scan once at /qr.)',
      async () => {
        await reply('Clearing session &amp; starting fresh QR login...');
        await waBridge?.resetAuthAndReconnect?.();
        await reply(`Open your QR page to scan:\n${RENDER_EXTERNAL_URL}/qr`);
      },
      threadId
    );
  }

  if (cmd === '/qr') {
    const waStatus = waBridge?.getStatus?.() || { isConnected: false };
    if (waStatus.isConnected) return reply('WhatsApp is already connected.');
    return reply(`Open your QR page to link WhatsApp:\n${RENDER_EXTERNAL_URL}/qr`);
  }

  if (cmd === '/kill') {
    state.dmJobCancel = true;
    state.pendingPrompts.clear();
    pendingActions.clear();
    await saveSetting('EMERGENCY_STOP', 'TRUE', 'Full bot shutdown');
    return reply('<b>EMERGENCY STOP ACTIVATED.</b> All polls, jobs, syncs &amp; schedules halted. Send /wake to resume.');
  }

  if (cmd === '/wake') {
    await saveSetting('EMERGENCY_STOP', 'FALSE', 'Full bot shutdown');
    return reply('<b>Bot Resumed.</b> All commands and schedules are active again.');
  }

  if (state.settings.EMERGENCY_STOP === 'TRUE') {
    return reply('Bot is in <b>EMERGENCY STOP</b> mode. Send /wake to resume.');
  }

  if (cmd === '/cancel') {
    state.dmJobCancel = true;
    const n = state.pendingPrompts.size + pendingActions.size;
    state.pendingPrompts.clear();
    pendingActions.clear();
    return reply(`Cancelled active jobs and cleared ${n} pending prompt(s).`);
  }

  if (cmd === '/sync') {
    await loadMasterState();
    return reply(`Reloaded Master Sheet (${state.bindings.length} bindings, ${state.members.length} members, ${state.activePolls.size} active polls, ${state.trackedGroups.length} tracked groups).`);
  }

  if (cmd === '/sync_votes') {
    await gita.syncCachedVotes((msg) => reply(waToTgHtml(msg)));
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
    return reply(lines.join('\n'));
  }

  if (cmd === '/tracked') {
    if (!state.trackedGroups.length) return reply('No groups listed in <code>Tracked_Groups</code>.');
    const lines = ['<b>Tracked Groups</b>'];
    for (const t of state.trackedGroups) {
      lines.push(`• <b>${esc(t.groupName)}</b> — <b>${esc(t.status)}</b> (Notify: ${t.notifyControl ? 'ON' : 'OFF'})\n  <code>${esc(t.groupJid)}</code>`);
    }
    return reply(lines.join('\n'));
  }

  if (cmd === '/untrack') {
    const query = args.join(' ').trim();
    if (!query) return reply('Usage: <code>/untrack &lt;group keyword&gt;</code>');
    await memberTracker.untrackGroup({ query, sendControlMsg: (m) => reply(esc(m)) });
    return;
  }

  if (cmd === '/pause') {
    const key = args[0];
    if (key) {
      await saveSetting(`PAUSED_${key}`, 'TRUE', `Pause schedule for ${key}`);
      return reply(`Paused schedule for <b>${esc(key)}</b>.`);
    }
    await saveSetting('SCHEDULE_PAUSED', 'TRUE');
    return reply('All scheduled jobs paused.');
  }

  if (cmd === '/resume') {
    const key = args[0];
    if (key) {
      await saveSetting(`PAUSED_${key}`, 'FALSE', `Pause schedule for ${key}`);
      return reply(`Resumed schedule for <b>${esc(key)}</b>.`);
    }
    await saveSetting('SCHEDULE_PAUSED', 'FALSE');
    return reply('All scheduled jobs resumed.');
  }

  if (cmd === '/find') {
    const sock = waBridge?.getSock?.();
    if (!sock || !waBridge.getStatus().isConnected) {
      return reply('WhatsApp is disconnected. Cannot search groups right now.');
    }
    const prog = await reply('Searching WhatsApp groups...');
    const query = args.join(' ').toLowerCase();
    const raw = await Promise.race([
      sock.groupFetchAllParticipating(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('Group fetch timed out')), 15000)),
    ]);
    const list = Object.values(raw)
      .filter((g) => !query || query === 'all' || (g.subject || '').toLowerCase().includes(query))
      .slice(0, 20);
    const out = !list.length
      ? `No groups matched "${esc(query)}".`
      : list.map((g, i) => `${i + 1}. <b>${esc(g.subject)}</b> (${g.participants?.length || 0})\n<code>${esc(g.id)}</code>`).join('\n\n');
    return prog?.result?.message_id ? editText(chatId, prog.result.message_id, out) : reply(out);
  }

  if (cmd === '/reminders') {
    const binding = state.bindings.find((b) => b.bindKey === 'gita_attendance');
    if (!binding) return reply('No <code>gita_attendance</code> binding found.');
    const prog = await reply('Running Gita non-voter reminder check...');
    await reminders.runDailyReminderCheck({
      sendControlMsg: (m) => (prog?.result?.message_id ? editText(chatId, prog.result.message_id, esc(m)) : reply(esc(m))),
      binding,
    });
    return;
  }

  if (cmd === '/quiz') {
    const rawQ = args.join(' ').trim();
    if (!rawQ || rawQ.toLowerCase() === 'help' || rawQ.toLowerCase() === '#help') {
      return reply(QUIZ_HELP);
    }
    const topicErr = checkWrongTopic(chatId, threadId, 'poll');
    if (topicErr) return reply(topicErr);

    const normalizedQ = rawQ.startsWith('#') ? rawQ : `#${rawQ.replace(/^\//, '')}`;
    const pollCtrlJid = quiz.getPollControlJid?.() || state.settings.CONTROL_GROUP_JID;
    const ownerJid = `${require('./config').OWNER_PHONE || 'owner'}@s.whatsapp.net`;
    const fakeSock = {
      sendMessage: async (_jid, payload) => {
        if (payload?.text) await reply(waToTgHtml(payload.text));
      },
      groupFetchAllParticipating: () => waBridge?.getSock?.()?.groupFetchAllParticipating?.() || {},
    };
    const handled = await quiz.handleIncoming({
      sock: fakeSock,
      chatJid: pollCtrlJid,
      senderJid: ownerJid,
      text: normalizedQ,
      globalEmergencyStop: state.settings.EMERGENCY_STOP === 'TRUE',
    });
    if (!handled) await reply(`Quiz command not recognized: <code>${esc(rawQ)}</code>\nSend <code>/quiz</code> to see available subcommands.`);
    return;
  }

  if (cmd === '/outreach') {
    return handleOutreachSubcommand(chatId, args, threadId);
  }

  if (cmd.startsWith('/o_')) {
    const sub = cmd.slice(3);
    return handleOutreachSubcommand(chatId, [sub, ...args], threadId);
  }

  if (cmd.startsWith('/q_')) {
    const qAliasMap = {
      status: '#status',
      calendar: '#calendar',
      preview: '#preview',
      contrib: '#contrib',
      pending: '#pending_ai',
      save: '#save_quiz',
      promote: '#promote',
      swap: '#swap',
      pdf: '#pdf',
      sync: '#sync',
      backup: '#backup',
    };
    const mapped = qAliasMap[cmd.slice(3)] || `#${cmd.slice(3)}`;
    return handleCommand(chatId, `/quiz ${mapped} ${args.join(' ')}`.trim(), threadId);
  }

  if (cmd === '/session') {
    const newName = args.join(' ').trim();
    if (!newName) return reply('Usage: <code>/session &lt;New Session Name&gt;</code>');
    const today = formatISTDate();
    await saveSetting(`SESSION_OVERRIDE_${today}`, newName, 'Session name override');
    const binding = state.bindings.find((b) => b.bindKey === 'gita_attendance');
    if (binding?.targetSheetId && binding?.targetTab) {
      const rows = await google.getRows(binding.targetSheetId, `${binding.targetTab}!A1:E`).catch(() => []);
      for (let r = 2; r < rows.length; r++) {
        if ((rows[r]?.[1] || '').trim() === today) {
          await google.updateRange(binding.targetSheetId, `${binding.targetTab}!D${r + 1}`, [[newName]], 'RAW').catch(() => {});
          break;
        }
      }
    }
    return reply(`✅ Updated tonight's session (${esc(today)}) to: <b>${esc(newName)}</b>`);
  }

  if (cmd === '/gita') {
    const isTest = args[0]?.toLowerCase() === 'test';
    const rest = isTest ? args.slice(1) : args;
    const hasDate = /^\d{2}\/\d{2}\/\d{2}$/.test(rest[0] || '');
    const targetDate = hasDate ? rest[0] : formatISTDate();
    const sessionOverride = (hasDate ? rest.slice(1) : rest).join(' ').trim();
    const baseBinding = state.bindings.find((b) => b.bindKey === 'gita_attendance');
    if (!baseBinding) return reply('No <code>gita_attendance</code> binding found in Master Sheet.');
    const sandboxJid = state.settings.CONTROL_GROUP_JID;
    const binding = isTest ? { ...baseBinding, groupJid: sandboxJid, groupName: 'WA Test Sandbox' } : baseBinding;

    const run = async () => {
      const prog = await reply(`Preparing Gita poll (${esc(targetDate)})...`);
      const fourth = await generateTauntOption(sessionOverride || 'Today');
      const res = await gita.dispatchGitaPoll({
        sendPoll: waBridge.sendPoll,
        sendControlMsg: (t) => reply(esc(t)),
        binding,
        targetDate,
        sessionOverride: sessionOverride || undefined,
        fourthOptionOverride: fourth,
        force: true,
        isTest,
      });
      const doneMsg = res.status === 'SENT'
        ? `Sent Gita poll (<b>${esc(res.dateStr)}</b> — ${esc(res.sessionName || 'Session')}) to <b>${esc(binding.groupName)}</b>.`
        : `Poll result: <b>${esc(res.status)}</b>`;
      return prog?.result?.message_id ? editText(chatId, prog.result.message_id, doneMsg, null, threadId) : reply(doneMsg);
    };

    if (isTest) return run();
    return registerConfirm(chatId, `Confirm sending <b>LIVE Gita Poll</b> for <b>${esc(targetDate)}</b> to <b>${esc(binding.groupName)}</b>?`, run, threadId);
  }

  if (cmd === '/daily' || cmd === '/weekly') {
    const isTest = args[0]?.toLowerCase() === 'test';
    const targetDate = (isTest ? args[1] : args[0]) || undefined;
    const binding = state.bindings.find((b) => b.bindKey === 'gita_attendance');
    if (!binding) return reply('No <code>gita_attendance</code> binding found.');
    const targetJid = isTest ? state.settings.CONTROL_GROUP_JID : binding.groupJid;
    const targetName = isTest ? 'WA Test Sandbox' : (binding.groupName || binding.groupJid);

    const run = async () => {
      const res = cmd === '/daily'
        ? await gita.buildDailyReport(binding, targetDate)
        : await gita.buildWeeklyReport(binding, targetDate);
      if (!res.text) return reply(`Could not build report: ${esc(res.error || 'No data')}`);
      await waBridge.sendGroupText(targetJid, res.text);
      await reply(`Sent ${cmd.slice(1)} report to <b>${esc(targetName)}</b>.`);
    };

    if (isTest) return run();
    return registerConfirm(chatId, `Confirm sending <b>LIVE ${cmd.slice(1)} report</b> to <b>${esc(targetName)}</b>?`, run, threadId);
  }

  if (cmd === '/study' || cmd === '/vidya') {
    const isTest = args[0]?.toLowerCase() === 'test';
    const targetDate = (isTest ? args[1] : args[0]) || undefined;
    const key = cmd === '/study' ? 'study_tracker' : 'vidya_avidya';
    const bindings = isTest
      ? [{ groupJid: state.settings.CONTROL_GROUP_JID, groupName: 'WA Test Sandbox' }]
      : state.bindings.filter((b) => (b.bindKey === key || b.category === key) && b.groupJid);
    if (!bindings.length) return reply(`No group bound for <code>${key}</code>.`);

    const run = async () => {
      for (const b of bindings) {
        if (cmd === '/study') {
          await waBridge.sendGroupText(b.groupJid, dailyPosts.buildStudyTrackerText(targetDate));
        } else {
          await waBridge.sendPoll(b.groupJid, dailyPosts.buildVidyaPollPayload(targetDate));
        }
      }
      await reply(`Dispatched <b>${cmd.slice(1)}</b> to ${bindings.length} group(s).`);
    };

    if (isTest) return run();
    return registerConfirm(chatId, `Confirm sending <b>LIVE ${cmd.slice(1)}</b> to <b>${bindings.length}</b> bound group(s)?`, run, threadId);
  }

  return reply(`Unknown command <code>${esc(cmd)}</code>. Send /help to see available commands.`);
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
    await sendText(chatId, `Error: <code>${esc(e.message)}</code>`, null, cb.message?.message_thread_id);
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
            const threadId = u.message.message_thread_id || null;
            if (!isAdmin(fromId)) continue;
            const replyToId = u.message.reply_to_message?.message_id;
            if (replyToId) {
              const handledReply = await handleTelegramQuoteReply(chatId, replyToId, u.message.text, threadId, u.message.reply_to_message?.text || '').catch((e) => {
                console.error('[TG Reply Error]', e);
                return false;
              });
              if (handledReply) continue;
            }
            if (u.message.chat?.type !== 'private' && !u.message.text.trim().startsWith('/')) continue;
            await handleCommand(chatId, u.message.text, threadId).catch((e) => {
              console.error('[TG Cmd Error]', e);
              sendText(chatId, `Error: <code>${esc(e.message)}</code>`, null, threadId).catch(() => {});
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
  tgApi('setMyCommands', {
    commands: [
      { command: 'help', description: 'Control plane menu' },
      { command: 'status', description: 'Live WhatsApp, DB & LID health' },
      { command: 'outreach', description: 'Outreach & Callers subcommands' },
      { command: 'quiz', description: 'Poll Preparation subcommands (no # needed)' },
      { command: 'gita', description: 'Gita Attendance poll (add test for sandbox)' },
      { command: 'daily', description: 'Gita daily report' },
      { command: 'weekly', description: 'Gita weekly report' },
      { command: 'find', description: 'Search WhatsApp groups & JIDs' },
      { command: 'sync', description: 'Reload Master Sheet' },
      { command: 'bind_topic', description: 'Bind Telegram topic (outreach|poll|gita|system)' },
      { command: 'kill', description: 'Emergency Stop' },
      { command: 'wake', description: 'Resume from Emergency Stop' },
    ],
  }).catch(() => {});
  pollLoop();
}

function stopTelegram() {
  polling = false;
}

async function sendQuizWeeklyPreviewConfirm(pkg) {
  if (!isTelegramConfigured() || !pkg) return;
  const target = getTopicTarget('poll');
  const chatId = target ? target.chatId : TELEGRAM_ADMIN_IDS[0];
  const threadId = target ? target.threadId : null;
  if (!chatId) return;
  await sendDocument(chatId, pkg.filename, pkg.buffer, pkg.summaryText.slice(0, 950), threadId);
  await registerConfirm(
    chatId,
    `Sunday Leaderboard Ready (<b>${esc(pkg.ranked.length)}</b> participants, <b>${pkg.pollsCount}</b> polls).\nEdit any messy names in <code>Participant_Names</code> if needed, then tap <b>Confirm</b> to broadcast to <b>VSC + Climate Within</b>.`,
    async () => {
      const sent = await quiz.broadcastWeeklyReport({ wa: waBridge, pkg, isTest: false });
      await sendTopicAlert('poll', `🏆 <b>Weekly Quiz Leaderboard Sent</b> to ${esc(sent.join(', ') || 'none')}`);
    },
    threadId
  );
}

module.exports = {
  startTelegram,
  stopTelegram,
  sendAdminAlert,
  sendTopicAlert,
  proposeCallerReassignment,
  sendGitaSessionCheck,
  waToTgHtml,
  sendQuizWeeklyPreviewConfirm,
  isTelegramConfigured,
};
