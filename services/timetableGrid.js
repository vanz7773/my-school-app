const { className, days, fail, minutes } = require('./timetable');
const { getBasicLevel } = require('./reportSubjectOrder');

const classOrder = label => {
  if (/^cr[eè]che/i.test(label)) return -3;
  if (/^nursery/i.test(label)) return -2;
  if (/^(kg|kindergarten)/i.test(label)) return -1;
  return getBasicLevel(label) ?? 10;
};

const clean = text => String(text || '').replace(/\s+/g, ' ').trim();
const isBreak = label => /\bbreak(?:time|\d+)?\b/i.test(label);
const sameActivity = (a, b) => a?.activity && b.activity && a.start === b.start && a.end === b.end &&
  (a.label === b.label || (a.rest && b.rest && a.label.toUpperCase() === b.label.toUpperCase()));

// Adjacent boundaries allow different bells in the same school. A long lesson
// spans every interval it covers, even when another class changes subject.
function buildGrid(classes, entries) {
  const scheduled = new Set(entries.filter(entry => days.includes(entry.day)).map(entry => String(entry.class)));
  const ordered = classes.filter(cls => scheduled.has(String(cls._id)))
    .map(cls => ({ id: String(cls._id), label: clean(className(cls)) }))
    .sort((a, b) => classOrder(a.label) - classOrder(b.label) ||
      a.label.localeCompare(b.label, 'en', { numeric: true, sensitivity: 'base' }));
  const rows = days.flatMap(day => ordered.map(cls => ({ day, ...cls, lessons: [] })));
  const byClassDay = new Map(rows.map(row => [row.day + row.id, row]));
  const boundaries = new Set();
  for (const entry of entries) {
    const row = byClassDay.get(entry.day + String(entry.class));
    if (!row) continue;
    const start = minutes(entry.startTime), end = minutes(entry.endTime);
    if (start === null || end === null || start >= end) {
      fail(409, 'Check the lesson times for ' + row.label + ' on ' + row.day + ' before previewing.');
    }
    const label = clean(entry.activity || entry.subject);
    // Some older break periods predate the activity field.
    const rest = isBreak(label);
    row.lessons.push({ start, end, label, rest, activity: Boolean(entry.activity) || rest });
    boundaries.add(start);
    boundaries.add(end);
  }
  const times = [...boundaries].sort((a, b) => a - b);
  const index = new Map(times.map((time, i) => [time, i]));
  const slots = times.slice(1).map((end, i) => ({ start: times[i], end, count: 0, breaks: 0 }));
  let staggered = false;
  for (const row of rows) {
    row.lessons.sort((a, b) => a.start - b.start);
    let previous;
    for (const lesson of row.lessons) {
      if (previous && lesson.start < previous.end) {
        fail(409, 'Check overlapping periods for ' + row.label + ' on ' + row.day + ' before previewing.');
      }
      previous = lesson;
      if (index.get(lesson.end) - index.get(lesson.start) > 1) staggered = true;
      for (let i = index.get(lesson.start); i < index.get(lesson.end); i++) {
        const slot = slots[i];
        slot.count++;
        if (lesson.rest) slot.breaks++;
        // A saved break can span blank rows, but never a lesson, a different
        // activity or a break with different start/end times.
        if (slot.count === 1 && lesson.rest && lesson.start === slot.start && lesson.end === slot.end) {
          slot.sharedBreak = lesson;
        } else if (slot.sharedBreak && !sameActivity(slot.sharedBreak, lesson)) {
          slot.sharedBreak = null;
        }
      }
    }
  }
  let period = 0;
  const columns = slots.filter(slot => slot.count).map(({ start, end, count, breaks, sharedBreak }) => {
    const breakOnly = breaks === count;
    // A staggered bell boundary is not a new school-wide period.
    const number = staggered || breakOnly ? null : ++period;
    return { start, end, breakOnly, sharedBreak, period: number };
  });
  return { rows, columns, classCount: ordered.length };
}

// Build cells from saved periods only. A gap never creates a break.
function pageCells(rows, columns) {
  const cells = [];
  if (!columns.length) return cells;
  const first = columns[0].start, last = columns[columns.length - 1].end;
  const starts = new Map(columns.map((col, i) => [col.start, i]));
  const ends = new Map(columns.map((col, i) => [col.end, i + 1]));
  let above = new Map();
  rows.forEach((row, r) => {
    const current = new Map();
    let c = 0;
    const blanksTo = end => {
      while (c < end) {
        cells.push({ r, c, height: 1, width: 1, label: '' });
        c++;
      }
    };
    for (const lesson of row.lessons) {
      if (lesson.start >= last || lesson.end <= first) continue;
      const start = starts.get(Math.max(first, lesson.start));
      const end = ends.get(Math.min(last, lesson.end));
      blanksTo(start);
      const previous = above.get(start);
      if (sameActivity(previous, lesson) && rows[previous.r].day === row.day) {
        previous.height++;
        current.set(start, previous);
      } else {
        const cell = { ...lesson, r, c: start, height: 1, width: end - start };
        cells.push(cell);
        if (lesson.activity) current.set(start, cell);
      }
      c = end;
    }
    blanksTo(columns.length);
    above = current;
  });
  // Don't create a new sheet just to repeat another class group's break.
  if (!cells.some(cell => cell.label)) return [];
  const perDay = rows.length / days.length;
  const breaks = new Map();
  const merged = [];
  for (const cell of cells) {
    const sharedBreak = columns[cell.c].sharedBreak;
    if (sharedBreak) {
      // Render the whole column once, even if the first row is blank.
      if (cell.r === 0) merged.push({ ...sharedBreak, r: 0, c: cell.c, width: 1, height: rows.length, weekly: true });
      continue;
    }
    // Where times differ, merge only contiguous days with matching breaks.
    if (cell.rest && cell.height === perDay) {
      const previous = breaks.get(cell.c);
      if (sameActivity(previous, cell) && previous.r + previous.height === cell.r) {
        previous.height += cell.height;
        previous.weekly = previous.height === rows.length;
        continue;
      }
      breaks.set(cell.c, cell);
    }
    merged.push(cell);
  }
  for (const cell of merged) {
    if (cell.start < first) cell.label = '‹ ' + cell.label;
    if (cell.end > last) cell.label += ' ›';
  }
  return merged;
}

// Keep all five weekdays together. Split large timetables into balanced groups
// of real classes and repeat day, class and clock headings on each sheet.
function timetablePages(grid) {
  const { classCount, columns, rows } = grid;
  const pages = [];
  if (!columns.length || !classCount) return pages;
  const classStep = Math.ceil(classCount / Math.ceil(classCount / 10));
  const timeStep = Math.ceil(columns.length / Math.ceil(columns.length / 14));
  for (let i = 0; i < classCount; i += classStep) {
    const group = rows.filter((row, r) => r % classCount >= i && r % classCount < i + classStep);
    for (let j = 0; j < columns.length; j += timeStep) {
      const times = columns.slice(j, j + timeStep);
      const cells = pageCells(group, times);
      if (cells.length) pages.push({ rows: group, columns: times, cells });
    }
  }
  return pages;
}

module.exports = { buildGrid, timetablePages };
