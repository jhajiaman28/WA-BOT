const fs = require('fs');
const crypto = require('crypto');
const NodeCache = require('node-cache');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  DisconnectReason,
  getAggregateVotesInPollMessage,
  decryptPollVote,
  jidNormalizedUser,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const QRCode = require('qrcode');
const { AUTH_DIR, normalizePhone } = require('./config');
const db = require('./db');
const google = require('./google');
const { state } = require('./state');
const { processIncomingMessage } = require('./commands');
const gita = require('./categories/gitaAttendance');
const memberTracker = require('./memberTracker');
const quiz = require('./quiz');
const outreachMaster = require('./outreachMaster');
const telegram = require('./telegram');

let sock = null;
let latestQRDataUrl = null;
let isConnected = false;
let hasSentBootNotice = false;
let hasRestoredLegacyAuth = false;
let reconnectTimer = null;

const groupCache = new NodeCache({ stdTTL: 600, useClones: false });
const msgRetryCounterCache = new NodeCache({ stdTTL: 600, useClones: false });
const dispatchQueue = [];
let dispatching = false;
const logger = pino({ level: 'silent' });

function trackSentMsgId(id) {
  if (!id) return;
  state.sentMsgIds.add(id);
  if (state.sentMsgIds.size > 2000) {
    const oldest = state.sentMsgIds.values().next().value;
    if (oldest) state.sentMsgIds.delete(oldest);
  }
}

function enqueuePoll(taskFn) {
  dispatchQueue.push(taskFn);
  if (!dispatching) runDispatchQueue();
}

