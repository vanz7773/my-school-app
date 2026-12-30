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
    assert.deepEqual(asIds(personalClasses.filter(cls => cls.canManage)), asIds([f.early]));
    assert.ok(personalClasses.every(cls => !cls.subjectTeachers));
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
    await add(lesson(f.five, english, f.first, 'Monday', '07:40', '08:20'));
    await call(f.second, 'POST', '/class-teacher', lesson(f.sevenA, maths, f.second, 'Tuesday'), 403);
    await call(f.second, 'DELETE', path, undefined, 403);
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
    await add(lesson(f.sevenA, maths, f.second, 'Wednesday'), 403);
    await call(planner, 'PUT', path, { teacherId: f.second._id, subjectId: maths._id }, 403);
    await call(planner, 'DELETE', path, undefined, 403);
  });
});
