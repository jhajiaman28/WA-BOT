const google = require('./google');
const { state } = require('./state');
const { formatISTDate, getISTNow, RENDER_EXTERNAL_URL } = require('./config');

const ADMIN_KEY = (process.env.OUTREACH_ADMIN_KEY || 'vsc2026cw').trim();
const DEFAULT_OUTREACH_SHEET_ID = '1PhV_QxyRAt1CkMr1CHRndl8DkAZMueId5vq221R6H9g';
const DEFAULT_DASHBOARD_SHEET_ID = '1VDxAor3uOcIVAi37DVgqOMiGMUBlAS8d5qH_N90rYtU';

const PREFILL_FORM_BASE = 'https://docs.google.com/forms/d/e/1FAIpQLSe_4q9W81s42rW52hR2X5421wA1jA8dK559zR6P99Q7r832Xg/viewform?usp=pp_url';

let webCache = { fetchedAt: 0, todays: [], master: [], forms: [] };
let lastOnDemandSyncAt = 0;

function getOutreachSheetId() {
  return state.settings.OUTREACH_MASTER_SHEET_ID || DEFAULT_OUTREACH_SHEET_ID;
}

function getDashboardSheetId() {
  return state.settings.OUTREACH_DASHBOARD_SHEET_ID || DEFAULT_DASHBOARD_SHEET_ID;
}

function getBaseUrl() {
  return (process.env.RENDER_EXTERNAL_URL || RENDER_EXTERNAL_URL || 'https://wa-bot-kuhh.onrender.com').replace(/\/$/, '');
}

function getAdminUrl() {
  return `${getBaseUrl()}/admin?key=${encodeURIComponent(ADMIN_KEY)}`;
}

function last10(raw = '') {
  const d = String(raw || '').replace(/\.0$/, '').replace(/\D/g, '');
  return d.length >= 10 ? d.slice(-10) : '';
}

