const PDFDocument = require('pdfkit');
const { days } = require('./timetable');
const { buildGrid, timetablePages } = require('./timetableGrid');

const ink = '#142337', line = '#415469', navy = '#17395d';
const regular = require.resolve('pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf');
const bold = require.resolve('pdfjs-dist/standard_fonts/LiberationSans-Bold.ttf');
const escapeXml = text => text.replace(/[\u0000-\u001f]/g, ' ').replace(/&/g, '&amp;')
  .replace(/</g, '&lt;').replace(/>/g, '&gt;');
const time = m => (Math.floor(m / 60) % 12 || 12) + ':' + String(m % 60).padStart(2, '0') +
  (m < 720 ? ' am' : ' pm');

// A break saved for just one class still needs room for five stacked letters.
// Share spare space within that day only, keeping ordinary rows readable.
function rowEdges(top, dayHeight, perDay, cells) {
  const minimum = 12;
  const spare = dayHeight - minimum * perDay;
  const weights = Array(days.length * perDay).fill(spare / perDay);
  for (const cell of cells) {
    if (!cell.rest || cell.height >= perDay) continue;
    const desired = cell.label.toUpperCase() === 'BREAK' ? 48 : 60;
    for (let r = cell.r; r < cell.r + cell.height; r++) {
      weights[r] = Math.max(weights[r], desired / cell.height - minimum);
    }
  }
  const edges = [top];
  for (let i = 0; i < weights.length; i += perDay) {
    const group = weights.slice(i, i + perDay);
    const total = group.reduce((a, b) => a + b, 0);
    for (const weight of group) edges.push(edges[edges.length - 1] + minimum + spare * weight / total);
  }
  return edges;
}