async function runDispatchQueue() {
  dispatching = true;
  while (dispatchQueue.length) {
    if (state.settings.EMERGENCY_STOP === 'TRUE') {
      dispatchQueue.length = 0;
      break;
    }
    const fn = dispatchQueue.shift();
    try {
      await fn();
    } catch (e) {
      console.error('[DISPATCH] Queue error:', e.message);
      await telegram.sendAdminAlert(`<b>Dispatch Error:</b> <code>${e.message}</code>`).catch(() => {});
    }
    if (dispatchQueue.length) {
      const delay = 3000 + Math.floor(Math.random() * 4000);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  dispatching = false;
}

async function sendGroupMentionText(groupJid, text, mentions = []) {
  if (!sock || !groupJid || !isConnected) return null;
  const sent = await sock.sendMessage(groupJid, { text, mentions });
  if (sent?.key?.id) {
    trackSentMsgId(sent.key.id);
    await db.saveSentMessage(sent.key, sent.message);
  }
  return sent;
}

async function sendGroupText(groupJid, text) {
  if (!sock || !groupJid || !isConnected) return null;
  const sent = await sock.sendMessage(groupJid, { text });
  if (sent?.key?.id) {
    trackSentMsgId(sent.key.id);
    await db.saveSentMessage(sent.key, sent.message);
  }
  return sent;
}

async function deleteControlMsg(msgKey) {
  const jid = state.settings.CONTROL_GROUP_JID;
  if (!sock || !jid || !isConnected || !msgKey) return false;
  try {
    await sock.sendMessage(jid, { delete: msgKey });
    return true;
  } catch {
    return false;
  }
}

async function editControlMsg(msgKey, newText) {
  const jid = state.settings.CONTROL_GROUP_JID;
  if (!sock || !jid || !isConnected) return false;
  try {
    await sock.sendMessage(jid, { text: newText, edit: msgKey });
    return true;
  } catch {
    return false;
  }
}

async function sendDM(targetJid, text) {
  if (!sock || !targetJid || !isConnected) return false;
  try {
    const sent = await sock.sendMessage(targetJid, { text });
    if (sent?.key?.id) {
      trackSentMsgId(sent.key.id);
      await db.saveSentMessage(sent.key, sent.message);
    }
    return Boolean(sent?.key?.id);
  } catch (err) {
    console.error('[sendDM]', err.message);
    return false;
  }
}

async function sendControlMsg(text) {
  // Route operational notifications to Telegram first; fall back to WA Test Sandbox if Telegram isn't configured
  if (telegram.isTelegramConfigured()) {
    await telegram.sendAdminAlert(text);
    return null;
  }
  const jid = state.settings.CONTROL_GROUP_JID;
  if (!sock || !jid || !isConnected) return null;
  const sent = await sock.sendMessage(jid, { text });
  if (sent?.key?.id) {
    trackSentMsgId(sent.key.id);
    await db.saveSentMessage(sent.key, sent.message);
  }
  return sent;
}

async function sendPoll(groupJid, { question, options, selectableCount = 1 }) {
  if (!sock || !isConnected) {
    console.error('[DISPATCH] sendPoll aborted: WhatsApp socket not connected.');
    return null;
  }
  const sent = await sock.sendMessage(groupJid, {
    poll: { name: question, values: options, selectableCount },
  });
  if (sent?.key?.id) {
    trackSentMsgId(sent.key.id);
    await db.saveSentMessage(sent.key, sent.message);
  }
  return sent;
}

function buildFallbackPollMsg(poll) {
  return {
    pollCreationMessageV3: {
      options: poll.options.map((o) => ({ optionName: o })),
    },
    ...(poll.secret ? { messageContextInfo: { messageSecret: Buffer.from(poll.secret, 'base64') } } : {}),
  };
}

function tryDecryptVote(pu, msg, poll) {
  const creators = [...new Set([
    pu.pollCreationMessageKey?.participant,
    sock.user?.id,
    sock.user?.lid,
  ].filter(Boolean).map((j) => jidNormalizedUser(j)))];

  const voters = [...new Set([
    msg.key.fromMe ? sock.user?.id : null,
    msg.key.fromMe ? sock.user?.lid : null,
    msg.key.participant,
    msg.key.participantAlt,
    msg.key.remoteJid,
  ].filter(Boolean).map((j) => jidNormalizedUser(j)))];

  const encKey = Buffer.from(poll.secret, 'base64');
  const pollMsgId = pu.pollCreationMessageKey?.id;

  for (const creatorJid of creators) {
    for (const voterJid of voters) {
      try {
        const decrypted = decryptPollVote(pu.vote, {
          pollCreatorJid: creatorJid,
          pollMsgId,
          pollEncKey: encKey,
          voterJid,
        });
        return { decrypted, voterJid };
      } catch {
        // try next JID combination
      }
    }
  }
  throw new Error('Could not decrypt vote with any JID combination');
}

function harvestLidFromMessage(msg) {
  const key = msg?.key || {};
  const chatJid = key.remoteJid || '';
  const candidates = [
    [key.participant, key.participantAlt || key.participantPn || key.senderPn],
    [key.remoteJid, key.remoteJidAlt || key.senderPn],
  ];
  for (const [a, b] of candidates) {
    if (a && b) {
      if (String(a).includes('@lid') && String(b).includes('@s.whatsapp.net')) {
        db.upsertLidMap(a, b, msg.pushName || '', chatJid).catch(() => {});
      } else if (String(b).includes('@lid') && String(a).includes('@s.whatsapp.net')) {
        db.upsertLidMap(b, a, msg.pushName || '', chatJid).catch(() => {});
      }
    } else if (a && String(a).includes('@lid') && msg.pushName) {
      db.upsertLidMap(a, '', msg.pushName, chatJid).catch(() => {});
    }
  }
}

function cleanupSocket() {
  if (sock) {
    try { sock.ev.removeAllListeners(); } catch {}
    try { sock.end(undefined); } catch {}
    sock = null;
  }
}

async function startWhatsApp() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  cleanupSocket();

  let authState;
  let saveCreds;

  if (db.isDbReady()) {
    const pgAuth = await db.usePostgresAuthState('primary');
    authState = {
      creds: pgAuth.state.creds,
      keys: makeCacheableSignalKeyStore(pgAuth.state.keys, logger),
    };
    saveCreds = pgAuth.saveCreds;
  } else {
    // Legacy fallback ONLY on cold boot (never overwrite live keys on 50-min reconnects)
    if (!hasRestoredLegacyAuth) {
      await google.restoreAuthFromDrive();
      hasRestoredLegacyAuth = true;
    }
    const fileAuth = await useMultiFileAuthState(AUTH_DIR);
    authState = {
      creds: fileAuth.state.creds,
      keys: makeCacheableSignalKeyStore(fileAuth.state.keys, logger),
    };
    saveCreds = async () => {
      await fileAuth.saveCreds();
      google.scheduleAuthSyncToDrive();
    };
  }

  const { version } = await fetchLatestBaileysVersion();
  console.log(`[SOCKET] Connecting Baileys v${version.join('.')} (auth=${db.isDbReady() ? 'supabase-pg' : 'legacy-sheet'})...`);

  sock = makeWASocket({
    version,
    auth: authState,
    logger,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    msgRetryCounterCache,
    cachedGroupMetadata: async (jid) => {
      const cached = groupCache.get(jid);
      if (cached) return cached;
      try {
        const meta = await sock.groupMetadata(jid);
        if (meta) groupCache.set(jid, meta);
        return meta;
      } catch {
        return undefined;
      }
    },
    getMessage: async (key) => {
      const saved = await db.getSentMessage(key);
      if (saved) return saved;
      const activePoll = state.activePolls.get(key.id);
      if (activePoll) return buildFallbackPollMsg(activePoll);
      return undefined;
    },
  });

  sock.ev.on('creds.update', async () => {
    await saveCreds();
  });

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      latestQRDataUrl = await QRCode.toDataURL(qr);
      console.log('[SOCKET] Fresh QR generated.');
      await telegram.sendAdminAlert('WhatsApp requires QR login. Send /qr to get the link.').catch(() => {});
    }

    if (connection === 'open') {
      isConnected = true;
      latestQRDataUrl = null;
      console.log('[SOCKET] WhatsApp Connected.');

      // Cold-boot-only notice (no 50-minute WhatsApp spam!)
      if (!hasSentBootNotice) {
        hasSentBootNotice = true;
        await telegram.sendAdminAlert(
          `<b>WA-BOT v2 Online</b>\nAuth: <code>${db.isDbReady() ? 'Supabase PostgreSQL' : 'Legacy Sheet'}</code>\nLID Map: <b>${db.getLidCount()}</b> entries`
        ).catch(() => {});
      }

      setTimeout(() => {
        if (state.settings.EMERGENCY_STOP !== 'TRUE' && isConnected) {
          memberTracker.syncOfflineChanges(sock).catch(console.error);
        }
      }, 8000);
    }

    if (connection === 'close') {
      isConnected = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      console.log(`[SOCKET] Disconnected (code=${code || 'unknown'}).`);
      if (code !== DisconnectReason.loggedOut) {
        reconnectTimer = setTimeout(() => startWhatsApp().catch(console.error), 5000);
      } else {
        console.error('[SOCKET] Logged out. Clearing stale auth & generating fresh QR...');
        if (db.isDbReady()) {
          await db.clearPostgresAuth('primary');
        } else {
          fs.rmSync(AUTH_DIR, { recursive: true, force: true });
          await google.clearAuthInSheet();
        }
        await telegram.sendAdminAlert('<b>WhatsApp Logged Out.</b> Cleared stale session — send /qr to re-link.').catch(() => {});
        reconnectTimer = setTimeout(() => startWhatsApp().catch(console.error), 3000);
      }
    }
  });

  sock.ev.on('groups.update', (updates) => {
    for (const u of updates || []) {
      if (u.id) groupCache.del(u.id);
    }
  });

  sock.ev.on('contacts.upsert', (contacts) => {
    for (const c of contacts || []) {
      const name = c.notify || c.name || c.verifiedName;
      if (c.id && name) state.contacts.set(jidNormalizedUser(c.id), name);
      if (c.lid && c.id && String(c.id).includes('@s.whatsapp.net')) {
        db.upsertLidMap(c.lid, c.id, name || '', 'contacts.upsert').catch(() => {});
      } else if (c.id && String(c.id).includes('@lid') && c.phoneNumber) {
        db.upsertLidMap(c.id, c.phoneNumber, name || '', 'contacts.upsert').catch(() => {});
      }
    }
  });

  sock.ev.on('contacts.update', (contacts) => {
    for (const c of contacts || []) {
      const name = c.notify || c.name || c.verifiedName;
      if (c.id && name) state.contacts.set(jidNormalizedUser(c.id), name);
      if (c.lid && c.id && String(c.id).includes('@s.whatsapp.net')) {
        db.upsertLidMap(c.lid, c.id, name || '', 'contacts.update').catch(() => {});
      } else if (c.id && String(c.id).includes('@lid') && c.phoneNumber) {
        db.upsertLidMap(c.id, c.phoneNumber, name || '', 'contacts.update').catch(() => {});
      }
    }
  });

  sock.ev.on('messaging-history.set', async ({ messages }) => {
    for (const msg of messages || []) {
      harvestLidFromMessage(msg);
      if (msg.message?.pollUpdateMessage && state.activePolls.has(msg.message.pollUpdateMessage.pollCreationMessageKey?.id)) {
        sock.ev.emit('messages.upsert', { messages: [msg], type: 'append' });
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages }) => {
    for (const msg of messages) {
      try {
        if (!msg.message) continue;
        harvestLidFromMessage(msg);

        if (msg.message.pollCreationMessage || msg.message.pollCreationMessageV3) {
          await db.saveSentMessage(msg.key, msg.message);
        }

        if (msg.message.pollUpdateMessage) {
          if (state.settings.EMERGENCY_STOP === 'TRUE') continue;
          const pu = msg.message.pollUpdateMessage;
          const pollId = pu.pollCreationMessageKey?.id;

          const poll = state.activePolls.get(pollId);
          if (poll && poll.secret) {
            const { decrypted, voterJid } = tryDecryptVote(pu, msg, poll);
            const selectedHashes = (decrypted?.selectedOptions || []).map((b) => Buffer.from(b).toString('hex'));
            const selectedNames = poll.options.filter((opt) =>
              selectedHashes.includes(crypto.createHash('sha256').update(opt).digest('hex'))
            );
            const finalOpts = selectedNames.length ? selectedNames : ['__UNVOTE__'];
            await gita.handleVote({ poll, voterJid, pushName: msg.pushName || '', selectedOptions: finalOpts, sendControlMsg });
          }
          continue;
        }

        if (state.sentMsgIds.has(msg.key.id)) continue;

        const inner = msg.message.ephemeralMessage?.message
          || msg.message.deviceSentMessage?.message
          || msg.message.viewOnceMessage?.message
          || msg.message;
        const text = inner.conversation
          || inner.extendedTextMessage?.text
          || inner.editedMessage?.message?.protocolMessage?.editedMessage?.conversation
          || '';
        const chatJid = msg.key.remoteJid;
        if (!text) continue;

        const senderJid = jidNormalizedUser(msg.key.fromMe ? sock.user?.id : (msg.key.participant || chatJid));
        const quotedId = inner.extendedTextMessage?.contextInfo?.stanzaId || msg.message.extendedTextMessage?.contextInfo?.stanzaId || null;

        // Structured logging for all 3 control groups
        const pollCtrlJid = quiz.getPollControlJid?.();
        const outreachCtrlJid = outreachMaster.getOutreachControlJid?.();
        if (chatJid === state.settings.CONTROL_GROUP_JID) {
          console.log('[CMD:Sandbox]', { fromMe: msg.key.fromMe, text: text.slice(0, 50) });
        } else if (outreachCtrlJid && chatJid === outreachCtrlJid) {
          console.log('[CMD:Outreach]', { fromMe: msg.key.fromMe, text: text.slice(0, 50) });
        } else if (pollCtrlJid && chatJid === pollCtrlJid) {
          console.log('[CMD:PollCtrl]', { fromMe: msg.key.fromMe, text: text.slice(0, 50) });
          await quiz.handleIncoming({
            sock,
            chatJid,
            senderJid,
            text,
            globalEmergencyStop: state.settings.EMERGENCY_STOP === 'TRUE',
          });
          continue;
        }

        await processIncomingMessage({
          sock,
          chatJid,
          senderJid,
          text,
          quotedId,
          sendControlMsg,
          sendPoll,
          enqueuePoll,
          sendDM,
          editControlMsg,
          deleteControlMsg,
          sendGroupMentionText,
        });
      } catch (err) {
        console.error('[WA Message Error]', err.message);
        await telegram.sendAdminAlert(`<b>WA Message Error:</b> <code>${err.message}</code>`).catch(() => {});
      }
    }
  });

  sock.ev.on('messages.update', async (updates) => {
    for (const { key, update } of updates) {
      try {
        if (update.pollUpdates) {
          if (state.settings.EMERGENCY_STOP === 'TRUE') continue;
          if (key.id === state.settings.OUTREACH_AVAIL_POLL_ID) {
            const pollMsg = await db.getSentMessage(key);
            const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
            const agg = getAggregateVotesInPollMessage({
              message: pollMsg || { pollCreationMessageV3: { options: days.map((o) => ({ optionName: o })) } },
              pollUpdates: update.pollUpdates,
            });
            for (const u of update.pollUpdates) {
              const rawVoter = u.pollUpdateMessageKey?.fromMe
                ? sock.user?.id
                : (u.pollUpdateMessageKey?.participant || u.pollUpdateMessageKey?.remoteJid);
              const voterJid = jidNormalizedUser(rawVoter);
              const voterPhone = normalizePhone(voterJid);
              const pickedDays = agg.filter((a) =>
                a.voters.some((v) => v === voterJid || (voterPhone && normalizePhone(v) === voterPhone))
              ).map((a) => a.name);
              if (pickedDays.length) {
                await outreachMaster.handleAvailabilityVote({ voterJid, pushName: '', selectedOptions: pickedDays });
              }
            }
            continue;
          }

          const poll = state.activePolls.get(key.id);
          if (!poll) continue;
          const pollMsg = await db.getSentMessage(key);
          const agg = getAggregateVotesInPollMessage({
            message: pollMsg || buildFallbackPollMsg(poll),
            pollUpdates: update.pollUpdates,
          });

          for (const u of update.pollUpdates) {
            const rawVoter = u.pollUpdateMessageKey?.fromMe
              ? sock.user?.id
              : (u.pollUpdateMessageKey?.participant || u.pollUpdateMessageKey?.remoteJid);
            const voterJid = jidNormalizedUser(rawVoter);
            const voterPhone = normalizePhone(voterJid);
            const votedOption = agg.find((a) =>
              a.voters.some((v) => v === voterJid || (voterPhone && normalizePhone(v) === voterPhone))
            )?.name;
            if (votedOption) {
              await gita.handleVote({ poll, voterJid, pushName: '', selectedOptions: [votedOption], sendControlMsg });
            }
          }
        }
      } catch (err) {
        console.error('[WA Update Error]', err.message);
      }
    }
  });

  sock.ev.on('group-participants.update', async ({ id, participants, action }) => {
    try {
      if (id) groupCache.del(id);
      if (state.settings.EMERGENCY_STOP !== 'TRUE') {
        await memberTracker.handleParticipantEvent({ groupJid: id, participants, action, sendControlMsg, sock });
        await outreachMaster.checkKeywordGroupDiscovery({
          sock,
          groupJid: id,
          sendNotice: (t) => sendGroupText(outreachMaster.getOutreachControlJid(), t),
        });
      }
      const binding = state.bindings.find((b) => b.groupJid === id && b.trackJoins);
      if (!binding) return;

      for (const p of participants) {
        if (action === 'add') {
          const msg = await sendControlMsg(
            `👋 *New Member Joined* *${binding.groupName}* (\`${p}\`).\nQuote-reply with their official short name to add alphabetically to *${binding.targetTab}*, or reply *Skip*.`
          );
          if (msg?.key?.id) {
            const isLid = p.endsWith('@lid');
            state.pendingPrompts.set(msg.key.id, {
              type: 'CONFIRM_JOIN',
              binding,
              phoneJid: isLid ? '' : p,
              lid: isLid ? p : '',
            });
          }
        } else if (action === 'remove' || action === 'leave') {
          const existing = state.members.find((m) => m.groupKey === binding.bindKey && (m.phoneJid === p || m.lid === p));
          const memberName = existing?.officialName || p;
          const msg = await sendControlMsg(
            `🚪 *Member ${action === 'remove' ? 'Removed' : 'Left'}* *${binding.groupName}*: *${memberName}*.\nQuote-reply *Yes* to confirm exit log or *No* to skip.`
          );
          if (msg?.key?.id) {
            state.pendingPrompts.set(msg.key.id, {
              type: 'CONFIRM_EXIT',
              groupName: binding.groupName,
              groupJid: id,
              memberName,
              phoneJid: p,
              action,
            });
          }
        }
      }
    } catch (err) {
      console.error('[WA Group Update Error]', err.message);
    }
  });
}

function stopWhatsApp() {
  isConnected = false;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  cleanupSocket();
}

module.exports = {
  startWhatsApp,
  stopWhatsApp,
  sendGroupText,
  sendGroupMentionText,
  sendControlMsg,
  editControlMsg,
  deleteControlMsg,
  sendDM,
  sendPoll,
  enqueuePoll,
  getSock: () => sock,
  getStatus: () => ({ isConnected, latestQRDataUrl }),
};