function escHtml(s = '') {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function isSameCalendarDate(rawVal = '', targetDDMMYY = '') {
  const s = String(rawVal || '').trim();
  if (!s || !targetDDMMYY) return false;
  const tp = targetDDMMYY.split('/');
  if (tp.length !== 3) return false;
  const td = Number(tp[0]);
  const tm = Number(tp[1]);
  const ty = tp[2].length === 2 ? 2000 + Number(tp[2]) : Number(tp[2]);
  if (s.includes(targetDDMMYY)) return true;
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return Number(iso[1]) === ty && Number(iso[2]) === tm && Number(iso[3]) === td;
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  if (y !== ty) return false;
  return (a === td && b === tm) || (a === tm && b === td);
}

function shortEventLabel(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return 'General';
  const low = s.toLowerCase();
  if (low.includes('atal ghat')) return 'Atal Ghat Priority';
  if (low.includes('sanjay van')) return 'Sanjay Van';
  if (low.includes('readspace')) return 'ReadSpace';
  if (low.includes('csjm')) return 'CSJM Meet';
  if (low.includes('hbtu')) return 'HBTU';
  if (low.includes('pharma')) return 'Pharma Dept';
  if (low.includes('law')) return 'Law Dept';
  if (low.includes('medicos')) return 'Medicos';
  if (low.includes('climate countdown')) return 'Climate Countdown';
  if (low.includes('climate within')) return 'Climate Within';
  if (low.includes('vsc')) return 'VSC';
  return s.split(',')[0].trim().slice(0, 24);
}

function buildPrefilledFormUrl({ caller = '', name = '', phone = '', event = '' }) {
  const base = state.settings.OUTREACH_FORM_PREFILL_URL || PREFILL_FORM_BASE;
  const sep = base.includes('?') ? '&' : '?';
  const params = new URLSearchParams();
  if (caller) params.set('entry.1111111111', caller);
  if (name) params.set('entry.2222222222', name);
  if (phone) params.set('entry.3333333333', phone);
  if (event) params.set('entry.4444444444', event);
  // Use outreachMaster's exact entry IDs if stored in settings
  const formUrl = state.settings.OUTREACH_FORM_URL || '';
  if (formUrl && formUrl.includes('entry.')) {
    return formUrl
      .replace(/\{CALLER\}/g, encodeURIComponent(caller))
      .replace(/\{NAME\}/g, encodeURIComponent(name))
      .replace(/\{PHONE\}/g, encodeURIComponent(phone))
      .replace(/\{EVENT\}/g, encodeURIComponent(event));
  }
  return `${base}${sep}${params.toString()}`;
}

function classifyResponse(resp = '', status = '') {
  const r = String(resp || '').toLowerCase();
  const s = String(status || '').toLowerCase();
  if (r.includes('highly positive')) return { key: 'highly_positive', label: '🌟 Highly Positive', cls: 'b-hpos' };
  if (r.includes('positive') || r.includes('interested')) return { key: 'positive', label: '🟢 Positive', cls: 'b-pos' };
  if (s.includes('callback') || r.includes('callback') || r.includes('follow')) return { key: 'callback', label: '📞 Callback', cls: 'b-cb' };
  if (r.includes('valid')) return { key: 'valid', label: '👍 Valid Call', cls: 'b-pos' };
  if (r.includes('not interested') || r.includes('dnc') || s.includes('not interested')) return { key: 'not_interested', label: '🔴 Not Interested', cls: 'b-neg' };
  if (s.includes('not answered') || r.includes('not answered') || s.includes('switched off')) return { key: 'not_answered', label: '📵 Not Answered', cls: 'b-na' };
  if (r.includes('neutral') || r.includes('busy') || r.includes('no clear')) return { key: 'neutral', label: '🟡 Neutral / Busy', cls: 'b-neu' };
  if (s.includes('completed') || s === 'called') return { key: 'called', label: '✓ Called', cls: 'b-neu' };
  return { key: 'none', label: '', cls: '' };
}

function bustWebCache() {
  webCache.fetchedAt = 0;
}

async function loadWebData({ forceRefresh = false, syncFn = null } = {}) {
  const nowMs = Date.now();
  if (forceRefresh && syncFn && nowMs - lastOnDemandSyncAt > 20000) {
    lastOnDemandSyncAt = nowMs;
    await syncFn({ sendNotice: null, sendReport: false }).catch(() => {});
  }
  if (forceRefresh || nowMs - webCache.fetchedAt > 15000) {
    const masterId = getOutreachSheetId();
    const dashId = getDashboardSheetId();
    const [todays, master, forms] = await Promise.all([
      google.getRows(dashId, 'Todays Calls!A2:H').catch(() => []),
      google.getRows(masterId, 'Master_Outreach!A2:P').catch(() => []),
      google.getRows(masterId, 'Form Responses 1!A2:J').catch(() => []),
    ]);
    webCache = { fetchedAt: nowMs, todays, master, forms };
  }
  return webCache;
}

const SHARED_CSS = `
  :root{--bg:#f4f6f5;--card:#fff;--pri:#1b4332;--pri2:#2d6a4f;--acc:#b87d28;--txt:#1f2937;--mut:#6b7280;--bdr:#e2e8f0;}
  *{box-sizing:border-box}
  body{margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:var(--bg);color:var(--txt);padding-bottom:40px;}
  .top{background:var(--pri);color:#fff;padding:14px 16px 12px;position:sticky;top:0;z-index:20;box-shadow:0 2px 8px rgba(0,0,0,.15);}
  .top-row{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;}
  .title{font-size:17px;font-weight:700;letter-spacing:-.2px;}
  .sub{font-size:12px;color:#d8e6df;margin-top:2px;}
  .top-btns{display:flex;gap:6px;align-items:center;}
  .tbtn{background:rgba(255,255,255,.15);color:#fff;border:1px solid rgba(255,255,255,.28);border-radius:8px;padding:6px 10px;font-size:12px;font-weight:600;text-decoration:none;cursor:pointer;}
  .tbtn:hover{background:rgba(255,255,255,.25);}
  .wrap{max-width:760px;margin:0 auto;padding:10px 12px;}
  .bar{display:flex;gap:6px;overflow-x:auto;padding:4px 0 8px;-webkit-overflow-scrolling:touch;scrollbar-width:none;}
  .bar::-webkit-scrollbar{display:none;}
  .pill{border:1px solid #cbd5e1;background:#fff;color:var(--txt);border-radius:999px;padding:6px 12px;font-size:12.5px;font-weight:600;white-space:nowrap;cursor:pointer;}
  .pill.active{background:var(--pri);color:#fff;border-color:var(--pri);}
  .search-row{display:flex;gap:8px;margin:4px 0 10px;flex-wrap:wrap;}
  .inp,.sel{padding:8px 10px;border:1px solid #cbd5e1;border-radius:8px;font-size:13px;background:#fff;color:var(--txt);}
  .inp{flex:1;min-width:160px;}
  .sel{max-width:160px;}
  .card{background:var(--card);border:1px solid var(--bdr);border-radius:12px;padding:12px 13px;margin-bottom:10px;box-shadow:0 1px 2px rgba(0,0,0,.04);}
  .card.done{border-left:4px solid #16a34a;background:#fcfefc;}
  .card-top{display:flex;justify-content:space-between;align-items:flex-start;gap:8px;margin-bottom:6px;}
  .meta{display:flex;gap:5px;flex-wrap:wrap;align-items:center;}
  .tag{font-size:11px;font-weight:700;padding:2px 7px;border-radius:6px;background:#e6f4ea;color:var(--pri);}
  .ev-tag{font-size:11px;font-weight:600;padding:2px 7px;border-radius:6px;background:#fef3c7;color:#92400e;}
  .st{font-size:11px;font-weight:700;padding:3px 8px;border-radius:999px;white-space:nowrap;}
  .st-done{background:#dcfce7;color:#166534;}
  .st-pend{background:#fef3c7;color:#92400e;}
  .name{font-size:16px;font-weight:700;line-height:1.25;}
  .role{font-size:12.5px;color:var(--mut);margin-top:2px;}
  .resp-box{margin-top:8px;padding:8px 10px;border-radius:8px;background:#f8fafc;border:1px solid #e2e8f0;font-size:12.5px;line-height:1.45;}
  .badge{display:inline-block;font-size:11.5px;font-weight:700;padding:2px 8px;border-radius:6px;margin-right:6px;}
  .b-hpos{background:#bbf7d0;color:#14532d;}
  .b-pos{background:#dcfce7;color:#166534;}
  .b-cb{background:#dbeafe;color:#1e40af;}
  .b-neu{background:#fef3c7;color:#92400e;}
  .b-na{background:#f1f5f9;color:#475569;}
  .b-neg{background:#fee2e2;color:#991b1b;}
  .note-txt{margin-top:5px;color:#334155;white-space:pre-wrap;word-break:break-word;}
  .actions{display:flex;gap:7px;margin-top:10px;flex-wrap:wrap;}
  .btn{flex:1;min-width:92px;text-align:center;padding:8px 10px;border-radius:8px;font-size:13px;font-weight:700;text-decoration:none;border:none;cursor:pointer;}
  .btn-call{background:var(--pri);color:#fff;}
  .btn-wa{background:#16a34a;color:#fff;}
  .btn-resp{background:#f59e0b;color:#fff;}
  .kpi-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(100px,1fr));gap:8px;margin-bottom:12px;}
  .kpi{background:#fff;border:1px solid var(--bdr);border-radius:10px;padding:10px;text-align:center;}
  .kpi-v{font-size:20px;font-weight:800;color:var(--pri);}
  .kpi-l{font-size:11px;color:var(--mut);margin-top:2px;font-weight:600;}
  .rev-bar{display:flex;gap:5px;margin-top:9px;flex-wrap:wrap;padding-top:8px;border-top:1px dashed #e2e8f0;}
  .rbtn{padding:6px 9px;border-radius:7px;border:1px solid #cbd5e1;background:#fff;font-size:12px;font-weight:700;cursor:pointer;color:var(--txt);}
  .rbtn:hover{background:#f1f5f9;}
  .rbtn.act-ok{background:#dcfce7;border-color:#86efac;color:#166534;}
  .rbtn.act-rc{background:#dbeafe;border-color:#93c5fd;color:#1e40af;}
  .rbtn.act-hd{background:#fef3c7;border-color:#fcd34d;color:#92400e;}
  .rbtn.act-no{background:#fee2e2;border-color:#fca5a5;color:#991b1b;}
  .tabs{display:flex;background:#e2e8f0;border-radius:10px;padding:3px;margin-bottom:12px;gap:3px;}
  .tab{flex:1;text-align:center;padding:8px 6px;border-radius:8px;font-size:13px;font-weight:700;border:none;background:transparent;color:#475569;cursor:pointer;}
  .tab.active{background:#fff;color:var(--pri);box-shadow:0 1px 3px rgba(0,0,0,.1);}
  .panel{display:none;}
  .panel.active{display:block;}
  table{width:100%;border-collapse:collapse;background:#fff;border-radius:10px;overflow:hidden;border:1px solid var(--bdr);margin-bottom:14px;font-size:12.5px;}
  th,td{padding:8px 9px;text-align:left;border-bottom:1px solid #f1f5f9;}
  th{background:var(--pri);color:#fff;font-weight:700;font-size:11.5px;}
  td.num,th.num{text-align:right;font-variant-numeric:tabular-nums;}
  .prog{height:8px;background:#e2e8f0;border-radius:999px;overflow:hidden;margin:6px 0 12px;}
  .prog-fill{height:100%;background:linear-gradient(90deg,#16a34a,#2d6a4f);}
  .toast{position:fixed;bottom:18px;left:50%;transform:translateX(-50%);background:#111827;color:#fff;padding:10px 16px;border-radius:999px;font-size:13px;font-weight:600;display:none;z-index:50;box-shadow:0 4px 12px rgba(0,0,0,.25);}
  .empty{text-align:center;padding:28px 16px;color:var(--mut);font-size:14px;background:#fff;border-radius:12px;border:1px dashed #cbd5e1;}
`;

async function renderCallsPage({ selectedCaller = '', forceRefresh = false, syncFn = null, buildFormUrlFn = null } = {}) {
  const { todays, master, forms } = await loadWebData({ forceRefresh, syncFn });
  const dashId = getDashboardSheetId();
  const todayStr = formatISTDate();

  // Map phone -> latest Master info + latest Form response
  const masterByPhone = new Map();
  for (const r of master) {
    const p10 = last10(r[2] || '');
    if (p10) masterByPhone.set(p10, r);
  }
  const latestFormByPhone = new Map();
  for (const f of forms) {
    const p10 = last10(f[3] || '');
    if (p10) {
      latestFormByPhone.set(p10, {
        ts: (f[0] || '').trim(),
        caller: (f[1] || '').trim(),
        status: (f[5] || '').trim(),
        resp: (f[6] || '').trim(),
        interest: (f[7] || '').trim(),
        notes: (f[8] || '').trim(),
      });
    }
  }

  const rows = todays
    .map((r) => {
      const p10 = last10(r[3] || '');
      const mRow = masterByPhone.get(p10);
      const fRow = latestFormByPhone.get(p10);
      const callStatus = fRow?.status || (mRow ? (mRow[10] || '').trim() : '');
      const response = fRow?.resp || (mRow ? (mRow[11] || '').trim() : '');
      const interest = fRow?.interest || (mRow ? (mRow[12] || '').trim() : '');
      const nextFu = mRow ? (mRow[13] || '').trim() : '';
      const notes = fRow?.notes || (mRow ? (mRow[14] || '').trim() : '');
      const cls = classifyResponse(response, callStatus);
      return {
        caller: (r[0] || '').trim(),
        sno: (r[1] || '').trim(),
        name: (r[2] || '').trim(),
        phone: p10 || (r[3] || '').trim(),
        event: (r[4] || '').trim(),
        role: (r[5] || '').trim(),
        status: (r[7] || '⏳ Pending').trim(),
        callStatus,
        response,
        interest,
        nextFu,
        notes,
        cls,
      };
    })
    .filter((r) => r.caller && (r.name || r.phone));

  const callerCounts = new Map();
  for (const r of rows) callerCounts.set(r.caller, (callerCounts.get(r.caller) || 0) + 1);
  const callers = [...callerCounts.keys()];
  const doneCount = rows.filter((r) => r.status.includes('Done')).length;
  const posCount = rows.filter((r) => r.cls.key === 'highly_positive' || r.cls.key === 'positive').length;
  const pendingCount = rows.length - doneCount;
  const sheetUrl = `https://docs.google.com/spreadsheets/d/${dashId}/view`;

  const callerPills = [
    `<button class="pill${!selectedCaller ? ' active' : ''}" data-caller="">All (${rows.length})</button>`,
    ...callers.map((c) => {
      const act = selectedCaller.toLowerCase() === c.toLowerCase() ? ' active' : '';
      return `<button class="pill${act}" data-caller="${escHtml(c)}">${escHtml(c)} (${callerCounts.get(c)})</button>`;
    }),
  ].join('');

  const cardsHtml = rows.length
    ? rows.map((r) => {
        const isDone = r.status.includes('Done');
        const isPos = r.cls.key === 'highly_positive' || r.cls.key === 'positive';
        const formUrl = buildFormUrlFn
          ? buildFormUrlFn({ caller: r.caller, name: r.name, phone: r.phone, event: r.event })
          : buildPrefilledFormUrl({ caller: r.caller, name: r.name, phone: r.phone, event: r.event });
        const waUrl = r.phone && r.phone.length === 10 ? `https://wa.me/91${r.phone}` : '';
        const hasRespDetails = r.cls.label || r.interest || r.notes || r.nextFu;
        const respBlock = hasRespDetails
          ? `<div class="resp-box">
              ${r.cls.label ? `<span class="badge ${r.cls.cls}">${escHtml(r.cls.label)}</span>` : ''}
              ${r.interest ? `<span style="font-weight:600;color:#1b4332;">🎯 ${escHtml(r.interest)}</span>` : ''}
              ${r.nextFu ? `<span style="margin-left:6px;color:#1e40af;font-weight:600;">📅 ${escHtml(r.nextFu)}</span>` : ''}
              ${r.notes ? `<div class="note-txt">${escHtml(r.notes)}</div>` : ''}
            </div>`
          : '';
        const searchBlob = `${r.name} ${r.phone} ${r.caller} ${r.event} ${r.notes} ${r.response}`.toLowerCase();
        return `
      <div class="card${isDone ? ' done' : ''}" data-caller="${escHtml(r.caller)}" data-done="${isDone ? '1' : '0'}" data-pos="${isPos ? '1' : '0'}" data-search="${escHtml(searchBlob)}">
        <div class="card-top">
          <div class="meta">
            <span class="tag">${escHtml(r.caller)} #${escHtml(r.sno)}</span>
            ${r.event ? `<span class="ev-tag">${escHtml(r.event)}</span>` : ''}
          </div>
          <span class="st ${isDone ? 'st-done' : 'st-pend'}">${isDone ? '✅ Done' : '⏳ Pending'}</span>
        </div>
        <div class="name">${escHtml(r.name || '(Pending Name)')}</div>
        ${r.role ? `<div class="role">${escHtml(r.role)}</div>` : ''}
        ${respBlock}
        <div class="actions">
          <a class="btn btn-call" href="tel:${escHtml(r.phone)}">📞 ${escHtml(r.phone)}</a>
          ${waUrl ? `<a class="btn btn-wa" href="${waUrl}" target="_blank" rel="noopener">💬 WhatsApp</a>` : ''}
          <a class="btn btn-resp" href="${escHtml(formUrl)}" target="_blank" rel="noopener">📝 Response</a>
        </div>
      </div>`;
      }).join('')
    : '<div class="empty">No calls assigned yet for today.</div>';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Today's Calls — VSC × Climate Within</title>
<style>${SHARED_CSS}</style>
</head>
<body>
<div class="top">
  <div class="top-row">
    <div>
      <div class="title">📞 Today's Calls (${escHtml(todayStr)})</div>
      <div class="sub">${doneCount} Done • ${pendingCount} Pending • ${posCount} Positive</div>
    </div>
    <div class="top-btns">
      <a class="tbtn" href="/calls?refresh=1${selectedCaller ? `&caller=${encodeURIComponent(selectedCaller)}` : ''}">↻ Refresh</a>
      <a class="tbtn" href="${sheetUrl}" target="_blank" rel="noopener">Sheet ↗</a>
    </div>
  </div>
</div>
<div class="wrap">
  <div class="bar" id="callerBar">${callerPills}</div>
  <div class="bar" id="statusBar">
    <button class="pill active" data-st="all">All (${rows.length})</button>
    <button class="pill" data-st="pending">⏳ Pending (${pendingCount})</button>
    <button class="pill" data-st="done">✅ Done (${doneCount})</button>
    <button class="pill" data-st="positive">🟢 Positive (${posCount})</button>
  </div>
  <div class="search-row">
    <input class="inp" id="q" type="search" placeholder="Search name, phone, notes...">
  </div>
  <div id="list">${cardsHtml}</div>
</div>
<script>
  let curCaller = ${JSON.stringify(selectedCaller.toLowerCase())};
  let curSt = 'all';
  const cards = [...document.querySelectorAll('.card')];
  const qEl = document.getElementById('q');
  function applyFilters() {
    const q = (qEl.value || '').trim().toLowerCase();
    for (const c of cards) {
      const okC = !curCaller || c.dataset.caller.toLowerCase() === curCaller;
      const okS = curSt === 'all' || (curSt === 'pending' && c.dataset.done === '0') || (curSt === 'done' && c.dataset.done === '1') || (curSt === 'positive' && c.dataset.pos === '1');
      const okQ = !q || c.dataset.search.includes(q);
      c.style.display = (okC && okS && okQ) ? '' : 'none';
    }
  }
  document.getElementById('callerBar').addEventListener('click', (e) => {
    const b = e.target.closest('.pill'); if (!b) return;
    document.querySelectorAll('#callerBar .pill').forEach(p => p.classList.remove('active'));
    b.classList.add('active');
    curCaller = (b.dataset.caller || '').toLowerCase();
    applyFilters();
  });
  document.getElementById('statusBar').addEventListener('click', (e) => {
    const b = e.target.closest('.pill'); if (!b) return;
    document.querySelectorAll('#statusBar .pill').forEach(p => p.classList.remove('active'));
    b.classList.add('active');
    curSt = b.dataset.st || 'all';
    applyFilters();
  });
  qEl.addEventListener('input', applyFilters);
  applyFilters();
</script>
</body>
</html>`;
}

async function renderAdminPage({ forceRefresh = false, syncFn = null } = {}) {
  const { todays, master, forms } = await loadWebData({ forceRefresh, syncFn });
  const todayStr = formatISTDate();
  const masterId = getOutreachSheetId();

  // Index Form Responses by phone & build chronological log (newest first)
  const formByPhone = new Map();
  const callLogs = [];
  const todayFormPhones = new Set();

  for (let i = 0; i < forms.length; i++) {
    const f = forms[i];
    const p10 = last10(f[3] || '');
    const ts = (f[0] || '').trim();
    const isToday = isSameCalendarDate(ts, todayStr) || isSameCalendarDate(f[9] || '', todayStr);
    if (isToday && p10) todayFormPhones.add(p10);
    const entry = {
      idx: i,
      ts,
      isToday,
      caller: (f[1] || '').trim(),
      name: (f[2] || '').trim(),
      phone: p10 || (f[3] || '').trim(),
      event: shortEventLabel(f[4] || ''),
      status: (f[5] || '').trim(),
      resp: (f[6] || '').trim(),
      interest: (f[7] || '').trim(),
      notes: (f[8] || '').trim(),
      cls: classifyResponse(f[6] || '', f[5] || ''),
    };
    if (entry.name || entry.phone) callLogs.push(entry);
    if (p10) formByPhone.set(p10, entry);
  }
  callLogs.reverse();

  // Build Review Queue & All-Time Stats from Master_Outreach
  const allStats = {
    total: 0, called: 0, notCalled: 0, hpos: 0, pos: 0, valid: 0, cb: 0, neu: 0, na: 0, neg: 0,
    revDone: 0, revRecall: 0, revHold: 0, revDnc: 0, unreviewed: 0,
  };
  const eventStats = new Map();
  const reviewItems = [];
  const callerSet = new Set();
  const eventSet = new Set();

  for (let i = 0; i < master.length; i++) {
    const r = master[i];
    const p10 = last10(r[2] || '');
    if (!p10 || (r[6] || '').toLowerCase() === 'exited') continue;
    allStats.total++;

    const status = (r[10] || 'Not Called').trim();
    const resp = (r[11] || '').trim();
    const interest = (r[12] || '').trim();
    const nextFu = (r[13] || '').trim();
    const notes = (r[14] || '').trim();
    const review = (r[15] || '').trim();
    const caller = (r[9] || '').trim();
    const ev = shortEventLabel(r[5] || '');
    const fInfo = formByPhone.get(p10);
    const cls = classifyResponse(resp || fInfo?.resp || '', status);
    const isCalled = status !== '' && status.toLowerCase() !== 'not called';

    if (!eventStats.has(ev)) eventStats.set(ev, { ev, total: 0, called: 0, pos: 0, pending: 0 });
    const es = eventStats.get(ev);
    es.total++;

    if (isCalled) {
      allStats.called++;
      es.called++;
      if (cls.key === 'highly_positive') { allStats.hpos++; es.pos++; }
      else if (cls.key === 'positive') { allStats.pos++; es.pos++; }
      else if (cls.key === 'valid') { allStats.valid++; es.pos++; }
      else if (cls.key === 'callback') allStats.cb++;
      else if (cls.key === 'neutral') allStats.neu++;
      else if (cls.key === 'not_answered') allStats.na++;
      else if (cls.key === 'not_interested') allStats.neg++;
    } else {
      allStats.notCalled++;
      es.pending++;
    }

    if (review.includes('✅')) allStats.revDone++;
    else if (review.includes('🔁')) allStats.revRecall++;
    else if (review.includes('⏸') || /hold/i.test(review)) allStats.revHold++;
    else if (review.includes('❌')) allStats.revDnc++;
    else if (isCalled) allStats.unreviewed++;

    if (isCalled || fInfo || notes) {
      if (caller) callerSet.add(caller);
      eventSet.add(ev);
      reviewItems.push({
        rowNum: i + 2,
        name: (r[1] || '').trim(),
        phone: p10,
        roleCollege: [r[7], r[8]].filter(Boolean).join(' — '),
        event: ev,
        caller: fInfo?.caller || caller || 'Unassigned',
        status,
        resp: resp || fInfo?.resp || '',
        interest: interest || fInfo?.interest || '',
        nextFu,
        notes: notes || fInfo?.notes || '',
        review,
        ts: fInfo?.ts || '',
        isToday: todayFormPhones.has(p10),
        sortOrder: fInfo ? (100000 + fInfo.idx) : i,
        cls,
      });
    }
  }
  reviewItems.sort((a, b) => (b.isToday - a.isToday) || (b.sortOrder - a.sortOrder));

  // Today's Stats from Todays Calls + today's Form Responses
  const todayStats = { assigned: 0, done: 0, pending: 0, pos: 0, cb: 0, neu: 0, na: 0, neg: 0 };
  const todayByCaller = new Map();
  for (const r of todays) {
    const c = (r[0] || '').trim();
    if (!c) continue;
    todayStats.assigned++;
    const isDone = (r[7] || '').includes('Done');
    if (isDone) todayStats.done++;
    else todayStats.pending++;
    if (!todayByCaller.has(c)) todayByCaller.set(c, { c, assigned: 0, done: 0, pend: 0, pos: 0, na: 0 });
    const tc = todayByCaller.get(c);
    tc.assigned++;
    if (isDone) tc.done++;
    else tc.pend++;
    const p10 = last10(r[3] || '');
    const fi = formByPhone.get(p10);
    if (fi && fi.isToday) {
      if (fi.cls.key === 'highly_positive' || fi.cls.key === 'positive') tc.pos++;
      if (fi.cls.key === 'not_answered') tc.na++;
    }
  }
  const todayLogs = callLogs.filter((l) => l.isToday);
  for (const l of todayLogs) {
    if (l.cls.key === 'highly_positive' || l.cls.key === 'positive') todayStats.pos++;
    else if (l.cls.key === 'callback') todayStats.cb++;
    else if (l.cls.key === 'neutral') todayStats.neu++;
    else if (l.cls.key === 'not_answered') todayStats.na++;
    else if (l.cls.key === 'not_interested') todayStats.neg++;
  }
  const todayPct = todayStats.assigned ? Math.round((todayStats.done / todayStats.assigned) * 100) : 0;

  const reviewCardsHtml = reviewItems.length
    ? reviewItems.map((it) => {
        const isUnrev = !it.review;
        const isPos = it.cls.key === 'highly_positive' || it.cls.key === 'positive';
        const isCb = it.cls.key === 'callback';
        const isNa = it.cls.key === 'not_answered';
        const isRec = it.review.includes('🔁');
        const revLabel = it.review || 'Unreviewed';
        const sBlob = `${it.name} ${it.phone} ${it.caller} ${it.event} ${it.notes} ${it.resp} ${it.roleCollege}`.toLowerCase();
        return `
      <div class="card" id="rc-${it.rowNum}" data-unrev="${isUnrev ? '1' : '0'}" data-pos="${isPos ? '1' : '0'}" data-cb="${isCb ? '1' : '0'}" data-na="${isNa ? '1' : '0'}" data-today="${it.isToday ? '1' : '0'}" data-rec="${isRec ? '1' : '0'}" data-caller="${escHtml(it.caller)}" data-ev="${escHtml(it.event)}" data-search="${escHtml(sBlob)}">
        <div class="card-top">
          <div class="meta">
            <span class="tag">${escHtml(it.caller)}</span>
            <span class="ev-tag">${escHtml(it.event)}</span>
            ${it.isToday ? '<span class="tag" style="background:#dbeafe;color:#1e40af;">Today</span>' : ''}
          </div>
          <span class="st ${it.review ? 'st-done' : 'st-pend'}" id="rv-${it.rowNum}">${escHtml(revLabel)}</span>
        </div>
        <div class="name">${escHtml(it.name)} <span style="font-size:13px;font-weight:600;color:#6b7280;">• ${escHtml(it.phone)}</span></div>
        ${it.roleCollege ? `<div class="role">${escHtml(it.roleCollege)}</div>` : ''}
        <div class="resp-box">
          ${it.cls.label ? `<span class="badge ${it.cls.cls}">${escHtml(it.cls.label)}</span>` : `<span class="badge b-na">${escHtml(it.status)}</span>`}
          ${it.interest ? `<span style="font-weight:600;color:#1b4332;">🎯 ${escHtml(it.interest)}</span>` : ''}
          ${it.nextFu ? `<span style="margin-left:6px;color:#1e40af;font-weight:600;" id="fu-${it.rowNum}">📅 ${escHtml(it.nextFu)}</span>` : `<span id="fu-${it.rowNum}"></span>`}
          ${it.ts ? `<span style="float:right;font-size:11px;color:#6b7280;">${escHtml(it.ts)}</span>` : ''}
          ${it.notes ? `<div class="note-txt">${escHtml(it.notes)}</div>` : ''}
        </div>
        <div class="rev-bar">
          <button class="rbtn act-ok" onclick="doReview(${it.rowNum},'${it.phone}','done')">✅ Done</button>
          <button class="rbtn act-rc" onclick="doReview(${it.rowNum},'${it.phone}','recall_today')">🔁 Today</button>
          <button class="rbtn act-rc" onclick="doReview(${it.rowNum},'${it.phone}','recall_tom')">🔁 Tom</button>
          <button class="rbtn act-hd" onclick="doReview(${it.rowNum},'${it.phone}','hold')">⏸️ Hold</button>
          <button class="rbtn act-no" onclick="doReview(${it.rowNum},'${it.phone}','dnc')">❌ DNC</button>
          <button class="rbtn" onclick="doReview(${it.rowNum},'${it.phone}','clear')">🔓 Clear</button>
          <a class="rbtn" style="text-decoration:none;" href="tel:${it.phone}">📞</a>
          <a class="rbtn" style="text-decoration:none;color:#16a34a;" href="https://wa.me/91${it.phone}" target="_blank">💬</a>
        </div>
      </div>`;
      }).join('')
    : '<div class="empty">No called contacts yet.</div>';

  const callerRowsHtml = [...todayByCaller.values()].map((tc) => `
    <tr>
      <td><strong>${escHtml(tc.c)}</strong></td>
      <td class="num">${tc.assigned}</td>
      <td class="num">${tc.done}</td>
      <td class="num">${tc.pend}</td>
      <td class="num" style="color:#166534;font-weight:700;">${tc.pos}</td>
      <td class="num">${tc.na}</td>
    </tr>`).join('') || '<tr><td colspan="6" style="text-align:center;color:#6b7280;">No calls assigned today.</td></tr>';

  const eventRowsHtml = [...eventStats.values()]
    .sort((a, b) => b.total - a.total)
    .slice(0, 18)
    .map((es) => `
    <tr>
      <td><strong>${escHtml(es.ev)}</strong></td>
      <td class="num">${es.total}</td>
      <td class="num">${es.called}</td>
      <td class="num" style="color:#166534;font-weight:700;">${es.pos}</td>
      <td class="num">${es.pending}</td>
    </tr>`).join('');

  const logsHtml = callLogs.length
    ? callLogs.map((l) => `
      <div class="card log-card" data-today="${l.isToday ? '1' : '0'}" data-search="${escHtml(`${l.name} ${l.phone} ${l.caller} ${l.event} ${l.notes} ${l.resp}`.toLowerCase())}">
        <div class="card-top">
          <div class="meta">
            <span class="tag">${escHtml(l.caller || 'Unknown')}</span>
            <span class="ev-tag">${escHtml(l.event)}</span>
          </div>
          <span style="font-size:11px;color:#6b7280;">${escHtml(l.ts)}</span>
        </div>
        <div class="name">${escHtml(l.name)} <span style="font-size:13px;font-weight:600;color:#6b7280;">• ${escHtml(l.phone)}</span></div>
        <div class="resp-box">
          ${l.cls.label ? `<span class="badge ${l.cls.cls}">${escHtml(l.cls.label)}</span>` : `<span class="badge b-na">${escHtml(l.status)}</span>`}
          ${l.interest ? `<span style="font-weight:600;color:#1b4332;">🎯 ${escHtml(l.interest)}</span>` : ''}
          ${l.notes ? `<div class="note-txt">${escHtml(l.notes)}</div>` : ''}
        </div>
      </div>`).join('')
    : '<div class="empty">No Google Form responses logged yet.</div>';

  const callerOpts = [...callerSet].sort().map((c) => `<option value="${escHtml(c)}">${escHtml(c)}</option>`).join('');
  const eventOpts = [...eventSet].sort().map((e) => `<option value="${escHtml(e)}">${escHtml(e)}</option>`).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Admin Command Center — VSC × Climate Within</title>
<style>${SHARED_CSS}</style>
</head>
<body>
<div class="top">
  <div class="top-row">
    <div>
      <div class="title">🛡️ Outreach Admin Center</div>
      <div class="sub">${escHtml(todayStr)} • ${todayLogs.length} Logged Today • ${allStats.unreviewed} Needs Review</div>
    </div>
    <div class="top-btns">
      <a class="tbtn" href="/admin?key=${encodeURIComponent(ADMIN_KEY)}&refresh=1">↻ Sync</a>
      <a class="tbtn" href="/calls" target="_blank">Calls ↗</a>
      <a class="tbtn" href="https://docs.google.com/spreadsheets/d/${masterId}/edit" target="_blank">Master ↗</a>
    </div>
  </div>
</div>

<div class="wrap">
  <div class="tabs">
    <button class="tab active" onclick="switchTab('review',this)">📋 Review (${allStats.unreviewed})</button>
    <button class="tab" onclick="switchTab('overview',this)">📊 Overview</button>
    <button class="tab" onclick="switchTab('logs',this)">📜 Call Log (${callLogs.length})</button>
  </div>

  <!-- TAB 1: REVIEW QUEUE -->
  <div class="panel active" id="tab-review">
    <div class="bar" id="rBar">
      <button class="pill active" data-f="unrev">Needs Review (${allStats.unreviewed})</button>
      <button class="pill" data-f="today">📅 Today (${reviewItems.filter((x) => x.isToday).length})</button>
      <button class="pill" data-f="pos">🟢 Positive (${allStats.hpos + allStats.pos})</button>
      <button class="pill" data-f="cb">📞 Callback (${allStats.cb})</button>
      <button class="pill" data-f="na">📵 Not Ans (${allStats.na})</button>
      <button class="pill" data-f="rec">🔁 Recall (${allStats.revRecall})</button>
      <button class="pill" data-f="all">All Called (${reviewItems.length})</button>
    </div>
    <div class="search-row">
      <input class="inp" id="rq" type="search" placeholder="Search name, phone, notes...">
      <select class="sel" id="rCaller"><option value="">All Callers</option>${callerOpts}</select>
      <select class="sel" id="rEv"><option value="">All Events</option>${eventOpts}</select>
    </div>
    <div id="rList">${reviewCardsHtml}</div>
  </div>

  <!-- TAB 2: TODAY VS ALL-TIME OVERVIEW -->
  <div class="panel" id="tab-overview">
    <h3 style="margin:6px 0 8px;color:#1b4332;">📅 Today (${escHtml(todayStr)}) — ${todayPct}% Done</h3>
    <div class="prog"><div class="prog-fill" style="width:${todayPct}%"></div></div>
    <div class="kpi-grid">
      <div class="kpi"><div class="kpi-v">${todayStats.assigned}</div><div class="kpi-l">Assigned</div></div>
      <div class="kpi"><div class="kpi-v" style="color:#16a34a;">${todayStats.done}</div><div class="kpi-l">Done</div></div>
      <div class="kpi"><div class="kpi-v" style="color:#d97706;">${todayStats.pending}</div><div class="kpi-l">Pending</div></div>
      <div class="kpi"><div class="kpi-v" style="color:#15803d;">${todayStats.pos}</div><div class="kpi-l">Positive</div></div>
      <div class="kpi"><div class="kpi-v" style="color:#1d4ed8;">${todayStats.cb}</div><div class="kpi-l">Callbacks</div></div>
      <div class="kpi"><div class="kpi-v" style="color:#64748b;">${todayStats.na}</div><div class="kpi-l">Not Answered</div></div>
    </div>

    <table>
      <thead><tr><th>Caller (Today)</th><th class="num">Allot</th><th class="num">Done</th><th class="num">Pend</th><th class="num">Pos</th><th class="num">N/A</th></tr></thead>
      <tbody>${callerRowsHtml}</tbody>
    </table>

    <h3 style="margin:14px 0 8px;color:#1b4332;">📈 All-Time Cumulative (${allStats.total} Directory Contacts)</h3>
    <div class="kpi-grid">
      <div class="kpi"><div class="kpi-v">${allStats.called}</div><div class="kpi-l">Called Ever</div></div>
      <div class="kpi"><div class="kpi-v" style="color:#64748b;">${allStats.notCalled}</div><div class="kpi-l">Not Called</div></div>
      <div class="kpi"><div class="kpi-v" style="color:#15803d;">${allStats.hpos + allStats.pos + allStats.valid}</div><div class="kpi-l">Positive / Valid</div></div>
      <div class="kpi"><div class="kpi-v" style="color:#1d4ed8;">${allStats.cb}</div><div class="kpi-l">Callbacks</div></div>
      <div class="kpi"><div class="kpi-v" style="color:#92400e;">${allStats.na}</div><div class="kpi-l">Not Answered</div></div>
      <div class="kpi"><div class="kpi-v" style="color:#991b1b;">${allStats.neg}</div><div class="kpi-l">Not Interested</div></div>
    </div>
    <div class="kpi-grid">
      <div class="kpi"><div class="kpi-v">${allStats.revDone}</div><div class="kpi-l">✅ Closed</div></div>
      <div class="kpi"><div class="kpi-v">${allStats.revRecall}</div><div class="kpi-l">🔁 Queued Recall</div></div>
      <div class="kpi"><div class="kpi-v">${allStats.revHold}</div><div class="kpi-l">⏸️ On Hold</div></div>
      <div class="kpi"><div class="kpi-v">${allStats.revDnc}</div><div class="kpi-l">❌ DNC</div></div>
    </div>

    <table>
      <thead><tr><th>Event / Source</th><th class="num">Total</th><th class="num">Called</th><th class="num">Positive</th><th class="num">Pending</th></tr></thead>
      <tbody>${eventRowsHtml}</tbody>
    </table>
  </div>

  <!-- TAB 3: FULL CALL LOG -->
  <div class="panel" id="tab-logs">
    <div class="bar" id="lBar">
      <button class="pill active" data-lf="all">All Time (${callLogs.length})</button>
      <button class="pill" data-lf="today">📅 Today (${todayLogs.length})</button>
    </div>
    <div class="search-row">
      <input class="inp" id="lq" type="search" placeholder="Search logs by name, caller, notes...">
    </div>
    <div id="lList">${logsHtml}</div>
  </div>
</div>

<div class="toast" id="toast"></div>

<script>
  const ADMIN_KEY = ${JSON.stringify(ADMIN_KEY)};
  function switchTab(id, btn) {
    document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.getElementById('tab-' + id).classList.add('active');
    btn.classList.add('active');
  }
  function showToast(msg) {
    const t = document.getElementById('toast');
    t.textContent = msg; t.style.display = 'block';
    setTimeout(() => { t.style.display = 'none'; }, 2200);
  }
  let rf = 'unrev';
  const rCards = [...document.querySelectorAll('#rList .card')];
  function applyR() {
    const q = (document.getElementById('rq').value || '').trim().toLowerCase();
    const rc = document.getElementById('rCaller').value;
    const re = document.getElementById('rEv').value;
    for (const c of rCards) {
      const okF = rf === 'all' || (rf === 'unrev' && c.dataset.unrev === '1') || (rf === 'today' && c.dataset.today === '1') || (rf === 'pos' && c.dataset.pos === '1') || (rf === 'cb' && c.dataset.cb === '1') || (rf === 'na' && c.dataset.na === '1') || (rf === 'rec' && c.dataset.rec === '1');
      const okC = !rc || c.dataset.caller === rc;
      const okE = !re || c.dataset.ev === re;
      const okQ = !q || c.dataset.search.includes(q);
      c.style.display = (okF && okC && okE && okQ) ? '' : 'none';
    }
  }
  document.getElementById('rBar').addEventListener('click', (e) => {
    const b = e.target.closest('.pill'); if (!b) return;
    document.querySelectorAll('#rBar .pill').forEach(p => p.classList.remove('active'));
    b.classList.add('active'); rf = b.dataset.f; applyR();
  });
  document.getElementById('rq').addEventListener('input', applyR);
  document.getElementById('rCaller').addEventListener('change', applyR);
  document.getElementById('rEv').addEventListener('change', applyR);
  applyR();

  let lf = 'all';
  const lCards = [...document.querySelectorAll('.log-card')];
  function applyL() {
    const q = (document.getElementById('lq').value || '').trim().toLowerCase();
    for (const c of lCards) {
      const okF = lf === 'all' || c.dataset.today === '1';
      const okQ = !q || c.dataset.search.includes(q);
      c.style.display = (okF && okQ) ? '' : 'none';
    }
  }
  document.getElementById('lBar').addEventListener('click', (e) => {
    const b = e.target.closest('.pill'); if (!b) return;
    document.querySelectorAll('#lBar .pill').forEach(p => p.classList.remove('active'));
    b.classList.add('active'); lf = b.dataset.lf; applyL();
  });
  document.getElementById('lq').addEventListener('input', applyL);

  async function doReview(rowNum, phone, action) {
    showToast('Saving...');
    try {
      const res = await fetch('/api/admin/review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: ADMIN_KEY, rowNum, phone, action })
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || 'Failed');
      const card = document.getElementById('rc-' + rowNum);
      const badge = document.getElementById('rv-' + rowNum);
      const fu = document.getElementById('fu-' + rowNum);
      if (badge) {
        badge.textContent = data.review || 'Unreviewed';
        badge.className = 'st ' + (data.review ? 'st-done' : 'st-pend');
      }
      if (fu && data.nextFu !== undefined) {
        fu.textContent = data.nextFu ? ('📅 ' + data.nextFu) : '';
      }
      if (card) {
        card.dataset.unrev = data.review ? '0' : '1';
        card.dataset.rec = (data.review || '').includes('🔁') ? '1' : '0';
      }
      showToast('Updated: ' + (data.review || 'Cleared'));
    } catch (err) {
      showToast('Error: ' + err.message);
    }
  }
</script>
</body>
</html>`;
}

async function handleAdminReviewAction({ rowNum, phone = '', action = '' }) {
  const masterId = getOutreachSheetId();
  const rows = await google.getRows(masterId, 'Master_Outreach!A2:P');
  const p10 = last10(phone);
  let targetIdx = Number(rowNum) - 2;
  if (targetIdx < 0 || targetIdx >= rows.length || (p10 && last10(rows[targetIdx][2] || '') !== p10)) {
    targetIdx = rows.findIndex((r) => p10 && last10(r[2] || '') === p10);
  }
  if (targetIdx < 0) throw new Error('Contact row not found in Master_Outreach');

  const sheetRow = targetIdx + 2;
  const todayStr = formatISTDate();
  const tomStr = formatISTDate(new Date(getISTNow().getTime() + 86400000));

  let review = '';
  let nextFu = undefined;
  if (action === 'done') { review = '✅'; nextFu = ''; }
  else if (action === 'recall_today') { review = '🔁'; nextFu = todayStr; }
  else if (action === 'recall_tom') { review = '🔁'; nextFu = tomStr; }
  else if (action === 'hold') { review = '⏸️'; }
  else if (action === 'dnc') { review = '❌'; nextFu = ''; }
  else if (action === 'clear') { review = ''; nextFu = ''; }
  else throw new Error('Unknown action');

  await google.updateCell(masterId, `Master_Outreach!P${sheetRow}`, review);
  if (nextFu !== undefined) {
    await google.updateCell(masterId, `Master_Outreach!N${sheetRow}`, nextFu);
  }
  bustWebCache();
  return { ok: true, rowNum: sheetRow, review, nextFu };
}

module.exports = {
  ADMIN_KEY,
  getAdminUrl,
  bustWebCache,
  renderCallsPage,
  renderAdminPage,
  handleAdminReviewAction,
};
