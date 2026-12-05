const { formatISTDate, normalizePhone, getISTNow } = require('./config');
const google = require('./google');
const db = require('./db');
const { state, saveSetting, saveActivePoll } = require('./state');

const DEFAULT_MASTER_OUTREACH_ID = '1PhV_QxyRAt1CkMr1CHRndl8DkAZMueId5vq221R6H9g';
const DEFAULT_TEAM_DASHBOARD_ID = '1VDxAor3uOcIVAi37DVgqOMiGMUBlAS8d5qH_N90rYtU';
const CALL_LOG_FORM_BASE = 'https://docs.google.com/forms/d/e/1FAIpQLSfux-1dgHHAH2NAPxj_lfC6AH1yJsTar6VOQMZAu028I4Y9Zw/viewform?usp=pp_url';
const FORM_ENTRIES = {
  caller: 'entry.509972065',
  name: 'entry.1334767494',
  phone: 'entry.1695730974',
  event: 'entry.303972880',
};

const MASTER_HEADERS = [
  'S. No.', 'Name', 'Phone', 'Primary_Group', 'All_Groups', 'Event / Source',
  'Member_Status', 'Role', 'College / Institute', 'Assigned_Caller', 'Call_Status',
  'Response', 'Activity_Interest', 'Next_FollowUp_Date', 'Notes & TG_Log', 'Admin_Review',
];
const HISTORY_HEADERS = [
  'Date', 'Caller', 'Contact Name', 'Phone', 'Event / Source',
  'Call_Status', 'Response', 'Activity_Interest', 'Notes',
];
const LEADERBOARD_HEADERS = [
  'Caller_Name', 'Available_Days_This_Week', 'Total_Assigned', 'Calls_Completed',
  'Missed_Calls', 'Completion_%', 'Positive_Responses', 'Last_Updated',
];
const TODAY_HEADERS = [
  'Caller', 'S. No.', 'Contact Name', 'Phone', 'Event',
  'Role / College', 'Response', 'Status',
];
const DAYS_OF_WEEK = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
let dirCache = { map: new Map(), skipped: [], fetchedAt: 0 };
const alertedKeywordGroups = new Set();
const recentAvailVotes = new Map();
let todaysCallsChain = Promise.resolve();
function withTodaysCallsLock(fn) {
  const next = todaysCallsChain.then(fn, fn);
  todaysCallsChain = next.catch(() => {});
  return next;
}

function getOutreachSheetId() {
  return state.settings.MASTER_OUTREACH_SHEET_ID || DEFAULT_MASTER_OUTREACH_ID;
}

function getDashboardSheetId() {
  return state.settings.TEAM_DASHBOARD_SHEET_ID || DEFAULT_TEAM_DASHBOARD_ID;
}

function getOutreachControlJid() {
  return state.settings.OUTREACH_CONTROL_JID || state.settings.CONTROL_GROUP_JID || '';
}

function getCallersGroupJid() {
  return state.settings.CALLERS_GROUP_JID || '';
}

function last10(phoneOrJid = '') {
  const digits = normalizePhone(phoneOrJid);
  return digits.length >= 10 ? digits.slice(-10) : '';
}

function parseDateComparable(str = '') {
  const m = String(str || '').trim().match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (!m) return null;
  const dd = Number(m[1]);
  const mm = Number(m[2]);
  const yy = m[3].length === 4 ? Number(m[3]) : 2000 + Number(m[3]);
  return yy * 10000 + mm * 100 + dd;
}

function daysUntilDate(dateStr = '') {
  const m = String(dateStr || '').trim().match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (!m) return 0;
  const dd = Number(m[1]);
  const mm = Number(m[2]) - 1;
  const yy = m[3].length === 4 ? Number(m[3]) : 2000 + Number(m[3]);
  const now = getISTNow();
  const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const targetMidnight = new Date(yy, mm, dd).getTime();
  return Math.ceil((targetMidnight - todayMidnight) / 86400000);
}

function isSameCalendarDate(formTimestamp = '', todayStr = formatISTDate()) {
  const datePart = String(formTimestamp || '').trim().split(/\s+/)[0];
  const b = parseDateComparable(todayStr);
  if (b === null) return false;
  const a = parseDateComparable(datePart);
  if (a !== null && a === b) return true;
  const us = datePart.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (us) {
    const yy = us[3].length === 4 ? Number(us[3]) : 2000 + Number(us[3]);
    const asMDY = yy * 10000 + Number(us[1]) * 100 + Number(us[2]);
    if (asMDY === b) return true;
  }
  return false;
}

function pickBetterName(a = '', b = '') {
  const ca = (a || '').trim();
  const cb = (b || '').trim();
  const invalid = (s) => !s || s === '(Pending Name)' || /^\+?\d[\d\s-]+$/.test(s);
  if (invalid(ca) && invalid(cb)) return '';
  if (invalid(ca)) return cb;
  if (invalid(cb)) return ca;
  return cb.length > ca.length ? cb : ca;
}

const FEMALE_CALLERS = new Set(['anisha', 'estuti', 'aparna', 'priti', 'preeti', 'anju', 'luxmi', 'laxmi', 'jyoti', 'diksha', 'deeksha', 'sarika']);
const MALE_CALLERS = new Set(['aman', 'amit', 'saksham', 'himanshu', 'shiv', 'vishnukant', 'kartikey', 'ankit', 'harsh', 'sagar', 'rajnish']);

const FEMALE_NAMES_EXACT = new Set([
  'aashi', 'aashita', 'akanksha', 'akriti', 'alisha', 'amisha', 'anchal', 'ananya', 'anjali', 'anisha',
  'anju', 'ankita', 'annapurna', 'anupriya', 'anushka', 'aparna', 'aqsa', 'aradhana', 'archita', 'arshika',
  'arshiya', 'aruna', 'astha', 'avni', 'ayushi', 'ayushma', 'bhavya', 'charul', 'deepa', 'deepika',
  'diksha', 'deeksha', 'divya', 'divyanshi', 'dua', 'dujika', 'eraf', 'estuti', 'firnaz', 'gunjan',
  'harshita', 'hera', 'hira', 'ishika', 'jahnvi', 'jyoti', 'kajal', 'kalpana', 'kanak', 'kanchan',
  'khadeeja', 'khushboo', 'khushi', 'kirti', 'kirtika', 'komal', 'kratika', 'kriti', 'kritika', 'kushum',
  'kusum', 'lakshanya', 'laxmi', 'lubna', 'luxmi', 'maanya', 'madhavi', 'maneesha', 'mansi', 'marziya',
  'meenal', 'mithu', 'mona', 'muskan', 'neelam', 'neetu', 'neha', 'nisha', 'nitu', 'palak',
  'pankhuri', 'parul', 'pinky', 'pooja', 'poonam', 'prachi', 'pragati', 'pragya', 'pranshi', 'pratigya',
  'pratima', 'pratistha', 'preeti', 'prerna', 'pretty', 'priti', 'priya', 'priyanka', 'radha', 'ragini',
  'rashmi', 'rekha', 'riddhima', 'riddhishri', 'rishita', 'ritika', 'ritu', 'riya', 'rochana', 'rosi',
  'sadia', 'sakshi', 'saloni', 'salony', 'samayra', 'sameeksha', 'sanghamitra', 'sanskriti', 'sarah', 'sarika',
  'sarita', 'saumya', 'savera', 'seema', 'shanvi', 'shavi', 'shelly', 'shikha', 'shilpi', 'shivangi',
  'shivani', 'shradha', 'shraddha', 'shreya', 'shrijal', 'shruti', 'shubhanshi', 'shweta', 'simran', 'siya',
  'sneha', 'snehlata', 'snigdha', 'sonali', 'somya', 'srashti', 'srishti', 'sukriti', 'suman', 'sunaina',
  'sunita', 'surabhi', 'surbhi', 'swastika', 'swati', 'sweta', 'tajalli', 'tamanna', 'tamannaah', 'trapti',
  'ujjawala', 'uma', 'utpreksha', 'vaibhavi', 'vaishanavi', 'vaishnavi', 'vandana', 'varsha', 'vershika', 'vibha',
  'yukti',
]);

const MALE_NAMES_EXACT = new Set([
  'aadi', 'abdul', 'abhay', 'abhi', 'abhinesh', 'abhishek', 'abhiyan', 'adarsh', 'adesh', 'aditya',
  'ajaruddin', 'ajay', 'ajeet', 'akash', 'akhilesh', 'akshat', 'akshay', 'alok', 'aman', 'amardeep',
  'amit', 'anand', 'animesh', 'ankit', 'ankur', 'ankush', 'anmol', 'ansh', 'anshuman', 'anuj',
  'anupam', 'anurag', 'arabind', 'arjun', 'arpan', 'arpit', 'arunesh', 'arush', 'aryan', 'aryansh',
  'ashish', 'ashraf', 'ashutosh', 'ashwani', 'atul', 'avdhesh', 'avinash', 'avnish', 'awdhesh', 'ayush',
  'bhavesh', 'bhoopendra', 'bhuwan', 'chandan', 'deepak', 'devendra', 'devesh', 'dhananjay', 'dinesh', 'durgesh',
  'gauransh', 'gaurav', 'gyan', 'hari', 'harsh', 'harshit', 'hassan', 'hemant', 'himanshu', 'imran',
  'ishan', 'ishant', 'jai', 'jatin', 'jignesh', 'jigyasu', 'joydeep', 'kaif', 'karan', 'kartikey',
  'khushal', 'kirtivan', 'krish', 'krishna', 'kshitij', 'kshitiz', 'kuldeep', 'kumar', 'kush', 'lakshya',
  'lokesh', 'madhur', 'mahendra', 'manas', 'mandeep', 'manish', 'manvendra', 'martin', 'mayank', 'mohit',
  'mudit', 'muhammad', 'mukesh', 'mukul', 'nadeem', 'naitik', 'naman', 'naveen', 'navneet', 'neil',
  'nikhil', 'nimish', 'nitesh', 'om', 'omkar', 'pankaj', 'paras', 'parv', 'pawan', 'piyush',
  'prabh', 'prakhar', 'pranjal', 'pranjul', 'prashant', 'prateek', 'pratham', 'pravesh', 'prerit', 'priyanshu',
  'pulkit', 'pushpendra', 'qamruzzama', 'radhey', 'rahul', 'raj', 'rajkumar', 'rajneesh', 'rajni', 'ramakant',
  'ravi', 'rishi', 'rishit', 'ritin', 'rituj', 'rituraj', 'rohit', 'roshan', 'saarim', 'sachin',
  'sagar', 'saharsh', 'sahil', 'saksham', 'salman', 'sambhav', 'sameer', 'sanjay', 'sanjeet', 'santosh',
  'sarthak', 'satwik', 'satya', 'satyam', 'saurabh', 'shadab', 'shafaiz', 'shailendra', 'shashwat', 'shekhar',
  'shishir', 'shiv', 'shivam', 'shivang', 'shivanshu', 'shobhit', 'shreshth', 'shreyansh', 'shreyash', 'shreyhan',
  'shubh', 'shubham', 'siddharth', 'soham', 'soumen', 'sourabh', 'subhash', 'subrat', 'sudhanshu', 'sudheer',
  'sujeet', 'sumit', 'sunil', 'suraj', 'suryansh', 'sushil', 'swastik', 'taha', 'tanmay', 'tanuj',
  'tejasv', 'tulsidas', 'tushar', 'ujjwal', 'umakant', 'umang', 'upendra', 'utkarsh', 'vaibhav', 'vansh',
  'vedang', 'vedansh', 'vighnesh', 'vikas', 'vinay', 'vineet', 'vinit', 'vipin', 'vipul', 'virat',
  'vishal', 'vishnu', 'vishnukant', 'vivek', 'waqas', 'yajat', 'yash', 'yatharth', 'yogesh',
]);

function getCallerGender(name = '') {
  const first = String(name || '').trim().toLowerCase().split(/\s+/)[0] || '';
  if (FEMALE_CALLERS.has(first)) return 'F';
  if (MALE_CALLERS.has(first)) return 'M';
  return 'U';
}

