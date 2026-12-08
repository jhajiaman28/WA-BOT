const test = require('node:test');
const assert = require('node:assert/strict');

const {
  last10,
  escHtml,
  isSameCalendarDate,
  shortEventLabel,
  buildPrefilledFormUrl,
  FORM_ENTRIES,
  unwrapBaileysMessage,
  extractBaileysText,
} = require('../src/utils');
const { lintPostPackage } = require('../src/quiz/linter');

test('last10 extracts trailing 10 digits', () => {
  assert.equal(last10('+91 98765-43210'), '9876543210');
  assert.equal(last10('919876543210'), '9876543210');
  assert.equal(last10('12345'), '12345');
});

test('escHtml escapes HTML special characters', () => {
  assert.equal(escHtml('<script>"a&b"</script>'), '&lt;script&gt;&quot;a&amp;b&quot;&lt;/script&gt;');
});

test('isSameCalendarDate does not swap DD/MM/YY day and month', () => {
  assert.equal(isSameCalendarDate('06/12/26', '06/12/26'), true);
  assert.equal(isSameCalendarDate('12/06/26', '06/12/26'), false);
  assert.equal(isSameCalendarDate('2026-12-06T10:30:00Z', '06/12/26'), true);
  assert.equal(isSameCalendarDate('2026-06-12T10:30:00Z', '06/12/26'), false);
});

test('shortEventLabel normalizes known event names', () => {
  assert.equal(shortEventLabel('Atal Ghat Priority, Sanjay Van'), 'Atal Ghat Priority');
  assert.equal(shortEventLabel('ReadSpace 01 Nov'), 'ReadSpace');
  assert.equal(shortEventLabel(''), 'General');
});

test('buildPrefilledFormUrl uses real Form ID and entry fields', () => {
  const url = buildPrefilledFormUrl({
    caller: 'Rohan',
    name: 'Test User',
    phone: '9876543210',
    event: 'Atal Ghat Priority',
  });
  assert.ok(url.includes('1FAIpQLSfux-1dgHHAH2NAPxj_lfC6AH1yJsTar6VOQMZAu028I4Y9Zw'));
  assert.ok(url.includes(FORM_ENTRIES.caller));
  assert.ok(url.includes(FORM_ENTRIES.phone));
  assert.ok(!url.includes('entry.1111111111'));
});

test('quiz linter catches missing morning/evening fields cleanly', () => {
  const bad = lintPostPackage({
    Topic: 'Gita Ch 2',
    Question: 'Short?',
    Options_JSON: '["A","B"]',
    Correct_Option: 'A',
  });
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.length >= 2);
});

test('unwrapBaileysMessage unwraps nested deviceSent -> ephemeral -> viewOnceV2 image caption', () => {
  const raw = {
    deviceSentMessage: {
      message: {
        ephemeralMessage: {
          message: {
            viewOnceMessageV2: {
              message: {
                imageMessage: { caption: 'Post 15 caption' },
              },
            },
          },
        },
      },
    },
  };
  const inner = unwrapBaileysMessage(raw);
  assert.equal(extractBaileysText(inner), 'Post 15 caption');
});

test('unwrapBaileysMessage unwraps documentWithCaptionMessage', () => {
  const raw = {
    documentWithCaptionMessage: {
      message: {
        documentMessage: { caption: 'Doc post text' },
      },
    },
  };
  const inner = unwrapBaileysMessage(raw);
  assert.equal(extractBaileysText(inner), 'Doc post text');
});

test('handlePipelineReaction deduplicates concurrent upsert + messages.reaction events', async () => {
  const fs = require('node:fs');
  const { LOCAL_MIRROR_PATH, PIPELINE_GROUPS } = require('../src/quiz/config');
  const quiz = require('../src/quiz');
  const hadMirror = fs.existsSync(LOCAL_MIRROR_PATH);
  const prevMirror = hadMirror ? fs.readFileSync(LOCAL_MIRROR_PATH, 'utf8') : null;
  try {
    const msgId = `TEST_MSG_${Date.now()}`;
    const chatJid = PIPELINE_GROUPS.POST_SELECTION;
    await quiz.handlePipelineMessage({
      chatJid,
      msgId,
      senderName: 'TestSender',
      text: `Unique Test Post ${Date.now()}`,
      quotedId: null,
      sendPollAlert: async () => {},
    });
    const alerts = [];
    await Promise.all([
      quiz.handlePipelineReaction({
        chatJid,
        targetMsgId: msgId,
        emoji: '✅',
        reviewerName: 'Amit kr.maurya',
        sendPollAlert: async (h) => alerts.push(h),
      }),
      quiz.handlePipelineReaction({
        chatJid,
        targetMsgId: msgId,
        emoji: '✅',
        reviewerName: '919876543210',
        sendPollAlert: async (h) => alerts.push(h),
      }),
    ]);
    assert.equal(alerts.length, 1);
  } finally {
    if (hadMirror && prevMirror !== null) fs.writeFileSync(LOCAL_MIRROR_PATH, prevMirror);
    else if (!hadMirror && fs.existsSync(LOCAL_MIRROR_PATH)) fs.unlinkSync(LOCAL_MIRROR_PATH);
  }
});
