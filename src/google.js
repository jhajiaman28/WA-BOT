const zlib = require('zlib');
const { google } = require('googleapis');
const { GOOGLE_SERVICE_ACCOUNT_JSON, APPS_SCRIPT_URL, APPS_SCRIPT_SECRET } = require('./config');

let sheetsClient = null;
const retryQueue = [];

function initSheetsClient() {
  if (sheetsClient) return sheetsClient;
  if (!GOOGLE_SERVICE_ACCOUNT_JSON) throw new Error('Missing GOOGLE_SERVICE_ACCOUNT_JSON');

  const raw = GOOGLE_SERVICE_ACCOUNT_JSON.trim().startsWith('{')
    ? GOOGLE_SERVICE_ACCOUNT_JSON
    : Buffer.from(GOOGLE_SERVICE_ACCOUNT_JSON, 'base64').toString('utf8');
  const credentials = JSON.parse(raw);

  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });

  sheetsClient = google.sheets({ version: 'v4', auth });
  return sheetsClient;
}

function colIndexToLetter(idx) {
  let letter = '';
  let n = idx + 1;
  while (n > 0) {
    const rem = (n - 1) % 26;
    letter = String.fromCharCode(65 + rem) + letter;
    n = Math.floor((n - 1) / 26);
  }
  return letter;
}

async function getRows(spreadsheetId, range) {
  const sheets = initSheetsClient();
  const res = await sheets.spreadsheets.values.get({ spreadsheetId, range });
  return res.data.values || [];
}

async function updateRange(spreadsheetId, range, values, valueInputOption = 'USER_ENTERED') {
  const sheets = initSheetsClient();
  return sheets.spreadsheets.values.update({
    spreadsheetId,
    range,
    valueInputOption,
    requestBody: { values },
  });
}

async function batchUpdateValues(spreadsheetId, data, valueInputOption = 'USER_ENTERED') {
  const sheets = initSheetsClient();
  return sheets.spreadsheets.values.batchUpdate({
    spreadsheetId,
    requestBody: { valueInputOption, data },
  });
}

async function appendRow(spreadsheetId, tabName, rowValues) {
  const sheets = initSheetsClient();
  return sheets.spreadsheets.values.append({
    spreadsheetId,
    range: `${tabName}!A1`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [rowValues] },
  });
}

async function getSheetIdByName(spreadsheetId, tabName) {
  const sheets = initSheetsClient();
  const meta = await sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties' });
  const sheet = meta.data.sheets.find((s) => s.properties.title === tabName);
  if (!sheet) throw new Error(`Tab "${tabName}" not found`);
  return sheet.properties.sheetId;
}

async function insertColumnAt(spreadsheetId, tabName, colIndex) {
  const sheets = initSheetsClient();
  const sheetId = await getSheetIdByName(spreadsheetId, tabName);
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: {
      requests: [{
        insertDimension: {
          range: { sheetId, dimension: 'COLUMNS', startIndex: colIndex, endIndex: colIndex + 1 },
          inheritFromBefore: colIndex > 0,
        },
      }],
    },
  });
}

async function safeExecute(fn, metaLabel, notifyFn) {
  try {
    return await fn();
  } catch (err) {
    console.error(`[Sheets Retry Queued] ${metaLabel}:`, err.message);
    retryQueue.push({ fn, metaLabel, attempts: 0 });
    if (notifyFn) await notifyFn(`⚠️ Sheet Sync Error (${metaLabel}): ${err.message}. Queued for retry.`);
    return null;
  }
}

async function processRetryQueue(notifyFn) {
  if (!retryQueue.length) return;
  const pending = retryQueue.splice(0, retryQueue.length);
  for (const item of pending) {
    try {
      await item.fn();
    } catch (err) {
      item.attempts += 1;
      if (item.attempts < 10) retryQueue.push(item);
      else if (notifyFn) await notifyFn(`❌ Sheet Sync permanently failed after 10 retries: ${item.metaLabel}`);
    }
  }
}




async function rewriteTab(spreadsheetId, tabName, headers, rows, valueInputOption = 'RAW') {
  const sheets = initSheetsClient();
  const safeTab = `'${String(tabName).replace(/'/g, "''")}'`;
  const allRows = [headers, ...rows];
  await sheets.spreadsheets.values.clear({ spreadsheetId, range: `${safeTab}!A:Z` });
  await updateRange(spreadsheetId, `${safeTab}!A1`, allRows, valueInputOption);
}

module.exports = {
  colIndexToLetter,
  getRows,
  updateRange,
  batchUpdateValues,
  appendRow,
  insertColumnAt,
  safeExecute,
  processRetryQueue,
  rewriteTab,
  getRetryCount: () => retryQueue.length,
};

