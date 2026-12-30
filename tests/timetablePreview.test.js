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