function inferContactGender(name = '') {
  const raw = String(name || '').trim();
  if (!raw || raw === '(Pending Name)') return 'U';
  const cleaned = raw.replace(/^[~\s.]+/, '').replace(/(dr|mr|mrs|ms|miss|er|p2|s2|t2|q2|r2|n)\.?/gi, ' ').trim();
  const tokens = cleaned.toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean);
  if (!tokens.length) return 'U';
  if (/(ma'?am|mrs|miss|ms|kumari|devi)/i.test(raw)) return 'F';
  if (/(sir|mr|bhai|boss)/i.test(raw)) return 'M';
  const first = tokens[0];
  if (FEMALE_NAMES_EXACT.has(first)) return 'F';
  if (MALE_NAMES_EXACT.has(first)) return 'M';
  // Check second token if first is an initial/prefix
  if (tokens[1]) {
    if (FEMALE_NAMES_EXACT.has(tokens[1])) return 'F';
    if (MALE_NAMES_EXACT.has(tokens[1])) return 'M';
  }
  return 'U';
}

function contactSortName(name = '') {
  const s = String(name || '').trim();
  if (!s || s === '(Pending Name)') return 'zzzzzz';
  return s.replace(/^[~\s.]+/, '').toLowerCase();
}

function genderPreferenceRank(callerGender, contactGender) {
  if (callerGender === 'F') {
    if (contactGender === 'F') return 0;
    if (contactGender === 'U') return 1;
    return 2;
  }
  if (callerGender === 'M') {
    if (contactGender === 'M') return 0;
    if (contactGender === 'U') return 1;
    return 2;
  }
  return contactGender === 'U' ? 0 : 1;
}

function shortEventLabel(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return 'General';
  const low = s.toLowerCase();
  if (low.includes('sanjay van') || low.includes('संजय वन')) return 'Sanjay Van';
  if (low.includes('readspace')) return 'ReadSpace';
  if (low.includes('hbtu')) return 'HBTU';
  if (low.includes('medicos')) return 'Medicos';
  if (low.includes('csjm')) return 'CSJM Meet';
  if (low.includes('climate countdown')) return 'Climate Countdown';
  if (low.includes('utsarg')) return 'Utsarg Sports';
  if (low.includes('ragging')) return 'Sunday Ragging';
  if (low.includes('u2')) return 'U2 Outreach';
  if (low.includes('pharma')) return 'Pharma Dept';
  if (low.includes('law')) return 'Law Dept';
  if (low.includes('vivekananda') || low.includes('vsc')) return 'VSC';
  if (low.includes('climate within')) return 'Climate Within';
  return s.split(',')[0].trim().slice(0, 22);
}

function makeLogLinkFormula(url) {
  return `=HYPERLINK("${String(url).replace(/"/g, '""')}", "📞 Log Call")`;
}

function buildResponseLinkFormula({ caller, name, phone, event }) {
  const url = buildPrefilledFormUrl({ caller, name, phone, event });
  return `=HYPERLINK("${url.replace(/"/g, '""')}", "Response")`;
}

function formatDialablePhone(phone = '') {
  const p10 = last10(phone);
  return p10 || String(phone || '').trim();
}

function buildPrefilledFormUrl({ caller, name, phone, event }) {
  const params = new URLSearchParams();
  params.set(FORM_ENTRIES.caller, caller || '');
  params.set(FORM_ENTRIES.name, name || '');
  params.set(FORM_ENTRIES.phone, phone || '');
  params.set(FORM_ENTRIES.event, event || 'General');
  return `${CALL_LOG_FORM_BASE}&${params.toString()}`;
}

function getExcludePhoneSet() {
  const set = new Set();
  for (const m of state.members) {
    const p10 = last10(m.phoneJid);
    if (p10) set.add(p10);
  }
  return set;
}

function getLeaveMap() {
  try { return JSON.parse(state.settings.OUTREACH_CALLER_LEAVE || '{}'); } catch { return {}; }
}

async function setCallerLeave({ name, days = 0 }) {
  const key = String(name || '').trim().toLowerCase();
  if (!key) return { ok: false, message: 'Caller name required.' };
  const map = getLeaveMap();
  if (!days || days <= 0) {
    delete map[key];
    await saveSetting('OUTREACH_CALLER_LEAVE', JSON.stringify(map), 'Caller leave map');
    return { ok: true, message: `Marked ${name} back as available.` };
  }
  const until = formatISTDate(new Date(getISTNow().getTime() + days * 86400000));
  map[key] = until;
  await saveSetting('OUTREACH_CALLER_LEAVE', JSON.stringify(map), 'Caller leave map');
  return { ok: true, until, message: `Marked ${name} unavailable until ${until} (${days} day(s)).` };
}

const MEDICOS_BATCH_REGEX = /\b(gsvm|medicos?|q2|r2|s2|p2|t2|u2|v2|mbbs)\b/i;

function getRestrictedKeywords() {
  const raw = state.settings.OUTREACH_RESTRICTED_EVENTS || 'U2, Medicos, Sunday Ragging, Utsarg';
  return raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

function isMedicosBatchContact(row) {
  const fullText = `${row[1] || ''} ${row[3] || ''} ${row[4] || ''} ${row[5] || ''} ${row[7] || ''} ${row[8] || ''}`;
  return MEDICOS_BATCH_REGEX.test(fullText);
}

function isRestrictedContact(row) {
  if (isMedicosBatchContact(row)) return true;
  const hay = `${row[1] || ''} ${row[3] || ''} ${row[4] || ''} ${row[5] || ''} ${row[7] || ''} ${row[8] || ''}`.toLowerCase();
  return getRestrictedKeywords().some((k) => hay.includes(k));
}

const BATCH_CODE_REGEX = /\b(q2|r2|s2|t2|u2|v2)\b/i;

function extractContactBatch(row) {
  const fullText = `${row[1] || ''} ${row[7] || ''} ${row[8] || ''} ${row[5] || ''}`;
  const m = fullText.match(BATCH_CODE_REGEX);
  return m ? m[1].toLowerCase() : '';
}

function callerHasMedicosAccess(caller) {
  const allowed = (caller.allowedEvents || []).join(' ').toLowerCase();
  return /\b(medicos?|gsvm|u2|utsarg)\b/i.test(allowed);
}

function callerMatchesPriorityEvent(caller, row) {
  const allowed = (caller.allowedEvents || []).filter(Boolean).map((s) => s.toLowerCase());
  if (!allowed.length) return false;
  const contactBatch = extractContactBatch(row);
  if (contactBatch) {
    return allowed.includes(contactBatch);
  }
  if (isMedicosBatchContact(row) && callerHasMedicosAccess(caller)) return true;
  const hay = `${row[1] || ''} ${row[3] || ''} ${row[4] || ''} ${row[5] || ''} ${row[7] || ''} ${row[8] || ''}`.toLowerCase();
  return allowed.some((k) => hay.includes(k));
}

function callerCanTakeContact(caller, row) {
  const contactBatch = extractContactBatch(row);
  if (contactBatch) {
    const allowed = (caller.allowedEvents || []).filter(Boolean).map((s) => s.toLowerCase());
    return allowed.includes(contactBatch);
  }
  if (isRestrictedContact(row)) {
    return callerMatchesPriorityEvent(caller, row);
  }
  return true;
}

function isHeldContact(reviewStr = '') {
  const s = String(reviewStr || '');
  return s.includes('⏸') || /\b(hold|lock)\b/i.test(s);
}

function statusRank(s = '') {
  const v = String(s || '').trim().toLowerCase();
  if (!v || v === 'not called') return 0;
  if (v.includes('completed') || v === 'called') return 4;
  if (v.includes('callback') || v.includes('follow')) return 3;
  if (v.includes('not answered') || v.includes('busy') || v.includes('switched off') || v.includes('no answer')) return 2;
  return 1;
}

function responseRank(r = '') {
  const v = String(r || '').trim().toLowerCase();
  if (!v) return 0;
  if (v.includes('highly positive')) return 6;
  if (v.includes('positive')) return 5;
  if (v.includes('valid')) return 4;
  if (v.includes('neutral') || v.includes('busy')) return 3;
  if (v.includes('no clear')) return 2;
  if (v.includes('not interested') || v.includes('negative') || v.includes('not answered')) return 1;
  return 2;
}

function pickBestStatus(oldVal, newVal) {
  return statusRank(newVal) >= statusRank(oldVal) ? (newVal || oldVal) : oldVal;
}

function pickBestResponse(oldVal, newVal) {
  return responseRank(newVal) >= responseRank(oldVal) ? (newVal || oldVal) : oldVal;
}

function parseCallDateToObj(dateStr = '') {
  const s = String(dateStr || '').trim().split(/\s+/)[0];
  let m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (m) {
    let a = Number(m[1]), b = Number(m[2]);
    const yy = m[3].length === 4 ? Number(m[3]) : 2000 + Number(m[3]);
    // Google Forms timestamps are M/D/YYYY when a <= 12 and callDate came from Form Col A
    if (m[3].length === 4 && a <= 12 && b <= 31) {
      // Check if it looks like US M/D/YYYY by comparing closeness to today
      const now = getISTNow();
      const asDMY = new Date(yy, b - 1, a);
      const asMDY = new Date(yy, a - 1, b);
      return Math.abs(asMDY - now) < Math.abs(asDMY - now) ? asMDY : asDMY;
    }
    return new Date(yy, b - 1, a);
  }
  return getISTNow();
}

function addDaysFormatIST(baseDate, days) {
  const d = new Date(baseDate.getTime() + days * 86400000);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yy = String(d.getFullYear()).slice(-2);
  return `${dd}/${mm}/${yy}`;
}

function parseFollowUpDateFromNote(note = '', baseDate = getISTNow()) {
  const txt = String(note || '').trim();
  if (!txt) return '';
  const low = txt.toLowerCase();

  // 1. Explicit DD/MM/YY or DD/MM/YYYY or DD-MM-YYYY
  let m = txt.match(/\b(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?\b/);
  if (m) {
    const dd = Number(m[1]), mm = Number(m[2]);
    if (dd >= 1 && dd <= 31 && mm >= 1 && mm <= 12) {
      const yy = m[3] ? (m[3].length === 4 ? m[3].slice(-2) : m[3]) : String(baseDate.getFullYear()).slice(-2);
      return `${String(dd).padStart(2, '0')}/${String(mm).padStart(2, '0')}/${yy}`;
    }
  }

  // 2. "6 Dec", "07 December", "15 Jan"
  const monMap = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
  m = low.match(/\b(\d{1,2})\s*(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\b/);
  if (m) {
    const dd = Number(m[1]), mm = monMap[m[2]];
    if (dd >= 1 && dd <= 31 && mm) {
      let yr = baseDate.getFullYear();
      const cand = new Date(yr, mm - 1, dd);
      if (cand.getTime() < baseDate.getTime() - 7 * 86400000) yr += 1;
      return `${String(dd).padStart(2, '0')}/${String(mm).padStart(2, '0')}/${String(yr).slice(-2)}`;
    }
  }

  // 3. Relative Hindi/Hinglish/English phrases
  if (/\b(parso|parson|day after)\b/i.test(low)) return addDaysFormatIST(baseDate, 2);
  if (/\b(kal|tomorrow|tmrw|tmw|next day)\b/i.test(low)) return addDaysFormatIST(baseDate, 1);
  if (/\b(next week|agle hafte|agale hafte)\b/i.test(low)) return addDaysFormatIST(baseDate, 7);
  m = low.match(/\b(?:after|in)\s+(\d{1,2})\s+days?\b/) || low.match(/\b(\d{1,2})\s*(?:din|days?)\s*(?:baad|bad|later)\b/);
  if (m) {
    const dNum = Number(m[1]);
    if (dNum >= 1 && dNum <= 60) return addDaysFormatIST(baseDate, dNum);
  }

  // 4. Weekday names ("Monday", "Sunday", etc.)
  const dayIdx = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  for (let i = 0; i < dayIdx.length; i++) {
    if (new RegExp(`\\b${dayIdx[i]}\\b`, 'i').test(low)) {
      let diff = (i - baseDate.getDay() + 7) % 7;
      if (diff === 0) diff = 7;
      return addDaysFormatIST(baseDate, diff);
    }
  }
  return '';
}

function mergeInterests(oldVal = '', newVal = '') {
  const parts = `${oldVal},${newVal}`.split(',').map((s) => s.trim()).filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const p of parts) {
    const k = p.toLowerCase();
    if (!seen.has(k)) { seen.add(k); out.push(p); }
  }
  return out.join(', ');
}

async function setEventFocus({ mode = 'clear', keyword = '', targetDate = '' }) {
  const m = String(mode || 'clear').toLowerCase();
  if (m === 'clear' || m === 'all' || m === 'off') {
    await saveSetting('OUTREACH_FOCUS_MODE', '', 'sole | priority | empty');
    await saveSetting('OUTREACH_FOCUS_EVENT', '', 'Event keyword to focus on');
    await saveSetting('OUTREACH_TARGET_DATE', '', 'Optional target completion date');
    return 'Cleared outreach event focus. All general events are now eligible.';
  }
  if (!['sole', 'priority'].includes(m) || !keyword.trim()) {
    return 'Usage: /outreach_focus <sole|priority|clear> [event keyword] [target DD/MM/YY]';
  }
  await saveSetting('OUTREACH_FOCUS_MODE', m, 'sole | priority | empty');
  await saveSetting('OUTREACH_FOCUS_EVENT', keyword.trim(), 'Event keyword to focus on');
  if (targetDate) await saveSetting('OUTREACH_TARGET_DATE', targetDate.trim(), 'Optional target completion date');
  return `Outreach focus set: ${m.toUpperCase()} -> "${keyword.trim()}"${targetDate ? ` (Target: ${targetDate})` : ''}.`;
}

async function getEventBreakdown() {
  const masterId = getOutreachSheetId();
  const rows = await google.getRows(masterId, 'Master_Outreach!A2:P').catch(() => []);
  const stats = new Map();
  let totalPendingReview = 0;

  for (const r of rows) {
    const row = Array.from({ length: 16 }, (_, i) => (r[i] || '').trim());
    if (row[6].toLowerCase() === 'exited') continue;
    const ev = shortEventLabel(row[5]);
    const cur = stats.get(ev) || { total: 0, notCalled: 0, recall: 0, done: 0, pendingReview: 0 };
    cur.total++;
    const status = row[10] || 'Not Called';
    const review = row[15] || '';
    if (status === 'Not Called') cur.notCalled++;
    else if (review.includes('🔁')) cur.recall++;
    else if (review.includes('✅') || review.includes('❌')) cur.done++;
    else {
      cur.pendingReview++;
      totalPendingReview++;
    }
    stats.set(ev, cur);
  }

  return {
    events: [...stats.entries()].sort((a, b) => b[1].total - a[1].total),
    totalPendingReview,
    focusMode: state.settings.OUTREACH_FOCUS_MODE || 'none',
    focusEvent: state.settings.OUTREACH_FOCUS_EVENT || '',
    targetDate: state.settings.OUTREACH_TARGET_DATE || '',
    dailyCap: Number(state.settings.OUTREACH_DAILY_CAP || 5),
  };
}

async function loadDirectorySources(force = false) {
  const FOUR_HOURS = 4 * 60 * 60 * 1000;
  if (!force && dirCache.fetchedAt && Date.now() - dirCache.fetchedAt < FOUR_HOURS) {
    return dirCache;
  }

  const masterId = getOutreachSheetId();
  const srcRows = await google.getRows(masterId, 'Directory_Sources!A2:G').catch(() => []);
  const map = new Map();
  const skipped = [];

  for (const r of srcRows) {
    const srcName = (r[0] || '').trim();
    const urlOrId = (r[2] || '').trim();
    const tabRange = (r[3] || '').trim();
    const active = String(r[4] || '').trim().toLowerCase() === 'yes';
    if (!active || !urlOrId || !tabRange) continue;

    const m = urlOrId.match(/\/d\/([a-zA-Z0-9-_]+)/);
    const sid = m ? m[1] : urlOrId;
    try {
      const rows = await google.getRows(sid, tabRange);
      for (const row of rows) {
        const rawName = (row[0] || '').trim();
        let p10 = '';
        for (let ci = 1; ci < row.length; ci++) {
          const cand = last10(row[ci] || '');
          if (cand) { p10 = cand; break; }
        }
        if (!p10) continue;
        const prev = map.get(p10) || { name: '', source: srcName };
        map.set(p10, {
          name: pickBetterName(prev.name, rawName) || prev.name,
          source: prev.source || srcName,
        });
      }
    } catch (err) {
      skipped.push(srcName || sid);
      console.warn(`[Outreach Directory] Skipped "${srcName || sid}": ${err.message}`);
    }
  }

  dirCache = { map, skipped, fetchedAt: Date.now() };
  return dirCache;
}

function mergeTags(existing = '', incoming = '') {
  const parts = new Set(
    String(existing || '').split(',').map((s) => s.trim()).filter(Boolean)
  );
  if (incoming && incoming.trim()) parts.add(incoming.trim());
  return [...parts].join(', ');
}

function getActiveEventForGroup(groupName) {
  const globalEvent = (state.settings.OUTREACH_ACTIVE_EVENT || '').trim();
  const expStr = (state.settings.OUTREACH_ACTIVE_EVENT_EXPIRES || '').trim();
  if (globalEvent && expStr && Date.now() > Number(expStr)) {
    saveSetting('OUTREACH_ACTIVE_EVENT', '').catch(() => {});
    return 'General';
  }
  if (!globalEvent) return groupName || 'General';
  const targetGroup = (state.settings.OUTREACH_ACTIVE_EVENT_GROUP || '').trim().toLowerCase();
  if (targetGroup && groupName.toLowerCase().includes(targetGroup)) return globalEvent;
  return `${globalEvent} (Probable)`;
}

async function syncMasterOutreach({ forceDir = false, sendNotice = null }) {
  const masterId = getOutreachSheetId();
  const excludeSet = getExcludePhoneSet();
  const { map: dirMap, skipped } = await loadDirectorySources(forceDir);

  const [curRows, exitRows] = await Promise.all([
    google.getRows(masterId, 'Master_Outreach!A2:P').catch(() => []),
    google.getRows(masterId, 'Exit_List!A2:R').catch(() => []),
  ]);

  const byPhone = new Map();
  const orderedPhones = [];
  for (const r of curRows) {
    const p10 = last10(r[2] || '');
    if (!p10 || byPhone.has(p10)) continue;
    byPhone.set(p10, Array.from({ length: 16 }, (_, i) => (r[i] || '').trim()));
    orderedPhones.push(p10);
  }

  const exitByPhone = new Map();
  for (const r of exitRows) {
    const p10 = last10(r[2] || '');
    if (p10) exitByPhone.set(p10, Array.from({ length: 18 }, (_, i) => (r[i] || '').trim()));
  }

  let added = 0;
  const activeGroups = state.trackedGroups.filter((t) => t.status === 'ACTIVE' && t.includeInOutreach !== false);
  const groupCounts = new Map();
  const liveGroupPhones = new Map();

  const sheetCache = new Map();
  for (const tg of activeGroups) {
    if (!sheetCache.has(tg.sheetId)) {
      const raw = await google.getRows(tg.sheetId, 'Current_Members!A2:C').catch(() => []);
      sheetCache.set(tg.sheetId, raw);
    }
    const allSheetRows = sheetCache.get(tg.sheetId) || [];
    // Support unified 6-col format (Group_Name, Name, Phone_or_ID) and legacy 5-col format (Name, Phone_or_ID)
    const gRows = allSheetRows
      .filter((r) => !r[2] || (r[0] || '').trim() === tg.groupName)
      .map((r) => (r[2] ? [r[1], r[2]] : [r[0], r[1]]));
    const pSet = new Set();
    for (const [gName, gId] of gRows) {
      if (!gId || String(gId).includes('@lid') || gId === 'Pending Phone') continue;
      const p10 = last10(gId);
      if (!p10 || excludeSet.has(p10)) continue;
      pSet.add(p10);

      const dirInfo = dirMap.get(p10);
      const bestName = pickBetterName(gName, dirInfo?.name || '') || '(Pending Name)';
      const eventTag = tg.activeEvent || getActiveEventForGroup(tg.groupName);

      if (!byPhone.has(p10)) {
        if (exitByPhone.has(p10)) {
          const prevExit = exitByPhone.get(p10).slice(0, 16);
          prevExit[1] = pickBetterName(prevExit[1], bestName) || bestName;
          prevExit[4] = mergeTags(prevExit[4], tg.groupName);
          prevExit[5] = mergeTags(prevExit[5], eventTag);
          prevExit[6] = 'Active';
          byPhone.set(p10, prevExit);
          orderedPhones.push(p10);
          exitByPhone.delete(p10);
        } else {
          byPhone.set(p10, [
            '', bestName, `+91${p10}`, tg.groupName, tg.groupName, eventTag, 'Active',
            '', '', '', 'Not Called', '', '', '', '', '',
          ]);
          orderedPhones.push(p10);
        }
        added++;
      } else {
        const existing = byPhone.get(p10);
        existing[1] = pickBetterName(existing[1], bestName) || existing[1];
        existing[4] = mergeTags(existing[4], tg.groupName);
        existing[5] = mergeTags(existing[5], eventTag);
        existing[6] = 'Active';
      }
    }
    groupCounts.set(tg.groupName, pSet.size);
    liveGroupPhones.set(tg.groupName, pSet);
  }

  for (const [p10, info] of dirMap.entries()) {
    if (excludeSet.has(p10) || byPhone.has(p10) || exitByPhone.has(p10)) continue;
    byPhone.set(p10, [
      '', info.name || '(Pending Name)', `+91${p10}`, 'Directory Only', 'Directory Only', info.source, 'Active',
      '', '', '', 'Not Called', '', '', '', '', '',
    ]);
    orderedPhones.push(p10);
    added++;
  }

  const finalRows = [];
  for (const p10 of orderedPhones) {
    const row = byPhone.get(p10);
    if (!row) continue;

    const isLocked = Boolean(row[9]) || (row[10] && row[10] !== 'Not Called');
    const joinedList = row[4].split(',').map((s) => s.trim()).filter((s) => s && s !== 'Directory Only');
    if (!isLocked && joinedList.length > 1) {
      let minGroup = joinedList[0];
      let minCount = groupCounts.get(minGroup) ?? Infinity;
      for (const gn of joinedList) {
        const c = groupCounts.get(gn) ?? Infinity;
        if (c < minCount) { minCount = c; minGroup = gn; }
      }
      row[3] = minGroup;
    }

    if (joinedList.length > 0 && activeGroups.length > 0) {
      const stillInAny = joinedList.some((gn) => liveGroupPhones.get(gn)?.has(p10));
      if (!stillInAny) row[6] = 'Exited';
    }

    row[0] = String(finalRows.length + 1);
    finalRows.push(row);
  }

  await google.rewriteTab(masterId, 'Master_Outreach', MASTER_HEADERS, finalRows);

  if (sendNotice) {
    const skipNote = skipped.length ? ` (Skipped ${skipped.length} unshared directory source(s))` : '';
    await sendNotice(`Master Outreach Synced: +${added} new, ${finalRows.length} total contacts.${skipNote}`);
  }
  return { total: finalRows.length, added, skipped };
}

async function cleanExitedMembers({ target = 'all', sendNotice }) {
  const masterId = getOutreachSheetId();
  const [curRows, exitRows] = await Promise.all([
    google.getRows(masterId, 'Master_Outreach!A2:P').catch(() => []),
    google.getRows(masterId, 'Exit_List!A2:R').catch(() => []),
  ]);

  const q = target.trim().toLowerCase();
  const isAll = !q || q === 'all';
  const kept = [];
  let moved = 0;
  const dateStr = formatISTDate();

  for (const r of curRows) {
    const row = Array.from({ length: 16 }, (_, i) => (r[i] || '').trim());
    const isExited = row[6].toLowerCase() === 'exited';
    const matchTarget = isAll ? isExited : (isExited && (row[1].toLowerCase().includes(q) || row[2].includes(q)));

    if (matchTarget) {
      exitRows.push([...row, dateStr, 'Cleaned from Master']);
      moved++;
    } else {
      row[0] = String(kept.length + 1);
      kept.push(row);
    }
  }

  if (!moved) {
    if (sendNotice) await sendNotice(`No matching Exited rows found for "${target}".`);
    return 0;
  }

  await google.rewriteTab(masterId, 'Master_Outreach', MASTER_HEADERS, kept);
  await google.rewriteTab(masterId, 'Exit_List', [...MASTER_HEADERS, 'Exit_Date', 'Exit_Action'], exitRows);
  if (sendNotice) await sendNotice(`Moved ${moved} exited contact(s) to Exit_List.`);
  return moved;
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const NOT_AVAIL_OPTION = '❌ Not available this week / Not confirmed yet';

function formatOptionDate(d) {
  const dayName = DAYS_OF_WEEK[d.getDay()];
  const dd = String(d.getDate()).padStart(2, '0');
  const mon = SHORT_MONTHS[d.getMonth()];
  return `${dayName} (${dd} ${mon})`;
}

function buildDatedWeekOptions(now = getISTNow()) {
  const opts = [];
  // Sunday automated/manual poll always asks for upcoming Monday -> Sunday (7 days)
  if (now.getDay() === 0) {
    for (let i = 1; i <= 7; i++) {
      opts.push(formatOptionDate(new Date(now.getTime() + i * 86400000)));
    }
    opts.push(NOT_AVAIL_OPTION);
    return opts;
  }
  const startOffset = now.getHours() < 14 ? 0 : 1; // < 2:00 PM starts today; >= 2:00 PM starts tomorrow
  const startDate = new Date(now.getTime() + startOffset * 86400000);
  const startDay = startDate.getDay(); // 0=Sun, 1=Mon .. 6=Sat
  // Always stop at coming Sunday; if only Sunday is left (Sat >=2PM), include upcoming week through next Sunday
  const totalDays = startDay === 0 ? 8 : (8 - startDay);
  for (let i = 0; i < totalDays; i++) {
    opts.push(formatOptionDate(new Date(startDate.getTime() + i * 86400000)));
  }
  opts.push(NOT_AVAIL_OPTION);
  return opts;
}

function matchesTodayOption(selectedDays = [], now = getISTNow()) {
  if (!Array.isArray(selectedDays) || !selectedDays.length) return false;
  const todayExact = formatOptionDate(now);
  const todayShort = `${String(now.getDate()).padStart(2, '0')} ${SHORT_MONTHS[now.getMonth()]}`;
  const todayName = DAYS_OF_WEEK[now.getDay()];
  return selectedDays.some((opt) => {
    const s = String(opt || '');
    if (s.includes('(')) return s === todayExact || s.includes(todayShort);
    return s === todayName;
  });
}

async function sendWeeklyAvailabilityPoll({ sendPoll, sendNotice }) {
  const callersJid = getCallersGroupJid();
  if (!callersJid) {
    if (sendNotice) await sendNotice('CALLERS_GROUP_JID is not set in Master Sheet Settings.');
    return;
  }
  const options = buildDatedWeekOptions(getISTNow());
  await saveSetting('OUTREACH_AVAIL_OPTIONS', JSON.stringify(options), 'Dated options for active availability poll');
  await saveSetting('OUTREACH_AVAIL_VOTES', '{}', 'JSON map of caller JID to voted days');
  const payload = {
    question: '📅 Weekly Call Availability',
    options,
    selectableCount: options.length,
  };
  const sent = await sendPoll(callersJid, payload);
  if (sent?.key?.id) {
    const secretBuf = sent.message?.messageContextInfo?.messageSecret;
    const secretB64 = secretBuf ? Buffer.from(secretBuf).toString('base64') : '';
    // Set ID + secret in memory immediately so fast votes decrypt & save without race condition
    state.settings.OUTREACH_AVAIL_POLL_ID = sent.key.id;
    state.settings.OUTREACH_AVAIL_POLL_SECRET = secretB64;
    const nowMs = Date.now();
    await saveSetting('OUTREACH_AVAIL_POLL_ID', sent.key.id, 'Active weekly caller availability poll');
    await saveSetting('OUTREACH_AVAIL_POLL_SECRET', secretB64, 'Message secret for decrypting availability poll votes');
    await saveActivePoll({
      pollMsgId: sent.key.id,
      category: 'outreach_avail',
      groupJid: callersJid,
      targetSheetId: getOutreachSheetId(),
      targetTab: 'Callers_Roster',
      targetDate: formatISTDate(),
      sessionName: 'Weekly Call Availability',
      options,
      secret: secretB64,
      createdAt: nowMs,
      expiresAt: nowMs + 8 * 86400000,
    });
    if (sendNotice) await sendNotice(`Posted Weekly Call Availability Poll (${options[0]} -> ${options[options.length - 1]}).`);
  }
}

async function assignCallsToSingleCaller(opts) {
  return withTodaysCallsLock(() => _assignCallsToSingleCallerImpl(opts));
}

async function _assignCallsToSingleCallerImpl({ callerQuery, count = null, sendGroupMentionText = null, sendNotice = null, reason = 'manual', suppressGroupPost = false }) {
  const masterId = getOutreachSheetId();
  const dashId = getDashboardSheetId();
  const [masterRowsRaw, rosterRows, todaysRowsRaw] = await Promise.all([
    google.getRows(masterId, 'Master_Outreach!A2:P').catch(() => []),
    google.getRows(masterId, 'Callers_Roster!A2:G').catch(() => []),
    google.getRows(dashId, "Todays Calls!A2:H").catch(() => []),
  ]);

  const parsed = parseRosterWithStatus(rosterRows);
  const q = String(callerQuery || '').trim().toLowerCase();
  const q10 = last10(callerQuery || '');
  const caller = parsed.find((c) => (q10 && c.phone10 === q10) || c.name.toLowerCase() === q || c.name.toLowerCase().includes(q));
  if (!caller) {
    if (sendNotice && reason === 'manual') await sendNotice(`Caller "${callerQuery}" not found in active Callers_Roster.`);
    return 0;
  }

  const alreadyToday = todaysRowsRaw.filter((r) => (r[0] || '').trim().toLowerCase() === caller.name.toLowerCase());
  const targetCap = Number(count) > 0 ? Number(count) : caller.cap;
  const needed = reason === 'late_vote' ? Math.max(0, targetCap - alreadyToday.length) : targetCap;
  if (needed <= 0) return 0;

  const alreadyPhones = new Set(todaysRowsRaw.map((r) => last10(r[3] || '')).filter(Boolean));
  const todayStr = formatISTDate();
  const todayNum = parseDateComparable(todayStr);
  const focusMode = (state.settings.OUTREACH_FOCUS_MODE || '').toLowerCase();
  const focusRaw = (state.settings.OUTREACH_FOCUS_EVENT || '').toLowerCase();
  const focusKeywords = focusRaw.split(',').map((s) => s.trim()).filter(Boolean);

  const masterRows = masterRowsRaw.map((row) => Array.from({ length: 16 }, (_, idx) => (row[idx] || '').trim()));
  const eligible = [];

  for (let i = 0; i < masterRows.length; i++) {
    const r = masterRows[i];
    const p10 = last10(r[2]);
    if (r[6].toLowerCase() === 'exited' || !p10 || alreadyPhones.has(p10)) continue;
    const status = r[10] || 'Not Called';
    const review = r[15] || '';
    if (review.includes('✅') || review.includes('❌') || review.includes('❓') || isHeldContact(review)) continue;
    const nextNum = parseDateComparable(r[13] || '');
    const isAdminRecall = review.includes('🔁') && (nextNum === null || nextNum <= todayNum);
    const isNew = status === 'Not Called';
    if (!isNew && !isAdminRecall) continue;
    if (!callerCanTakeContact(caller, r)) continue;

    const hay = `${r[3]} ${r[4]} ${r[5]}`.toLowerCase();
    const matchIdx = focusKeywords.length ? focusKeywords.findIndex((k) => hay.includes(k)) : -1;
    const matchesFocus = matchIdx >= 0;
    if (focusMode === 'sole' && focusKeywords.length && !matchesFocus) continue;

    const focusRank = matchesFocus ? matchIdx : 999;
    const sameCallerRank = r[9] && r[9].toLowerCase() === caller.name.toLowerCase() ? 0 : 1;
    const callerPrioRank = callerMatchesPriorityEvent(caller, r) ? 0 : 1;
    const recallRank = isAdminRecall ? 0 : 1;
    eligible.push({ rowIndex: i, row: r, p10, focusRank, sameCallerRank, callerPrioRank, recallRank });
  }

  const cgSingle = getCallerGender(caller.name);
  eligible.sort((a, b) =>
    a.focusRank - b.focusRank
    || a.sameCallerRank - b.sameCallerRank
    || a.callerPrioRank - b.callerPrioRank
    || a.recallRank - b.recallRank
    || genderPreferenceRank(cgSingle, inferContactGender(a.row[1])) - genderPreferenceRank(cgSingle, inferContactGender(b.row[1]))
    || contactSortName(a.row[1]).localeCompare(contactSortName(b.row[1]))
  );
  const picked = [];
  const seenPickedPhones = new Set(alreadyPhones);
  for (const item of eligible) {
    if (seenPickedPhones.has(item.p10)) continue;
    seenPickedPhones.add(item.p10);
    picked.push(item);
    if (picked.length >= needed) break;
  }
  if (!picked.length) {
    if (sendNotice && reason === 'manual') {
      const fLabel = focusRaw ? ` in focus "${focusRaw}"` : '';
      await sendNotice(`⚠️ ${caller.name}: 0 eligible contacts left${fLabel} (requested ${needed}).`);
    }
    return { callerName: caller.name, count: 0 };
  }

  const rebuiltToday = todaysRowsRaw.map((r) => {
    const copy = Array.from({ length: 8 }, (_, idx) => (r[idx] || '').trim());
    copy[3] = formatDialablePhone(copy[3]);
    copy[6] = buildResponseLinkFormula({ caller: copy[0], name: copy[2], phone: copy[3], event: copy[4] });
    return copy;
  });

  let seq = alreadyToday.length;
  for (const item of picked) {
    seq++;
    const r = item.row;
    r[9] = caller.name;
    masterRows[item.rowIndex] = r;
    const shortEv = shortEventLabel(r[5]);
    const dialPhone = formatDialablePhone(r[2]);
    const formLink = buildResponseLinkFormula({ caller: caller.name, name: r[1], phone: dialPhone, event: shortEv });
    const roleCollege = [r[7], r[8]].filter(Boolean).join(' — ');
    rebuiltToday.push([caller.name, String(seq), r[1], dialPhone, shortEv, roleCollege, formLink, '⏳ Pending']);
  }

  await google.rewriteTab(dashId, "Todays Calls", TODAY_HEADERS, rebuiltToday, 'USER_ENTERED');
  await google.formatTodaysCallsTab(dashId, rebuiltToday).catch((e) => console.warn('[Format Todays Calls]', e.message));
  await google.rewriteTab(masterId, 'Master_Outreach', MASTER_HEADERS, masterRows);

  const callersJid = getCallersGroupJid();
  const tagEnabled = String(state.settings.OUTREACH_TAG_CALLERS || '').toLowerCase() === 'true';
  if (!suppressGroupPost && callersJid && sendGroupMentionText) {
    const label = tagEnabled && caller.phone10 ? `@91${caller.phone10}` : caller.name;
    const mentions = tagEnabled && caller.phone10 ? [`91${caller.phone10}@s.whatsapp.net`] : [];
    const prefix = reason === 'late_vote' ? 'Calls Updated (Vote Received):' : 'Calls Allotted:';
    await sendGroupMentionText(callersJid, `${prefix} ${label} (${picked.length} calls)`, mentions);
  }
  if (sendNotice) {
    if (picked.length < needed) {
      const fLabel = focusRaw ? ` "${focusRaw}"` : '';
      await sendNotice(`⚠️ ${caller.name}: requested ${needed}, allotted ${picked.length} — focus${fLabel} exhausted for this caller (0 remaining).`);
    } else {
      await sendNotice(`✅ ${caller.name}: allotted ${picked.length} call(s) (${reason === 'late_vote' ? 'late poll vote' : 'manual'}).`);
    }
  }
  return { callerName: caller.name, count: picked.length };
}

async function handleAvailabilityVote({ voterJid, pushName, selectedOptions, sendGroupMentionText = null, sendNotice = null }) {
  let votes = {};
  try { votes = JSON.parse(state.settings.OUTREACH_AVAIL_VOTES || '{}'); } catch {}
  let resolved = voterJid;
  let regName = '';
  if (String(voterJid || '').includes('@lid')) {
    const mapped = db.getPhoneForLid(voterJid);
    if (mapped) resolved = mapped;
    const mem = state.members.find((m) => m.lid === voterJid);
    if (mem?.phoneJid && !mapped) resolved = mem.phoneJid;
    if (mem?.officialName) regName = mem.officialName;
  }
  const p10 = last10(resolved);
  const days = (selectedOptions || []).filter((d) => d && d !== '__UNVOTE__');
  const key = p10 || voterJid;

  // Deduplicate rapid duplicate Baileys events (messages.upsert + messages.update) for the exact same vote
  const sig = [...days].sort().join('|');
  const prev = recentAvailVotes.get(key);
  if (prev && prev.sig === sig && Date.now() - prev.ts < 12000) {
    return;
  }
  recentAvailVotes.set(key, { sig, ts: Date.now() });
  if (days.length) {
    votes[key] = { name: regName || pushName || p10 || key, days };
  } else {
    delete votes[key];
  }
  await saveSetting('OUTREACH_AVAIL_VOTES', JSON.stringify(votes), 'JSON map of caller JID to voted days');
  console.log(`[Outreach Vote] ${pushName || key}: ${days.length ? days.join(', ') : '(unvoted)'}`);

  // If voted available for TODAY after 7:00 AM, dynamically allot their calls
  const now = getISTNow();
  const todayName = DAYS_OF_WEEK[now.getDay()];
  const mins = now.getHours() * 60 + now.getMinutes();
  if (matchesTodayOption(days, now) && mins >= 420) {
    await assignCallsToSingleCaller({
      callerQuery: p10 || pushName,
      sendGroupMentionText,
      sendNotice,
      reason: 'late_vote',
    }).catch((e) => console.error('[Outreach LateVote]', e.message));
  }
}

function parseRosterWithStatus(rosterRows, targetDateObj = getISTNow()) {
  const todayName = DAYS_OF_WEEK[targetDateObj.getDay()];
  const todayNum = parseDateComparable(formatISTDate(targetDateObj));
  let votes = {};
  try { votes = JSON.parse(state.settings.OUTREACH_AVAIL_VOTES || '{}'); } catch {}
  const leaveMap = getLeaveMap();

  const voteEntries = Object.entries(votes).filter(([, val]) => Array.isArray(val?.days) && val.days.length > 0);
  const hasPollVotes = voteEntries.length > 0;

  return rosterRows
    .filter((r) => (r[0] || '').trim() && String(r[2] || '').trim().toLowerCase() === 'yes')
    .map((r) => {
      const name = (r[0] || '').trim();
      const phone10 = last10(r[1] || '');
      const cap = Number(r[3]) || Number(state.settings.OUTREACH_DAILY_CAP || 5);
      const allowedEvents = String(r[5] || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
      const leaveUntil = (r[6] || '').trim() || leaveMap[name.toLowerCase()] || '';
      const leaveNum = parseDateComparable(leaveUntil);
      const onLeave = Boolean(leaveNum && todayNum && leaveNum >= todayNum);
      const leaveDaysLeft = onLeave ? Math.max(1, daysUntilDate(leaveUntil)) : 0;

      const vote = votes[phone10] || voteEntries.find(([, val]) => { const vn = (val.name || '').toLowerCase().trim(); const cn = name.toLowerCase().trim(); return vn === cn || vn.startsWith(cn + ' ') || cn.startsWith(vn + ' '); })?.[1];
      const votedToday = Boolean(vote && matchesTodayOption(vote.days, targetDateObj));
      // Allot only if caller voted available for today AND is not marked off/on-leave
      const availableToday = votedToday && !onLeave;

      return { name, phone10, cap, allowedEvents, onLeave, leaveUntil, leaveDaysLeft, votedToday, availableToday };
    });
}

function getAvailableCallersToday(rosterRows, targetDateObj = getISTNow()) {
  return parseRosterWithStatus(rosterRows, targetDateObj).filter((c) => c.availableToday);
}

async function assignDailyCalls({ sendGroupMentionText, sendNotice, targetDateObj = null }) {
  const masterId = getOutreachSheetId();
  const dashId = getDashboardSheetId();
  const [masterRowsRaw, rosterRows] = await Promise.all([
    google.getRows(masterId, 'Master_Outreach!A2:P').catch(() => []),
    google.getRows(masterId, 'Callers_Roster!A2:G').catch(() => []),
  ]);

  if (!rosterRows.length) {
    if (sendNotice) await sendNotice('Callers_Roster tab is empty in Master Outreach Sheet. Add active callers (Name, Phone, Yes, Daily_Cap) first.');
    return;
  }

  let refDate = targetDateObj || getISTNow();
  if (!targetDateObj) {
    try {
      const savedOpts = JSON.parse(state.settings.OUTREACH_AVAIL_OPTIONS || '[]');
      if (Array.isArray(savedOpts) && savedOpts.length && !matchesTodayOption(savedOpts, refDate)) {
        const tom = new Date(refDate.getTime() + 86400000);
        if (matchesTodayOption(savedOpts, tom)) refDate = tom;
      }
    } catch {}
  }
  const availableCallers = getAvailableCallersToday(rosterRows, refDate);
  if (!availableCallers.length) {
    let votes = {};
    try { votes = JSON.parse(state.settings.OUTREACH_AVAIL_VOTES || '{}'); } catch {}
    const summary = Object.entries(votes)
      .filter(([, v]) => Array.isArray(v?.days) && v.days.length)
      .map(([k, v]) => `• ${v.name || k}: ${v.days.join(', ')}`);
    const extra = summary.length
      ? `\n\nRecorded poll votes:\n${summary.join('\n')}\n\nTip: If today isn't in the poll, use /o_assign tomorrow`
      : '\n\nNo poll votes recorded yet. Use /o_give <Name> <count> to allot manually.';
    if (sendNotice) await sendNotice(`No callers marked available for ${formatOptionDate(refDate)}.${extra}`);
    return;
  }

  const todayStr = formatISTDate(refDate);
  const todayNum = parseDateComparable(todayStr);
  const focusMode = (state.settings.OUTREACH_FOCUS_MODE || '').toLowerCase();
  const focusRaw = (state.settings.OUTREACH_FOCUS_EVENT || '').toLowerCase();
  const focusKeywords = focusRaw.split(',').map((s) => s.trim()).filter(Boolean);

  const masterRows = masterRowsRaw.map((row) => Array.from({ length: 16 }, (_, idx) => (row[idx] || '').trim()));
  const eligible = [];
  const seenDailyPhones = new Set();

  for (let i = 0; i < masterRows.length; i++) {
    const r = masterRows[i];
    const p10 = last10(r[2]);
    if (r[6].toLowerCase() === 'exited' || !p10 || seenDailyPhones.has(p10)) continue;
    seenDailyPhones.add(p10);

    const status = r[10] || 'Not Called';
    const review = r[15] || '';
    // Hard blocks from Admin_Review
    if (review.includes('✅') || review.includes('❌') || review.includes('❓') || isHeldContact(review)) continue;

    const nextNum = parseDateComparable(r[13] || '');
    const isAdminRecall = review.includes('🔁') && (nextNum === null || nextNum <= todayNum);
    const isNew = status === 'Not Called';
    if (!isNew && !isAdminRecall) continue;

    const hay = `${r[3]} ${r[4]} ${r[5]}`.toLowerCase();
    const matchIdx = focusKeywords.length ? focusKeywords.findIndex((k) => hay.includes(k)) : -1;
    const matchesFocus = matchIdx >= 0;
    if (focusMode === 'sole' && focusKeywords.length && !matchesFocus) continue;

    const prio = matchesFocus ? matchIdx : (isAdminRecall ? focusKeywords.length + 1 : focusKeywords.length + 2);
    eligible.push({ rowIndex: i, row: r, priority: prio });
  }

  if (!eligible.length) {
    if (sendNotice) await sendNotice(focusMode === 'sole' ? `All eligible contacts for "${focusRaw}" are done! Tell me the next event or run /o_focus sole <Next Event>.` : 'No eligible contacts found.');
    return;
  }

  eligible.sort((a, b) => a.priority - b.priority || contactSortName(a.row[1]).localeCompare(contactSortName(b.row[1])));

  const assignedByCaller = new Map(availableCallers.map((c) => [c.name, []]));
  const remainingQueue = [];

  // Same-caller continuity for recalls
  for (const item of eligible) {
    const prevCaller = item.row[9];
    const match = prevCaller
      ? availableCallers.find((c) => c.name.toLowerCase() === prevCaller.toLowerCase() && callerCanTakeContact(c, item.row))
      : null;
    if (match && assignedByCaller.get(match.name).length < match.cap) {
      assignedByCaller.get(match.name).push(item);
    } else {
      remainingQueue.push(item);
    }
  }

  // Assign round-robin by caller while picking best alphabetical + gender-matched contact (own gender -> unknown -> opposite)
  const usedIndices = new Set();
  const restrictedPool = remainingQueue.filter((item) => isRestrictedContact(item.row));
  const generalPool = remainingQueue.filter((item) => !isRestrictedContact(item.row));

  const pickBestForCaller = (caller, candidates) => {
    const cg = getCallerGender(caller.name);
    let best = null;
    let bestScore = Infinity;
    for (const item of candidates) {
      if (usedIndices.has(item.rowIndex)) continue;
      const gRank = genderPreferenceRank(cg, inferContactGender(item.row[1]));
      const score = item.priority * 10 + gRank;
      if (score < bestScore) {
        bestScore = score;
        best = item;
      }
    }
    return best;
  };

  let progress = true;
  while (progress) {
    progress = false;
    for (const c of availableCallers) {
      if (assignedByCaller.get(c.name).length >= c.cap) continue;
      const hasPrioEvents = (c.allowedEvents || []).length > 0;
      let picked = hasPrioEvents ? pickBestForCaller(c, remainingQueue.filter((it) => callerMatchesPriorityEvent(c, it.row))) : null;
      if (!picked) picked = pickBestForCaller(c, generalPool);
      if (picked) {
        usedIndices.add(picked.rowIndex);
        picked.row[9] = c.name;
        assignedByCaller.get(c.name).push(picked);
        progress = true;
      }
    }
  }

  const todaysCallsRows = [];
  const summaryParts = [];
  const mentions = [];

  let callerSeq = 0;
  for (const c of availableCallers) {
    const list = assignedByCaller.get(c.name) || [];
    if (!list.length) continue;
    list.sort((a, b) => contactSortName(a.row[1]).localeCompare(contactSortName(b.row[1])));
    callerSeq++;
    const tagEnabled = String(state.settings.OUTREACH_TAG_CALLERS || '').toLowerCase() === 'true';
    if (tagEnabled && c.phone10) mentions.push(`91${c.phone10}@s.whatsapp.net`);
    const tagPart = tagEnabled && c.phone10 ? ` (@91${c.phone10})` : '';
    summaryParts.push(`${callerSeq}. *${c.name}*${tagPart} — ${list.length} calls`);
    list.forEach((item, idx) => {
      const r = item.row;
      const shortEv = shortEventLabel(r[5]);
      const dialPhone = formatDialablePhone(r[2]);
      const formLink = buildResponseLinkFormula({ caller: c.name, name: r[1], phone: dialPhone, event: shortEv });
      const roleCollege = [r[7], r[8]].filter(Boolean).join(' — ');
      todaysCallsRows.push([c.name, String(idx + 1), r[1], dialPhone, shortEv, roleCollege, formLink, '⏳ Pending']);
      masterRows[item.rowIndex] = r;
    });
  }

  await google.rewriteTab(dashId, "Todays Calls", TODAY_HEADERS, todaysCallsRows, "USER_ENTERED");
  await google.formatTodaysCallsTab(dashId, todaysCallsRows).catch((e) => console.warn('[Format Todays Calls]', e.message));
  await google.rewriteTab(masterId, 'Master_Outreach', MASTER_HEADERS, masterRows);

  const callersJid = getCallersGroupJid();
  if (callersJid && sendGroupMentionText && summaryParts.length) {
    const baseUrl = (process.env.RENDER_EXTERNAL_URL || 'https://wa-bot-kuhh.onrender.com').replace(/\/$/, '');
    const dashUrl = `${baseUrl}/calls`;
    await sendGroupMentionText(
      callersJid,
      `☀️ *Todays Calls Assigned (${todayStr}):*\n${summaryParts.join(', ')}\n\n📋 Open *Todays Calls* & tap *Response* after each call:\n${dashUrl}`,
      mentions
    );
  }
  if (sendNotice) {
    const focusNote = focusRaw ? ` [Focus: ${focusMode.toUpperCase()} "${focusRaw}"]` : '';
    await sendNotice(`Assigned ${todaysCallsRows.length} calls across ${summaryParts.length} caller(s).${focusNote}`);
  }
}

async function buildUnavailableProposal({ senderJid }) {
  let resolved = senderJid;
  if (String(senderJid || '').includes('@lid')) {
    const mapped = db.getPhoneForLid(senderJid);
    if (mapped) resolved = mapped;
  }
  const p10 = last10(resolved);
  const masterId = getOutreachSheetId();
  const dashId = getDashboardSheetId();
  const [rosterRows, todaysRows] = await Promise.all([
    google.getRows(masterId, 'Callers_Roster!A2:G').catch(() => []),
    google.getRows(dashId, "Todays Calls!A2:H").catch(() => []),
  ]);

  const parsed = parseRosterWithStatus(rosterRows);
  const caller = parsed.find((c) => c.phone10 === p10);
  if (!caller) return null;

  const pendingCount = todaysRows.filter(
    (r) => (r[0] || '').trim().toLowerCase() === caller.name.toLowerCase() && (r[7] || '').includes('Pending')
  ).length;
  const available = parsed.filter((c) => c.availableToday && c.name.toLowerCase() !== caller.name.toLowerCase());
  const onLeave = parsed.filter((c) => c.onLeave && c.name.toLowerCase() !== caller.name.toLowerCase());

  return { callerName: caller.name, pendingCount, available, onLeave };
}

async function executeReassignment({ callerName, sendGroupMentionText, sendNotice }) {
  const masterId = getOutreachSheetId();
  const dashId = getDashboardSheetId();
  const [rosterRows, todaysRows] = await Promise.all([
    google.getRows(masterId, 'Callers_Roster!A2:G').catch(() => []),
    google.getRows(dashId, "Todays Calls!A2:H").catch(() => []),
  ]);

  const available = getAvailableCallersToday(rosterRows).filter((c) => c.name.toLowerCase() !== callerName.toLowerCase());
  if (!available.length) {
    if (sendNotice) await sendNotice(`No other callers are available today to take ${callerName}'s pending calls.`);
    return 0;
  }

  const newlyAssigned = new Map();
  let idx = 0;
  const normalizedToday = todaysRows.map((r) => Array.from({ length: 8 }, (_, k) => (r[k] || '').trim()));
  for (const r of normalizedToday) {
    r[3] = formatDialablePhone(r[3]);
    if ((r[0] || '').toLowerCase() === callerName.toLowerCase() && (r[7] || '').includes('Pending')) {
      const nextC = available[idx % available.length];
      idx++;
      r[0] = nextC.name;
      newlyAssigned.set(nextC.name, (newlyAssigned.get(nextC.name) || 0) + 1);
    }
    r[6] = buildResponseLinkFormula({ caller: r[0], name: r[2], phone: r[3], event: r[4] });
  }

  if (idx > 0) {
    await google.rewriteTab(dashId, "Todays Calls", TODAY_HEADERS, normalizedToday, 'USER_ENTERED');
    await google.formatTodaysCallsTab(dashId, normalizedToday).catch((e) => console.warn('[Format Todays Calls]', e.message));
    const mentions = [];
    const tags = [];
    for (const [name, cnt] of newlyAssigned.entries()) {
      const cObj = available.find((x) => x.name === name);
      const tagEnabled = String(state.settings.OUTREACH_TAG_CALLERS || '').toLowerCase() === 'true';
      if (tagEnabled && cObj?.phone10) {
        mentions.push(`91${cObj.phone10}@s.whatsapp.net`);
        tags.push(`@91${cObj.phone10} (+${cnt})`);
      } else {
        tags.push(`${name} (+${cnt})`);
      }
    }
    const callersJid = getCallersGroupJid();
    if (callersJid && sendGroupMentionText) {
      await sendGroupMentionText(callersJid, `🔄 *${callerName}* is unavailable today. Reassigned *${idx}* pending call(s) to: ${tags.join(', ')}`, mentions);
    }
    if (sendNotice) await sendNotice(`Reassigned ${idx} pending call(s) from ${callerName} to: ${[...newlyAssigned.keys()].join(', ')}.`);
  }
  return idx;
}

async function syncFormResponsesAndReport({ sendNotice, sendReport = false, sendForward = null, onPositiveAlert = null }) {
  const masterId = getOutreachSheetId();
  const dashId = getDashboardSheetId();
  const [formRows, masterRowsRaw, todaysRows, rosterRows] = await Promise.all([
    google.getRows(masterId, 'Form Responses 1!A2:J').catch(() => []),
    google.getRows(masterId, 'Master_Outreach!A2:P').catch(() => []),
    google.getRows(dashId, "Todays Calls!A2:H").catch(() => []),
    google.getRows(masterId, 'Callers_Roster!A2:G').catch(() => []),
  ]);

  const masterRows = masterRowsRaw.map((row) => Array.from({ length: 16 }, (_, idx) => (row[idx] || '').trim()));
  const todayStr = formatISTDate();
  const latestMap = new Map();
  const todayLoggedPhones = new Set();
  const dupCounts = new Map();

  for (const f of formRows) {
    const p10 = last10(f[3] || '');
    if (!p10) continue;
    const key = `${p10}:${(f[1] || '').trim().toLowerCase()}`;
    dupCounts.set(key, (dupCounts.get(key) || 0) + 1);
    const callDate = (f[9] || '').trim() || String(f[0] || '').trim().split(/\s+/)[0] || todayStr;
    if (isSameCalendarDate(f[0], todayStr) || isSameCalendarDate(f[9], todayStr)) todayLoggedPhones.add(p10);
    const prevSub = latestMap.get(p10);
    const curStatus = (f[5] || '').trim();
    const curResp = (f[6] || '').trim();
    const curInt = (f[7] || '').trim();
    latestMap.set(p10, {
      timestamp: (f[0] || '').trim(),
      callDate,
      caller: (f[1] || '').trim() || prevSub?.caller || '',
      name: (f[2] || '').trim() || prevSub?.name || '',
      phone: p10,
      event: (f[4] || '').trim() || prevSub?.event || '',
      status: prevSub ? pickBestStatus(prevSub.status, curStatus) : curStatus,
      latestStatus: curStatus,
      response: prevSub ? pickBestResponse(prevSub.response, curResp) : curResp,
      interest: prevSub ? mergeInterests(prevSub.interest, curInt) : curInt,
      notes: (f[8] || '').trim(),
    });
  }

  // Instant Telegram alert for newly arrived Positive / Callback responses
  try {
    const prevAlerted = Number(state.settings.OUTREACH_LAST_ALERTED_FORM_ROW);
    if (!Number.isFinite(prevAlerted) || state.settings.OUTREACH_LAST_ALERTED_FORM_ROW === undefined || state.settings.OUTREACH_LAST_ALERTED_FORM_ROW === '') {
      await saveSetting('OUTREACH_LAST_ALERTED_FORM_ROW', String(formRows.length), 'Last alerted Form Responses 1 row count');
    } else if (formRows.length > prevAlerted) {
      const newRows = formRows.slice(prevAlerted);
      await saveSetting('OUTREACH_LAST_ALERTED_FORM_ROW', String(formRows.length), 'Last alerted Form Responses 1 row count');
      if (onPositiveAlert) {
        const { getAdminUrl } = require('./outreachWeb');
        const adminUrl = getAdminUrl();
        for (const nr of newRows) {
          const st = String(nr[5] || '').trim();
          const rp = String(nr[6] || '').trim();
          const low = `${st} ${rp}`.toLowerCase();
          if (low.includes('positive') || low.includes('interested') || low.includes('callback')) {
            const escT = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            const cName = escT(nr[2] || 'Unknown');
            const cPhone = escT(last10(nr[3] || '') || nr[3] || '');
            const cCaller = escT(nr[1] || 'Caller');
            const cInt = escT(nr[7] || '');
            const cNote = escT((nr[8] || '').slice(0, 220));
            const icon = low.includes('highly positive') ? '🌟' : (low.includes('callback') ? '📞' : '🟢');
            const msg = `${icon} <b>${escT(rp || st)}</b> — <b>${cName}</b> (${cPhone})\nCaller: ${cCaller}${cInt ? ` • Interest: ${cInt}` : ''}${cNote ? `\n<i>${cNote}</i>` : ''}\n<a href="${adminUrl}">Open Admin Review ↗</a>`;
            await onPositiveAlert(msg).catch(() => {});
          }
        }
      }
    }
  } catch (e) { console.warn('[Positive Alert]', e.message); }

  let updated = 0;
  const nameUpdates = [];
  const eventMismatches = [];

  for (const r of masterRows) {
    const p10 = last10(r[2] || '');
    const sub = latestMap.get(p10);
    if (!sub) continue;

    if (sub.name && r[1] && sub.name.toLowerCase() !== r[1].toLowerCase() && sub.name !== '(Pending Name)') {
      nameUpdates.push(`${r[1]} -> ${sub.name} (${r[2]})`);
      r[1] = sub.name;
    }
    if (sub.event && r[5] && sub.event.toLowerCase() !== r[5].toLowerCase()) {
      eventMismatches.push(`${r[1]} (${r[2]}): Sheet="${r[5]}" vs Form="${sub.event}"`);
    }

    if (sub.caller) r[9] = sub.caller;
    if (sub.status) r[10] = pickBestStatus(r[10], sub.status);
    if (sub.response) r[11] = pickBestResponse(r[11], sub.response);
    if (sub.interest) r[12] = mergeInterests(r[12], sub.interest);

    // Preserve concise multi-call history without duplicates
    const histEntry = `[${sub.callDate}] ${sub.status || 'Called'}${sub.response ? ` (${sub.response})` : ''}${sub.notes ? `: ${sub.notes}` : ''}`;
    const isNewEntry = !r[14].includes(histEntry);
    if (isNewEntry) {
      r[14] = r[14] ? `${r[14]} | ${histEntry}` : histEntry;
    }

    // Auto-queue recalls for Not Answered / Callback Scheduled / follow-up dates (never override manual ✅ / ❌ / ❓ / ⏸️)
    const manualLocked = r[15].includes('✅') || r[15].includes('❌') || r[15].includes('❓') || isHeldContact(r[15]);
    const latestSt = (sub.latestStatus || sub.status || '').toLowerCase();
    const isNotAnsweredLatest = /not answered|busy|switched off|no answer|not reachable/.test(latestSt);
    const isCallbackLatest = /callback|follow/.test(latestSt);
    const baseCallDate = parseCallDateToObj(sub.callDate || sub.timestamp);
    const parsedFollowUp = parseFollowUpDateFromNote(sub.notes || '', baseCallDate);

    if (!manualLocked) {
      if (parsedFollowUp) {
        r[13] = parsedFollowUp;
        r[15] = '🔁';
      } else if (isCallbackLatest) {
        r[13] = addDaysFormatIST(baseCallDate, 1);
        r[15] = '🔁';
      } else if (isNotAnsweredLatest) {
        const naAttempts = (r[14].match(/not answered|busy|switched off|no answer/gi) || []).length;
        if (naAttempts >= 3) {
          r[15] = '❓'; // Cap after 3 unanswered attempts for admin review
        } else {
          r[13] = addDaysFormatIST(baseCallDate, 1);
          r[15] = '🔁';
        }
      } else if (todayLoggedPhones.has(p10) && r[15].includes('🔁')) {
        // Completed call with no new follow-up date -> clear recall flag
        r[15] = '';
      }
    }
    updated++;
  }

  const heldPhones = new Set(
    masterRows.filter((r) => isHeldContact(r[15] || '')).map((r) => last10(r[2] || '')).filter(Boolean)
  );
  let todaysUpdated = 0;
  let heldRemoved = 0;
  const keptToday = [];
  for (const rawT of todaysRows) {
    const t = Array.from({ length: 8 }, (_, k) => (rawT[k] || '').trim());
    const p10 = last10(t[3] || '');
    const isDone = (t[7] || '').includes('Done');
    if (!isDone && heldPhones.has(p10)) {
      heldRemoved++;
      todaysUpdated++;
      continue;
    }
    t[3] = formatDialablePhone(t[3]);
    t[6] = buildResponseLinkFormula({ caller: t[0], name: t[2], phone: t[3], event: t[4] });
    if (todayLoggedPhones.has(p10) && !isDone) {
      t[7] = '✅ Done';
      todaysUpdated++;
    }
    keptToday.push(t);
  }
  if (heldRemoved > 0) {
    const seqMap = new Map();
    for (const t of keptToday) {
      const n = (seqMap.get(t[0]) || 0) + 1;
      seqMap.set(t[0], n);
      t[1] = String(n);
    }
  }
  const normalizedToday = keptToday;

  if (updated > 0) {
    await google.rewriteTab(masterId, 'Master_Outreach', MASTER_HEADERS, masterRows);
  }
  if (todaysUpdated > 0) {
    await google.rewriteTab(dashId, "Todays Calls", TODAY_HEADERS, normalizedToday, 'USER_ENTERED');
    await google.formatTodaysCallsTab(dashId, normalizedToday).catch((e) => console.warn('[Format Todays Calls]', e.message));
    callsPageCache.fetchedAt = 0;
  }

  // Sync Call_History_Feed (powers My_Calls_Log filter) and Leaderboard & Attendance on Dashboard
  const historyRows = formRows
    .filter((f) => (f[1] || '').trim() || (f[2] || '').trim() || last10(f[3] || ''))
    .map((f) => [
      (f[9] || '').trim() || String(f[0] || '').trim().split(/\s+/)[0] || todayStr,
      (f[1] || '').trim(),
      (f[2] || '').trim(),
      formatDialablePhone(f[3] || ''),
      (f[4] || '').trim(),
      (f[5] || '').trim(),
      (f[6] || '').trim(),
      (f[7] || '').trim(),
      (f[8] || '').trim(),
    ]);
  await google.rewriteTab(dashId, 'Call_History_Feed', HISTORY_HEADERS, historyRows).catch(() => {});

  const activeRoster = parseRosterWithStatus(rosterRows);
  if (activeRoster.length) {
    let votes = {};
    try { votes = JSON.parse(state.settings.OUTREACH_AVAIL_VOTES || '{}'); } catch {}
    const voteEntries = Object.entries(votes).filter(([, val]) => Array.isArray(val?.days) && val.days.length > 0);

    const lbRows = activeRoster.map((c, idx) => {
      const rowNum = idx + 2;
      const cn = c.name.toLowerCase();
      const vObj = votes[c.phone10] || voteEntries.find(([, val]) => {
        const vn = (val.name || '').toLowerCase().trim();
        return vn === cn || vn.startsWith(cn + ' ') || cn.startsWith(vn + ' ');
      })?.[1];
      const availDays = Array.isArray(vObj?.days) ? vObj.days.filter((d) => !String(d).startsWith('❌')).length : 0;
      const completed = historyRows.filter((h) => h[1].toLowerCase() === cn).length;
      const pendingToday = normalizedToday.filter((t) => t[0].toLowerCase() === cn && !(t[7] || '').includes('Done')).length;
      const totalAssigned = completed + pendingToday;
      const positive = historyRows.filter((h) => h[1].toLowerCase() === cn && /positive/i.test(h[6] || '')).length;
      return [
        c.name,
        String(availDays),
        String(totalAssigned),
        String(completed),
        String(pendingToday),
        `=IF(C${rowNum}>0, D${rowNum}/C${rowNum}, 0)`,
        String(positive),
        todayStr,
      ];
    });
    const lastRow = activeRoster.length + 1;
    lbRows.push([
      'Total',
      `=SUM(B2:B${lastRow})`,
      `=SUM(C2:C${lastRow})`,
      `=SUM(D2:D${lastRow})`,
      `=SUM(E2:E${lastRow})`,
      `=IF(C${lastRow + 1}>0, D${lastRow + 1}/C${lastRow + 1}, 0)`,
      `=SUM(G2:G${lastRow})`,
      '-',
    ]);
    await google.rewriteTab(dashId, 'Leaderboard & Attendance', LEADERBOARD_HEADERS, lbRows, 'USER_ENTERED').catch(() => {});
  }

  const pendingAdminReview = masterRows.filter(
    (r) => r[6].toLowerCase() !== 'exited' && r[10] && r[10] !== 'Not Called' && !r[15]
  ).length;

  if (sendReport && sendNotice) {
    const stats = new Map();
    let totalDone = 0;
    let totalAssigned = 0;
    for (const t of todaysRows) {
      const c = (t[0] || '').trim();
      if (!c) continue;
      const cur = stats.get(c) || { total: 0, done: 0 };
      cur.total++;
      totalAssigned++;
      if ((t[7] || '').includes('Done')) {
        cur.done++;
        totalDone++;
      }
      stats.set(c, cur);
    }
    const lines = [...stats.entries()].map(([c, s]) => `• ${c}: ${s.done}/${s.total} ${s.done === s.total ? '✅' : '⚠️'}`);
    const anomalies = [...dupCounts.values()].filter((v) => v >= 3).length;

    const cleanReport = [
      `Daily Call Accountability Report (${todayStr})`,
      lines.length ? lines.join('\n') : 'No calls assigned today.',
      `\nTotal: ${totalDone}/${totalAssigned} completed`,
    ].join('\n');

    const adminExtras = [
      `\nPending your review in Master_Outreach: ${pendingAdminReview}`,
      anomalies ? `• ${anomalies} contact(s) with 3+ form submissions` : '',
      nameUpdates.length ? `• Name updated by caller (${nameUpdates.length}): ${nameUpdates.slice(0, 5).join('; ')}` : '',
      eventMismatches.length ? `• Event mismatch flagged (${eventMismatches.length}): ${eventMismatches.slice(0, 5).join('; ')}` : '',
    ].filter(Boolean).join('\n');

    await sendNotice(`${cleanReport}${adminExtras}`);

    const fwdJid = (state.settings.OUTREACH_REPORT_FORWARD_JID || '').trim();
    if (fwdJid && sendForward && totalAssigned > 0) {
      await sendForward(fwdJid, cleanReport).catch(() => {});
    }
  }
}

async function checkKeywordGroupDiscovery({ sock, groupJid, sendNotice }) {
  if (!groupJid || alertedKeywordGroups.has(groupJid)) return;
  const alreadyTracked = state.trackedGroups.some((t) => t.groupJid === groupJid);
  if (alreadyTracked) return;
  const meta = await sock.groupMetadata(groupJid).catch(() => null);
  const name = meta?.subject || '';
  if (!name) return;
  if (/(event|response|outreach|climate|vsc|readspace)/i.test(name)) {
    alertedKeywordGroups.add(groupJid);
    if (sendNotice) {
      await sendNotice(`Detected outreach-matching group: ${name} (${groupJid}).`);
    }
  }
}


function escPdf(str = '') {
  return String(str || '')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function buildMultiPagePdf(title, subtitle, lines) {
  const linesPerPage = 42;
  const pages = [];
  for (let i = 0; i < Math.max(1, lines.length); i += linesPerPage) {
    pages.push(lines.slice(i, i + linesPerPage));
  }

  const objects = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '', // placeholder for /Pages
    '3 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Courier >> endobj',
    '4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >> endobj',
  ];
  const pageIds = [];

  pages.forEach((chunk, pIdx) => {
    const streamOps = [
      `BT /F2 13 Tf 36 760 Td (${escPdf(title)}) Tj ET`,
      `BT /F1 8 Tf 36 745 Td (${escPdf(subtitle)} | Page ${pIdx + 1}/${pages.length}) Tj ET`,
      `BT /F1 8 Tf 36 730 Td (${escPdf('No. | Name                 | Phone         | Event                | Status / Notes')}) Tj ET`,
      `BT /F1 8 Tf 36 720 Td (${escPdf('-'.repeat(98))}) Tj ET`,
    ];
    let y = 706;
    for (const line of chunk) {
      streamOps.push(`BT /F1 7.5 Tf 36 ${y} Td (${escPdf(line)}) Tj ET`);
      y -= 15;
    }
    const streamBody = streamOps.join('\n');
    const contentId = objects.length + 1;
    objects.push(`${contentId} 0 obj << /Length ${Buffer.byteLength(streamBody, 'utf8')} >> stream\n${streamBody}\nendstream endobj`);
    const pageId = objects.length + 1;
    objects.push(`${pageId} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentId} 0 R /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> >> endobj`);
    pageIds.push(`${pageId} 0 R`);
  });

  objects[1] = `2 0 obj << /Type /Pages /Kids [${pageIds.join(' ')}] /Count ${pageIds.length} >> endobj`;

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj + '\n';
  }
  const xrefPos = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

async function generateOutreachExportPdf({ filter = 'interested', eventQuery = '' }) {
  const masterId = getOutreachSheetId();
  const rowsRaw = await google.getRows(masterId, 'Master_Outreach!A2:P').catch(() => []);
  const f = String(filter || 'interested').toLowerCase();
  const eq = String(eventQuery || '').trim().toLowerCase();

  const filterMap = {
    interested: { label: 'Interested', match: (r) => (r[15] || '').includes('✅') },
    not_interested: { label: 'Not Interested', match: (r) => (r[15] || '').includes('❌') },
    recall: { label: 'Recall', match: (r) => (r[15] || '').includes('🔁') },
    unclear: { label: 'Unclear / Needs Check', match: (r) => (r[15] || '').includes('❓') },
    all: { label: 'All Contacts', match: () => true },
  };
  const cfg = filterMap[f] || filterMap.interested;

  const matched = [];
  for (const row of rowsRaw) {
    const r = Array.from({ length: 16 }, (_, i) => (row[i] || '').trim());
    if (r[6].toLowerCase() === 'exited' || !last10(r[2])) continue;
    if (!cfg.match(r)) continue;
    if (eq && !`${r[3]} ${r[4]} ${r[5]}`.toLowerCase().includes(eq)) continue;
    matched.push(r);
  }

  const lines = matched.map((r, idx) => {
    const no = String(idx + 1).padEnd(3, ' ');
    const name = (r[1] || '').slice(0, 20).padEnd(20, ' ');
    const phone = (r[2] || '').slice(0, 13).padEnd(13, ' ');
    const ev = (r[5] || '').slice(0, 20).padEnd(20, ' ');
    const detail = [r[10], r[11], r[12], r[14]].filter(Boolean).join(' - ').slice(0, 34);
    return `${no} | ${name} | ${phone} | ${ev} | ${detail}`;
  });

  if (!lines.length) lines.push('No matching contacts found for this filter.');
  const title = `VSC x Climate Within - Outreach Export (${cfg.label})`;
  const subtitle = `Date: ${formatISTDate()} | Filter: ${eq || 'All Events'} | Total: ${matched.length}`;
  const buffer = buildMultiPagePdf(title, subtitle, lines);
  const safeSlug = `${f}${eq ? '_' + eq.replace(/[^a-z0-9]+/g, '_') : ''}`;
  return { buffer, filename: `outreach_${safeSlug}.pdf`, count: matched.length, label: cfg.label };
}


async function getAvailabilityPollStatus() {
  const masterId = getOutreachSheetId();
  const rosterRows = await google.getRows(masterId, 'Callers_Roster!A2:G').catch(() => []);
  const now = getISTNow();
  const parsed = parseRosterWithStatus(rosterRows, now);
  let votes = {};
  try { votes = JSON.parse(state.settings.OUTREACH_AVAIL_VOTES || '{}'); } catch {}
  let savedOpts = [];
  try { savedOpts = JSON.parse(state.settings.OUTREACH_AVAIL_OPTIONS || '[]'); } catch {}
  const voteEntries = Object.entries(votes).filter(([, val]) => Array.isArray(val?.days) && val.days.length > 0);

  const lines = [];
  const notVoted = [];
  for (const c of parsed) {
    const cn = c.name.toLowerCase();
    const vObj = votes[c.phone10] || voteEntries.find(([, val]) => {
      const vn = (val.name || '').toLowerCase().trim();
      return vn === cn || vn.startsWith(cn + ' ') || cn.startsWith(vn + ' ');
    })?.[1];
    const leaveTag = c.onLeave ? ` [OFF till ${c.leaveUntil}]` : '';
    if (vObj && Array.isArray(vObj.days) && vObj.days.length) {
      lines.push(`• ${c.name}${leaveTag}: ${vObj.days.join(', ')}`);
    } else {
      notVoted.push(`${c.name}${leaveTag}`);
    }
  }
  const rangeLabel = savedOpts.length
    ? `${savedOpts[0]} -> ${savedOpts.filter((o) => !String(o).startsWith('❌')).slice(-1)[0] || savedOpts[0]}`
    : 'No active poll';
  return {
    todayLabel: formatOptionDate(now),
    rangeLabel,
    votedLines: lines,
    notVoted,
  };
}


async function setCallerPriorityEvents({ callerQuery, eventsText }) {
  const masterId = getOutreachSheetId();
  const rosterRows = await google.getRows(masterId, 'Callers_Roster!A2:G').catch(() => []);
  const q = String(callerQuery || '').trim().toLowerCase();
  const q10 = last10(callerQuery || '');
  const idx = rosterRows.findIndex((r) => {
    const n = (r[0] || '').trim().toLowerCase();
    const p = last10(r[1] || '');
    return (q10 && p === q10) || n === q || n.includes(q);
  });
  if (idx < 0) return { ok: false, message: `Caller "${callerQuery}" not found in Callers_Roster.` };
  const rowNum = idx + 2;
  const callerName = (rosterRows[idx][0] || '').trim();
  const val = /^(clear|none|reset|default)$/i.test(String(eventsText || '').trim()) ? '' : String(eventsText || '').trim();
  await google.updateRange(masterId, `Callers_Roster!F${rowNum}`, [[val]], 'RAW');
  return {
    ok: true,
    message: val
      ? `Set priority events for ${callerName}: ${val}`
      : `Cleared custom priority events for ${callerName} (now follows global focus).`,
  };
}

async function swapCallerCalls({ callerQuery, selector = 'all', targetCallerQuery = '', sendGroupMentionText = null, sendNotice = null }) {
  return withTodaysCallsLock(async () => {
    const masterId = getOutreachSheetId();
    const dashId = getDashboardSheetId();
    const [masterRowsRaw, rosterRows, todaysRowsRaw] = await Promise.all([
      google.getRows(masterId, 'Master_Outreach!A2:P').catch(() => []),
      google.getRows(masterId, 'Callers_Roster!A2:G').catch(() => []),
      google.getRows(dashId, 'Todays Calls!A2:H').catch(() => []),
    ]);

    const parsed = parseRosterWithStatus(rosterRows);
    const findCaller = (qRaw) => {
      const q = String(qRaw || '').trim().toLowerCase();
      const q10 = last10(qRaw || '');
      return parsed.find((c) => (q10 && c.phone10 === q10) || c.name.toLowerCase() === q || c.name.toLowerCase().includes(q));
    };

    const caller = findCaller(callerQuery);
    if (!caller) {
      if (sendNotice) await sendNotice(`Caller "${callerQuery}" not found in active Callers_Roster.`);
      return 0;
    }

    const targetCaller = targetCallerQuery ? findCaller(targetCallerQuery) : null;
    if (targetCallerQuery && !targetCaller) {
      if (sendNotice) await sendNotice(`Target caller "${targetCallerQuery}" not found in active Callers_Roster.`);
      return 0;
    }

    const todayRows = todaysRowsRaw.map((r) => Array.from({ length: 8 }, (_, k) => (r[k] || '').trim()));
    const isAll = !selector || String(selector).toLowerCase() === 'all';
    const targetSnos = isAll
      ? null
      : new Set(String(selector).split(',').map((s) => String(Number(s.trim()))).filter((s) => s !== 'NaN' && Number(s) > 0));

    const matchIndices = [];
    todayRows.forEach((r, idx) => {
      if (r[0].toLowerCase() !== caller.name.toLowerCase()) return;
      if ((r[7] || '').includes('Done')) return;
      if (isAll || (targetSnos && targetSnos.has(r[1]))) matchIndices.push(idx);
    });

    if (!matchIndices.length) {
      if (sendNotice) await sendNotice(`No matching pending call(s) found for ${caller.name}${isAll ? '' : ` (S.No. ${[...(targetSnos || [])].join(', ')})`}.`);
      return 0;
    }

    const masterRows = masterRowsRaw.map((row) => Array.from({ length: 16 }, (_, idx) => (row[idx] || '').trim()));

    // Mode 1: Shift matching pending call(s) to another caller
    if (targetCaller) {
      const shiftedNames = [];
      for (const idx of matchIndices) {
        const r = todayRows[idx];
        const p10 = last10(r[3]);
        r[0] = targetCaller.name;
        shiftedNames.push(r[2]);
        const mRow = masterRows.find((m) => last10(m[2]) === p10);
        if (mRow) mRow[9] = targetCaller.name;
      }
      // Re-number S. No. per caller and rebuild links
      const seqByCaller = new Map();
      for (const r of todayRows) {
        const key = r[0];
        const n = (seqByCaller.get(key) || 0) + 1;
        seqByCaller.set(key, n);
        r[1] = String(n);
        r[3] = formatDialablePhone(r[3]);
        r[6] = buildResponseLinkFormula({ caller: r[0], name: r[2], phone: r[3], event: r[4] });
      }
      await google.rewriteTab(dashId, 'Todays Calls', TODAY_HEADERS, todayRows, 'USER_ENTERED');
      await google.formatTodaysCallsTab(dashId, todayRows).catch((e) => console.warn('[Format Todays Calls]', e.message));
      await google.rewriteTab(masterId, 'Master_Outreach', MASTER_HEADERS, masterRows);
      if (sendNotice) await sendNotice(`Shifted ${matchIndices.length} call(s) from ${caller.name} to ${targetCaller.name}: ${shiftedNames.join(', ')}`);
      return matchIndices.length;
    }

    // Mode 2: Replace matching pending call(s) with fresh eligible contacts
    const excludedPhones = new Set(todayRows.map((r) => last10(r[3])).filter(Boolean));
    for (const idx of matchIndices) {
      const oldP10 = last10(todayRows[idx][3]);
      const mRow = masterRows.find((m) => last10(m[2]) === oldP10);
      if (mRow && mRow[9].toLowerCase() === caller.name.toLowerCase()) mRow[9] = '';
    }

    const todayNum = parseDateComparable(formatISTDate());
    const focusMode = (state.settings.OUTREACH_FOCUS_MODE || '').toLowerCase();
    const focusRaw = (state.settings.OUTREACH_FOCUS_EVENT || '').toLowerCase();
    const focusKeywords = focusRaw.split(',').map((s) => s.trim()).filter(Boolean);
    const eligible = [];
    for (let i = 0; i < masterRows.length; i++) {
      const r = masterRows[i];
      const p10 = last10(r[2]);
      if (r[6].toLowerCase() === 'exited' || !p10 || excludedPhones.has(p10)) continue;
      const status = r[10] || 'Not Called';
      const review = r[15] || '';
      if (review.includes('✅') || review.includes('❌') || review.includes('❓') || isHeldContact(review)) continue;
      const nextNum = parseDateComparable(r[13] || '');
      const isAdminRecall = review.includes('🔁') && (nextNum === null || nextNum <= todayNum);
      if (status !== 'Not Called' && !isAdminRecall) continue;
      if (!callerCanTakeContact(caller, r)) continue;
      const hay = `${r[3]} ${r[4]} ${r[5]}`.toLowerCase();
      const matchIdx = focusKeywords.length ? focusKeywords.findIndex((k) => hay.includes(k)) : -1;
      if (focusMode === 'sole' && focusKeywords.length && matchIdx < 0) continue;
      const callerPrioBonus = callerMatchesPriorityEvent(caller, r) ? -20 : 0;
      const prio = (matchIdx >= 0 ? matchIdx : (isAdminRecall ? focusKeywords.length + 1 : focusKeywords.length + 2)) + callerPrioBonus;
      eligible.push({ rowIndex: i, row: r, priority: prio });
    }

    const cg = getCallerGender(caller.name);
    eligible.sort((a, b) =>
      a.priority - b.priority
      || genderPreferenceRank(cg, inferContactGender(a.row[1])) - genderPreferenceRank(cg, inferContactGender(b.row[1]))
      || contactSortName(a.row[1]).localeCompare(contactSortName(b.row[1]))
    );

    const replacements = eligible.slice(0, matchIndices.length);
    if (!replacements.length) {
      if (sendNotice) await sendNotice(`No replacement contacts available for ${caller.name}.`);
      return 0;
    }

    const swappedLabels = [];
    matchIndices.forEach((tIdx, k) => {
      const rep = replacements[k];
      if (!rep) return;
      const oldName = todayRows[tIdx][2];
      const r = rep.row;
      r[9] = caller.name;
      masterRows[rep.rowIndex] = r;
      const shortEv = shortEventLabel(r[5]);
      const dialPhone = formatDialablePhone(r[2]);
      const roleCollege = [r[7], r[8]].filter(Boolean).join(' — ');
      todayRows[tIdx] = [caller.name, todayRows[tIdx][1], r[1], dialPhone, shortEv, roleCollege, '', '⏳ Pending'];
      swappedLabels.push(`${oldName} -> ${r[1]}`);
    });

    for (const r of todayRows) {
      r[3] = formatDialablePhone(r[3]);
      r[6] = buildResponseLinkFormula({ caller: r[0], name: r[2], phone: r[3], event: r[4] });
    }

    await google.rewriteTab(dashId, 'Todays Calls', TODAY_HEADERS, todayRows, 'USER_ENTERED');
    await google.formatTodaysCallsTab(dashId, todayRows).catch((e) => console.warn('[Format Todays Calls]', e.message));
    await google.rewriteTab(masterId, 'Master_Outreach', MASTER_HEADERS, masterRows);
    if (sendNotice) await sendNotice(`Swapped ${swappedLabels.length} call(s) for ${caller.name}:\n• ${swappedLabels.join('\n• ')}`);
    return swappedLabels.length;
  });
}

async function formatDashboardNow() {
  const dashId = getDashboardSheetId();
  const todaysRows = await google.getRows(dashId, 'Todays Calls!A2:H').catch(() => []);
  await google.formatTodaysCallsTab(dashId, todaysRows);
  return todaysRows.length;
}


let callsPageCache = { rows: [], fetchedAt: 0 };
let lastOnDemandSyncAt = 0;

function escHtml(s = '') {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function renderTodaysCallsHtml({ selectedCaller = '', forceRefresh = false } = {}) {
  const dashId = getDashboardSheetId();
  const nowMs = Date.now();
  if (forceRefresh && nowMs - lastOnDemandSyncAt > 20000) {
    lastOnDemandSyncAt = nowMs;
    await syncFormResponsesAndReport({ sendNotice: null, sendReport: false }).catch(() => {});
  }
  if (forceRefresh || nowMs - callsPageCache.fetchedAt > 15000) {
    const raw = await google.getRows(dashId, 'Todays Calls!A2:H').catch(() => []);
    callsPageCache = { rows: raw, fetchedAt: nowMs };
  }
  const rows = callsPageCache.rows
    .map((r) => ({
      caller: (r[0] || '').trim(),
      sno: (r[1] || '').trim(),
      name: (r[2] || '').trim(),
      phone: formatDialablePhone(r[3] || ''),
      event: (r[4] || '').trim(),
      role: (r[5] || '').trim(),
      status: (r[7] || '⏳ Pending').trim(),
    }))
    .filter((r) => r.caller && (r.name || r.phone));

  const callerCounts = new Map();
  for (const r of rows) {
    callerCounts.set(r.caller, (callerCounts.get(r.caller) || 0) + 1);
  }
  const callers = [...callerCounts.keys()];
  const doneCount = rows.filter((r) => r.status.includes('Done')).length;
  const pendingCount = rows.length - doneCount;
  const sheetUrl = `https://docs.google.com/spreadsheets/d/${dashId}/view`;
  const todayStr = formatISTDate();

  const pillsHtml = [
    `<button class="pill${!selectedCaller ? ' active' : ''}" data-caller="">All (${rows.length})</button>`,
    ...callers.map((c) => {
      const act = selectedCaller.toLowerCase() === c.toLowerCase() ? ' active' : '';
      return `<button class="pill${act}" data-caller="${escHtml(c)}">${escHtml(c)} (${callerCounts.get(c)})</button>`;
    }),
  ].join('');

  const cardsHtml = rows.length
    ? rows.map((r) => {
        const isDone = r.status.includes('Done');
        const formUrl = buildPrefilledFormUrl({ caller: r.caller, name: r.name, phone: r.phone, event: r.event });
        const hidden = selectedCaller && selectedCaller.toLowerCase() !== r.caller.toLowerCase() ? ' style="display:none"' : '';
        return `
      <div class="card${isDone ? ' done' : ''}" data-caller="${escHtml(r.caller)}"${hidden}>
        <div class="card-top">
          <div class="meta">
            <span class="caller-tag">${escHtml(r.caller)} #${escHtml(r.sno)}</span>
            ${r.event ? `<span class="event-tag">${escHtml(r.event)}</span>` : ''}
          </div>
          <span class="status ${isDone ? 'st-done' : 'st-pend'}">${isDone ? '✅ Done' : '⏳ Pending'}</span>
        </div>
        <div class="name">${escHtml(r.name || '(Pending Name)')}</div>
        ${r.role ? `<div class="role">${escHtml(r.role)}</div>` : ''}
        <div class="actions">
          <a class="btn btn-call" href="tel:${escHtml(r.phone)}">📞 ${escHtml(r.phone)}</a>
          <a class="btn btn-resp" href="${escHtml(formUrl)}" target="_blank" rel="noopener">📝 Response</a>
        </div>
      </div>`;
      }).join('')
    : '<div class="empty">No calls assigned for today yet.</div>';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
  <title>Today's Calls — VSC × Climate Within</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f3f6f4; color: #1f2937; }
    header { background: #0f5132; color: #fff; padding: 14px 16px; position: sticky; top: 0; z-index: 10; box-shadow: 0 2px 6px rgba(0,0,0,.12); }
    .hdr-row { display: flex; justify-content: space-between; align-items: center; gap: 10px; }
    h1 { margin: 0; font-size: 17px; font-weight: 700; }
    .sub { font-size: 12px; opacity: .9; margin-top: 3px; }
    .ref-btn { background: rgba(255,255,255,.18); color: #fff; text-decoration: none; padding: 6px 11px; border-radius: 6px; font-size: 12px; font-weight: 600; white-space: nowrap; }
    .pills { display: flex; gap: 7px; overflow-x: auto; padding: 10px 14px; background: #fff; border-bottom: 1px solid #dce6e0; -webkit-overflow-scrolling: touch; }
    .pill { border: 1px solid #cbd5e1; background: #fff; color: #334155; padding: 6px 12px; border-radius: 999px; font-size: 13px; font-weight: 600; cursor: pointer; white-space: nowrap; }
    .pill.active { background: #0f5132; color: #fff; border-color: #0f5132; }
    main { max-width: 680px; margin: 0 auto; padding: 12px 14px 28px; }
    .card { background: #fff; border: 1px solid #dce6e0; border-radius: 10px; padding: 12px 14px; margin-bottom: 11px; box-shadow: 0 1px 2px rgba(0,0,0,.04); }
    .card.done { opacity: .78; background: #f8fdf9; }
    .card-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 6px; }
    .meta { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
    .caller-tag { font-size: 11px; font-weight: 700; background: #e8f4ee; color: #0f5132; padding: 2px 8px; border-radius: 4px; }
    .event-tag { font-size: 11px; font-weight: 600; background: #eff6ff; color: #1d4ed8; padding: 2px 8px; border-radius: 4px; }
    .status { font-size: 11px; font-weight: 700; padding: 3px 8px; border-radius: 999px; white-space: nowrap; }
    .st-pend { background: #fef3c7; color: #92400e; }
    .st-done { background: #dcfce7; color: #166534; }
    .name { font-size: 16px; font-weight: 700; color: #111827; margin-bottom: 2px; }
    .role { font-size: 12px; color: #64748b; margin-bottom: 8px; }
    .actions { display: grid; grid-template-columns: 1fr 1fr; gap: 9px; margin-top: 9px; }
    .btn { display: inline-flex; justify-content: center; align-items: center; padding: 10px 12px; border-radius: 8px; font-size: 14px; font-weight: 700; text-decoration: none; text-align: center; }
    .btn-call { background: #eef6f1; color: #0f5132; border: 1px solid #b7d7c5; }
    .btn-resp { background: #1a73e8; color: #fff; }
    .empty { text-align: center; padding: 36px 16px; color: #64748b; font-size: 14px; }
    footer { text-align: center; padding: 12px 16px 26px; font-size: 12px; color: #64748b; }
    footer a { color: #0f5132; font-weight: 600; }
  </style>
</head>
<body>
  <header>
    <div class="hdr-row">
      <div>
        <h1>Today's Calls (${escHtml(todayStr)})</h1>
        <div class="sub">${doneCount} Done • ${pendingCount} Pending • 1-Tap Call &amp; Response</div>
      </div>
      <a class="ref-btn" href="/calls?refresh=1${selectedCaller ? `&caller=${encodeURIComponent(selectedCaller)}` : ''}">↻ Refresh</a>
    </div>
  </header>
  <div class="pills">${pillsHtml}</div>
  <main>${cardsHtml}</main>
  <footer>
    <a href="${escHtml(sheetUrl)}" target="_blank" rel="noopener">Open Full Dashboard Sheet (Leaderboard &amp; Log)</a>
  </footer>
  <script>
    document.querySelectorAll('.pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        const c = btn.dataset.caller;
        document.querySelectorAll('.pill').forEach((b) => b.classList.toggle('active', b === btn));
        document.querySelectorAll('.card').forEach((card) => {
          card.style.display = (!c || card.dataset.caller.toLowerCase() === c.toLowerCase()) ? '' : 'none';
        });
        const url = new URL(location.href);
        if (c) url.searchParams.set('caller', c); else url.searchParams.delete('caller');
        url.searchParams.delete('refresh');
        history.replaceState(null, '', url.toString());
      });
    });
  </script>
</body>
</html>`;
}


async function setContactsHold({ query = '', hold = true }) {
  const q = String(query || '').trim();
  if (!q) return { ok: false, message: `Provide a contact name, 10-digit phone, or event/college keyword (e.g. GSVM).` };
  const masterId = getOutreachSheetId();
  const masterRowsRaw = await google.getRows(masterId, 'Master_Outreach!A2:P').catch(() => []);
  const masterRows = masterRowsRaw.map((row) => Array.from({ length: 16 }, (_, idx) => (row[idx] || '').trim()));
  const qLow = q.toLowerCase();
  const q10 = last10(q);

  let changed = 0;
  for (const r of masterRows) {
    if (r[6].toLowerCase() === 'exited') continue;
    const hay = `${r[1]} ${r[2]} ${r[3]} ${r[4]} ${r[5]} ${r[7]} ${r[8]}`.toLowerCase();
    const matched = (q10 && last10(r[2]) === q10) || hay.includes(qLow);
    if (!matched) continue;
    if (hold) {
      if (!r[15]) {
        r[15] = '⏸️';
        changed++;
      }
    } else if (isHeldContact(r[15])) {
      r[15] = '';
      changed++;
    }
  }

  if (!changed) {
    return { ok: true, message: hold ? `No unreviewed contacts matched "${q}" to hold.` : `No held (⏸️) contacts matched "${q}" to unhold.` };
  }
  await google.rewriteTab(masterId, 'Master_Outreach', MASTER_HEADERS, masterRows);

  let removedFromToday = 0;
  if (hold) {
    const heldSet = new Set(
      masterRows.filter((r) => isHeldContact(r[15] || '')).map((r) => last10(r[2] || '')).filter(Boolean)
    );
    const dashId = getDashboardSheetId();
    const todaysRowsRaw = await google.getRows(dashId, 'Todays Calls!A2:H').catch(() => []);
    const kept = [];
    for (const rawT of todaysRowsRaw) {
      const t = Array.from({ length: 8 }, (_, k) => (rawT[k] || '').trim());
      const p10 = last10(t[3] || '');
      if (!(t[7] || '').includes('Done') && heldSet.has(p10)) {
        removedFromToday++;
        continue;
      }
      t[3] = formatDialablePhone(t[3]);
      t[6] = buildResponseLinkFormula({ caller: t[0], name: t[2], phone: t[3], event: t[4] });
      kept.push(t);
    }
    if (removedFromToday > 0) {
      const seqMap = new Map();
      for (const t of kept) {
        const n = (seqMap.get(t[0]) || 0) + 1;
        seqMap.set(t[0], n);
        t[1] = String(n);
      }
      await google.rewriteTab(dashId, 'Todays Calls', TODAY_HEADERS, kept, 'USER_ENTERED');
      await google.formatTodaysCallsTab(dashId, kept).catch((e) => console.warn('[Format Todays Calls]', e.message));
      callsPageCache.fetchedAt = 0;
    }
  }

  return {
    ok: true,
    message: hold
      ? `Placed ${changed} contact(s) matching "${q}" on HOLD (⏸️)${removedFromToday ? ` and removed ${removedFromToday} pending row(s) from Today's Calls` : ''}.`
      : `Released ${changed} held contact(s) matching "${q}" back into the calling queue.`,
  };
}


async function removeAssignedCalls({ callersQuery = '', selector = 'all', removeAll = false, sendNotice = null }) {
  return withTodaysCallsLock(async () => {
    const masterId = getOutreachSheetId();
    const dashId = getDashboardSheetId();
    const [masterRowsRaw, todaysRowsRaw] = await Promise.all([
      google.getRows(masterId, 'Master_Outreach!A2:P').catch(() => []),
      google.getRows(dashId, 'Todays Calls!A2:H').catch(() => []),
    ]);

    if (!todaysRowsRaw.length) {
      if (sendNotice) await sendNotice("Todays Calls is already empty.");
      return 0;
    }

    const callerTerms = removeAll
      ? []
      : String(callersQuery || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    const isAllSel = removeAll || !selector || String(selector).toLowerCase() === 'all';
    const targetSnos = isAllSel
      ? null
      : new Set(String(selector).split(',').map((s) => String(Number(s.trim()))).filter((s) => s !== 'NaN' && Number(s) > 0));

    const masterRows = masterRowsRaw.map((row) => Array.from({ length: 16 }, (_, idx) => (row[idx] || '').trim()));
    const kept = [];
    const removedPhones = new Set();
    let removedCount = 0;

    for (const rawT of todaysRowsRaw) {
      const t = Array.from({ length: 8 }, (_, k) => (rawT[k] || '').trim());
      const cName = t[0].toLowerCase();
      const isDone = (t[7] || '').includes('Done');
      const matchesCaller = removeAll || callerTerms.some((q) => cName === q || cName.includes(q));
      const matchesSno = isAllSel || (targetSnos && targetSnos.has(t[1]));

      if (!isDone && matchesCaller && matchesSno) {
        const p10 = last10(t[3]);
        if (p10) removedPhones.add(p10);
        removedCount++;
        continue;
      }
      t[3] = formatDialablePhone(t[3]);
      t[6] = buildResponseLinkFormula({ caller: t[0], name: t[2], phone: t[3], event: t[4] });
      kept.push(t);
    }

    if (!removedCount) {
      if (sendNotice) await sendNotice('No matching pending calls found to remove.');
      return 0;
    }

    // Re-number S.No. per caller
    const seqMap = new Map();
    for (const t of kept) {
      const n = (seqMap.get(t[0]) || 0) + 1;
      seqMap.set(t[0], n);
      t[1] = String(n);
    }

    // Release Assigned_Caller on Master_Outreach for removed Not Called rows
    for (const r of masterRows) {
      const p10 = last10(r[2]);
      if (removedPhones.has(p10) && (!r[10] || r[10] === 'Not Called')) {
        r[9] = '';
      }
    }

    await google.rewriteTab(dashId, 'Todays Calls', TODAY_HEADERS, kept, 'USER_ENTERED');
    await google.formatTodaysCallsTab(dashId, kept).catch((e) => console.warn('[Format Todays Calls]', e.message));
    await google.rewriteTab(masterId, 'Master_Outreach', MASTER_HEADERS, masterRows);
    callsPageCache.fetchedAt = 0;

    if (sendNotice) {
      await sendNotice(`Removed ${removedCount} pending call(s) from Today's Calls (${kept.length} remaining).`);
    }
    return removedCount;
  });
}


async function assignSpecificContacts({ callerQuery, entries = [], sendNotice = null }) {
  return withTodaysCallsLock(async () => {
    const masterId = getOutreachSheetId();
    const dashId = getDashboardSheetId();
    const [masterRowsRaw, rosterRows, todaysRowsRaw] = await Promise.all([
      google.getRows(masterId, 'Master_Outreach!A2:P').catch(() => []),
      google.getRows(masterId, 'Callers_Roster!A2:G').catch(() => []),
      google.getRows(dashId, 'Todays Calls!A2:H').catch(() => []),
    ]);

    const parsed = parseRosterWithStatus(rosterRows);
    const q = String(callerQuery || '').trim().toLowerCase();
    const q10 = last10(callerQuery || '');
    const isAuto = !q || q === 'auto' || q === 'any';
    const fixedCaller = isAuto
      ? null
      : parsed.find((c) => (q10 && c.phone10 === q10) || c.name.toLowerCase() === q || c.name.toLowerCase().includes(q));
    if (!isAuto && !fixedCaller) {
      if (sendNotice) await sendNotice(`Caller "${callerQuery}" not found in active Callers_Roster. Use "/o_add auto <contacts>" to auto-assign.`);
      return 0;
    }

    // Track pending load per caller today for balanced auto-assignment
    const activeTodayNames = new Set(todaysRowsRaw.map((r) => (r[0] || '').trim().toLowerCase()).filter(Boolean));
    const pendingLoad = new Map();
    for (const r of todaysRowsRaw) {
      const cn = (r[0] || '').trim().toLowerCase();
      if (cn && !(r[7] || '').includes('Done')) pendingLoad.set(cn, (pendingLoad.get(cn) || 0) + 1);
    }
    const pickAutoCaller = (row) => {
      const candidates = parsed.filter((c) => !c.onLeave && callerCanTakeContact(c, row));
      if (!candidates.length) return null;
      // Prefer callers already active today (either on Todays Calls or voted today)
      const activePool = candidates.filter((c) => activeTodayNames.has(c.name.toLowerCase()) || c.availableToday);
      const pool = activePool.length ? activePool : candidates;
      const cGender = inferContactGender(row[1] || '');
      pool.sort((a, b) => {
        const gDiff = genderPreferenceRank(getCallerGender(a.name), cGender) - genderPreferenceRank(getCallerGender(b.name), cGender);
        if (gDiff !== 0) return gDiff;
        const lA = pendingLoad.get(a.name.toLowerCase()) || 0;
        const lB = pendingLoad.get(b.name.toLowerCase()) || 0;
        return lA - lB || a.name.localeCompare(b.name);
      });
      const chosen = pool[0];
      pendingLoad.set(chosen.name.toLowerCase(), (pendingLoad.get(chosen.name.toLowerCase()) || 0) + 1);
      return chosen;
    };

    const masterRows = masterRowsRaw.map((row) => Array.from({ length: 16 }, (_, idx) => (row[idx] || '').trim()));
    const rebuiltToday = todaysRowsRaw.map((r) => {
      const copy = Array.from({ length: 8 }, (_, idx) => (r[idx] || '').trim());
      copy[3] = formatDialablePhone(copy[3]);
      copy[6] = buildResponseLinkFormula({ caller: copy[0], name: copy[2], phone: copy[3], event: copy[4] });
      return copy;
    });

    const activeFocus = (state.settings.OUTREACH_FOCUS_EVENT || '').split(',')[0].trim() || 'Direct Allotment';
    let maxSno = masterRows.reduce((mx, r) => Math.max(mx, Number(r[0]) || 0), 0);
    const added = [];
    const skipped = [];

    for (const rawEntry of entries) {
      const raw = String(rawEntry || '').trim();
      if (!raw) continue;
      // Extract 10+ digit phone (handles +91 96281 55942, 9628155942, etc.)
      const phoneMatch = raw.match(/(?:\+?91[\s\-]*)?\d[\d\s\-]{8,13}\d/);
      const p10 = phoneMatch ? last10(phoneMatch[0]) : '';
      const namePart = (phoneMatch ? raw.replace(phoneMatch[0], '') : raw).replace(/[|,:;\-]+/g, ' ').replace(/\s+/g, ' ').trim();

      let mIdx = -1;
      if (p10) {
        mIdx = masterRows.findIndex((r) => last10(r[2]) === p10);
      } else if (namePart) {
        const nl = namePart.toLowerCase();
        mIdx = masterRows.findIndex((r) => (r[1] || '').toLowerCase() === nl);
        if (mIdx < 0) mIdx = masterRows.findIndex((r) => (r[1] || '').toLowerCase().includes(nl));
      }

      let row;
      let isNewRow = false;
      if (mIdx >= 0) {
        row = masterRows[mIdx];
      } else if (p10) {
        maxSno++;
        const finalName = namePart || `Contact ${p10.slice(-4)}`;
        row = [
          String(maxSno), finalName, `+91${p10}`, 'Direct Allotment', 'Direct Allotment',
          activeFocus, 'Active', '', '', '', 'Not Called', '', '', '', 'Added via /o_add', '',
        ];
        isNewRow = true;
      } else {
        skipped.push(`"${raw}" (not found & no phone number)`);
        continue;
      }

      const targetCaller = fixedCaller || pickAutoCaller(row);
      if (!targetCaller) {
        skipped.push(`"${row[1]}" (no eligible caller for this batch/event)`);
        continue;
      }
      row[9] = targetCaller.name;
      if (activeFocus && !row[5].toLowerCase().includes(activeFocus.toLowerCase())) {
        row[5] = row[5] ? `${activeFocus}, ${row[5]}` : activeFocus;
      }
      if ((row[15] || '').includes('✅') || isHeldContact(row[15])) row[15] = '🔁';
      if (isNewRow) masterRows.push(row);
      else masterRows[mIdx] = row;

      const dialPhone = formatDialablePhone(row[2]);
      const existingIdx = rebuiltToday.findIndex((t) => last10(t[3]) === last10(row[2]));
      const shortEv = shortEventLabel(row[5]);
      const formLink = buildResponseLinkFormula({ caller: targetCaller.name, name: row[1], phone: dialPhone, event: shortEv });
      const roleCollege = [row[7], row[8]].filter(Boolean).join(' — ');

      if (existingIdx >= 0) {
        rebuiltToday[existingIdx] = [targetCaller.name, '0', row[1], dialPhone, shortEv, roleCollege, formLink, '⏳ Pending'];
      } else {
        rebuiltToday.push([targetCaller.name, '0', row[1], dialPhone, shortEv, roleCollege, formLink, '⏳ Pending']);
      }
      added.push(isAuto ? `${row[1]} (${dialPhone}) → ${targetCaller.name}` : `${row[1]} (${dialPhone})`);
    }

    if (!added.length) {
      if (sendNotice) await sendNotice(`No contacts allotted${fixedCaller ? ' to ' + fixedCaller.name : ''}.${skipped.length ? '\nSkipped: ' + skipped.join(', ') : ''}`);
      return 0;
    }

    // Re-number S.No. per caller cleanly
    const seqMap = new Map();
    for (const t of rebuiltToday) {
      const n = (seqMap.get(t[0]) || 0) + 1;
      seqMap.set(t[0], n);
      t[1] = String(n);
    }

    await google.rewriteTab(dashId, 'Todays Calls', TODAY_HEADERS, rebuiltToday, 'USER_ENTERED');
    await google.formatTodaysCallsTab(dashId, rebuiltToday).catch(() => {});
    await google.rewriteTab(masterId, 'Master_Outreach', MASTER_HEADERS, masterRows);
    callsPageCache.fetchedAt = 0;
    try { require('./outreachWeb').bustWebCache(); } catch {}

    if (sendNotice) {
      let msg = `✅ ${isAuto ? 'Auto-allotted' : 'Allotted'} ${added.length} contact(s)${fixedCaller ? ' to ' + fixedCaller.name : ''}:\n` + added.map((x) => `• ${x}`).join('\n');
      if (skipped.length) msg += `\n⚠️ Skipped: ${skipped.join(', ')}`;
      await sendNotice(msg);
    }
    return added.length;
  });
}

module.exports = {
  assignSpecificContacts,
  buildPrefilledFormUrl,
  getOutreachControlJid,
  getCallersGroupJid,
  getEventBreakdown,
  setEventFocus,
  setCallerLeave,
  syncMasterOutreach,
  cleanExitedMembers,
  sendWeeklyAvailabilityPoll,
  getAvailabilityPollStatus,
  handleAvailabilityVote,
  assignDailyCalls,
  assignCallsToSingleCaller,
  swapCallerCalls,
  setCallerPriorityEvents,
  setContactsHold,
  removeAssignedCalls,
  formatDashboardNow,
  renderTodaysCallsHtml,
  buildUnavailableProposal,
  executeReassignment,
  syncFormResponsesAndReport,
  checkKeywordGroupDiscovery,
  generateOutreachExportPdf,
};
