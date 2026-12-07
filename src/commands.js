const { MASTER_SHEET_ID, formatISTDate, formatISTTimestamp, normalizePhone } = require('./config');
const google = require('./google');
const { state, loadMasterState, saveSetting, registerMember, isFullAuthority, isAuthorized , deletePendingPrompt } = require('./state');
const gita = require('./categories/gitaAttendance');
const reminders = require('./reminders');
const groupBroadcast = require('./groupBroadcast');
const memberTracker = require('./memberTracker');
const quiz = require('./quiz');
const outreachMaster = require('./outreachMaster');

const HELP_TEXT = `*WA-BOT WHATSAPP COMMANDS*
_(Admin & Outreach controls are on Telegram: /help)_

*DMs, Scheduling & Saved Messages*
• \`#schedule <DD/MM/YY HH:MM | HH:MM daily> | <here|key> | <msg|@name|#cmd>\`
• \`#schedules\` / \`#unschedule <id>\` — List or cancel schedules
• \`#dm_group <keyword>\` — Fetch group members & DM with exclusions
• \`#save_msg <name>\` + text / \`#msgs\` / \`#del_msg <name> [old]\`

*Members, Tracking & System*
• \`#register [groupKey]\` — Bulk add members (phone + name/line)
• \`#dnd add|remove <Name>\` — Toggle No-DM flag
• \`#track_members <group> [sheetURL]\` / \`#untrack_members\` / \`#track_notify\`
• \`#bind <#> <bindKey>\` / \`#set_callers_group\` / \`#set_poll_control\`
• \`#listen [15m|5|forever]\` / \`#stop\`
• \`#status\` / \`#cancel\` / \`#kill\` / \`#wake\``;

let lastGroupSearch = [];

async function startListener(chatJid, modeArg = '', sendControlMsg) {
  const defaultMin = Number(state.settings.DEFAULT_LISTEN_MIN || 15);
  let listener = { mode: 'TIME', expiresAt: Date.now() + defaultMin * 60000, remaining: null };

  if (modeArg === 'forever' || modeArg === 'continuous') {
    listener = { mode: 'FOREVER', expiresAt: null, remaining: null };
  } else if (/^\d+m$/i.test(modeArg)) {
    const mins = parseInt(modeArg, 10);
    listener = { mode: 'TIME', expiresAt: Date.now() + mins * 60000, remaining: null };
  } else if (/^\d+$/.test(modeArg)) {
    listener = { mode: 'COUNT', expiresAt: null, remaining: parseInt(modeArg, 10) };
  }

  if (listener.mode === 'TIME') {
    const ms = listener.expiresAt - Date.now();
    listener.timer = setTimeout(async () => {
      state.listeners.delete(chatJid);
      await sendControlMsg(`⏹️ Listening stopped for \`${chatJid}\` (timer expired).`);
    }, ms);
  }

  const prev = state.listeners.get(chatJid);
  if (prev?.timer) clearTimeout(prev.timer);
  state.listeners.set(chatJid, listener);

  const label = listener.mode === 'FOREVER' ? 'until stopped' : listener.mode === 'COUNT' ? `for ${listener.remaining} msgs` : `for ${Math.round((listener.expiresAt - Date.now()) / 60000)}m`;
  await sendControlMsg(`👂 Listening enabled for \`${chatJid}\` (${label}).`);
}

async function stopListener(chatJid, reason, sendControlMsg) {
  let stopped = 0;
  if (chatJid && state.listeners.has(chatJid)) {
    const l = state.listeners.get(chatJid);
    if (l.timer) clearTimeout(l.timer);
    state.listeners.delete(chatJid);
    stopped = 1;
  } else {
    for (const [, l] of state.listeners.entries()) {
      if (l.timer) clearTimeout(l.timer);
      stopped++;
    }
    state.listeners.clear();
  }
  await sendControlMsg(`⏹️ Listening stopped (${reason}). Cleared ${stopped} active listener(s).`);
}

