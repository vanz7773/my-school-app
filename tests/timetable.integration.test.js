const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const express = require('express');
const jwt = require('jsonwebtoken');
const School = require('../models/School');
const User = require('../models/User');
const Teacher = require('../models/Teacher');
const Class = require('../models/Class');
const Student = require('../models/Student');
const Term = require('../models/term');
const Subject = require('../models/Subject');
const Timetable = require('../models/Timetable');
const timetableRoutes = require('../routes/timetableRoutes');
const teacherRoutes = require('../routes/teacherRoutes');
const classRoutes = require('../routes/classRoutes');

const uri = process.env.TIMETABLE_TEST_URI;
const id = () => new mongoose.Types.ObjectId();
const names = rows => rows.map(item => item.subject);
const asIds = rows => rows.map(item => String(item._id));

test('school timetables on a disposable local replica set', { skip: !uri, timeout: 120000 }, async t => {
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\//);
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  process.env.JWT_SECRET = 'temporary-timetable-integration-test';
  const dbName = 'timetable_test_' + process.pid + '_' + Date.now();
  await mongoose.connect(uri, { dbName, autoIndex: false, serverSelectionTimeoutMS: 5000 });
  let server;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  await Promise.all([School, User, Teacher, Class, Student, Term, Subject, Timetable].map(model => model.createCollection()));
  await Timetable.createIndexes();
  const app = express();
  app.use(express.json());
  app.use('/api/timetable', timetableRoutes);
  app.use('/api/teachers', teacherRoutes);
  app.use('/api/classes', classRoutes);
  server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const base = 'http://127.0.0.1:' + server.address().port + '/api';
  async function call(user, method, path, body, expected = 200) {
    const headers = { 'Content-Type': 'application/json' };
    if (user) headers.Authorization = 'Bearer ' + jwt.sign({ id: String(user._id) }, process.env.JWT_SECRET);
    const url = base + (path.startsWith('/teachers') || path.startsWith('/classes') ? path : '/timetable' + path);
    const response = await fetch(url, { method, headers, body: JSON.stringify(body) });
    const data = await response.json();
    if (expected !== null) assert.equal(response.status, expected, method + ' ' + path + ' ' + JSON.stringify(data));
    return { ...data, status: response.status };
  }

  const [english, maths, rme] = await Subject.create([
    { name: 'English' }, { name: 'Mathematics' }, { name: 'Religious and Moral Education', shortName: 'RME' }
  ]);
  async function fixture(name) {
    const school = (await School.create({ name, schoolType: name === 'A' ? 'Government' : 'Private' }))._id;
    const account = role => ({ _id: id(), school, name: role + ' ' + name, role,
      email: String(id()) + '@test.invalid', password: 'unused', isActive: true });
    const admin = account('admin'), first = account('teacher'), second = account('teacher');
    const parent = account('parent'), student = account('student');
    await User.collection.insertMany([admin, first, second, student, parent]);
    const current = new Date();
    const term = { school, academicYear: '2026-2027', weekStartDate: current, weeks: 14, weekNumber: 1 };
    const [active, other] = await Term.create([
      { ...term, term: 'Term 1', startDate: new Date(+current - 86400000), endDate: new Date(+current + 86400000) },
      { ...term, term: 'Term 2', startDate: new Date(+current + 2 * 86400000), endDate: new Date(+current + 5 * 86400000) }
    ]);
    const cls = (label, stream, classTeacher) => ({
      name: label, school, stream, classTeacher, subjects: [english._id, maths._id, rme._id]
    });
    const [five, sevenA, sevenB, eight, nine, four, six, early, kg] = await Class.create([
      cls('Basic 5', null, first._id), cls('BASIC 7', 'A', first._id), cls('Basic 7B'),
      cls('Basic 8'), cls('Basic 9'), cls('Basic 4A'), cls('BASIC 6', 'B'), cls('Basic 3', null, first._id), cls('KG 1')
    ]);
    const profile = await Teacher.create({ school, user: first._id, subjects: [english._id, rme._id],
      assignedClasses: [four, six, sevenA, sevenB, eight, nine, ...(name === 'B' ? [five] : [])].map(c => c._id) });
    await Teacher.create({ school, user: second._id, subjects: [english._id, maths._id], assignedClasses: [sevenA._id, sevenB._id] });
    await Student.collection.insertOne({ school, user: student._id, parent: parent._id, class: five._id });
    return { school, admin, first, second, parent, student, profile, active, other, five, sevenA, sevenB, eight, nine, four, six, early, kg };
  }
  const a = await fixture('A'), b = await fixture('B');
  const lesson = (cls, subject, teacher, day = 'Monday', startTime = '07:00', endTime = '07:40') => ({
    classId: cls._id, teacherId: teacher?._id, subjectId: subject._id, day, startTime, endTime
  });
  const create = (f, data, expected = 201) => call(f.admin, 'POST', '/', data, expected);
  const edit = (f, entry, data, expected = 200) => call(f.admin, 'PUT', '/' + entry._id, data, expected);
  const options = f => call(f.admin, 'GET', '/options');
  const mode = (f, basic46Mode) => call(f.admin, 'PATCH', '/settings', { basic46Mode });
  const classView = (f, cls) => call(f.admin, 'GET', '/admin?classId=' + cls._id);
  const own = f => call(f.first, 'GET', '/teacher');
  let mathsLesson, englishLesson;

  await t.test('class PDFs isolate a single class, while subject PDFs follow the school arrangement and term', async () => {
    const f = await fixture('Preview School');
    const foreign = await fixture('Other School');
    const get = (user, query = '', status = 200) => call(user, 'GET', '/preview' + query, undefined, status);
    const vector = data => data.pages.map(page => Buffer.from(page, 'base64').toString()).join('');
    const basic3 = '?classId=' + f.early._id;
    const subject = '?classId=' + f.sevenA._id;
    await get(null, '', 401);
    await get(f.student, basic3, 403);
    await get(f.parent, basic3, 403);
    await get(f.admin, '?termId=' + foreign.active._id, 404);
    await get(f.first, '?termId=not-an-id', 400);
    await get(f.admin, '?classId=' + foreign.five._id, 404);
    await get(f.admin, '?teacherId=' + foreign.first._id, 404);
    await get(f.admin, '?classId=bad', 400);
    await get(f.admin, subject + '&teacherId=' + f.first._id, 400);
    await get(f.second, '?teacherId=' + f.first._id, 403);
    await get(f.second, basic3, 403);
    const empty = await get(f.admin, basic3);
    assert.equal(empty.classCount, 0);
    assert.deepEqual(empty.pages, []);
    assert.equal(empty.pdfBase64, null);

    const activity = (cls, name, termId) => ({
      classId: cls._id, activity: name, day: 'Wednesday', startTime: '08:00', endTime: '09:00', termId
    });
    await mode(f, 'subject');
    await create(f, { ...activity(f.early, 'Library', 'weekly'), startTime: '06:50', endTime: '07:25' });
    await create(f, activity(f.kg, 'Play time', 'weekly'));
    await create(f, activity(f.four, 'Assembly', f.active._id));
    await create(f, activity(f.five, 'Reading', f.active._id));
    await create(f, activity(f.six, 'Art club', f.active._id));
    const active = await create(f, activity(f.sevenA, 'Music', f.active._id));
    await create(f, activity(f.sevenA, 'Clubs', f.other._id));
    await create(f, activity(f.sevenB, 'Break', 'weekly'));
    await create(f, lesson(f.eight, english, f.first));
    await create(f, activity(f.nine, 'Extension', f.active._id));
    await create(foreign, activity(foreign.sevenA, 'Foreign activity', 'weekly'));

    // My lessons defaults to the class teacher's own class. Entirely different
    // lesson times from other classes must not leak into the column headings.
    const home = await get(f.first);
    assert.equal(home.scopeLabel, 'Basic 3');
    assert.equal(home.classCount, 1);
    const individual = vector(home);
    assert.match(individual, /Basic 3/);
    assert.match(individual, /LIBRARY/);
    assert.match(individual, /6:50 am/);
    assert.doesNotMatch(individual, /Basic [4-9]|KG 1|8:00 am|PLAY TIME|ASSEMBLY/i);
    assert.equal(individual, vector(await get(f.admin, basic3)));
    assert.equal(individual, vector(await get(f.first, basic3)));

    // The second teacher is assigned only to the two Basic 7 streams.
    const teacher = await get(f.second, '?school=' + foreign.school);
    assert.equal(teacher.classCount, 7);
    assert.equal(teacher.scopeLabel, 'Subject teaching');
    assert.equal(teacher.termLabel, 'Term 1 · 2026-2027');
    assert.equal(Buffer.from(teacher.pdfBase64, 'base64').subarray(0, 5).toString(), '%PDF-');
    const current = vector(teacher);
    assert.match(current, /PREVIEW SCHOOL/);
    for (const cls of ['Basic 4A', 'Basic 5', 'BASIC 6B', 'BASIC 7A', 'Basic 7B', 'Basic 8', 'Basic 9']) {
      assert.ok(current.includes(cls), cls);
    }
    assert.match(current, /ENGLISH/);
    assert.match(current, /EXTENSION/);
    assert.doesNotMatch(current, /LIBRARY|Basic 3|KG 1|6:50 am|FOREIGN|OTHER SCHOOL|CLUBS|@test.invalid/);
    assert.equal(current, vector(await get(f.admin, subject + '&termId=' + f.active._id)));
    assert.equal(current, vector(await get(f.admin, '?teacherId=' + f.second._id)));
    assert.equal(current, vector(await get(f.first, '?classId=' + f.six._id)));
    const otherTerm = await get(f.admin, subject + '&termId=' + f.other._id);
    assert.equal(otherTerm.classCount, 2);
    assert.match(vector(otherTerm), /CLUBS/);
    assert.match(vector(otherTerm), /BREAK/);
    assert.doesNotMatch(vector(otherTerm), /MUSIC|ASSEMBLY|Basic 9|Basic 4A/);
    const recurring = await get(f.admin, subject + '&termId=weekly');
    assert.equal(recurring.classCount, 1);
    assert.match(vector(recurring), /Basic 7B/);
    assert.doesNotMatch(vector(recurring), /BASIC 7A|LIBRARY/);

    await mode(f, 'class');
    const junior = await get(f.second);
    assert.equal(junior.classCount, 4);
    assert.doesNotMatch(vector(junior), /Basic [3-6]|ASSEMBLY|ART CLUB/i);
    const basic5 = await get(f.first, '?classId=' + f.five._id);
    assert.equal(basic5.classCount, 1);
    assert.match(vector(basic5), /READING/);
    assert.doesNotMatch(vector(basic5), /LIBRARY|MUSIC|ASSEMBLY/);
    await edit(f, active.timetable, { activity: 'Worship' });
    assert.match(vector(await get(f.first, subject)), /WORSHIP/);
    assert.equal(await Timetable.countDocuments({ school: f.school }), 10);

    // Empty intervals are not breaks. Preview exactly what the teacher saves.
    await create(f, lesson(f.early, english, f.first, 'Tuesday', '09:00', '10:00'));
    await create(f, lesson(f.early, maths, f.first, 'Tuesday', '10:30', '13:00'));
    await create(f, lesson(f.early, english, f.first, 'Tuesday', '13:30', '14:20'));
    const withGaps = vector(await get(f.first, basic3));
    const letters = svg => [...svg.matchAll(/>([BREAK])<\/text>/g)].map(m => m[1]).join('');
    assert.equal(letters(withGaps), '');
    assert.equal(withGaps, vector(await get(f.admin, basic3)));
    const saved = await call(f.first, 'POST', '/class-teacher', {
      classId: f.early._id, day: 'Tuesday', activity: 'BREAK', startTime: '10:05', endTime: '10:25'
    }, 201);
    const withBreak = vector(await get(f.first, basic3));
    assert.equal(letters(withBreak), 'BREAK');
    assert.match(withBreak, /10:05 am/);
    assert.match(withBreak, /10:25 am/);
    assert.equal(withBreak, vector(await get(f.admin, basic3)));
    assert.equal(letters(vector(await get(f.admin, basic3 + '&termId=' + f.other._id))), '');
    const path = '/' + saved.timetable._id;
    await call(f.first, 'PUT', path, { startTime: '13:00', endTime: '13:15' });
    const moved = vector(await get(f.first, basic3));
    assert.equal(letters(moved), 'BREAK');
    assert.match(moved, /1:15 pm/);
    assert.doesNotMatch(moved, /10:05 am|10:25 am/);
    await call(f.first, 'DELETE', path);
    assert.equal(vector(await get(f.first, basic3)), withGaps);

    await School.updateOne({ _id: f.school }, { $set: { lockedFeatures: ['teacher_timetable_card'] } });
    await get(f.first, subject, 403);
    await get(f.admin, basic3);
  });

  await t.test('legacy schedule and teacher workflow survive a mode change, scoped to one school', async () => {
    await call(null, 'GET', '/options', undefined, 401);
    await call(a.first, 'PATCH', '/settings', { basic46Mode: 'subject' }, 403);
    await call(a.admin, 'PATCH', '/settings', { basic46Mode: 'bad' }, 400);
    assert.equal((await options(a)).basic46Mode, null);
    await Timetable.collection.insertOne({ school: a.school, class: a.five._id, teacher: a.first._id,
      subject: 'Old subject', day: 'Friday', startTime: '7:00 AM', endTime: '7:40 a.m.' });
    await call(a.first, 'POST', '/class-teacher', {
      classId: a.five._id, day: 'Tuesday', startTime: '08:00', endTime: '09:00', subject: 'Reading'
    }, 201);
    await mode(a, 'class');
    assert.equal((await options(b)).basic46Mode, null);
    await mode(b, 'subject');
    assert.equal((await options(a)).basic46Mode, 'class');
    assert.deepEqual(names((await classView(a, a.five)).results), ['Reading', 'Old subject']);
    await create(a, lesson(a.five, english, null, 'Friday', '07:20', '08:00'), 409);
    await create(a, { ...lesson(a.five, english), termId: b.active._id }, 404);
    await create(a, lesson(b.five, english), 404);
    await create(a, lesson(a.sevenA, english, b.first), 400);
  });

  await t.test('class teaching uses the class teacher without subject assignments, and supports unstaffed classes', async () => {
    mathsLesson = (await create(a, lesson(a.five, maths))).timetable;
    assert.equal(mathsLesson.teacher._id, String(a.first._id));
    assert.equal(mathsLesson.term, String(a.active._id));
    assert.equal(mathsLesson.subject, 'MATHEMATICS');
    englishLesson = (await create(a, lesson(a.five, english, null, 'Monday', '7:40 AM', '8:20 AM'))).timetable;
    assert.equal(englishLesson.teacher._id, mathsLesson.teacher._id);
    assert.equal((await create(a, lesson(a.four, maths))).timetable.teacher, null);
    await create(a, lesson(a.five, rme, a.second), 400);
    await create(a, { ...lesson(a.six, maths), subjectId: id() }, 400);
    await create(a, lesson(a.six, maths, null, 'Monday', '08:00', '08:00'), 400);
    await create(a, lesson(a.six, maths, null, 'Monday', '08:01', '08:00'), 400);
    await create(a, lesson(a.six, maths, null, 'Monday', '27:00', '28:00'), 400);
    await create(a, lesson(a.six, maths, null, 'Sunday'), 400);
    await create(a, lesson(a.five, english, null, 'Monday', '06:59', '08:30'), 409);
  });

  await t.test('Manage Teachers saves exact class/subject subsets even when both streams offer both subjects', async () => {
    for (const f of [a, b]) {
      const path = '/teachers/' + f.profile._id;
      const timetableSubjects = [
        { class: f.sevenA._id, subjects: [english._id, rme._id] },
        { class: f.sevenB._id, subjects: [english._id] }
      ];
      await call(f.admin, 'PUT', path, { timetableSubjects });
      await call(f.admin, 'PUT', path, { timetableSubjects: [{ class: f.sevenB._id, subjects: [maths._id] }] }, 400);
      await call(f.admin, 'PUT', path, { timetableSubjects: [{ class: id(), subjects: [english._id] }] }, 400);
      const data = await options(f);
      const selected = data.teachers.find(row => row._id === String(f.first._id));
      assert.equal(selected.displayName, f.first.name + ' (' + f.first.email + ')');
      const rows = selected.assignments;
      const ids = cls => rows.find(row => row.classId === String(cls._id))?.subjectIds;
      assert.deepEqual(ids(f.sevenA), asIds([english, rme]));
      assert.deepEqual(ids(f.sevenB), asIds([english]));
      assert.equal(data.classes.find(c => c._id === String(f.sevenA._id)).name, 'BASIC 7A');
      assert.equal(Boolean(ids(f.five)), f === b);
      await create(f, lesson(f.sevenB, rme, f.first), 403);
      await create(f, lesson(f.eight, english, f.second), 403);
      await create(f, lesson(f.nine, rme, f.profile, 'Thursday'));
    }
    await create(b, lesson(b.five, maths, b.first), 403);
    await create(b, lesson(b.five, english, b.first));
    await create(b, lesson(b.four, rme, b.first, 'Tuesday'));
    await create(b, lesson(b.six, rme, b.first, 'Wednesday'));
    await create(b, lesson(b.eight, english, b.first, 'Thursday', '07:40', '08:20'));
    await call(b.first, 'POST', '/class-teacher', { ...lesson(b.five, maths), day: 'Friday' }, 403);
  });

  await t.test('class and teacher setup routes feed the timetable without additional subject assignments', async () => {
    for (const school of [a, b]) {
      const { classes } = await call(school.admin, 'GET', '/classes');
      const byId = cls => classes.find(item => item._id === String(cls._id));
      assert.equal(byId(school.five).timetableMode, school === a ? 'class' : 'subject');
      assert.equal(byId(school.sevenA).timetableMode, 'subject');
      assert.deepEqual(asIds(byId(school.sevenB).subjects), asIds([english, maths, rme]));
    }
    const { teacher } = await call(a.admin, 'POST', '/teachers', {
      name: 'Additional teacher', email: 'new-teacher@test.invalid', password: 'local-fixture-only',
      assignedClasses: [a.sevenB._id], subjects: [english._id, maths._id],
      timetableSubjects: [{ class: a.sevenB._id, subjects: [english._id] }]
    }, 201);
    const request = '/classes/' + a.six._id + '/assign-class-teacher';
    await call(a.admin, 'POST', request, { teacherId: teacher.user._id });
    const saved = (await create(a, lesson(a.six, rme, null, 'Thursday', '09:00', '09:40'))).timetable;
    assert.equal(saved.teacher._id, teacher.user._id);
    await create(a, lesson(a.sevenB, maths, teacher.user, 'Friday'), 403);
    await create(a, lesson(a.sevenB, english, teacher.user, 'Thursday', '09:10', '09:50'), 409);
    await create(a, lesson(a.sevenB, english, teacher.user, 'Thursday', '09:40', '10:20'));
    const ownLessons = await call(teacher.user, 'GET', '/teacher');
    assert.deepEqual(names(ownLessons.timetable), ['RELIGIOUS AND MORAL EDUCATION', 'ENGLISH']);
    assert.equal(ownLessons.classes.find(c => c._id === String(a.six._id)).canManage, true);
    const profiles = (await call(a.admin, 'GET', '/teachers')).teachers;
    const savedProfile = profiles.find(profile => profile._id === teacher._id);
    assert.deepEqual(savedProfile.timetableSubjects, [{ class: String(a.sevenB._id), subjects: asIds([english]) }]);
    await call(a.admin, 'PUT', '/teachers/' + teacher._id, { assignedClasses: [], subjects: [] });
    await create(a, lesson(a.sevenB, english, teacher.user, 'Friday'), 403);
    await call(teacher.user, 'POST', '/class-teacher', lesson(a.six, english, null, 'Friday'), 201);
  });

  await t.test('teacher conflicts cross workflows and classroom collisions cross teachers', async () => {
    const conflict = await create(a, lesson(a.eight, rme, a.profile, 'Monday', '07:20', '08:00'), 409);
    assert.match(conflict.message, /teacher.*MATHEMATICS.*Basic 5.*Monday.*7:00.*7:40/i);
    await create(a, lesson(a.eight, rme, a.profile, 'Monday', '08:20', '09:00'));
    const reverse = await create(a, lesson(a.five, maths, null, 'Monday', '08:45', '09:30'), 409);
    assert.match(reverse.message, /teacher.*RELIGIOUS AND MORAL EDUCATION.*Basic 8/i);
    for (const f of [a, b]) {
      await create(f, lesson(f.sevenA, rme, f.first, 'Wednesday', '10:00', '10:40'));
      await create(f, lesson(f.sevenB, english, f.second, 'Wednesday', '10:00', '10:40'));
      const clash = await create(f, lesson(f.sevenA, maths, f.second, 'Wednesday', '10:20', '11:00'), 409);
      assert.match(clash.message, /class.*BASIC 7A/i);
      await create(f, lesson(f.eight, english, f.first, 'Wednesday', '10:20', '11:00'), 409);
    }
  });

  await t.test('term scope, class view, personal view and parent/student reads', async () => {
    await create(a, { ...lesson(a.five, english), termId: a.other._id });
    const nextTerm = await call(a.admin, 'GET', '/admin?classId=' + a.five._id + '&termId=' + a.other._id);
    assert.deepEqual(names(nextTerm.results), ['ENGLISH', 'Old subject']);
    await create(a, { ...lesson(a.five, english, null, 'Wednesday', '16:00', '16:30'), termId: a.other._id });
    await create(a, { ...lesson(a.five, maths, null, 'Wednesday', '16:00', '17:00'), termId: 'weekly' }, 409);
    await create(a, { ...lesson(a.eight, rme, a.first, 'Friday', '07:20', '07:40'), termId: a.other._id }, 409);
    const current = ['MATHEMATICS', 'ENGLISH', 'Reading', 'Old subject'];
    assert.deepEqual(names((await classView(a, a.five)).results), current);
    assert.deepEqual(names((await call(a.student, 'GET', '/my-class')).timetable), current);
    assert.deepEqual(names((await call(a.parent, 'GET', '/parent')).timetables[a.student.name]), current);
    await create(a, lesson(a.sevenA, maths, a.second, 'Thursday', '11:00', '11:30'));
    const personal = await own(a);
    assert.ok(personal.timetable.every(row => row.teacher._id === String(a.first._id)));
    assert.ok(personal.timetable.some(row => row.class._id === String(a.eight._id)));
    assert.ok(personal.timetable.some(row => row.class._id === String(a.five._id)));
    const full = await call(a.first, 'GET', '/teacher/class?classId=' + a.sevenA._id);
    assert.deepEqual(names(full.timetable), ['RELIGIOUS AND MORAL EDUCATION', 'MATHEMATICS']);
    await call(a.second, 'POST', '/class-teacher', lesson(a.five, maths), 403);
    await call(a.second, 'PUT', '/' + mathsLesson._id, { day: 'Thursday' }, 403);
    await edit(b, mathsLesson, { day: 'Tuesday' }, 404);
  });

  await t.test('edits exclude self, revalidate assignments, and block class and teacher overlaps', async () => {
    await edit(a, mathsLesson, { startTime: '7:00', endTime: '7:40' });
    await edit(a, mathsLesson, { endTime: '07:41' }, 409);
    await edit(a, englishLesson, { endTime: '08:35' }, 409);
    await edit(a, mathsLesson, { endTime: '07:00' }, 400);
    await edit(a, mathsLesson, { startTime: null }, 400);
    await call(a.first, 'PUT', '/' + englishLesson._id, { startTime: '07:25' }, 409);
    const original = (await classView(a, a.sevenA)).results[0];
    await edit(a, original, { classId: a.sevenB._id }, 403);
    await edit(a, original, { subject: 'Mathematics' }, 403);
    await edit(a, original, { subjectId: english._id });
    await mode(a, 'subject');
    assert.equal((await classView(a, a.five)).results[0].subject, 'MATHEMATICS');
    await edit(a, mathsLesson, { startTime: '07:10' }, 403);
    await mode(a, 'class');
  });

  await t.test('concurrent saves serialize class and teacher conflicts including edits', async () => {
    const race = async (first, second) => {
      const results = await Promise.all([first, second]);
      assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
    };
    await race(create(a, lesson(a.sevenA, rme, a.first, 'Friday', '11:00', '11:40'), null),
      create(a, lesson(a.sevenA, maths, a.second, 'Friday', '11:20', '11:45'), null));
    await race(create(a, lesson(a.eight, rme, a.first, 'Thursday', '12:00', '12:40'), null),
      create(a, lesson(a.five, english, null, 'Thursday', '12:20', '12:45'), null));
    const change = { day: 'Friday', startTime: '13:00', endTime: '13:40' };
    const results = await Promise.all([edit(a, mathsLesson, change, null), edit(a, englishLesson, change, null)]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  });

  await t.test('KG and Basic 3 keep free subject entry', async () => {
    const period = { subject: 'Creative play', day: 'Tuesday', startTime: '14:00', endTime: '14:30' };
    const result = await call(a.first, 'POST', '/class-teacher', { ...period, classId: a.early._id }, 201);
    await call(a.first, 'POST', '/class-teacher', { ...period, classId: a.early._id, teacherId: a.second._id }, 403);
    await create(a, { ...period, classId: a.kg._id, teacherId: a.second._id });
    await call(a.first, 'DELETE', '/' + result.timetable._id);
  });

  await t.test('class teachers manage their own class without per-subject assignments', async () => {
    const form = lesson(a.five, maths, null, 'Tuesday', '13:00', '13:40');
    const result = await call(a.first, 'POST', '/class-teacher', form, 201);
    assert.equal(result.timetable.teacher._id, String(a.first._id));
    assert.equal(result.timetable.term, String(a.active._id));
    await call(a.first, 'POST', '/class-teacher', { ...form, teacherId: a.second._id }, 400);
    await call(a.first, 'POST', '/class-teacher', { ...form, termId: a.other._id }, 403);
    await call(a.first, 'PUT', '/' + result.timetable._id, { subjectId: english._id });
    await call(a.first, 'DELETE', '/' + result.timetable._id);
  });

  await t.test('a class teacher without personal subjects can schedule assigned colleagues by stream', async () => {
    const f = await fixture('C');
    await mode(f, 'subject');
    const planner = { ...f.first, _id: id(), name: 'Class teacher', email: 'planner@test.invalid' };
    await User.collection.insertOne(planner);
    await Teacher.create({ school: f.school, user: planner._id, assignedClasses: [], subjects: [] });
    const assign = (cls, user) => call(f.admin, 'POST', '/classes/' + cls._id + '/assign-class-teacher',
      { teacherId: user._id });
    for (const cls of [f.sevenA, f.sevenB, f.five]) await assign(cls, planner);
    await Class.updateOne({ _id: f.five._id, school: f.school }, { $addToSet: { teachers: f.first._id } });
    await call(f.admin, 'PUT', '/teachers/' + f.profile._id, {
      timetableSubjects: [{ class: f.sevenB._id, subjects: [english._id] }]
    });

    const overview = await call(planner, 'GET', '/teacher');
    assert.equal(overview.term._id, String(f.active._id));
    assert.deepEqual(overview.timetable, []);
    const stream = cls => overview.classes.find(item => item._id === String(cls._id));
    const choices = (cls, user) => stream(cls).subjectTeachers.find(item => item._id === String(user._id));
    assert.equal(stream(f.sevenA).canManage, true);
    assert.deepEqual(stream(f.sevenA).subjects, []);
    assert.equal(stream(f.sevenA).subjectTeachers.length, 2);
    assert.deepEqual(asIds(choices(f.sevenA, f.first).subjects), asIds([english, rme]));
    assert.deepEqual(asIds(choices(f.sevenB, f.first).subjects), asIds([english]));
    assert.deepEqual(asIds(choices(f.five, f.first).subjects), asIds([english, rme]));
    assert.equal(choices(f.five, f.second), undefined);
    assert.notEqual(choices(f.sevenA, f.first).displayName, choices(f.sevenA, f.second).displayName);
    const personalClasses = (await own(f)).classes;
    assert.deepEqual(asIds(personalClasses.filter(cls => cls.canManage)).sort(),
      asIds([f.early, f.four, f.five, f.six, f.sevenA, f.sevenB, f.eight, f.nine]).sort());
    assert.ok(personalClasses.filter(cls => cls.mode === 'subject').every(cls => cls.canAdd && cls.subjectTeachers.length));
    const subjectOnly = (await call(f.second, 'GET', '/teacher')).classes;
    assert.deepEqual(asIds(subjectOnly).sort(), asIds([f.sevenA, f.sevenB]).sort());
    assert.ok(subjectOnly.every(cls => cls.canAdd && cls.canManage && !cls.isClassTeacher && cls.subjectTeachers.length));
    await call(planner, 'GET', '/options', undefined, 403);

    const add = (data, expected = 201) => call(planner, 'POST', '/class-teacher', data, expected);
    const result = await add(lesson(f.sevenA, maths, f.second));
    const path = '/' + result.timetable._id;
    assert.equal(result.timetable.teacher._id, String(f.second._id));
    assert.deepEqual(names((await call(f.second, 'GET', '/teacher')).timetable), ['MATHEMATICS']);
    assert.deepEqual((await call(planner, 'GET', '/teacher')).timetable, []);
    assert.deepEqual(names((await call(planner, 'GET', '/teacher/class?classId=' + f.sevenA._id)).timetable),
      ['MATHEMATICS']);
    await add(lesson(f.sevenB, rme, f.first), 403);
    await add(lesson(f.five, maths, f.second), 403);
    await add(lesson(f.sevenA, english, b.first), 400);
    await add(lesson(b.sevenA, english, f.first), 403);
    await add(lesson(f.sevenB, english, f.second, 'Monday', '07:20', '08:00'), 409);
    await add(lesson(f.sevenB, english, f.first));
    const other = await add(lesson(f.five, english, f.first, 'Monday', '07:40', '08:20'));
    await call(f.second, 'POST', '/class-teacher', lesson(f.five, english, f.first, 'Tuesday'), 403);
    await call(f.second, 'DELETE', '/' + other.timetable._id, undefined, 403);
    await call(planner, 'PUT', path, { classId: f.sevenB._id }, 403);
    await call(planner, 'PUT', path, { teacherId: f.first._id }, 403);
    await call(planner, 'PUT', path, { teacherId: f.first._id, subjectId: english._id }, 409);
    const changed = await call(planner, 'PUT', path, { teacherId: f.first._id, subjectId: rme._id, day: 'Tuesday' });
    assert.equal(changed.timetable.teacher._id, String(f.first._id));
    assert.deepEqual((await call(f.second, 'GET', '/teacher')).timetable, []);
    assert.ok((await own(f)).timetable.some(item => item._id === changed.timetable._id));

    const race = await Promise.all([
      add(lesson(f.sevenA, maths, f.second, 'Friday', '10:00', '10:40'), null),
      create(f, lesson(f.sevenB, english, f.second, 'Friday', '10:20', '11:00'), null)
    ]);
    assert.deepEqual(race.map(row => row.status).sort(), [201, 409]);
    await call(f.admin, 'PUT', '/teachers/' + f.profile._id, {
      timetableSubjects: [{ class: f.sevenA._id, subjects: [] }, { class: f.sevenB._id, subjects: [english._id] }]
    });
    await call(planner, 'PUT', path, { day: 'Wednesday' }, 403);
    await add(lesson(f.sevenA, rme, f.first, 'Thursday'), 403);
    await assign(f.sevenA, f.first);
    // A second qualifying appointment still grants management after one is reassigned.
    await add(lesson(f.sevenA, maths, f.second, 'Wednesday'));
    await assign(f.sevenB, f.first);
    await assign(f.five, f.first);
    await add(lesson(f.sevenA, maths, f.second, 'Thursday'), 403);
    await call(planner, 'PUT', path, { teacherId: f.second._id, subjectId: maths._id }, 403);
    await call(planner, 'DELETE', path, undefined, 403);
  });

  await t.test('subject teachers manage all their assigned streams and lose access when an assignment is removed', async () => {
    const f = await fixture('assigned');
    await mode(f, 'subject');
    const assigned = [f.four, f.sevenA, f.sevenB, f.nine];
    const { teacher } = await call(f.admin, 'POST', '/teachers', {
      name: 'Subject teacher', email: 'assigned@test.invalid', password: 'local-fixture-only',
      assignedClasses: asIds(assigned), subjects: asIds([english, maths]),
      timetableSubjects: [{ class: f.sevenB._id, subjects: asIds([english]) }]
    }, 201);
    const editor = teacher.user;
    const list = async () => (await call(editor, 'GET', '/teacher')).classes;
    const add = (body, expected = 201) => call(editor, 'POST', '/class-teacher', body, expected);
    const available = await list();
    assert.deepEqual(asIds(available).sort(), asIds(assigned).sort());
    assert.ok(available.every(c => c.canAdd && c.canManage && !c.isClassTeacher));
    for (const cls of assigned) {
      const options = available.find(c => c._id === String(cls._id)).subjectTeachers;
      const selected = options.find(t => t._id === String(editor._id));
      assert.deepEqual(asIds(selected.subjects), asIds(cls === f.sevenB ? [english] : [english, maths]));
      const saved = await add(lesson(cls, english, editor));
      const path = '/' + saved.timetable._id;
      const changed = await call(editor, 'PUT', path, { teacherId: f.first._id, subjectId: rme._id });
      assert.equal(changed.timetable.teacher._id, String(f.first._id));
      await call(editor, 'DELETE', path);
    }
    await add(lesson(f.sevenB, maths, editor), 403);
    await add(lesson(f.eight, english, f.first), 403);
    await add(lesson(a.sevenA, english, a.first), 403);
    await add(lesson(f.sevenA, english, a.first), 400);
    const other = (await create(f, lesson(f.eight, english, f.first))).timetable;
    await call(editor, 'PUT', '/' + other._id, { day: 'Wednesday' }, 403);
    await call(editor, 'DELETE', '/' + other._id, undefined, 403);
    const path = '/' + (await add(lesson(f.sevenB, english, f.first, 'Friday'))).timetable._id;
    await add(lesson(f.sevenA, english, f.first, 'Friday', '07:20', '08:00'), 409);
    await call(f.admin, 'PUT', '/teachers/' + teacher._id, { assignedClasses: asIds([f.sevenA, f.four]) });
    assert.deepEqual(asIds(await list()).sort(), asIds([f.sevenA, f.four]).sort());
    await add(lesson(f.sevenB, english, f.first, 'Tuesday'), 403);
    await call(editor, 'PUT', path, { day: 'Wednesday' }, 403);
    await call(editor, 'DELETE', path, undefined, 403);
    assert.equal((await classView(f, f.sevenB)).results.length, 1);
    await mode(f, 'class');
    assert.equal((await list()).find(c => c._id === String(f.four._id)).canManage, false);
    await add(lesson(f.four, english), 403);
    await add(lesson(f.sevenA, english, editor, 'Thursday'));
  });

  await t.test('class-side subject assignments also authorize create, edit and delete in that stream only', async () => {
    const f = await fixture('class-side');
    await Class.updateOne({ school: f.school, _id: f.eight._id }, { $addToSet: { teachers: f.second._id } });
    const classes = (await call(f.second, 'GET', '/teacher')).classes;
    assert.deepEqual(asIds(classes.filter(c => c.canManage)).sort(), asIds([f.sevenA, f.sevenB, f.eight]).sort());
    const lessonInEight = lesson(f.eight, maths, f.second);
    const saved = await call(f.second, 'POST', '/class-teacher', lessonInEight, 201);
    const path = '/' + saved.timetable._id;
    await call(f.second, 'PUT', path, { day: 'Wednesday' });
    await call(f.second, 'DELETE', path);
    await Class.updateOne({ school: f.school, _id: f.eight._id }, { $pull: { teachers: f.second._id } });
    await call(f.second, 'POST', '/class-teacher', lessonInEight, 403);
  });

  await t.test('a Basic 7 class teacher manages all subject-taught classes without teaching in them', async () => {
    const f = await fixture('D');
    await mode(f, 'subject');
    await Class.updateMany({ school: f.school, _id: { $in: [f.five._id, f.early._id] } },
      { $unset: { classTeacher: 1 } });
    await Class.updateOne({ school: f.school, _id: f.eight._id },
      { $set: { classTeacher: f.second._id, teachers: [f.second._id] } });
    // The planner is only the Basic 7A class teacher. No teaching assignments.
    await Teacher.updateOne({ school: f.school, user: f.first._id },
      { $set: { assignedClasses: [], subjects: [] } });
    await Teacher.updateOne({ school: f.school, user: f.second._id }, {
      $addToSet: { assignedClasses: { $each: [f.four._id, f.five._id, f.six._id, f.nine._id] } },
      $set: { timetableSubjects: [{ class: f.eight._id, subjects: [maths._id] }] }
    });
    const all = [f.four, f.five, f.six, f.sevenA, f.sevenB, f.eight, f.nine];
    const classes = (await own(f)).classes;
    assert.deepEqual(asIds(classes).sort(), asIds(all).sort());
    assert.deepEqual(asIds(classes.filter(row => row.isClassTeacher)), asIds([f.sevenA]));
    assert.ok(classes.every(row => row.canManage && row.canAdd && !row.subjects.length));
    const options = classes.find(row => row._id === String(f.eight._id)).subjectTeachers;
    assert.deepEqual(asIds(options), asIds([f.second]));
    assert.deepEqual(asIds(options[0].subjects), asIds([maths]));

    const add = (body, status = 201) => call(f.first, 'POST', '/class-teacher', body, status);
    for (const cls of all) {
      const result = await add(lesson(cls, maths, f.second));
      const path = '/' + result.timetable._id;
      assert.equal(result.timetable.teacher._id, String(f.second._id));
      const edited = await call(f.first, 'PUT', path, { day: 'Tuesday' });
      assert.equal(edited.timetable.day, 'Tuesday');
      const week = await call(f.first, 'GET', '/teacher/class?classId=' + cls._id);
      assert.deepEqual(names(week.timetable), ['MATHEMATICS']);
      await call(f.first, 'DELETE', path);
    }
    const existing = (await create(f, lesson(f.eight, maths, f.second))).timetable;
    const path = '/' + existing._id;
    await call(f.first, 'PUT', path, { day: 'Thursday' });
    await call(f.first, 'PUT', path, { subjectId: english._id }, 403);
    assert.deepEqual(names((await call(f.second, 'GET', '/teacher')).timetable), ['MATHEMATICS']);
    assert.deepEqual((await own(f)).timetable, []);
    await add(lesson(f.eight, english, f.second, 'Friday'), 403);
    await add(lesson(f.eight, maths, f.first, 'Friday'), 403);
    await add(lesson(f.eight, maths, a.second, 'Friday'), 400);
    await add(lesson(a.eight, english, a.first, 'Friday'), 403);
    await add(lesson(f.kg, english, f.second), 403);
    await add(lesson(f.early, english, f.second), 403);
    await add(lesson(f.sevenB, english, f.second, 'Thursday', '07:20', '08:00'), 409);
    await add(lesson(f.four, maths, f.second, 'Thursday', '07:40', '08:20'));
    const race = await Promise.all([
      add(lesson(f.eight, maths, f.second, 'Wednesday'), null),
      call(f.second, 'POST', '/class-teacher', lesson(f.eight, maths, f.second, 'Wednesday'), null)
    ]);
    assert.deepEqual(race.map(r => r.status).sort(), [201, 409]);
    await call(f.first, 'DELETE', path);
    assert.ok(!(await classView(f, f.eight)).results.some(item => item._id === existing._id));
  });

  for (const isCoTeacher of [false, true]) {
    const role = isCoTeacher ? 'co-class teacher' : 'class teacher';
    await t.test('every Basic 4–9 ' + role + ' manages all grades and streams without subject assignments', async () => {
      const f = await fixture(isCoTeacher ? 'co' : 'main');
      await mode(f, 'subject');
      const grades = [f.four, f.five, f.six, f.sevenA, f.sevenB, f.eight, f.nine];
      const planners = grades.map(cls => ({
        ...f.first, _id: id(), name: cls.name + (cls.stream || '') + ' teacher', email: id() + '@test.invalid'
      }));
      await User.collection.insertMany(planners);
      await Teacher.insertMany(planners.map(user => ({ school: f.school, user: user._id })));
      await Teacher.updateOne({ school: f.school, user: f.second._id }, { $set: { assignedClasses: asIds(grades) } });
      for (const [index, home] of grades.entries()) {
        await call(f.admin, 'POST', '/classes/' + home._id + '/assign-class-teacher',
          { teacherId: planners[index]._id, isCoTeacher });
      }
      for (const [index, planner] of planners.entries()) {
        const { classes } = await call(planner, 'GET', '/teacher');
        assert.deepEqual(asIds(classes.filter(cls => cls.isClassTeacher)), [String(grades[index]._id)]);
        assert.deepEqual(asIds(classes.filter(cls => cls.canManage)).sort(), asIds(grades).sort(), planner.name);
        for (const target of grades) {
          const created = await call(planner, 'POST', '/class-teacher', lesson(target, maths, f.second), 201);
          const path = '/' + created.timetable._id;
          const edited = await call(planner, 'PUT', path, { day: 'Friday' });
          assert.equal(edited.timetable.class._id, String(target._id));
          assert.equal(edited.timetable.day, 'Friday');
          await call(planner, 'DELETE', path);
        }
      }
      assert.equal(await Timetable.countDocuments({ school: f.school }), 0);
    });
  }

  await t.test('adding an activity persists the school option before scheduling and survives duplicate saves', async () => {
    const f = await fixture('activity-list');
    const add = (user, activity, expected = 200) => call(user, 'POST', '/activities', { activity }, expected);
    await add(null, 'CLUB', 401);
    await add(f.parent, 'CLUB', 403);
    await add(f.student, 'CLUB', 403);
    for (const value of [null, undefined, '', '   ', '<tag>', {}, ['ART'], 'a'.repeat(61)]) {
      await add(f.first, value, 400);
    }
    const added = await call(f.second, 'POST', '/activities', { activity: '  music    club ', school: b.school });
    assert.equal(added.activity, 'MUSIC CLUB');
    assert.ok(added.activities.includes('MUSIC CLUB'));
    assert.ok((await options(f)).activities.includes('MUSIC CLUB'));
    assert.ok((await own(f)).activities.includes('MUSIC CLUB'));
    assert.ok(!(await options(b)).activities.includes('MUSIC CLUB'));
    await Promise.all([add(f.first, 'morning assembly'), add(f.admin, 'MORNING  ASSEMBLY')]);
    await add(f.first, 'Break');
    const stored = await School.findById(f.school).lean();
    assert.deepEqual(stored.timetableActivities, ['MUSIC CLUB', 'MORNING ASSEMBLY']);
    assert.equal(await Timetable.countDocuments({ school: f.school }), 0);
    await Teacher.updateOne({ school: f.school, user: f.second._id }, { $set: { assignedClasses: [] } });
    await add(f.second, 'UNAUTHORIZED', 403);
    assert.ok(!(await own(f)).activities.includes('UNAUTHORIZED'));
    const slot = { classId: f.five._id, day: 'Friday', startTime: '09:00', endTime: '09:30' };
    const saved = (await create(f, { ...slot, activity: 'MUSIC CLUB' })).timetable;
    await create(f, { ...slot, activity: 'MORNING ASSEMBLY' }, 409);
    await call(f.admin, 'DELETE', '/' + saved._id);
    assert.deepEqual((await own(f)).activities.slice(-2), ['MUSIC CLUB', 'MORNING ASSEMBLY']);
  });

  await t.test('activities reserve only their class and term with no staff or subject assignment', async () => {
    const f = await fixture('activities');
    await mode(f, 'class');
    const defaults = ['BREAK', 'LIBRARY', 'WORSHIP', 'P.E', 'CLUB MEETING'];
    assert.deepEqual((await options(f)).activities, defaults);
    assert.deepEqual((await own(f)).activities, defaults);
    const slot = { classId: f.five._id, day: 'Monday', startTime: '10:00', endTime: '10:20' };
    const add = (data, status = 201) => call(f.first, 'POST', '/class-teacher', { ...slot, ...data }, status);
    const response = await add({ activity: 'break' });
    const saved = response.timetable;
    const weekdays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
    assert.deepEqual(response.scheduledDays, weekdays);
    const records = (await classView(f, f.five)).results;
    assert.deepEqual(records.map(item => item.day), weekdays);
    assert.ok(records.every(item => item.startTime === '10:00' && item.endTime === '10:20' &&
      item.term === String(f.active._id) && item.activity === 'BREAK' && !item.teacher && !item.subjectId));
    assert.equal(saved._id, records[0]._id);
    assert.equal(saved.activity, 'BREAK');
    assert.equal(saved.subject, 'BREAK');
    assert.equal(saved.teacher, null);
    assert.equal(saved.subjectId, undefined);
    assert.deepEqual((await own(f)).timetable, []);
    assert.deepEqual((await call(f.student, 'GET', '/my-class')).timetable.map(row => row.day), weekdays);
    assert.deepEqual((await call(f.parent, 'GET', '/parent')).timetables[f.student.name].map(row => row.day), weekdays);
    await create(f, lesson(f.five, maths, null, 'Friday', '09:55', '10:01'), 409);
    const clash = await create(f, lesson(f.five, maths, null, 'Monday', '10:10', '10:50'), 409);
    assert.match(clash.message, /BREAK.*Basic 5.*Monday.*10:00.*10:20/);
    await add({ activity: 'BUSY SLOT' }, 409);
    assert.deepEqual((await own(f)).activities, defaults);
    await create(f, { ...slot, termId: f.other._id, activity: 'LIBRARY' });
    await create(f, { ...slot, termId: 'weekly', activity: 'WORSHIP' }, 409);
    await create(f, lesson(f.eight, english, f.first, 'Monday', '10:00', '10:20'));
    await create(f, lesson(f.five, maths, null, 'Monday', '10:20', '11:00'));
    await add({ activity: 'WORSHIP', startTime: '10:50', endTime: '11:20' }, 409);
    const path = '/' + saved._id;
    const moved = await call(f.first, 'PUT', path, { startTime: '09:55' });
    assert.equal(moved.timetable.activity, 'BREAK');
    assert.equal(moved.timetable.teacher, null);
    await call(f.first, 'PUT', path, { endTime: '10:21' }, 409);
    await call(f.first, 'DELETE', path);
    const remaining = (await classView(f, f.five)).results;
    assert.equal(remaining.length, 5);
    const otherDays = remaining.filter(row => row.activity === 'BREAK');
    assert.deepEqual(otherDays.map(row => row.day), weekdays.slice(1));
    assert.ok(otherDays.every(row => row.startTime === '10:00'));
  });

  await t.test('Monday breaks reuse matching days and fill only the selected stream and term', async () => {
    const f = await fixture('Week of breaks');
    const slot = { classId: f.sevenA._id, day: 'Monday', startTime: '09:30', endTime: '10:00', activity: 'BREAK' };
    const existing = await create(f, { ...slot, day: 'Tuesday' });
    assert.equal(existing.scheduledDays, undefined);
    assert.equal((await classView(f, f.sevenA)).results.length, 1);
    await create(f, { ...slot, day: 'Friday', termId: f.other._id, activity: 'LIBRARY' });
    const [admin, teacher] = await Promise.all([
      create(f, { ...slot, termId: f.active._id }),
      call(f.second, 'POST', '/class-teacher', { ...slot, startTime: '9:30 am' }, 201)
    ]);
    assert.equal(admin.timetable._id, teacher.timetable._id);
    assert.equal(admin.timetable.day, 'Monday');
    const week = (await classView(f, f.sevenA)).results;
    assert.deepEqual(week.map(item => item.day), ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']);
    assert.equal(week[1]._id, existing.timetable._id);
    assert.equal((await classView(f, f.sevenB)).results.length, 0);
    assert.equal(await Timetable.countDocuments({ school: f.school, term: f.other._id }), 1);
    await call(f.second, 'DELETE', '/' + week[2]._id);
    await create(f, slot);
    const restored = (await classView(f, f.sevenA)).results;
    assert.equal(restored.length, 5);
    assert.deepEqual(restored.filter(row => row.day !== 'Wednesday').map(row => row._id),
      week.filter(row => row.day !== 'Wednesday').map(row => row._id));
    await create(f, { ...slot, activity: 'SECOND BREAK', startTime: '12:30', endTime: '12:50' });
    assert.equal((await classView(f, f.sevenA)).results.length, 10);
    await call(f.second, 'POST', '/class-teacher', { ...slot, classId: f.early._id }, 403);
    await create(f, { ...slot, classId: a.sevenA._id }, 404);
  });

  await t.test('opening an older Basic 4 timetable fills both breaks through Friday exactly once', async () => {
    const f = await fixture('Existing breaks');
    await mode(f, 'subject');
    const classId = f.four._id;
    const morning = { school: f.school, class: classId, subject: 'BREAK', activity: 'BREAK',
      day: 'Monday', startTime: '09:30', endTime: '10:00', term: null };
    const original = await Timetable.collection.insertMany([
      morning, { ...morning, day: 'Tuesday', startTime: '9:30 am' },
      { ...morning, startTime: '12:30', endTime: '13:30' },
      { ...morning, day: 'Wednesday', subject: 'WORSHIP', activity: 'WORSHIP', startTime: '08:30', endTime: '09:30' },
      { ...morning, class: f.sevenB._id },
      { ...morning, term: f.other._id, startTime: '14:00', endTime: '14:15' }
    ]);
    const view = await call(f.first, 'GET', '/teacher/class?classId=' + classId);
    assert.equal(view.timetable.length, 4);
    assert.equal(view.timetable.filter(row => row.breakWeekPending).length, 2);
    assert.equal((await classView(f, f.four)).results.length, 4);
    const complete = (user, extra = {}) => call(user, 'POST', '/breaks/complete', { classId, ...extra });
    const [admin, teacher] = await Promise.all([complete(f.admin, { termId: 'weekly' }), complete(f.first)]);
    assert.deepEqual(admin.conflicts, []);
    assert.deepEqual(admin.timetable, teacher.timetable);
    assert.equal(admin.timetable.length, 11);
    assert.ok(!admin.timetable.some(row => row.breakWeekPending));
    assert.equal(admin.timetable.find(row => row.day === 'Tuesday' && row.startTime === '09:30')._id,
      String(original.insertedIds[1]));
    for (const day of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']) {
      const breaks = admin.timetable.filter(row => row.day === day && row.activity === 'BREAK');
      assert.deepEqual(breaks.map(row => [row.startTime, row.endTime]), [['09:30', '10:00'], ['12:30', '13:30']]);
      assert.ok(breaks.every(row => !row.teacher && !row.term && row.class._id === String(classId)));
    }
    assert.equal((await classView(f, f.sevenB)).results.length, 1);
    assert.equal(await Timetable.countDocuments({ school: f.school, term: f.other._id }), 1);
    const friday = teacher.timetable.find(row => row.day === 'Friday');
    await call(f.first, 'DELETE', '/' + friday._id);
    const reopened = await complete(f.admin);
    assert.equal(reopened.timetable.length, 10);
    assert.ok(!reopened.timetable.some(row => row.breakWeekPending));
  });

  await t.test('older breaks respect school, editor, term and conflicts without blocking another break', async () => {
    const f = await fixture('Older term breaks');
    await mode(f, 'class');
    const classId = f.five._id;
    const row = { school: f.school, class: classId, subject: 'BREAK', activity: 'BREAK',
      day: 'Monday', startTime: '09:30', endTime: '10:00' };
    await Timetable.collection.insertMany([
      row, { ...row, term: f.active._id, startTime: '12:30', endTime: '13:30' },
      { ...row, term: f.other._id, subject: 'READING', activity: 'READING', day: 'Thursday' }
    ]);
    const path = '/breaks/complete';
    await call(f.parent, 'POST', path, { classId }, 403);
    await call(f.second, 'POST', path, { classId }, 403);
    await call(f.first, 'POST', path, { classId, termId: 'weekly' }, 403);
    await call(b.admin, 'POST', path, { classId }, 404);
    assert.equal((await classView(f, f.five)).results.length, 2);
    const result = await call(f.first, 'POST', path, { classId });
    assert.equal(result.conflicts.length, 1);
    assert.match(result.conflicts[0], /READING.*Thursday/);
    assert.equal(result.timetable.filter(r => r.startTime === '09:30').length, 1);
    assert.equal(result.timetable.filter(r => r.term === String(f.active._id)).length, 5);
    assert.equal(result.timetable.filter(r => r.breakWeekPending).length, 1);
    assert.equal(await Timetable.countDocuments({ school: f.school, term: f.other._id, activity: 'READING' }), 1);
  });

  await t.test('a later weekday clash aborts the whole break without replacing existing periods', async () => {
    const f = await fixture('Break conflicts');
    const slot = { classId: f.five._id, day: 'Monday', startTime: '09:30', endTime: '10:00', activity: 'BREAK' };
    await create(f, { ...slot, day: 'Tuesday' });
    await create(f, { ...slot, day: 'Thursday', activity: 'Worship', startTime: '09:55', endTime: '10:25', termId: 'weekly' });
    const before = (await classView(f, f.five)).results;
    const conflict = await call(f.first, 'POST', '/class-teacher', slot, 409);
    assert.match(conflict.message, /WORSHIP.*Basic 5.*Thursday.*9:55/);
    assert.deepEqual((await classView(f, f.five)).results, before);
    await create(f, { ...slot, day: 'Friday', classId: f.sevenB._id, termId: f.other._id });
    await create(f, { ...slot, classId: f.sevenB._id, termId: 'weekly' }, 409);
    assert.equal((await classView(f, f.sevenB)).results.length, 0);
    const weekly = { ...slot, classId: f.sevenA._id, termId: 'weekly' };
    await create(f, weekly);
    await create(f, { ...weekly, termId: f.active._id });
    assert.equal(await Timetable.countDocuments({ school: f.school, class: f.sevenA._id }), 5);
    assert.equal((await classView(f, f.sevenA)).results.length, 5);
  });

  await t.test('reserved breaks block exact, partial and enclosing lessons, including edits to the break itself', async () => {
    const f = await fixture('Reserved lessons');
    await mode(f, 'class');
    const slot = { classId: f.five._id, day: 'Monday', startTime: '09:30', endTime: '10:00' };
    await create(f, { ...slot, activity: 'FIRST BREAK', termId: 'weekly' });
    const friday = (await classView(f, f.five)).results.find(row => row.day === 'Friday');
    const period = (start, end) => lesson(f.five, maths, null, 'Friday', start, end);
    for (const [start, end] of [['09:30', '10:00'], ['09:00', '09:31'], ['09:59', '10:25'],
      ['09:31', '09:59'], ['09:00', '10:30']]) {
      const response = await call(f.first, 'POST', '/class-teacher', period(start, end), 409);
      assert.match(response.message, /FIRST BREAK.*Basic 5.*Friday.*9:30.*10:00.*reserved/);
    }
    const before = await create(f, period('09:00', '09:30'));
    await create(f, period('10:00', '10:45'));
    await edit(f, before.timetable, { endTime: '09:35' }, 409);
    await edit(f, friday, { activity: null, subjectId: maths._id }, 409);
    await call(f.first, 'PUT', '/' + friday._id, {
      activity: null, subjectId: english._id, startTime: '09:35', endTime: '09:55'
    }, 409);
    const unchanged = (await classView(f, f.five)).results.filter(row => row.day === 'Friday');
    assert.deepEqual(names(unchanged), ['MATHEMATICS', 'FIRST BREAK', 'MATHEMATICS']);
    assert.equal(unchanged[0].endTime, '09:30');
    assert.equal(unchanged[1]._id, friday._id);
    await edit(f, friday, { endTime: '09:55' });
    await create(f, period('09:55', '10:00'));
  });

  await t.test('an older unfilled Monday reserves Friday only for its class and term until an exception is made', async () => {
    const f = await fixture('Unfilled Monday');
    await Timetable.collection.insertOne({ school: f.school, class: f.sevenA._id, term: f.active._id,
      day: 'Monday', startTime: '12:30 pm', endTime: '1:30 pm', subject: 'LUNCH BREAK' });
    const friday = lesson(f.sevenA, english, f.first, 'Friday', '13:00', '14:00');
    const blocked = await create(f, friday, 409);
    assert.match(blocked.message, /LUNCH BREAK.*Friday.*12:30.*1:30/);
    await create(f, { ...friday, termId: f.other._id });
    await create(f, { ...friday, classId: f.sevenB._id, teacherId: f.second._id });
    const filled = await call(f.first, 'POST', '/breaks/complete', { classId: f.sevenA._id });
    const exception = filled.timetable.find(row => row.day === 'Friday');
    await call(f.first, 'DELETE', '/' + exception._id);
    await create(f, friday);
  });

  await t.test('a competing Friday lesson and Monday break save either the whole week or just the lesson', async () => {
    const f = await fixture('Concurrent break');
    const requests = await Promise.all([
      create(f, { classId: f.five._id, day: 'Monday', activity: 'BREAK', startTime: '10:00', endTime: '10:30' }, null),
      create(f, lesson(f.five, english, f.first, 'Friday', '10:20', '11:00'), null)
    ]);
    assert.deepEqual(requests.map(r => r.status).sort(), [201, 409]);
    const timetable = (await classView(f, f.five)).results;
    assert.deepEqual(names(timetable), requests[0].status === 201 ? Array(5).fill('BREAK') : ['ENGLISH']);
  });

  await t.test('custom activities are reusable per school and switching to a lesson revalidates assignments', async () => {
    const f = await fixture('clubs');
    await mode(f, 'subject');
    const slot = { classId: f.sevenA._id, day: 'Thursday', startTime: '09:00', endTime: '09:40' };
    const add = (body, status = 201) => call(f.second, 'POST', '/class-teacher', { ...slot, ...body }, status);
    for (const activity of ['', '   ', {}, ['BREAK'], 'x'.repeat(61), '<tag>']) await add({ activity }, 400);
    await add({ activity: 'BREAK', teacherId: f.first._id }, 400);
    await add({ activity: 'BREAK', subjectId: english._id }, 400);
    await add({ activity: 'BREAK', endTime: '08:50' }, 400);
    await add({ activity: 'UNAUTHORIZED', classId: f.eight._id }, 403);
    await add({ activity: 'CROSS SCHOOL', classId: b.sevenA._id }, 403);
    const first = (await add({ activity: '   reading   club  ' })).timetable;
    assert.equal(first.activity, 'READING CLUB');
    assert.equal(first.teacher, null);
    await create(f, { ...slot, classId: f.sevenB._id, activity: 'Reading Club' });
    assert.equal((await options(f)).activities.filter(name => name === 'READING CLUB').length, 1);
    assert.ok((await own(f)).activities.includes('READING CLUB'));
    assert.ok(!(await options(b)).activities.includes('READING CLUB'));
    const path = '/' + first._id;
    await call(f.second, 'PUT', path, { activity: null, teacherId: f.first._id, subjectId: maths._id }, 403);
    const lessonRow = (await call(f.second, 'PUT', path, {
      activity: null, teacherId: f.first._id, subjectId: english._id
    })).timetable;
    assert.equal(lessonRow.activity, undefined);
    assert.equal(lessonRow.teacher._id, String(f.first._id));
    const converted = (await call(f.second, 'PUT', path, { activity: 'P.E' })).timetable;
    assert.equal(converted.teacher, null);
    assert.equal(converted.subjectId, undefined);
    assert.equal(converted.activity, 'P.E');
    assert.deepEqual((await own(f)).timetable, []);
    await Class.updateOne({ _id: f.sevenA._id }, { $set: { subjects: [] } });
    const empty = await add({ activity: 'LIBRARY', day: 'Tuesday' });
    assert.equal(empty.timetable.teacher, null);
    const race = await Promise.all([
      add({ classId: f.sevenB._id, day: 'Friday', activity: 'BREAK' }, null),
      create(f, lesson(f.sevenB, english, f.first, 'Friday', '09:20', '10:00'), null)
    ]);
    assert.deepEqual(race.map(r => r.status).sort(), [201, 409]);
  });

  await t.test('shared rights follow Basic 4–6 mode and both class roles, including on stale forms', async () => {
    const f = await fixture('E');
    // Isolate shared management from direct subject assignments in this stream.
    await Teacher.updateOne({ school: f.school, user: f.first._id }, { $pull: { assignedClasses: f.sevenB._id } });
    await Class.updateOne({ school: f.school, _id: f.sevenA._id }, { $set: { classTeacher: f.second._id } });
    const access = async (user, cls) => (await call(user, 'GET', '/teacher')).classes
      .find(item => item._id === String(cls._id));
    const add = (user, data, expected = 201) => call(user, 'POST', '/class-teacher', data, expected);
    const otherLesson = lesson(f.sevenB, maths, f.second);
    // Basic 5 is still on the school's original workflow, Basic 7–9 use subject teaching.
    assert.equal(await access(f.first, f.sevenB), undefined);
    assert.equal((await access(f.second, f.nine)).canManage, true);
    await add(f.first, otherLesson, 403);
    await mode(f, 'subject');
    assert.equal((await access(f.first, f.sevenB)).canManage, true);
    const seven = (await add(f.first, otherLesson)).timetable;
    const four = (await add(f.second, lesson(f.four, english, f.first))).timetable;
    await mode(f, 'class');
    assert.equal(await access(f.first, f.sevenB), undefined);
    assert.equal(await access(f.second, f.four), undefined);
    assert.equal((await access(f.second, f.nine)).canManage, true);
    for (const [user, entry] of [[f.first, seven], [f.second, four]]) {
      await add(user, { classId: entry.class._id, teacherId: entry.teacher._id, subjectId: entry.subjectId,
        day: 'Friday', startTime: '10:00', endTime: '10:40' }, 403);
      await call(user, 'PUT', '/' + entry._id, { day: 'Friday' }, 403);
      await call(user, 'DELETE', '/' + entry._id, undefined, 403);
    }
    assert.deepEqual(names((await classView(f, f.four)).results), ['ENGLISH']);
    await mode(f, 'subject');
    await call(f.first, 'PUT', '/' + seven._id, { day: 'Friday' });
    // Switching to co-class teacher preserves access while Basic 5 uses subject teaching.
    const appoint = (cls, teacherId) => call(f.admin, 'POST', '/classes/' + cls._id + '/assign-class-teacher',
      { teacherId, isCoTeacher: true });
    await appoint(f.five, f.first._id);
    assert.equal((await access(f.first, f.sevenB)).canManage, true);
    await call(f.first, 'PUT', '/' + seven._id, { day: 'Thursday' });
    await mode(f, 'class');
    assert.equal((await access(f.first, f.five)).canManage, false);
    assert.equal(await access(f.first, f.sevenB), undefined);
    await call(f.first, 'DELETE', '/' + seven._id, undefined, 403);
    // Basic 9 co-class teachers can still manage all Basic 7–9 streams.
    await appoint(f.nine, f.first._id);
    assert.equal((await access(f.first, f.sevenB)).canManage, true);
    await call(f.first, 'PUT', '/' + seven._id, { day: 'Friday' });
    await add(f.first, lesson(f.four, english, f.first), 403);
    await appoint(f.nine, 'none');
    // Other subject assignments and a class-taught Basic 5 role do not grant this unassigned stream.
    assert.equal(await access(f.first, f.sevenB), undefined);
    await add(f.first, otherLesson, 403);
    await call(f.first, 'PUT', '/' + seven._id, { day: 'Wednesday' }, 403);
    await call(f.first, 'DELETE', '/' + seven._id, undefined, 403);
    await call(f.second, 'DELETE', '/' + seven._id);
  });
});
