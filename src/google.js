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


async function createTrackerSpreadsheet(title) {
  if (APPS_SCRIPT_URL && APPS_SCRIPT_SECRET) {
    const groupName = String(title || '').replace(/^Members\s*-\s*/i, '').trim() || title;
    const res = await fetch(APPS_SCRIPT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: APPS_SCRIPT_SECRET, action: 'clone_tracker', groupName }),
      redirect: 'follow',
    });
    const data = await res.json().catch(() => null);
    if (data?.ok && data?.sheetId) return data.sheetId;
    throw new Error(`Apps Script clone failed: ${data?.error || res.status}`);
  }
  throw new Error('Configure APPS_SCRIPT_URL & APPS_SCRIPT_SECRET or pass an existing Google Sheet URL.');
}

async function createTabIfMissing(spreadsheetId, tabName) {
  const sheets = initSheetsClient();
  const meta = await sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties.title' });
  const exists = meta.data.sheets.some((s) => s.properties.title === tabName);
  if (!exists) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: { requests: [{ addSheet: { properties: { title: tabName } } }] },
    });
  }
}

async function rewriteTab(spreadsheetId, tabName, headers, rows, valueInputOption = 'RAW') {
  const sheets = initSheetsClient();
  const safeTab = `'${String(tabName).replace(/'/g, "''")}'`;
  const allRows = [headers, ...rows];
  await sheets.spreadsheets.values.clear({ spreadsheetId, range: `${safeTab}!A:Z` });
  await updateRange(spreadsheetId, `${safeTab}!A1`, allRows, valueInputOption);
}


async function renameSpreadsheetIfUntitled(spreadsheetId, newTitle) {
  const sheets = initSheetsClient();
  const meta = await sheets.spreadsheets.get({ spreadsheetId, fields: 'properties.title' });
  const cur = (meta.data.properties?.title || '').trim();
  if (!cur || cur.toLowerCase().startsWith('untitled')) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [{ updateSpreadsheetProperties: { properties: { title: newTitle }, fields: 'title' } }],
      },
    });
  }
}

async function formatTrackerSheet(spreadsheetId) {
  const sheets = initSheetsClient();
  const meta = await sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties' });
  const requests = [];
  for (const s of meta.data.sheets || []) {
    const { sheetId, title } = s.properties;
    if (title !== 'Current_Members' && title !== 'Exited_Members') continue;
    requests.push(
      {
        updateSheetProperties: {
          properties: { sheetId, gridProperties: { frozenRowCount: 1 } },
          fields: 'gridProperties.frozenRowCount',
        },
      },
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 5 },
          cell: {
            userEnteredFormat: {
              backgroundColor: { red: 0.06, green: 0.46, blue: 0.43 },
              textFormat: { bold: true, foregroundColor: { red: 1, green: 1, blue: 1 } },
              verticalAlignment: 'MIDDLE',
            },
          },
          fields: 'userEnteredFormat(backgroundColor,textFormat,verticalAlignment)',
        },
      },
      {
        autoResizeDimensions: {
          dimensions: { sheetId, dimension: 'COLUMNS', startIndex: 0, endIndex: 5 },
        },
      }
    );
  }
  if (requests.length) await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } });
}


