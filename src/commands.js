const { MASTER_SHEET_ID, formatISTTimestamp } = require('./config');
const google = require('./google');
const { state, registerMember, deletePendingPrompt } = require('./state');
const gita = require('./categories/gitaAttendance');
const reminders = require('./reminders');
const groupBroadcast = require('./groupBroadcast');
const memberTracker = require('./memberTracker');
const { generateTauntOption } = require('./ai');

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

module.exports = { handleQuoteReply };
