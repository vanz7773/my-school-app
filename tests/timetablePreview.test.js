const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PDFDocument } = require('pdf-lib');
const { days } = require('../services/timetable');
const { buildGrid, timetablePages } = require('../services/timetableGrid');
const { timetableDocument } = require('../services/timetableDocument');

const classes = [
  { _id: 'b', name: 'Basic 7', stream: 'B' },
  { _id: 'a', name: 'Basic 7A' },
  { _id: '5', name: 'Basic 5' }
];
const lesson = (id, day, startTime, endTime, subject) => ({ class: id, day, startTime, endTime, subject });
const activity = (...args) => ({ ...lesson(...args), activity: args[4] });

function assertComplete(sheet) {
  const matrix = sheet.rows.map(() => Array(sheet.columns.length).fill(0));
  for (const { c, r, width, height } of sheet.cells) {
    for (let i = r; i < r + height; i++) {
      for (let j = c; j < c + width; j++) matrix[i][j]++;
    }
  }
  assert.ok(matrix.every(row => row.length === sheet.columns.length && row.every(n => n === 1)));
}

test('only scheduled class names repeat Monday to Friday, without empty streams or lessons in gaps', () => {
  const grid = buildGrid(classes, [
    lesson('5', 'Wednesday', '7:00 am', '7:40 a.m.', 'English'),
    lesson('a', 'Tuesday', '13:10', '13:40', 'Mathematics'),
    lesson('missing', 'Monday', '08:00', '12:00', 'Unregistered')
  ]);
  assert.equal(grid.classCount, 2);
  assert.deepEqual(grid.rows.map(r => r.day), days.flatMap(day => [day, day]));
  assert.deepEqual(grid.rows.slice(0, 2).map(c => c.label), ['Basic 5', 'Basic 7A']);
  assert.deepEqual(grid.columns.map(c => [c.start, c.end]), [[420, 460], [790, 820]]);
  const [page] = timetablePages(grid);
  assertComplete(page);
  assert.deepEqual(page.cells.filter(c => c.label).map(c => [c.r, c.c, c.label]), [[3, 1, 'Mathematics'], [4, 0, 'English']]);
});

test('two uniform breaks span the whole week, while shared activities only span matching class rows on that day', () => {
  const entries = days.flatMap(day => classes.flatMap(({ _id }) => [
    activity(_id, day, '10:00', '10:30', 'BREAK'),
    activity(_id, day, '13:00', '13:30', 'BREAK'),
    lesson(_id, day, '10:30', '11:00', 'Science')
  ]));
  entries.push(activity('a', 'Wednesday', '07:00', '08:00', 'WORSHIP'),
    activity('b', 'Wednesday', '07:00', '08:00', 'WORSHIP'),
    activity('5', 'Friday', '07:00', '08:00', 'CLUBS'));
  const [page] = timetablePages(buildGrid(classes, entries));
  assertComplete(page);
  assert.deepEqual(page.cells.filter(c => c.weekly).map(c => c.height), [15, 15]);
  assert.deepEqual(page.columns.map(c => c.period), [1, null, 2, null]);
  assert.equal(page.cells.find(c => c.label === 'WORSHIP').height, 2);
  assert.equal(page.cells.find(c => c.label === 'CLUBS').height, 1);
  assert.equal(page.cells.filter(c => c.label === 'Science').length, 15);
});

