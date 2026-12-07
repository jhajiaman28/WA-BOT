const path = require('path');

const MASTER_SHEET_ID = process.env.POLL_MASTER_SHEET_ID || '1xT-fNx-Ikq5oenGaB98Fpo4AncL6rbjVdr5d_RvhVRg';

const TABS = [
  'Post_Pipeline',
  'Quiz_Vote_Ledger',
  'Participant_Names',
  'Post_Selection_Log',
  'Review_Activity_Log',
  'Quiz_Archive',
  'Admin_Permissions',
  'Settings',
];

const AUDIENCE_GROUPS = [
  { key: 'VSC', name: 'Vivekananda Study Circle', jid: '120363410303663627@g.us' },
  { key: 'CW', name: 'Climate Within', jid: '120363405207081489@g.us' },
];

const PIPELINE_GROUPS = {
  POST_SELECTION: '120363430745257415@g.us', // Test Sandbox (live WA-Post Selection: 120363432194504324@g.us)
  QUESTION_REVIEW: '120363412882841720@g.us',
  FINAL_REVIEW: '120363411100639597@g.us',
  SPARE_POST: '120363431002036073@g.us',
  NAME_GROUPS: {
    Archana: '120363413456135557@g.us',
    Amit: '120363414619041193@g.us',
    Diksha: '120363433060114095@g.us',
    Himanshu: '120363416109800703@g.us',
    Saksham: '120363432447721638@g.us',
  },
};

const DEFAULT_SETTINGS = {
  POLL_CONTROL_JID: process.env.POLL_CONTROL_JID || '120363430504586049@g.us',
  POST_SELECTION_JID: '120363430745257415@g.us',
  EMERGENCY_STOP: 'FALSE',
  EVENT_PAUSED: 'FALSE',
  AUTO_FALLBACK: 'FALSE',
  LOW_QUEUE_THRESHOLD: '3',
  TOP_SCORER_COUNT: '5',
  DAY_X_ANCHOR_DATE: '11/11/26',
  DAY_X_ANCHOR_NUM: '33',
  EMOJI_APPROVE: '✅',
  EMOJI_REVISION: '🔄',
  EMOJI_HOLD: '⏳',
  EMOJI_SCHEDULE: '📅',
  EMOJI_SPARE: '📦',
  EMOJI_AUTOPICK: '⭐',
};

const LOCAL_MIRROR_PATH = path.join(__dirname, '..', 'data', 'local_sheet_mirror.json');
const CREDENTIALS_PATH = process.env.GOOGLE_APPLICATION_CREDENTIALS || path.join(__dirname, '..', 'credentials.json');

module.exports = {
  MASTER_SHEET_ID,
  TABS,
  AUDIENCE_GROUPS,
  PIPELINE_GROUPS,
  DEFAULT_SETTINGS,
  LOCAL_MIRROR_PATH,
  CREDENTIALS_PATH,
};