// Use the same coordinates and measured text for the PDF and the zoomable
// preview. A phone can display these vector pages without an external viewer.
function drawPage(doc, sheet, title, subtitle, pageNumber, pageCount) {
  doc.addPage();
  const { width, height } = doc.page;
  const { columns, rows, cells } = sheet;
  const margin = 26, tableWidth = width - margin * 2;
  const top = 66, header = 46, y = top + header;
  const perDay = rows.length / days.length;
  const dayHeight = (height - y - 36) / days.length;
  const edges = rowEdges(y, dayHeight, perDay, cells);
  const single = perDay === 1;
  const dayWidth = 82, classWidth = 84, left = margin + dayWidth + classWidth;
  const weights = columns.map(col => col.breakOnly ? 0.67 : 1);
  const unit = (width - margin - left) / weights.reduce((a, b) => a + b, 0);
  const x = [left];
  weights.forEach(weight => x.push(x[x.length - 1] + weight * unit));
  const svg = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + width + ' ' + height +
    '" font-family="Arial, Helvetica, sans-serif"><rect width="100%" height="100%" fill="white"/>'];

  function box(a, b, w, h, color = '#ffffff', stroke = 0.48) {
    doc.rect(a, b, w, h).lineWidth(stroke).fillAndStroke(color, line);
    svg.push('<rect x="' + a + '" y="' + b + '" width="' + w + '" height="' + h +
      '" fill="' + color + '" stroke="' + line + '" stroke-width="' + stroke + '"/>');
  }

  function text(value, cx, cy, maxWidth, maxHeight, size, strong = false, color = ink) {
    if (!value) return;
    doc.font(strong ? 'bold' : 'regular').fontSize(1);
    const measure = str => doc.widthOfString(str);
    let lines = [value];
    const fullWidth = measure(value);
    let length = fullWidth;
    // Fit a long subject on two balanced lines before reducing the font.
    if (fullWidth * size > maxWidth && maxHeight >= 12 && value.includes(' ')) {
      const words = value.split(' ');
      for (let i = 1; i < words.length; i++) {
        const pair = [words.slice(0, i).join(' '), words.slice(i).join(' ')];
        const [leftWidth, rightWidth] = pair.map(measure);
        const longest = Math.max(leftWidth, rightWidth);
        if (longest < length && maxHeight / 2.05 > maxWidth / fullWidth) {
          length = longest;
          lines = pair;
        }
        if (leftWidth >= rightWidth) break;
      }
    }
    const fontSize = Math.min(size, maxWidth / length, maxHeight / (lines.length * 1.025));
    doc.fontSize(fontSize).fillColor(color);
    lines.forEach((label, i) => {
      const baseline = cy + (i - (lines.length - 1) / 2) * fontSize * 1.02 + fontSize * 0.35;
      const w = measure(label);
      doc.text(label, cx - w / 2, baseline, { baseline: 'alphabetic', lineBreak: false });
      svg.push('<text x="' + cx + '" y="' + baseline + '" text-anchor="middle" font-size="' + fontSize +
        '" font-weight="' + (strong ? 'bold' : 'normal') + '" fill="' + color + '">' + escapeXml(label) + '</text>');
    });
  }

  text(title.toUpperCase(), width / 2, 30, tableWidth, 22, 18, true);
  text(subtitle.toUpperCase(), width / 2, 50, tableWidth, 14, 11, true, navy);
  const clockH = 28;
  box(margin, top, dayWidth, clockH, '#e5edf5');
  box(margin + dayWidth, top, classWidth, clockH, '#e5edf5');
  box(margin, top + clockH, left - margin, header - clockH, '#f1f5f9');
  text('DAYS', margin + dayWidth / 2, top + clockH / 2, dayWidth, clockH, 10, true);
  text('CLASS', left - classWidth / 2, top + clockH / 2, classWidth, clockH, 10, true);
  text(columns.some(col => col.period) ? 'PERIOD / DURATION' : 'DURATION',
    (left + margin) / 2, y - 9, left - margin, 16, 8.5, true, navy);

  const weeklyBreaks = new Map(cells.filter(cell => cell.weekly && cell.width === 1)
    .map(cell => [cell.c, cell.label.toUpperCase()]));
  columns.forEach((col, i) => {
    const w = x[i + 1] - x[i], center = x[i] + w / 2;
    box(x[i], top, w, clockH, '#e5edf5');
    box(x[i], top + clockH, w, header - clockH, '#f1f5f9');
    text(time(col.start), center, top + 8, w - 4, 12, 9.4, true);
    text(time(col.end), center, top + 20, w - 4, 12, 9.4, true);
    const duration = (col.end - col.start) + ' min';
    const breakLabel = weeklyBreaks.get(i);
    if (breakLabel && breakLabel !== 'BREAK') {
      text(breakLabel, center, y - 13, w - 5, 8, 7.5, true, navy);
      text(duration, center, y - 5, w - 5, 8, 7.5, true, navy);
    } else {
      const period = col.period ? 'P' + col.period + '  ·  ' : '';
      text(period + duration, center, y - 9, w - 5, 15, 8.5, true, navy);
    }
  });

  rows.forEach(({ day, label }, i) => {
    const rowY = edges[i], rowHeight = edges[i + 1] - rowY;
    if (i % perDay === 0) {
      box(margin, rowY, dayWidth, dayHeight, '#edf3f8');
      text(day.toUpperCase(), margin + dayWidth / 2, rowY + dayHeight / 2, dayWidth - 6, dayHeight, single ? 12 : 10, true, navy);
    }
    box(margin + dayWidth, rowY, classWidth, rowHeight, '#f7f9fb');
    text(label, left - classWidth / 2, rowY + rowHeight / 2, classWidth - 6, rowHeight - 1, single ? 13 : 9.6, true);
  });

  function drawCell(cell) {
    const w = x[cell.c + cell.width] - x[cell.c], rowY = edges[cell.r];
    const center = x[cell.c] + w / 2, h = edges[cell.r + cell.height] - rowY;
    if (cell.rest) {
      box(x[cell.c], rowY, w, h, '#dce9f5', 0.85);
      // The shared weekly heading already carries any custom break name.
      // Keep single-day names with their own cell, including split periods.
      const label = cell.label.toUpperCase();
      const caption = label !== 'BREAK' && !weeklyBreaks.has(cell.c) ? label : '';
      const captionH = caption ? Math.min(14, h * 0.25) : 0;
      const step = (h - captionH) / 5;
      svg.push('<g aria-label="' + escapeXml(label).replace(/"/g, '&quot;') + '">');
      if (caption) text(caption, center, rowY + captionH / 2, w - 5, captionH, 9, true, navy);
      [...'BREAK'].forEach((letter, i) => text(letter, center, rowY + captionH + (i + 0.5) * step,
        w - 6, step, 19, true, navy));
      svg.push('</g>');
    } else {
      box(x[cell.c], rowY, w, h, cell.activity ? '#f0f7f6' : '#ffffff');
      const large = cell.activity && cell.height > 1;
      text(cell.label, center, rowY + h / 2, w - 6, h - 1, single ? 14 : large ? 12 : Math.min(11, h * 0.57),
        cell.activity, cell.activity ? navy : ink);
    }
  }
  // Only breaks shared across whole days extend through weekday dividers.
  cells.filter(cell => cell.height <= perDay).forEach(drawCell);
  for (let d = 1; d < days.length; d++) {
    const pos = edges[d * perDay];
    doc.moveTo(margin, pos).lineTo(width - margin, pos).lineWidth(1.25).stroke(line);
    svg.push('<path d="M ' + margin + ' ' + pos + ' h ' + tableWidth + '" stroke="' + line + '" stroke-width="1.25"/>');
  }
  cells.filter(cell => cell.height > perDay).forEach(drawCell);
  const bottom = edges[rows.length];
  text('Page ' + pageNumber + ' of ' + pageCount, width - margin - 28, bottom + 14, 65, 14, 8.5, false, line);
  if (cells.some(cell => cell.label.startsWith('‹ ') || cell.label.endsWith(' ›'))) {
    text('‹  Continued from previous sheet      /      Continues on next sheet  ›', margin + 152, bottom + 14, 304, 14, 8.5, false, line);
  }
  svg.push('</svg>');
  return Buffer.from(svg.join('')).toString('base64');
}

async function timetableDocument({ schoolName, term, classes, entries, scopeLabel = '' }) {
  const termLabel = term ? term.term + ' · ' + term.academicYear : 'Every term';
  const grid = buildGrid(classes, entries);
  const result = { scopeLabel, termLabel, classCount: grid.classCount, pages: [], pdfBase64: null };
  const sheets = timetablePages(grid);
  if (!sheets.length) return result;
  const subtitle = [scopeLabel, 'Weekly timetable', termLabel].filter(Boolean).join('    /    ');
  const doc = new PDFDocument({ size: 'A3', layout: 'landscape', margin: 0, autoFirstPage: false,
    info: { Title: schoolName + ' — ' + subtitle } });
  doc.registerFont('regular', regular).registerFont('bold', bold);
  const chunks = [];
  const complete = new Promise((resolve, reject) => {
    doc.on('data', chunk => chunks.push(chunk));
    doc.on('end', resolve);
    doc.on('error', reject);
  });
  result.pages = sheets.map((sheet, index) => drawPage(doc, sheet, schoolName, subtitle, index + 1, sheets.length));
  doc.end();
  await complete;
  result.pdfBase64 = Buffer.concat(chunks).toString('base64');
  return result;
}

module.exports = { timetableDocument };