test('two saved breaks produce full-height BREAK columns in the grid, preview and PDF', async () => {
  for (const group of [[{ _id: '3', name: 'Basic 3' }], classes]) {
    const entries = days.flatMap(day => group.flatMap(({ _id }) => [
      lesson(_id, day, '09:10', '10:00', 'English'),
      activity(_id, day, '10:00', '10:30', 'BREAK'),
      lesson(_id, day, '10:30', '11:20', 'Science'),
      lesson(_id, day, '11:20', '13:00', 'Mathematics'),
      activity(_id, day, '13:00', '13:30', 'SECOND BREAK'),
      lesson(_id, day, '13:30', '14:20', 'Art')
    ]));
    const [sheet] = timetablePages(buildGrid(group, entries));
    assertComplete(sheet);
    assert.deepEqual(sheet.columns.map(c => c.period), [1, null, 2, 3, null, 4]);
    assert.deepEqual(sheet.cells.filter(c => c.weekly).map(c => [c.r, c.c, c.height, c.start, c.end]), [
      [0, 1, group.length * 5, 600, 630], [0, 4, group.length * 5, 780, 810]
    ]);
    const result = await timetableDocument({ schoolName: 'Example', classes: group, entries });
    const svg = Buffer.from(result.pages[0], 'base64').toString();
    assert.match(svg, />SECOND BREAK<\/text>/);
    const letters = [...svg.matchAll(/<text x="([^"]+)" y="([^"]+)"[^>]*>([BREAK])<\/text>/g)];
    assert.equal(letters.map(match => match[3]).join(''), 'BREAKBREAK');
    assert.equal(new Set(letters.map(match => match[1])).size, 2);
    for (const block of [letters.slice(0, 5), letters.slice(5)]) {
      assert.equal(new Set(block.map(match => match[1])).size, 1);
      assert.ok(block.every((match, i) => !i || Number(match[2]) > Number(block[i - 1][2])));
    }
    assert.equal((await PDFDocument.load(Buffer.from(result.pdfBase64, 'base64'))).getPageCount(), 1);
  }
});