async function formatTodaysCallsTab(spreadsheetId, dataRows = [], tabName = 'Todays Calls') {
  const sheets = initSheetsClient();
  const meta = await sheets.spreadsheets.get({ spreadsheetId, fields: 'sheets.properties' });
  const sheet = (meta.data.sheets || []).find((s) => s.properties.title === tabName);
  if (!sheet) return;
  const sheetId = sheet.properties.sheetId;
  const actualRows = sheet.properties.gridProperties?.rowCount || 100;
  const totalGridRows = Math.min(actualRows, Math.max(200, dataRows.length + 20));
  const colCount = 8; // A:H
  const filledCount = dataRows.length;

  const white = { red: 1, green: 1, blue: 1 };
  const mint = { red: 0.95, green: 0.99, blue: 0.97 };
  const teal = { red: 0.04, green: 0.42, blue: 0.33 };
  const borderCol = { red: 0.82, green: 0.84, blue: 0.86 };
  const darkText = { red: 0.12, green: 0.16, blue: 0.22 };
  const mutedText = { red: 0.35, green: 0.40, blue: 0.47 };
  const linkBlue = { red: 0.10, green: 0.45, blue: 0.91 };
  const amberBg = { red: 1.0, green: 0.95, blue: 0.78 };
  const amberTxt = { red: 0.57, green: 0.25, blue: 0.05 };
  const greenBg = { red: 0.86, green: 0.99, blue: 0.91 };
  const greenTxt = { red: 0.09, green: 0.40, blue: 0.20 };
  const thinBorder = { style: 'SOLID', width: 1, color: borderCol };
  const noBorder = { style: 'NONE' };

  const requests = [
    // Freeze header row
    {
      updateSheetProperties: {
        properties: { sheetId, gridProperties: { frozenRowCount: 1 } },
        fields: 'gridProperties.frozenRowCount',
      },
    },
    // Header row formatting (Row 1, A1:H1)
    {
      repeatCell: {
        range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: colCount },
        cell: {
          userEnteredFormat: {
            backgroundColor: teal,
            horizontalAlignment: 'CENTER',
            verticalAlignment: 'MIDDLE',
            wrapStrategy: 'WRAP',
            textFormat: { bold: true, fontSize: 10, foregroundColor: white },
          },
        },
        fields: 'userEnteredFormat(backgroundColor,horizontalAlignment,verticalAlignment,wrapStrategy,textFormat)',
      },
    },
    {
      updateDimensionProperties: {
        range: { sheetId, dimension: 'ROWS', startIndex: 0, endIndex: 1 },
        properties: { pixelSize: 36 },
        fields: 'pixelSize',
      },
    },
    // Reset ALL rows below header (A2:H{totalGridRows}) -> removes all formatting & dropdowns from empty rows
    {
      repeatCell: {
        range: { sheetId, startRowIndex: 1, endRowIndex: totalGridRows, startColumnIndex: 0, endColumnIndex: colCount },
        cell: {
          userEnteredFormat: {
            backgroundColor: white,
            horizontalAlignment: 'LEFT',
            verticalAlignment: 'MIDDLE',
            wrapStrategy: 'CLIP',
            textFormat: { bold: false, underline: false, fontSize: 10, foregroundColor: darkText },
          },
        },
        fields: 'userEnteredFormat(backgroundColor,horizontalAlignment,verticalAlignment,wrapStrategy,textFormat)',
      },
    },
    {
      updateBorders: {
        range: { sheetId, startRowIndex: 1, endRowIndex: totalGridRows, startColumnIndex: 0, endColumnIndex: colCount },
        top: noBorder, bottom: noBorder, left: noBorder, right: noBorder,
        innerHorizontal: noBorder, innerVertical: noBorder,
      },
    },
    {
      setDataValidation: {
        range: { sheetId, startRowIndex: 1, endRowIndex: totalGridRows, startColumnIndex: 0, endColumnIndex: colCount },
      },
    },
    {
      updateDimensionProperties: {
        range: { sheetId, dimension: 'ROWS', startIndex: 1, endIndex: totalGridRows },
        properties: { pixelSize: 21 },
        fields: 'pixelSize',
      },
    },
  ];

  // Clean mobile-friendly column widths (A:H)
  const widths = [105, 52, 185, 112, 145, 165, 92, 118];
  widths.forEach((px, idx) => {
    requests.push({
      updateDimensionProperties: {
        range: { sheetId, dimension: 'COLUMNS', startIndex: idx, endIndex: idx + 1 },
        properties: { pixelSize: px },
        fields: 'pixelSize',
      },
    });
  });

  // Apply formatting ONLY to filled data rows (Row 2 .. Row 1 + filledCount)
  if (filledCount > 0) {
    const endRow = 1 + filledCount;
    requests.push(
      {
        updateDimensionProperties: {
          range: { sheetId, dimension: 'ROWS', startIndex: 1, endIndex: endRow },
          properties: { pixelSize: 32 },
          fields: 'pixelSize',
        },
      },
      {
        updateBorders: {
          range: { sheetId, startRowIndex: 1, endRowIndex: endRow, startColumnIndex: 0, endColumnIndex: colCount },
          top: thinBorder, bottom: thinBorder, left: thinBorder, right: thinBorder,
          innerHorizontal: thinBorder, innerVertical: thinBorder,
        },
      },
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 1, endRowIndex: endRow, startColumnIndex: 0, endColumnIndex: colCount },
          cell: { userEnteredFormat: { verticalAlignment: 'MIDDLE', wrapStrategy: 'WRAP' } },
          fields: 'userEnteredFormat(verticalAlignment,wrapStrategy)',
        },
      },
      // Col A (Caller): bold centered
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 1, endRowIndex: endRow, startColumnIndex: 0, endColumnIndex: 1 },
          cell: { userEnteredFormat: { horizontalAlignment: 'CENTER', textFormat: { bold: true, foregroundColor: darkText } } },
          fields: 'userEnteredFormat(horizontalAlignment,textFormat)',
        },
      },
      // Col B (S. No.) & Col D (Phone): centered
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 1, endRowIndex: endRow, startColumnIndex: 1, endColumnIndex: 2 },
          cell: { userEnteredFormat: { horizontalAlignment: 'CENTER' } },
          fields: 'userEnteredFormat.horizontalAlignment',
        },
      },
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 1, endRowIndex: endRow, startColumnIndex: 3, endColumnIndex: 4 },
          cell: { userEnteredFormat: { horizontalAlignment: 'CENTER' } },
          fields: 'userEnteredFormat.horizontalAlignment',
        },
      },
      // Col F (Role / College): muted text
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 1, endRowIndex: endRow, startColumnIndex: 5, endColumnIndex: 6 },
          cell: { userEnteredFormat: { textFormat: { foregroundColor: mutedText } } },
          fields: 'userEnteredFormat.textFormat.foregroundColor',
        },
      },
      // Col G (Response): centered blue link (NO validation!)
      {
        repeatCell: {
          range: { sheetId, startRowIndex: 1, endRowIndex: endRow, startColumnIndex: 6, endColumnIndex: 7 },
          cell: {
            userEnteredFormat: {
              horizontalAlignment: 'CENTER',
              textFormat: { bold: true, underline: true, foregroundColor: linkBlue },
            },
          },
          fields: 'userEnteredFormat(horizontalAlignment,textFormat)',
        },
      },
      // Col H (Status): chip dropdown ONLY on filled rows
      {
        setDataValidation: {
          range: { sheetId, startRowIndex: 1, endRowIndex: endRow, startColumnIndex: 7, endColumnIndex: 8 },
          rule: {
            condition: {
              type: 'ONE_OF_LIST',
              values: [{ userEnteredValue: '⏳ Pending' }, { userEnteredValue: '✅ Done' }],
            },
            showCustomUi: true,
            strict: false,
          },
        },
      }
    );

    // Zebra striping on A:G + status pill colors on H per filled row
    dataRows.forEach((row, i) => {
      const rIdx = 1 + i;
      const isEven = i % 2 === 1;
      if (isEven) {
        requests.push({
          repeatCell: {
            range: { sheetId, startRowIndex: rIdx, endRowIndex: rIdx + 1, startColumnIndex: 0, endColumnIndex: 7 },
            cell: { userEnteredFormat: { backgroundColor: mint } },
            fields: 'userEnteredFormat.backgroundColor',
          },
        });
      }
      const isDone = String(row?.[7] || '').includes('Done');
      requests.push({
        repeatCell: {
          range: { sheetId, startRowIndex: rIdx, endRowIndex: rIdx + 1, startColumnIndex: 7, endColumnIndex: 8 },
          cell: {
            userEnteredFormat: {
              backgroundColor: isDone ? greenBg : amberBg,
              horizontalAlignment: 'CENTER',
              textFormat: { bold: true, foregroundColor: isDone ? greenTxt : amberTxt },
            },
          },
          fields: 'userEnteredFormat(backgroundColor,horizontalAlignment,textFormat)',
        },
      });
    });
  }

  await sheets.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } });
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
  createTrackerSpreadsheet,
  createTabIfMissing,
  rewriteTab,
  renameSpreadsheetIfUntitled,
  formatTrackerSheet,
  formatTodaysCallsTab,
  getRetryCount: () => retryQueue.length,
};

