const crypto = require('crypto');
const NodeCache = require('node-cache');
const {
  default: makeWASocket,
  makeCacheableSignalKeyStore,
  DisconnectReason,
  getAggregateVotesInPollMessage,
  decryptPollVote,
  jidNormalizedUser,
  Browsers,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const QRCode = require('qrcode');
const { normalizePhone } = require('./config');
const { unwrapBaileysMessage, extractBaileysText } = require('./utils');
const db = require('./db');
const google = require('./google');
const { state , setPendingPrompt } = require('./state');
const { handleQuoteReply } = require('./commands');
const { isAuthorized } = require('./state');
const gita = require('./categories/gitaAttendance');
const memberTracker = require('./memberTracker');
const quiz = require('./quiz');
const outreachMaster = require('./outreachMaster');
const telegram = require('./telegram');

let sock = null;
let latestQRDataUrl = null;
let isConnected = false;
let hasSentBootNotice = false;
let hasSentQrAlert = false;
let reconnectTimer = null;
let reconnectAttempts = 0;
let consecutive405 = 0;
let lastDisconnectCode = null;
let reconnectPaused = false;
let lastKnownVersion = [2, 3000, 1043857760];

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

async function sendGitaControlMsg(text) {
  if (telegram.isTelegramConfigured()) {
    return telegram.sendTopicAlert('gita', telegram.waToTgHtml(text));
  }
  return sendControlMsg(text);
}

async function sendControlMsg(text) {
  // Route operational notifications to Telegram first; fall back to WA Test Sandbox if Telegram isn't configured
  if (telegram.isTelegramConfigured()) {
    return telegram.sendAdminAlert(text);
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
  const meId = sock.user?.id || sock.authState?.creds?.me?.id;
  const meLid = sock.user?.lid || sock.authState?.creds?.me?.lid;
  const myPhone = normalizePhone(meId);
  const knownMyLids = myPhone
    ? state.members.filter((m) => m.lid && normalizePhone(m.phoneJid) === myPhone).map((m) => m.lid)
    : [];

  const creators = [...new Set([
    pu.pollCreationMessageKey?.participant,
    meId,
    meLid,
    ...knownMyLids,
  ].filter(Boolean).map((j) => jidNormalizedUser(j)))];

  const voters = [...new Set([
    msg.key.fromMe ? meId : null,
    msg.key.fromMe ? meLid : null,
    ...(msg.key.fromMe ? knownMyLids : []),
    msg.key.participant,
    msg.key.participantAlt,
    msg.participant,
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

function scheduleReconnect(baseDelayMs = 15000) {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectAttempts += 1;
  const delay = Math.min(180000, baseDelayMs * Math.pow(2, Math.min(reconnectAttempts - 1, 4)));
  console.log(`[SOCKET] Scheduling reconnect #${reconnectAttempts} in ${Math.round(delay / 1000)}s...`);
  reconnectTimer = setTimeout(() => {
    startWhatsApp().catch((err) => {
      console.error('[SOCKET] Unexpected startWhatsApp error:', err?.message || err);
      scheduleReconnect(15000);
    });
  }, delay);
}

async function resolveWaVersion() {
  // 1. Live WA Web client_revision from web.whatsapp.com/sw.js (avoids 405 client_too_old)
  if (typeof fetchLatestWaWebVersion === 'function') {
    try {
      const live = await Promise.race([
        fetchLatestWaWebVersion({}),
        new Promise((_, rej) => setTimeout(() => rej(new Error('wa-web timeout')), 8000)),
      ]);
      if (Array.isArray(live?.version) && live.version.length === 3 && !live.error) {
        lastKnownVersion = live.version;
        return { version: live.version, source: 'wa-web-live' };
      }
    } catch (e) {
      console.warn(`[SOCKET] fetchLatestWaWebVersion fallback: ${e?.message}`);
    }
  }
  // 2. Baileys repo latest version
  try {
    const repo = await Promise.race([
      fetchLatestBaileysVersion(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('baileys-ver timeout')), 8000)),
    ]);
    if (Array.isArray(repo?.version) && repo.version.length === 3) {
      lastKnownVersion = repo.version;
      return { version: repo.version, source: 'baileys-repo' };
    }
  } catch (e) {
    console.warn(`[SOCKET] fetchLatestBaileysVersion fallback: ${e?.message}`);
  }
  return { version: lastKnownVersion, source: 'cached' };
}

async function startWhatsApp({ manual = false } = {}) {
  if (String(process.env.WA_CONNECT || 'true').toLowerCase() === 'false') {
    console.log('[SOCKET] WA_CONNECT=false — WhatsApp connection disabled (staging mode).');
    return;
  }
  if (manual) {
    reconnectAttempts = 0;
    consecutive405 = 0;
    reconnectPaused = false;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  cleanupSocket();

  let authState;
  let saveCreds;

  try {
    if (!db.isDbReady()) {
      throw new Error('Supabase PostgreSQL (DATABASE_URL) is required for WhatsApp auth.');
    }
    const pgAuth = await db.usePostgresAuthState('primary');
    authState = {
      creds: pgAuth.state.creds,
      keys: makeCacheableSignalKeyStore(pgAuth.state.keys, logger),
    };
    saveCreds = pgAuth.saveCreds;
  } catch (err) {
    console.error('[SOCKET] Auth load failed:', err?.message || err);
    scheduleReconnect(15000);
    return;
  }

  const { version, source } = await resolveWaVersion();
  console.log(`[SOCKET] Connecting Baileys v${version.join('.')} (${source}, auth=supabase-pg)...`);

  sock = makeWASocket({
    version,
    browser: Browsers.macOS('Chrome'),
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
      if (!hasSentQrAlert) {
        hasSentQrAlert = true;
        await telegram.sendAdminAlert('WhatsApp requires QR login. Send /qr to get the link.').catch(() => {});
      }
    }

    if (connection === 'open') {
      isConnected = true;
      latestQRDataUrl = null;
      hasSentQrAlert = false;
      reconnectAttempts = 0;
      consecutive405 = 0;
      lastDisconnectCode = null;
      reconnectPaused = false;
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
      lastDisconnectCode = code || lastDisconnect?.error?.message || 'unknown';
      console.log(`[SOCKET] Disconnected (code=${lastDisconnectCode}).`);

      if (code === 405) {
        consecutive405 += 1;
        if (consecutive405 >= 5) {
          reconnectPaused = true;
          console.error('[SOCKET] 5 consecutive 405 rejections — pausing auto-reconnect to protect WhatsApp account.');
          await telegram.sendAdminAlert(
            '<b>WhatsApp paused after 5x error 405</b> to protect your account from rapid reconnects.\nSend /reconnect to retry, or /reset_auth to clear session &amp; scan a fresh QR.'
          ).catch(() => {});
          return;
        }
        scheduleReconnect(20000);
        return;
      }

      consecutive405 = 0;
      if (code !== DisconnectReason.loggedOut) {
        scheduleReconnect(10000);
      } else {
        console.error('[SOCKET] Logged out. Clearing stale auth & generating fresh QR...');
        if (db.isDbReady()) {
          await db.clearPostgresAuth('primary');
        } else {
          // Supabase pg-auth only; no local auth dir to remove
        }
        await telegram.sendAdminAlert('<b>WhatsApp Logged Out.</b> Cleared stale session — send /qr to re-link.').catch(() => {});
        scheduleReconnect(5000);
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

        const inner = unwrapBaileysMessage(msg.message);
        const rxChat = msg.key?.remoteJid || '';
        const isAudienceChat = rxChat === '120363410303663627@g.us' || rxChat === '120363405207081489@g.us';
        if (rxChat.endsWith('@g.us') && !isAudienceChat && !state.sentMsgIds.has(msg.key.id)) {
          const rawKeys = Object.keys(msg.message || {}).join(',');
          const innerKeys = Object.keys(inner || {}).join(',');
          console.log(`[RX-GROUP] chat=${rxChat} id=${msg.key.id} fromMe=${Boolean(msg.key.fromMe)} raw=[${rawKeys}] inner=[${innerKeys}]`);
        }


        if (inner.pollCreationMessage || inner.pollCreationMessageV3) {
          await db.saveSentMessage(msg.key, inner);
        }


        if (inner.reactionMessage) {
          if (state.settings.EMERGENCY_STOP !== 'TRUE') {
            const rx = inner.reactionMessage;
            const targetChat = rx.key?.remoteJid || msg.key.remoteJid;
            const targetId = rx.key?.id;
            const emoji = rx.text || '';
            const reviewerJid = msg.key.fromMe ? (sock.user?.id || '') : (msg.key.participant || msg.key.remoteJid || '');
            const reviewerName = msg.pushName || db.getNameForLid(reviewerJid) || reviewerJid.split('@')[0] || 'Reviewer';
            if (targetChat && targetId && emoji) {
              await quiz.handlePipelineReaction({
                chatJid: targetChat,
                targetMsgId: targetId,
                emoji,
                reviewerName,
                sendPollAlert: (html) => telegram.sendTopicAlert('poll', html),
              });
            }
          }
          continue;
        }

        if (inner.pollUpdateMessage) {
          if (state.settings.EMERGENCY_STOP === 'TRUE') continue;
          const pu = inner.pollUpdateMessage;
          const pollId = pu.pollCreationMessageKey?.id;

          const activeOutreachPoll = state.activePolls.get(pollId);
          if (pollId && (pollId === state.settings.OUTREACH_AVAIL_POLL_ID || activeOutreachPoll?.category === 'outreach_avail')) {
            let savedOpts = activeOutreachPoll?.options || ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
            if (!activeOutreachPoll?.options?.length) {
              try {
                const parsed = JSON.parse(state.settings.OUTREACH_AVAIL_OPTIONS || '[]');
                if (Array.isArray(parsed) && parsed.length) savedOpts = parsed;
              } catch {}
            }
            const secret = activeOutreachPoll?.secret || state.settings.OUTREACH_AVAIL_POLL_SECRET;
            if (secret) {
              try {
                const { decrypted, voterJid } = tryDecryptVote(pu, msg, { secret, options: savedOpts });
                const selectedHashes = (decrypted?.selectedOptions || []).map((b) => Buffer.from(b).toString('hex'));
                const pickedDays = savedOpts.filter((opt) =>
                  selectedHashes.includes(crypto.createHash('sha256').update(opt).digest('hex'))
                );
                await outreachMaster.handleAvailabilityVote({
                  voterJid,
                  pushName: msg.pushName || '',
                  selectedOptions: pickedDays,
                  sendGroupMentionText,
                  sendNotice: (t) => telegram.sendTopicAlert('outreach', t),
                });
              } catch (e) {
                console.warn('[Outreach Vote Decrypt Skip]', e.message);
              }
            }
            continue;
          }

          const poll = state.activePolls.get(pollId);
          if (poll && poll.secret) {
            try {
              const { decrypted, voterJid } = tryDecryptVote(pu, msg, poll);
              const selectedHashes = (decrypted?.selectedOptions || []).map((b) => Buffer.from(b).toString('hex'));
              const selectedNames = poll.options.filter((opt) =>
                selectedHashes.includes(crypto.createHash('sha256').update(opt).digest('hex'))
              );
              const finalOpts = selectedNames.length ? selectedNames : ['__UNVOTE__'];
              const resolvedPhone = voterJid.includes('@lid') ? db.getPhoneForLid(voterJid) : '';
              const resolvedName = msg.pushName || (voterJid.includes('@lid') ? db.getNameForLid(voterJid) : '');
              await gita.handleVote({
                poll,
                voterJid,
                resolvedPhone,
                pushName: resolvedName,
                selectedOptions: finalOpts,
                sendControlMsg: sendGitaControlMsg,
              });
            } catch (e) {
              console.warn('[Gita Vote Decrypt Skip]', e.message);
            }
            continue;
          }

          const quizPoll = await db.getQuizActivePoll(pollId);
          if (quizPoll && quizPoll.secret) {
            try {
              const { decrypted, voterJid } = tryDecryptVote(pu, msg, quizPoll);
              const selectedHashes = (decrypted?.selectedOptions || []).map((b) => Buffer.from(b).toString('hex'));
              const selectedNames = (quizPoll.options || []).filter((opt) =>
                selectedHashes.includes(crypto.createHash('sha256').update(opt).digest('hex'))
              );
              const finalOpts = selectedNames.length ? selectedNames : ['__UNVOTE__'];
              const resolvedPhone = voterJid.includes('@lid') ? db.getPhoneForLid(voterJid) : '';
              await quiz.handleQuizVote({
                poll: quizPoll,
                voterJid,
                resolvedPhone,
                pushName: msg.pushName || '',
                selectedOptions: finalOpts,
              });
            } catch (e) {
              console.warn('[Quiz Vote Decrypt Skip]', e.message);
            }
          }
          continue;
        }

        if (state.sentMsgIds.has(msg.key.id)) continue;

        const text = extractBaileysText(inner);
        const chatJid = msg.key.remoteJid;
        if (!text) continue;

        const senderJid = jidNormalizedUser(msg.key.fromMe ? sock.user?.id : (msg.key.participant || chatJid));
        const quotedId = inner.extendedTextMessage?.contextInfo?.stanzaId
          || inner.imageMessage?.contextInfo?.stanzaId
          || inner.videoMessage?.contextInfo?.stanzaId
          || inner.documentMessage?.contextInfo?.stanzaId
          || msg.message.extendedTextMessage?.contextInfo?.stanzaId
          || null;

        // Structured logging for all 3 control groups
        const callersJid = outreachMaster.getCallersGroupJid?.();
        const isExplicitUnavail = /^#(unavailable|cantcall)\b/i.test(text.trim());
        const isNaturalUnavail = !isExplicitUnavail && text.length <= 140 && (
          /\b(unavailable|not available|can'?t call|cannot call|won'?t be able to call)\b/i.test(text)
          || /(?:nahi|nhi|naa)\s+(?:kar|ho)\s*(?:paunga|paungi|payega|payegi|paayega|paayegi|sakta|sakti)/i.test(text)
          || /(?:call|calling)\s+(?:nahi|nhi)\s+(?:kar|ho)/i.test(text)
          || /(?:aaj|today).*(?:busy|free nahi|available nahi|out of station|travel|exam|tabiyat|sick)/i.test(text)
        );
        if (callersJid && chatJid === callersJid && (isExplicitUnavail || isNaturalUnavail)) {
          if (state.settings.EMERGENCY_STOP !== 'TRUE') {
            const proposal = await outreachMaster.buildUnavailableProposal({ senderJid });
            if (proposal && proposal.pendingCount > 0) {
              await telegram.proposeCallerReassignment(proposal);
              await sendGroupText(chatJid, `Noted, *${proposal.callerName}*. Sent a reassignment request to admin.`);
            } else if (proposal && isExplicitUnavail) {
              await sendGroupText(chatJid, `Noted, *${proposal.callerName}* — you have no pending calls left today.`);
            }
          }
          if (isExplicitUnavail) continue;
        }

        const handledPipeline = await quiz.handlePipelineMessage({
          chatJid,
          msgId: msg.key.id,
          senderName: msg.pushName || '',
          text,
          quotedId,
          sendPollAlert: (html) => telegram.sendTopicAlert('poll', html),
        });
        if (handledPipeline) continue;

        if (quotedId && chatJid === state.settings.CONTROL_GROUP_JID && isAuthorized(senderJid, 'CONTROL')) {
          await handleQuoteReply({
            quotedId,
            replyText: text,
            sendControlMsg,
            enqueuePoll,
            sendDM,
            editControlMsg,
            deleteControlMsg,
          });
        }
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
            let days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
            try {
              const savedOpts = JSON.parse(state.settings.OUTREACH_AVAIL_OPTIONS || '[]');
              if (Array.isArray(savedOpts) && savedOpts.length) days = savedOpts;
            } catch {}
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
              {
                await outreachMaster.handleAvailabilityVote({ voterJid, pushName: '', selectedOptions: pickedDays, sendGroupMentionText, sendNotice: (t) => telegram.sendTopicAlert('outreach', t) });
              }
            }
            continue;
          }

          const poll = state.activePolls.get(key.id);
          if (!poll) {
            const quizPoll = await db.getQuizActivePoll(key.id);
            if (!quizPoll) continue;
            const pollMsg = await db.getSentMessage(key);
            const agg = getAggregateVotesInPollMessage({
              message: pollMsg || buildFallbackPollMsg(quizPoll),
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
                const resolvedPhone = voterJid.includes('@lid') ? db.getPhoneForLid(voterJid) : '';
                await quiz.handleQuizVote({
                  poll: quizPoll,
                  voterJid,
                  resolvedPhone,
                  pushName: '',
                  selectedOptions: [votedOption],
                });
              }
            }
            continue;
          }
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
              const resolvedPhone = voterJid.includes('@lid') ? db.getPhoneForLid(voterJid) : '';
              const resolvedName = voterJid.includes('@lid') ? db.getNameForLid(voterJid) : '';
              await gita.handleVote({
                poll,
                voterJid,
                resolvedPhone,
                pushName: resolvedName,
                selectedOptions: [votedOption],
                sendControlMsg: sendGitaControlMsg,
              });
            }
          }
        }
      } catch (err) {
        console.error('[WA Update Error]', err.message);
      }
    }
  });

  sock.ev.on('messages.reaction', async (reactions) => {
    for (const r of reactions) {
      try {
        if (state.settings.EMERGENCY_STOP === 'TRUE') continue;
        const chatJid = r.key?.remoteJid;
        const targetMsgId = r.key?.id;
        const emoji = r.reaction?.text || '';
        if (chatJid && chatJid.endsWith('@g.us')) {
          console.log(`[RX-REACT] event=messages.reaction chat=${chatJid} target=${targetMsgId} emoji=${emoji}`);
        }
        if (!chatJid || !targetMsgId || !emoji) continue;
        const reviewerJid = r.reaction?.key?.participant || r.reaction?.key?.remoteJid || '';
        const reviewerName = db.getNameForLid(reviewerJid) || reviewerJid.split('@')[0] || 'Reviewer';
        await quiz.handlePipelineReaction({
          chatJid,
          targetMsgId,
          emoji,
          reviewerName,
          sendPollAlert: (html) => telegram.sendTopicAlert('poll', html),
        });
      } catch (err) {
        console.error('[WA Reaction Error]', err.message);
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
          sendNotice: (t) => telegram.sendTopicAlert('outreach', t),
        });
      }
      const binding = state.bindings.find((b) => b.groupJid === id && b.trackJoins);
      if (!binding) return;

      for (const p of participants) {
        if (action === 'add') {
          const msg = await sendControlMsg(
            `👋 *New Member Joined* *${binding.groupName}* (\`${p}\`).\nQuote-reply with their official short name to add alphabetically to *${binding.targetTab}*, or reply *Skip*.`
          );
          const isLid = p.endsWith('@lid');
          setPendingPrompt(msg, {
            type: 'CONFIRM_JOIN',
            binding,
            phoneJid: isLid ? '' : p,
            lid: isLid ? p : '',
          });
        } else if (action === 'remove' || action === 'leave') {
          const existing = state.members.find((m) => m.groupKey === binding.bindKey && (m.phoneJid === p || m.lid === p));
          const memberName = existing?.officialName || p;
          const msg = await sendControlMsg(
            `🚪 *Member ${action === 'remove' ? 'Removed' : 'Left'}* *${binding.groupName}*: *${memberName}*.\nQuote-reply *Yes* to confirm exit log or *No* to skip.`
          );
          setPendingPrompt(msg, {
            type: 'CONFIRM_EXIT',
            groupName: binding.groupName,
            groupJid: id,
            memberName,
            phoneJid: p,
            action,
          });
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
  resetAuthAndReconnect: async () => {
    stopWhatsApp();
    if (db.isDbReady()) {
      await db.clearPostgresAuth('primary');
    } else {
      // Supabase pg-auth only; no local auth dir to remove
    }
    hasSentQrAlert = false;
    await startWhatsApp({ manual: true });
  },
  getSock: () => sock,
  getStatus: () => ({ isConnected, latestQRDataUrl, lastDisconnectCode, reconnectAttempts, reconnectPaused }),
};