test('a sparse 9:30 break prints once through all classes and weekdays, including blank rows', async () => {
  const entries = [
    lesson('a', 'Monday', '08:45', '09:30', 'Computing'),
    activity('a', 'Monday', '09:30', '10:00', 'BREAK'),
    lesson('a', 'Monday', '10:00', '10:45', 'Group Work'),
    activity('a', 'Tuesday', '09:30', '10:00', 'Break'),
    lesson('b', 'Friday', '10:00', '10:45', 'History')
  ];
  const grid = buildGrid(classes, entries);
  const [sheet] = timetablePages(grid);
  assertComplete(sheet);
  assert.deepEqual(sheet.columns.map(col => col.period), [1, null, 2]);
  assert.deepEqual(sheet.cells.filter(c => c.c === 1).map(c => [c.r, c.height, c.start, c.end, c.weekly]),
    [[0, 10, 570, 600, true]]);
  assert.equal(grid.rows.flatMap(row => row.lessons).filter(item => item.rest).length, 2);
  const doc = await timetableDocument({ schoolName: 'Example', classes, entries });
  const svg = Buffer.from(doc.pages[0], 'base64').toString();
  assert.equal(svg.match(/fill="#dce9f5"/g).length, 1);
  const letters = [...svg.matchAll(/<text x="([^"]+)" y="([^"]+)"[^>]*>([BREAK])<\/text>/g)];
  assert.equal(letters.map(m => m[3]).join(''), 'BREAK');
  assert.equal(new Set(letters.map(m => m[1])).size, 1);
  const weekdays = [...svg.matchAll(/<text x="[^"]+" y="([^"]+)"[^>]*>[A-Z]+DAY<\/text>/g)];
  assert.equal(weekdays.length, 5);
  assert.ok(weekdays.every((m, i) => Math.abs(Number(m[1]) - Number(letters[i][2])) < 5));
});

test('a break never overwrites an overlapping period or a differently timed break', () => {
  for (const conflict of [
    lesson('b', 'Wednesday', '09:30', '10:00', 'English'),
    activity('b', 'Wednesday', '09:35', '09:50', 'Library'),
    lesson('b', 'Wednesday', '09:00', '10:30', 'Science'),
    activity('b', 'Wednesday', '09:30', '10:15', 'BREAK')
  ]) {
    const [sheet] = timetablePages(buildGrid(classes, [
      activity('a', 'Monday', '09:30', '10:00', 'BREAK'),
      activity('a', 'Tuesday', '09:30', '10:00', 'BREAK'),
      conflict
    ]));
    assertComplete(sheet);
    assert.ok(!sheet.cells.some(c => c.weekly));
    assert.ok(sheet.cells.some(c => c.r === 5 && c.label === conflict.subject));
  }
});

test('a free period in one class cannot cover teaching or activities in another class or day', () => {
  const first = lesson('a', 'Monday', '09:10', '10:00', 'English');
  const next = lesson('a', 'Monday', '10:30', '11:20', 'Science');
  for (const conflict of [
    lesson('b', 'Monday', '10:00', '10:30', 'Reading'),
    activity('a', 'Tuesday', '10:05', '10:20', 'WORSHIP'),
    lesson('b', 'Friday', '09:40', '11:00', 'Mathematics')
  ]) {
    const [sheet] = timetablePages(buildGrid(classes, [first, next, conflict]));
    assertComplete(sheet);
    assert.ok(!sheet.cells.some(c => c.weekly));
    assert.ok(sheet.cells.some(c => c.label === conflict.subject));
  }
});

test('recurring gaps stay unmarked until a saved break supplies a time for the column', async () => {
  const entries = days.flatMap(day => [
    lesson('a', day, '09:00', '10:00', 'English'),
    lesson('a', day, '10:30', '11:00', 'Science'),
    lesson('a', day, '11:00', '13:00', 'French'),
    lesson('a', day, '13:30', '14:20', 'Art')
  ]);
  entries.push(lesson('a', 'Monday', '07:00', '07:40', 'Music'));
  const [empty] = timetablePages(buildGrid(classes, entries));
  assertComplete(empty);
  assert.ok(empty.cells.every(cell => !cell.rest));
  assert.deepEqual(empty.columns.map(col => col.period), [1, 2, 3, 4, 5]);

  entries.push(activity('a', 'Friday', '10:00', '10:30', 'FIRST BREAK'));
  const [sheet] = timetablePages(buildGrid(classes, entries));
  assertComplete(sheet);
  assert.deepEqual(sheet.cells.filter(c => c.rest).map(c => [c.r, c.height, c.start, c.end]), [[0, 5, 600, 630]]);
  const doc = await timetableDocument({ schoolName: 'Example', classes, entries });
  const svg = Buffer.from(doc.pages[0], 'base64').toString();
  assert.match(svg, />FIRST BREAK<\/text>/);
  assert.equal([...svg.matchAll(/>([BREAK])<\/text>/g)].map(m => m[1]).join(''), 'BREAK');
});

test('only consecutive complete days with the same recorded break merge across days', () => {
  const entries = days.flatMap(day => classes.flatMap(({ _id }) => [
    lesson(_id, day, '08:00', '09:00', 'English'),
    ...(_id === 'a' && day === 'Wednesday' ? [] : [
      activity(_id, day, '09:15', day === 'Friday' ? '09:45' : '09:35', 'BREAK')
    ])
  ]));
  entries.push(lesson('a', 'Wednesday', '09:15', '09:35', 'Science'));
  const [sheet] = timetablePages(buildGrid(classes, entries));
  assertComplete(sheet);
  assert.deepEqual(sheet.cells.filter(c => c.rest).map(c => [c.r, c.height, c.end]), [
    [0, 6, 575], [6, 1, 575], [8, 1, 575], [9, 3, 575], [12, 3, 585]
  ]);
  assert.equal(sheet.cells.find(c => c.label === 'Science').r, 7);
});

test('the timetable accepts any number of saved breaks and preserves legacy BREAK entries', () => {
  const [sheet] = timetablePages(buildGrid(classes, [
    lesson('a', 'Monday', '08:00', '08:10', 'BREAK'),
    activity('a', 'Monday', '09:40', '09:55', 'BREAK'),
    activity('a', 'Monday', '12:10', '12:40', 'LUNCH BREAK')
  ]));
  assertComplete(sheet);
  assert.deepEqual(sheet.cells.filter(c => c.rest).map(c => [c.start, c.end]), [[480, 490], [580, 595], [730, 760]]);
});

test('one class can have a readable vertical break while the other five continue teaching', async () => {
  const group = [4, 5, 6, 7, 8, 9].map(n => ({ _id: String(n), name: 'Basic ' + n }));
  const entries = group.map(({ _id }) => _id === '4'
    ? activity(_id, 'Friday', '09:25', '09:45', 'BREAK')
    : lesson(_id, 'Friday', '09:25', '09:45', 'Science'));
  const result = await timetableDocument({ schoolName: 'Example', classes: group, entries });
  const svg = Buffer.from(result.pages[0], 'base64').toString();
  assert.equal(svg.match(/>Science<\/text>/g).length, 5);
  assert.match(svg, /9:25 am/);
  assert.match(svg, /9:45 am/);
  const letters = [...svg.matchAll(/font-size="([^"]+)"[^>]*>([BREAK])<\/text>/g)];
  assert.equal(letters.map(m => m[2]).join(''), 'BREAK');
  assert.ok(letters.every(m => Number(m[1]) >= 7));
});

test('two separately saved break times produce two columns without filling the gap between them', () => {
  const [sheet] = timetablePages(buildGrid(classes, [
    activity('a', 'Friday', '10:00', '10:30', 'First Break'),
    activity('a', 'Friday', '13:00', '13:30', 'Second Break')
  ]));
  assertComplete(sheet);
  assert.equal(sheet.columns.length, 2);
  assert.deepEqual(sheet.cells.filter(c => c.label).map(c => [c.r, c.height, c.label]), [
    [0, 5, 'First Break'], [0, 5, 'Second Break']
  ]);
});

test('staggered times and partial breaks respect missing days, short periods and double lessons', () => {
  const page = timetablePages(buildGrid(classes, [
    lesson('5', 'Monday', '07:00', '08:20', 'Mathematics'),
    lesson('a', 'Monday', '07:00', '07:40', 'English'),
    activity('a', 'Monday', '07:40', '08:20', 'BREAK'),
    activity('b', 'Monday', '07:40', '08:00', 'BREAK'),
    activity('b', 'Monday', '08:00', '08:20', 'Library')
  ]))[0];
  assertComplete(page);
  assert.ok(page.columns.every(col => !col.period));
  assert.ok(!page.cells.some(c => c.weekly));
  assert.equal(page.cells.find(c => c.label === 'Mathematics').width, 3);
  assert.deepEqual(page.cells.filter(c => c.rest).map(c => [c.width, c.height]), [[2, 1], [1, 1]]);
});

test('large timetables repeat headers and preserve a lesson spanning a page boundary', () => {
  const many = Array.from({ length: 18 }, (_, i) => ({ _id: String(i), name: 'Room ' + (i + 1) }));
  const clock = i => (7 + Math.floor(i / 2)) + (i % 2 ? ':30' : ':00');
  const entries = Array.from({ length: 16 }, (_, i) => lesson('0', 'Friday', clock(i), clock(i + 1), 'Period ' + i));
  for (const cls of many.slice(1)) entries.push(lesson(cls._id, 'Monday', '10:30', '11:30', 'Reading'));
  entries.push(lesson('17', 'Monday', '14:30', '15:00', 'French'));
  const pages = timetablePages(buildGrid(many, entries));
  assert.equal(pages.length, 4);
  for (const page of pages) {
    assertComplete(page);
    assert.deepEqual([...new Set(page.rows.map(row => row.day))], days);
  }
  assert.ok(pages[0].cells.some(c => c.label === 'Reading ›'));
  assert.ok(pages[1].cells.some(c => c.label === '‹ Reading'));
  assert.ok(pages[3].cells.some(c => c.label === 'French'));
});

test('invalid legacy times and overlaps identify the class and day instead of hiding one of the lessons', () => {
  const first = lesson('a', 'Monday', '07:20', '08:00', 'English');
  for (const start of ['bad', '08:20', '07:55']) {
    assert.throws(() => buildGrid(classes, [first, lesson('a', 'Monday', start, '08:20', 'Science')]),
      error => error.status === 409 && error.message.includes('Basic 7A on Monday'));
  }
});

test('the preview is a matching, printable A3 landscape PDF with inert labels and an honest empty state', async () => {
  const input = { schoolName: 'A & B', term: { term: 'Term 1', academicYear: '2026-2027' }, classes, entries: [] };
  const empty = await timetableDocument(input);
  assert.equal(empty.classCount, 0);
  assert.deepEqual(empty.pages, []);
  assert.equal(empty.pdfBase64, null);
  input.entries.push(lesson('a', 'Tuesday', '12:10', '13:00', 'Arts <script> & Crafts'));
  const result = await timetableDocument(input);
  assert.equal(result.classCount, 1);
  const preview = Buffer.from(result.pages[0], 'base64').toString();
  assert.doesNotMatch(preview, /Basic 5|Basic 7B/);
  assert.match(preview, /A &amp; B/);
  assert.match(preview, /12:10 pm/);
  assert.match(preview, /1:00 pm/);
  assert.doesNotMatch(preview, /<script>/);
  assert.match(preview, /&lt;script&gt;/);
  const doc = await PDFDocument.load(Buffer.from(result.pdfBase64, 'base64'));
  assert.equal(doc.getPageCount(), result.pages.length);
  assert.equal(doc.getPageCount(), 1);
  const { width, height } = doc.getPage(0).getSize();
  assert.ok(Math.abs(width - 1190.55) < 1 && Math.abs(height - 841.89) < 1);
});
