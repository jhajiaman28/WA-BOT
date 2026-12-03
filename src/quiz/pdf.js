const fs = require('fs');
const path = require('path');

function esc(str) {
  return String(str || '')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function rect(x, y, w, h, rgb) {
  return `${rgb} rg ${x} ${y} ${w} ${h} re f`;
}

function strokeRect(x, y, w, h, rgb, lw = 0.6) {
  return `${lw} w ${rgb} RG ${x} ${y} ${w} ${h} re S`;
}

function text(x, y, str, size = 10, font = 'F1', rgb = '0.12 0.16 0.18') {
  return `BT /${font} ${size} Tf ${rgb} rg ${x} ${y} Td (${esc(str)}) Tj ET`;
}

function generateWeeklyPdf(outputPath, { weekLabel = 'Weekly Leaderboard', subtitle = '', pollsCount = 6, maxScore = 18, rows = [], toughestLine = '' }) {
  if (outputPath) {
    const dir = path.dirname(outputPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  }

  const totalParticipants = rows.length;
  const highestScore = rows.length ? rows[0].points : 0;
  const rank1Winners = rows.filter((r) => r.rank === 1).length;

  const FIRST_PAGE_ROWS = 22;
  const OTHER_PAGE_ROWS = 30;
  const pagesData = [];
  if (!rows.length) {
    pagesData.push([]);
  } else {
    pagesData.push(rows.slice(0, FIRST_PAGE_ROWS));
    let idx = FIRST_PAGE_ROWS;
    while (idx < rows.length) {
      pagesData.push(rows.slice(idx, idx + OTHER_PAGE_ROWS));
      idx += OTHER_PAGE_ROWS;
    }
  }

  const totalPages = pagesData.length;
  const pageStreams = pagesData.map((pageRows, pageIdx) => {
    const ops = [];
    const isFirst = pageIdx === 0;
    let y = 760;

    if (isFirst) {
      // Deep teal header banner + gold accent bar
      ops.push(rect(0, 702, 612, 90, '0.05 0.31 0.29'));
      ops.push(rect(0, 698, 612, 4, '0.85 0.47 0.02'));
      ops.push(text(218, 768, 'COMBINED WEEKLY RESULTS', 9, 'F2', '0.78 0.90 0.88'));
      ops.push(text(192, 742, weekLabel, 22, 'F2', '1 1 1'));
      ops.push(text(170, 718, subtitle || 'WhatsApp Poll Final Standings (VSC + Climate Within)', 9.5, 'F1', '0.84 0.93 0.92'));

      // 4 KPI Cards
      const kpis = [
        { val: String(totalParticipants), label: 'TOTAL PARTICIPANTS', accent: '0.05 0.31 0.29' },
        { val: String(pollsCount), label: 'POLLS COMBINED', accent: '0.05 0.31 0.29' },
        { val: `${highestScore} / ${maxScore}`, label: 'HIGHEST SCORE', accent: '0.85 0.47 0.02' },
        { val: String(rank1Winners), label: 'RANK 1 WINNERS', accent: '0.85 0.47 0.02' },
      ];
      kpis.forEach((k, i) => {
        const kx = 42 + i * 134;
        ops.push(rect(kx, 636, 124, 48, '1 1 1'));
        ops.push(strokeRect(kx, 636, 124, 48, '0.86 0.89 0.90', 0.8));
        ops.push(rect(kx, 681, 124, 3, k.accent));
        ops.push(text(kx + 12, 659, k.val, 15, 'F2', k.accent));
        ops.push(text(kx + 12, 644, k.label, 7, 'F2', '0.42 0.48 0.50'));
      });
      y = 602;
    } else {
      y = 740;
    }

    // Table Header
    ops.push(rect(42, y, 528, 22, '0.05 0.31 0.29'));
    ops.push(text(56, y + 7, 'RANK', 9, 'F2', '1 1 1'));
    ops.push(text(122, y + 7, 'PARTICIPANT NAME', 9, 'F2', '1 1 1'));
    ops.push(text(485, y + 7, 'TOTAL POINTS', 9, 'F2', '1 1 1'));
    y -= 22;

    for (let i = 0; i < pageRows.length; i++) {
      const r = pageRows[i];
      const isRank1 = r.rank === 1;
      const bg = isRank1 ? '1.00 0.97 0.89' : (i % 2 === 1 ? '0.97 0.98 0.98' : '1 1 1');
      ops.push(rect(42, y, 528, 21, bg));
      ops.push(strokeRect(42, y, 528, 21, '0.90 0.92 0.93', 0.4));

      const rankColor = isRank1 ? '0.72 0.38 0.02' : '0.18 0.32 0.31';
      const nameColor = isRank1 ? '0.52 0.26 0.02' : '0.12 0.16 0.18';
      ops.push(text(62, y + 7, String(r.rank), 9.5, 'F2', rankColor));
      ops.push(text(122, y + 7, String(r.displayName || r.name).slice(0, 48), 9.5, isRank1 ? 'F2' : 'F1', nameColor));
      ops.push(text(516, y + 7, String(r.points), 9.5, 'F2', rankColor));
      y -= 21;
    }

    // Last page scoring + toughest question footer
    if (pageIdx === totalPages - 1) {
      const noteY = Math.max(52, y - 16);
      ops.push(text(42, noteY, 'Scoring: 3 points for a correct answer, 1 point for participation. Deduplicated across VSC + Climate Within.', 8, 'F1', '0.38 0.45 0.46'));
      if (toughestLine) {
        ops.push(text(42, noteY - 12, `Week's Toughest Question: ${toughestLine}`, 8, 'F2', '0.05 0.31 0.29'));
      }
    }

    // Page footer
    ops.push(text(215, 24, `${weekLabel}  |  Page ${pageIdx + 1} of ${totalPages}`, 8, 'F1', '0.45 0.50 0.52'));
    return ops.join('\n');
  });

  // Assemble valid multi-page PDF 1.4
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };

  const catalogId = addObj(''); // 1
  const pagesId = addObj('');   // 2
  const fontRegId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'); // 3
  const fontBoldId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>'); // 4

  const pageIds = [];
  for (const stream of pageStreams) {
    const contentId = addObj(`<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream`);
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Contents ${contentId} 0 R /Resources << /Font << /F1 ${fontRegId} 0 R /F2 ${fontBoldId} 0 R >> >> >>`
    );
    pageIds.push(pageId);
  }

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefPos = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;

  const buffer = Buffer.from(pdf, 'utf8');
  if (outputPath) fs.writeFileSync(outputPath, buffer);
  return { buffer, outputPath, filename: outputPath ? path.basename(outputPath) : 'Weekly_Leaderboard.pdf' };
}

module.exports = { generateWeeklyPdf };