async function handleQuoteReply({ quotedId, replyText, sendControlMsg, enqueuePoll, sendDM, editControlMsg, deleteControlMsg }) {
  const prompt = state.pendingPrompts.get(quotedId);
  if (!prompt) return false;
  const txt = replyText.trim();

  if (prompt.type === 'RESOLVE_VOTER') {
    if (/^skip$/i.test(txt)) {
      deletePendingPrompt(quotedId);
      await sendControlMsg('⏭️ Vote skipped.');
      return true;
    }
    let name = '';
    let permanent = true;
    if (/^yes$/i.test(txt) && prompt.suggestedName) {
      name = prompt.suggestedName;
    } else if (/^no\s*=\s*(.+)$/i.test(txt)) {
      name = txt.match(/^no\s*=\s*(.+)$/i)[1].trim();
    } else if (/^today\s*=\s*(.+)$/i.test(txt)) {
      name = txt.match(/^today\s*=\s*(.+)$/i)[1].trim();
      permanent = false;
    } else {
      await sendControlMsg('⚠️ Reply with `Yes`, `No = ExactName`, `Today = ExactName`, or `Skip`.');
      return true;
    }

    if (permanent) {
      const isLid = prompt.voterJid.endsWith('@lid');
      await registerMember(isLid ? '' : prompt.voterJid, isLid ? prompt.voterJid : '', name, prompt.groupKey);
    }
    await gita.markMemberVote({ poll: prompt.poll, officialName: name, symbol: prompt.symbol, sendControlMsg });
    deletePendingPrompt(quotedId);
    await sendControlMsg(`✅ Marked *${name}* (${prompt.symbol}) for ${prompt.poll.targetDate}.`);
    return true;
  }

  if (prompt.type === 'RESOLVE_DUPLICATE_COL') {
    const colLetter = txt.toUpperCase().replace(/[^A-Z]/g, '');
    if (!colLetter) return true;
    await google.safeExecute(
      () => google.updateRange(prompt.poll.targetSheetId, `${prompt.poll.targetTab}!${colLetter}${prompt.rowNum}`, [[prompt.symbol]], 'RAW'),
      `Dup Vote ${colLetter}${prompt.rowNum}`,
      sendControlMsg
    );
    deletePendingPrompt(quotedId);
    await sendControlMsg(`✅ Updated Column *${colLetter}* (${prompt.symbol}).`);
    return true;
  }

  if (prompt.type === 'CONFIRM_SESSION') {
    deletePendingPrompt(quotedId);
    if (/^(cancel|skip|no)$/i.test(txt)) {
      state.dailySentFlags.add(`${prompt.bindKey}:${prompt.targetDate}`);
      await sendControlMsg(`⏹️ Cancelled tonight's 10:00 PM poll for *${prompt.targetDate}*.`);
      return true;
    }
    if (!/^ok$/i.test(txt)) {
      state.settings[`SESSION_OVERRIDE_${prompt.targetDate}`] = txt;
    }
    await sendControlMsg(`✅ Session confirmed for ${prompt.targetDate}: *${/^ok$/i.test(txt) ? prompt.sessionName : txt}*`);
    return true;
  }

  if (prompt.type === 'CONFIRM_DUPLICATE_POLL') {
    deletePendingPrompt(quotedId);
    if (/^yes$/i.test(txt)) {
      const fourth = await generateTauntOption(prompt.sessionOverride || 'Today');
      enqueuePoll(() => gita.dispatchGitaPoll({ ...prompt, fourthOptionOverride: fourth, force: true }));
      await sendControlMsg('✅ Re-dispatching poll.');
    } else {
      await sendControlMsg('⏹️ Duplicate poll cancelled.');
    }
    return true;
  }

  if (prompt.type === 'CONFIRM_JOIN') {
    deletePendingPrompt(quotedId);
    if (/^skip$/i.test(txt)) return true;
    await gita.addNewMemberAlphabetical({
      sheetId: prompt.binding.targetSheetId,
      tabName: prompt.binding.targetTab,
      officialName: txt,
      phoneJid: prompt.phoneJid,
      lid: prompt.lid,
      groupKey: prompt.binding.bindKey,
      sendControlMsg,
    });
    return true;
  }

  if (prompt.type === 'TRACK_PICK_GROUP') {
    deletePendingPrompt(quotedId);
    if (/^cancel$/i.test(txt)) { await sendControlMsg('⏹️ Cancelled.'); return true; }
    const g = prompt.groups[parseInt(txt, 10) - 1];
    if (!g) { await sendControlMsg('⚠️ Invalid selection.'); return true; }
    await memberTracker.setupGroupTrackerSheet({ sock: prompt.sock, group: g, customSheetUrl: prompt.customSheetUrl, sendControlMsg, editControlMsg, deleteControlMsg });
    return true;
  }

  if (prompt.type === 'TRACK_CONFIRM_GROUP') {
    deletePendingPrompt(quotedId);
    if (/^cancel$/i.test(txt)) { await sendControlMsg('⏹️ Cancelled.'); return true; }
    if (/^yes$/i.test(txt)) {
      await memberTracker.setupGroupTrackerSheet({ sock: prompt.sock, group: prompt.group, customSheetUrl: prompt.customSheetUrl, sendControlMsg, editControlMsg, deleteControlMsg });
      return true;
    }
    await memberTracker.resolveAndConfirmOther({ sock: prompt.sock, replyText: txt, customSheetUrl: prompt.customSheetUrl, sendControlMsg });
    return true;
  }

  if (prompt.type === 'DM_PICK_GROUP') {
    deletePendingPrompt(quotedId);
    if (/^cancel$/i.test(txt)) { await sendControlMsg('⏹️ Cancelled.'); return true; }
    const g = prompt.groups[parseInt(txt, 10) - 1];
    if (!g) { await sendControlMsg('⚠️ Invalid selection.'); return true; }
    await groupBroadcast.showGroupMembersForDM({ sock: prompt.sock, group: g, sendControlMsg });
    return true;
  }

  if (prompt.type === 'DM_GROUP_SEND') {
    deletePendingPrompt(quotedId);
    await groupBroadcast.executeGroupDM({ prompt, replyText, sendControlMsg, sendDM, editControlMsg });
    return true;
  }

  if (prompt.type === 'CONFIRM_REMINDERS') {
    deletePendingPrompt(quotedId);
    await reminders.processReminderReply({ prompt, replyText: txt, sendControlMsg, sendDM, editControlMsg });
    return true;
  }

  if (prompt.type === 'CONFIRM_EXIT') {
    deletePendingPrompt(quotedId);
    const updated = /^yes$/i.test(txt) ? 'CONFIRMED' : 'SKIPPED';
    await google.appendRow(MASTER_SHEET_ID, 'Exit_Log', [
      formatISTTimestamp(),
      prompt.groupName,
      prompt.groupJid,
      prompt.memberName,
      prompt.phoneJid,
      prompt.action,
      updated,
    ]);
    await sendControlMsg(`📝 Exit logged for *${prompt.memberName}* (${updated}).`);
    return true;
  }

  return false;
}

async function processIncomingMessage({ sock, chatJid, senderJid, text, quotedId, sendControlMsg, sendPoll, enqueuePoll, sendDM, editControlMsg, deleteControlMsg, sendGroupMentionText }) {
  const controlJid = state.settings.CONTROL_GROUP_JID;
  const outreachControlJid = outreachMaster.getOutreachControlJid();
  const callersGroupJid = outreachMaster.getCallersGroupJid();
  const isOutreachControl = outreachControlJid && chatJid === outreachControlJid;
  const isCallersGroup = callersGroupJid && chatJid === callersGroupJid;
  const isControlGroup = (controlJid && chatJid === controlJid) || isOutreachControl;
  const isCommand = text.trim().startsWith('#');
  const origSendControl = sendControlMsg;
  if (isOutreachControl && chatJid !== controlJid) {
    sendControlMsg = async (msgText) => {
      const sent = await sock.sendMessage(chatJid, { text: msgText });
      if (sent?.key?.id) state.sentMsgIds.add(sent.key.id);
      return sent;
    };
    editControlMsg = async (msgKey, newText) => {
      try {
        await sock.sendMessage(chatJid, { text: newText, edit: msgKey });
        return true;
      } catch { return false; }
    };
    deleteControlMsg = async (msgKey) => {
      try {
        await sock.sendMessage(chatJid, { delete: msgKey });
        return true;
      } catch { return false; }
    };
  }

  if (isControlGroup && quotedId && isAuthorized(senderJid, 'CONTROL')) {
    const handled = await handleQuoteReply({ quotedId, replyText: text, sendControlMsg, enqueuePoll, sendDM, editControlMsg, deleteControlMsg });
    if (handled) return;
  }

  const trimmedLower = text.trim().toLowerCase();
  if (trimmedLower.startsWith('#set_callers_group') && isFullAuthority(senderJid)) {
    const argJid = text.trim().split(/\s+/)[1]?.replace(/[.,;]+$/, '') || '';
    const targetJid = argJid ? (argJid.includes('@') ? argJid : `${argJid}@g.us`) : chatJid;
    await saveSetting('CALLERS_GROUP_JID', targetJid, 'Callers Team Group JID');
    const sent = await sock.sendMessage(chatJid, { text: `✅ Callers Team Group set to \`${targetJid}\`.` });
    if (sent?.key?.id) state.sentMsgIds.add(sent.key.id);
    return;
  }
  if (trimmedLower.startsWith('#set_poll_control') && isFullAuthority(senderJid)) {
    const argJid = text.trim().split(/\s+/)[1]?.replace(/[.,;]+$/, '') || '';
    const targetJid = argJid ? (argJid.includes('@') ? argJid : `${argJid}@g.us`) : chatJid;
    await saveSetting('POLL_CONTROL_JID', targetJid, 'Poll Control Group JID');
    try { const q = require('./quiz'); if (q.setPollControlJid) await q.setPollControlJid(targetJid); else console.warn('[QUIZ] setPollControlJid not implemented'); } catch (e) { console.error('[QUIZ]', e.message); }
    const sent = await sock.sendMessage(chatJid, { text: `✅ Poll Control Group set to \`${targetJid}\`.` });
    if (sent?.key?.id) state.sentMsgIds.add(sent.key.id);
    return;
  }

  if (text.trim().toLowerCase() === '#set_control_group' && isFullAuthority(senderJid)) {
    await saveSetting('CONTROL_GROUP_JID', chatJid, 'JID of the private Control Group');
    const sent = await sock.sendMessage(chatJid, { text: `✅ Control Group set to \`${chatJid}\`.` });
    if (sent?.key?.id) state.sentMsgIds.add(sent.key.id);
    return;
  }

  const listener = state.listeners.get(chatJid);
  if (!isControlGroup && !listener) return;

  const channel = isControlGroup ? 'CONTROL' : chatJid.endsWith('@g.us') ? 'GROUP' : 'DM';
  if (!isAuthorized(senderJid, channel)) return;

  if (listener && listener.mode === 'COUNT') {
    listener.remaining -= 1;
    if (listener.remaining <= 0) await stopListener(chatJid, 'message count reached', sendControlMsg);
  }

  if (!isCommand) return; // Disabled free-chat WhatsApp AI to save quota and prevent control-group noise

  const parts = text.trim().split(/\s+/);
  const cmd = parts[0].toLowerCase();
  const args = parts.slice(1);
  const fullAuth = isFullAuthority(senderJid);

  if (cmd === '#help') {
    return sendControlMsg(HELP_TEXT);
  }

  if (cmd === '#status') {
    const emergency = state.settings.EMERGENCY_STOP === 'TRUE';
    const paused = state.settings.SCHEDULE_PAUSED === 'TRUE' ? 'PAUSED' : 'ACTIVE';
    return sendControlMsg(
      `${emergency ? '🛑 *EMERGENCY STOP ACTIVE* (Send `#wake` to resume)' : '🟢 *Bot Status*'}\n• Schedule: ${paused}\n• Active Polls (30d): ${state.activePolls.size}\n• Registered Members: ${state.members.length}\n• Retry Queue: ${google.getRetryCount()}\n• Active Listeners: ${state.listeners.size}\n• Last Sync: ${state.lastSyncAt}`
    );
  }

  if (cmd === '#kill' && fullAuth) {
    state.dmJobCancel = true;
    state.pendingPrompts.clear();
    for (const [, l] of state.listeners.entries()) { if (l.timer) clearTimeout(l.timer); }
    state.listeners.clear();
    await saveSetting('EMERGENCY_STOP', 'TRUE', 'Full bot shutdown');
    return sendControlMsg('🛑 *EMERGENCY STOP ACTIVATED.* All jobs, polls, listeners & schedules halted. Only `#status`, `#help`, and `#wake` will respond.');
  }

  if (cmd === '#wake' && fullAuth) {
    await saveSetting('EMERGENCY_STOP', 'FALSE', 'Full bot shutdown');
    return sendControlMsg('🟢 *Bot Resumed.* All commands and schedules are active again.');
  }

  if (state.settings.EMERGENCY_STOP === 'TRUE') {
    return sendControlMsg('🛑 Bot is in *EMERGENCY STOP* mode. Send `#wake` to resume (only `#status` and `#help` work right now).');
  }

  if (cmd === '#cancel' && fullAuth) {
    if (state.dmJobActive) state.dmJobCancel = true;
    const cleared = state.pendingPrompts.size;
    state.pendingPrompts.clear();
    return sendControlMsg(`⏹️ Cancelled active job/prompts (cleared ${cleared} pending prompt(s)).`);
  }





  if (cmd === '#listen' && fullAuth) {
    return startListener(chatJid, args[0] || '', sendControlMsg);
  }

  if (cmd === '#stop' && fullAuth) {
    return stopListener(args[0] === 'all' ? null : chatJid, 'manual #stop command', sendControlMsg);
  }


  if (cmd === '#bind' && fullAuth) {
    const idx = parseInt(args[0], 10) - 1;
    const bindKey = args[1];
    const target = lastGroupSearch[idx];
    if (!target || !bindKey) return sendControlMsg('Usage: `#bind <#> <bindKey>`');

    const rows = await google.getRows(MASTER_SHEET_ID, 'Group_Bindings!A2:H');
    const rowIdx = rows.findIndex((r) => (r[0] || '').trim() === bindKey);
    if (rowIdx < 0) return sendControlMsg(`Bind key \`${bindKey}\` not found in Group_Bindings.`);
    await google.updateRange(MASTER_SHEET_ID, `Group_Bindings!C${rowIdx + 2}:D${rowIdx + 2}`, [[target.subject, target.id]]);
    await loadMasterState();
    await quiz.initQuizModule?.().catch(console.error);
    return sendControlMsg(`✅ Bound *${target.subject}* to \`${bindKey}\`.`);
  }


  if (cmd === '#register' && fullAuth) {
    const lines = text.trim().split(/\r?\n/).slice(1).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) {
      return sendControlMsg('Usage:\n#register [groupKey]\n9198XXXXXXXX Alok\n98XXXXXXXX Aman');
    }
    const groupKey = args[0] && !/\d{7,}/.test(args[0]) ? args[0] : 'gita_attendance';
    let added = 0;
    const failed = [];
    for (const line of lines) {
      const m = line.match(/^([+\d\s-]+?)[\s,:-]+([A-Za-z].*)$/);
      if (!m) { failed.push(line); continue; }
      let digits = m[1].replace(/\D/g, '');
      if (digits.length === 10) digits = '91' + digits;
      if (digits.length < 10) { failed.push(line); continue; }
      await registerMember(`${digits}@s.whatsapp.net`, '', m[2].trim(), groupKey);
      added++;
    }
    const warn = failed.length ? `\n⚠️ Skipped ${failed.length} line(s): ${failed.slice(0, 5).join(' | ')}` : '';
    await sendControlMsg(`✅ Registered *${added}* member(s) under \`${groupKey}\`.${warn}`);
    if (added > 0 && state.voteCache.size > 0) await gita.syncCachedVotes(sendControlMsg);
    return;
  }




  if (cmd === '#schedule' && fullAuth) {
    const raw = text.trim().slice('#schedule'.length).trim();
    const segs = raw.split('|').map((x) => x.trim());
    if (segs.length < 3) {
      return sendControlMsg('Usage:\n`#schedule DD/MM/YY HH:MM | here | Message or #cmd`\n`#schedule HH:MM daily | bindKey | Message or #cmd`');
    }
    const [timePart, targetPart, ...payloadParts] = segs;
    const payload = payloadParts.join(' | ');
    const isDaily = /daily$/i.test(timePart);
    let runAtIST = timePart.replace(/\s*daily$/i, '').trim();
    if (!isDaily && /^\d{1,2}:\d{2}$/.test(runAtIST)) {
      const [hh, mm] = runAtIST.split(':');
      runAtIST = `${formatISTDate()} ${hh.padStart(2, '0')}:${mm}`;
    }
    const repeat = isDaily ? 'DAILY' : 'ONCE';
    let targetJid = chatJid;
    if (targetPart.toLowerCase() !== 'here') {
      const b = state.bindings.find((x) => x.bindKey === targetPart);
      targetJid = b?.groupJid || targetPart;
    }
    const id = 'SCH' + Date.now().toString().slice(-5);
    await google.appendRow(MASTER_SHEET_ID, 'Custom_Schedules', [id, targetJid, payload, runAtIST, repeat, 'ACTIVE']);
    state.customSchedules.push({ id, targetJid, payload, runAtIST, repeat, status: 'ACTIVE' });
    return sendControlMsg(`⏰ Scheduled *${id}* (${repeat} at \`${runAtIST}\` IST).`);
  }

  if (cmd === '#schedules' && fullAuth) {
    if (!state.customSchedules.length) return sendControlMsg('No active custom schedules.');
    const lines = state.customSchedules.map((s) => `• *${s.id}* (${s.repeat} @ \`${s.runAtIST}\`): ${s.payload.slice(0, 40)}`);
    return sendControlMsg(`*Active Custom Schedules:*\n${lines.join('\n')}\n\nUse \`#unschedule <ID>\` to cancel.`);
  }

  if (cmd === '#unschedule' && fullAuth) {
    const id = (args[0] || '').trim();
    const rows = await google.getRows(MASTER_SHEET_ID, 'Custom_Schedules!A2:F');
    const idx = rows.findIndex((r) => (r[0] || '').trim() === id);
    if (idx < 0) return sendControlMsg(`Schedule \`${id}\` not found.`);
    await google.updateRange(MASTER_SHEET_ID, `Custom_Schedules!F${idx + 2}`, [['DONE']]);
    state.customSchedules = state.customSchedules.filter((s) => s.id !== id);
    return sendControlMsg(`🗑️ Cancelled schedule *${id}*.`);
  }

  if (cmd === '#save_msg' && fullAuth) {
    const nickname = (args[0] || '').trim();
    const body = text.split(/\r?\n/).slice(1).join('\n').trim();
    if (!nickname || !body) {
      return sendControlMsg('Usage:\n`#save_msg nickname`\nYour message text here...');
    }
    const rows = await google.getRows(MASTER_SHEET_ID, 'Templates!A2:E').catch(() => []);
    let maxVer = 0;
    const oldUpdates = [];
    for (let i = 0; i < rows.length; i++) {
      if ((rows[i][0] || '').trim().toLowerCase() === nickname.toLowerCase()) {
        maxVer = Math.max(maxVer, Number(rows[i][2] || 1));
        if ((rows[i][3] || '').toUpperCase() === 'ACTIVE') {
          oldUpdates.push({ range: `Templates!D${i + 2}`, values: [['OLD']] });
        }
      }
    }
    if (oldUpdates.length) await google.batchUpdateValues(MASTER_SHEET_ID, oldUpdates, 'RAW');
    const newVer = maxVer + 1;
    await google.appendRow(MASTER_SHEET_ID, 'Templates', [nickname, body, String(newVer), 'ACTIVE', formatISTTimestamp()]);
    await loadMasterState();
    await quiz.initQuizModule?.().catch(console.error);
    return sendControlMsg(`💾 Saved *${nickname}* (v${newVer} ACTIVE${maxVer ? `, v${maxVer} kept as OLD` : ''}).`);
  }

  if (cmd === '#msgs' && fullAuth) {
    if (!state.templates.length) return sendControlMsg('No saved messages yet. Use `#save_msg <name>`.');
    const grouped = new Map();
    for (const t of state.templates) {
      if (!grouped.has(t.nickname)) grouped.set(t.nickname, []);
      grouped.get(t.nickname).push(t);
    }
    const blocks = [];
    for (const [name, list] of grouped.entries()) {
      const sorted = [...list].sort((a, b) => b.version - a.version);
      const lines = sorted.map((t) => `[${t.status} v${t.version}] ${t.text}`);
      blocks.push(`*${name}*\n${lines.join('\n')}`);
    }
    return sendControlMsg(`📚 *Saved Messages:*\n\n${blocks.join('\n\n')}`);
  }

  if (cmd === '#del_msg' && fullAuth) {
    const nickname = (args[0] || '').trim().toLowerCase();
    const onlyOld = (args[1] || '').toLowerCase() === 'old';
    if (!nickname) return sendControlMsg('Usage: `#del_msg <nickname> [old]`');
    const rows = await google.getRows(MASTER_SHEET_ID, 'Templates!A2:E').catch(() => []);
    const kept = rows.filter((r) => {
      const match = (r[0] || '').trim().toLowerCase() === nickname;
      if (!match) return true;
      return onlyOld ? (r[3] || '').toUpperCase() === 'ACTIVE' : false;
    });
    const padded = [...kept, ...Array(Math.max(0, rows.length - kept.length)).fill(Array(5).fill(''))];
    if (rows.length) await google.updateRange(MASTER_SHEET_ID, `Templates!A2:E${rows.length + 1}`, padded, 'RAW');
    await loadMasterState();
    await quiz.initQuizModule?.().catch(console.error);
    return sendControlMsg(`🗑️ Deleted ${onlyOld ? 'old versions of ' : ''}*${nickname}*.`);
  }

  if (cmd === '#dnd' && fullAuth) {
    const sub = (args[0] || '').toLowerCase();
    const name = args.slice(1).join(' ').trim();
    if (!['add', 'remove'].includes(sub) || !name) return sendControlMsg('Usage: `#dnd add|remove <Name>`');
    const tracker = await reminders.loadTracker();
    const rec = tracker.find((t) => t.name.toLowerCase() === name.toLowerCase()) || {
      name, count: 0, lastDate: '', step: 0, dnd: false, mode: 'NORMAL',
    };
    rec.dnd = sub === 'add';
    await reminders.saveTrackerEntry(rec);
    return sendControlMsg(`🔕 No-DM for *${rec.name}*: *${rec.dnd ? 'ON' : 'OFF'}*.`);
  }


  if (cmd === '#track_members' && fullAuth) {
    const urlIdx = args.findIndex((a) => a.includes('docs.google.com/spreadsheets'));
    const customSheetUrl = urlIdx >= 0 ? args[urlIdx] : '';
    const query = (urlIdx >= 0 ? args.slice(0, urlIdx) : args).join(' ');
    await memberTracker.startTrackingGroup({ sock, query, customSheetUrl, sendControlMsg });
    return;
  }

  if (cmd === '#untrack_members' && fullAuth) {
    await memberTracker.untrackGroup({ query: args.join(' '), sendControlMsg });
    return;
  }








  if (cmd === '#track_notify' && fullAuth) {
    const toggle = (args[args.length - 1] || '').toLowerCase();
    if (!['on', 'off'].includes(toggle) || args.length < 2) {
      return sendControlMsg('Usage: `#track_notify <group_keyword> <on|off>`');
    }
    const query = args.slice(0, -1).join(' ');
    await memberTracker.toggleNotify({ query, enabled: toggle === 'on', sendControlMsg });
    return;
  }

  if (cmd === '#dm_group' && fullAuth) {
    await groupBroadcast.startGroupDMFlow({ sock, chatJid, query: args.join(' '), sendControlMsg });
    return;
  }

}

module.exports = { processIncomingMessage, handleQuoteReply };

