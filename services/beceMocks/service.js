const { attachFeeArrears } = require('./feeArrears');
const Mock = require('../../models/BeceMock');
const Sheet = require('../../models/BeceMockSheet');
const Student = require('../../models/Student');
const Term = require('../../models/term');
const Class = require('../../models/Class');
const a = require('./access');
const g = require('./grading');
const str = value => String(value?._id || value);
const className = cls => cls.displayName || `${cls.name}${cls.stream || ''}`;
const summary = (exam, ids) => ({ _id: exam._id, name: exam.name, mockNumber: exam.mockNumber, academicYear: exam.academicYear, term: exam.term, termName: exam.termName, examDate: exam.examDate, status: exam.status, gradingVersion: exam.gradingVersion,
  classes: exam.classes.filter(cls => !ids || ids.includes(str(cls.class))).map(cls => ({ _id: cls.class, name: cls.name, subjects: cls.subjects.map(subject => ({ _id: subject.subject, name: subject.name, coreKey: subject.coreKey })) })),
  studentCount: exam.roster.filter(row => !ids || ids.includes(str(row.class))).length });
exports.context = async user => {
  const access = await a.allowedClasses(user);
  const terms = await Term.find(a.scope(user)).sort({ startDate: -1 }).select('term academicYear startDate endDate').lean();
  return { classes: access.classes.map(cls => ({ _id: cls._id, name: className(cls), subjects: (cls.subjects || []).filter(subject => user.role === 'admin' || (access.teacher?.subjects || []).some(id => str(id) === str(subject))).map(subject => ({ _id: subject._id, name: subject.name })) })), terms,
    grading: { bands: g.bands, compulsory: g.coreKeys, bestOtherSubjects: 2 }, canManage: user.role === 'admin' };
};
exports.list = async (user, query) => {
  const filter = a.scope(user), paging = a.page(query);
  const access = await a.allowedClasses(user);
  const ids = access.classes.map(cls => str(cls));
  if (user.role === 'teacher') filter['classes.class'] = { $in: access.classes.map(cls => cls._id) };
  if (query.termId) filter.term = a.id(query.termId);
  const [items, total] = await Promise.all([Mock.find(filter).sort({ academicYear: -1, mockNumber: -1 }).skip((paging.page - 1) * paging.limit).limit(paging.limit).lean(), Mock.countDocuments(filter)]);
  return { items: items.map(exam => summary(exam, user.role === 'teacher' ? ids : undefined)), total, ...paging };
};
async function snapshot(user, classes, session) {
  const students = await Student.find({ ...a.scope(user), class: { $in: classes.map(cls => cls._id) }, status: { $nin: ['graduated', 'withdrawn'] } }).populate({ path: 'user', select: 'name', match: a.scope(user) }).session(session).lean();
  if (students.length > 5000) a.fail(400, 'The mock cohort exceeds 5,000 students.');
  return students.map(student => ({ student: student._id, class: student.class, name: student.user?.name || [student.surname, student.otherNames].filter(Boolean).join(' ') || 'Student', admissionNumber: student.admissionNumber || '' }));
}
// Keep the original class for students with a saved mock cohort. Only append
// newly enrolled students and refresh directory names for the selected classes.
async function mergeEnrollment(user, exam, classes, session) {
  const current = await snapshot(user, classes, session || null);
  const known = new Map(exam.roster.map(row => [str(row.student), row]));
  let added = 0;
  for (const row of current) {
    const stored = known.get(str(row.student));
    if (stored) {
      if (str(stored.class) === str(row.class)) stored.name = row.name;
    } else {
      exam.roster.push(row);
      added++;
    }
  }
  return added;
}

async function includeOpenEnrollment(user, exam, classIds, session) {
  if (exam.status !== 'open') return;
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const current = await Term.exists({ ...a.scope(user), _id: exam.term, endDate: { $gte: today } }).session(session || null);
  if (current) await mergeEnrollment(user, exam, classIds.map(_id => ({ _id })), session);
}

exports.syncRoster = async (user, examId) => {
  a.admin(user);
  return a.transaction(async session => {
    const exam = await a.examFor(user, examId, session);
    if (exam.status !== 'open') a.fail(409, 'Reopen the mock before updating its students.');
    const term = await Term.findOne({ ...a.scope(user), _id: exam.term }).session(session);
    const today = new Date(); today.setUTCHours(0, 0, 0, 0);
    if (!term || new Date(term.endDate) < today) a.fail(409, 'Historical mock cohorts cannot be updated from current enrolment.');
    await Mock.updateOne({ ...a.scope(user), _id: exam._id }, { $inc: { revision: 1 } }, { session });
    const access = await a.allowedClasses(user, session);
    const classes = access.classes.filter(cls => exam.classes.some(item => str(item.class) === str(cls)));
    const added = await mergeEnrollment(user, exam, classes, session);
    if (exam.isModified('roster')) { exam.revision += 1; await exam.save({ session }); }
    await a.audit(user, exam, 'roster.updated', { added }, session);
    return { added };
  });
};
function sheetRecords(exam, cls, sheet) {
  const marks = new Map((sheet?.records || []).map(row => [str(row.student), row.scoreHundredths]));
  return exam.roster.filter(row => str(row.class) === str(cls.class)).map(row => {
    const units = marks.get(str(row.student)); const score = units === null || units === undefined ? null : units / 100;
    return { studentId: row.student, name: row.name, admissionNumber: row.admissionNumber, score, ...g.gradeScore(score) };
  }).sort((left, right) => left.name.localeCompare(right.name));
}
exports.marks = async (user, examId, query) => {
  a.id(query.subjectId);
  const exam = await a.examFor(user, examId);
  const cls = await a.authorize(user, exam, query.classId, query.subjectId);
  await includeOpenEnrollment(user, exam, [query.classId]);
  const sheet = await Sheet.findOne({ ...a.scope(user), exam: exam._id, class: query.classId, subject: query.subjectId }).lean();
  return { exam: summary(exam, [query.classId]), revision: sheet?.revision || 0, records: sheetRecords(exam, cls, sheet) };
};
function validatedMarks(body) {
  a.only(body, ['classId', 'subjectId', 'expectedRevision', 'records']); a.id(body.classId); a.id(body.subjectId);
  if (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0 || !Array.isArray(body.records) || !body.records.length || body.records.length > 1000) a.fail(400, 'Supply the sheet revision and 1–1,000 student marks.');
  const seen = new Set();
  const incoming = body.records.map(row => { a.only(row, ['studentId', 'score']); a.id(row.studentId); if (seen.has(row.studentId)) a.fail(400, 'Duplicate student mark.'); seen.add(row.studentId); return { student: row.studentId, scoreHundredths: g.scoreUnits(row.score) }; });
  return incoming;
}
async function commitMarks(user, exam, body, incoming, session) {
    await a.authorize(user, exam, body.classId, body.subjectId, session);
    if (exam.status !== 'open') a.fail(409, 'Published mock marks are locked. An administrator must reopen the mock for corrections.');
    await Mock.updateOne({ ...a.scope(user), _id: exam._id, status: 'open' }, { $inc: { revision: 1 } }, { session });
    const students = new Set(exam.roster.filter(row => str(row.class) === body.classId).map(row => str(row.student)));
    if (incoming.some(row => !students.has(row.student))) a.fail(400, 'A student does not belong to this mock class cohort.');
    let sheet = await Sheet.findOne({ ...a.scope(user), exam: exam._id, class: body.classId, subject: body.subjectId }).session(session);
    const marks = new Map((sheet?.records || []).map(row => [str(row.student), row.scoreHundredths]));
    const changes = incoming.filter(row => (marks.get(row.student) ?? null) !== row.scoreHundredths).map(row => ({ student: row.student, previous: marks.get(row.student) ?? null, scoreHundredths: row.scoreHundredths }));
    if (changes.length && (sheet?.revision || 0) !== body.expectedRevision) a.fail(409, 'This mark sheet changed. Reload and review before saving so another teacher’s changes are not overwritten.');
    if (changes.length) {
      incoming.forEach(row => marks.set(row.student, row.scoreHundredths));
      if (!sheet) sheet = new Sheet({ ...a.scope(user), exam: exam._id, class: body.classId, subject: body.subjectId });
      sheet.records = [...marks].map(([student, scoreHundredths]) => ({ student, scoreHundredths })); sheet.revision += 1; sheet.updatedBy = user._id;
      await sheet.save({ session });
      await a.audit(user, exam, 'marks.saved', { classId: body.classId, subjectId: body.subjectId, changes }, session);
    }
    const cls = exam.classes.find(item => str(item.class) === body.classId);
    return { revision: sheet?.revision || 0, records: sheetRecords(exam, cls, sheet) };

}
exports.saveMarks = async (user, examId, body) => {
  const incoming = validatedMarks(body);
  return a.transaction(async session => {
    const exam = await a.examFor(user, examId, session);
    await a.authorize(user, exam, body.classId, body.subjectId, session);
    await includeOpenEnrollment(user, exam, [body.classId], session);
    if (exam.isModified('roster')) await exam.save({ session });
    return commitMarks(user, exam, body, incoming, session);
  });
};

function definitionFor(cls) {
  return { class: cls._id, name: className(cls), subjects: [...new Map((cls.subjects || []).filter(Boolean).map(subject => [str(subject), { subject: subject._id, name: subject.name, coreKey: g.coreKey(subject.name) || g.coreKey(subject.shortName) }])).values()] };
}
async function prepareEntry(user, coordinates, session) {
  a.id(coordinates.termId); a.id(coordinates.classId); a.id(coordinates.subjectId);
  const mockNumber = Number(coordinates.mockNumber);
  if (!Number.isInteger(mockNumber) || mockNumber < 1 || mockNumber > 100) a.fail(400, 'Select a mock number from 1 to 100.');
  const term = await Term.findOne({ ...a.scope(user), _id: coordinates.termId }).session(session || null);
  if (!term) a.fail(404, 'Term not found.');
  const access = await a.allowedClasses(user, session);
  const cls = access.classes.find(item => str(item) === coordinates.classId);
  if (!cls || !(cls.subjects || []).some(subject => str(subject) === coordinates.subjectId)) a.fail(403, 'Select an assigned Basic 9 class and its subject.');
  if (user.role === 'teacher' && !(access.teacher?.subjects || []).some(subject => str(subject) === coordinates.subjectId)) a.fail(403, 'You are not assigned to teach this subject.');
  let exam = await Mock.findOne({ ...a.scope(user), academicYear: term.academicYear, mockNumber }).session(session || null);
  if (exam && str(exam.term) !== str(term)) a.fail(409, `Mock ${mockNumber} is already recorded for ${exam.termName} in this academic year. Select that term or a different mock number.`);
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const canExtend = new Date(term.endDate) >= today && (!exam || exam.status === 'open');
  if (!exam && !canExtend) a.fail(409, 'This term has ended. Current class enrolment cannot be used to start a historical mock.');
  if (!exam) exam = { name: `BECE Mock ${mockNumber}`, mockNumber, academicYear: term.academicYear, term: term._id, termName: term.term, examDate: today < new Date(term.startDate) ? term.startDate : today, status: 'open', classes: [], roster: [], gradingVersion: 'school-bece-90-v1' };
  let snapshotClass = exam.classes.find(item => str(item.class) === str(cls));
  if (!snapshotClass && !canExtend) a.fail(409, 'This class has no original cohort in the locked or historical mock.');
  let added = 0, subjectsAdded = 0;
  if (canExtend) {
    const definition = definitionFor(cls);
    if (!snapshotClass) { exam.classes.push(definition); snapshotClass = exam.classes[exam.classes.length - 1]; subjectsAdded = definition.subjects.length; }
    else for (const subject of definition.subjects) if (!snapshotClass.subjects.some(item => str(item.subject) === str(subject.subject))) { snapshotClass.subjects.push(subject); subjectsAdded++; }
    added = await mergeEnrollment(user, exam, [cls], session);
  }
  if (!snapshotClass.subjects.some(subject => str(subject.subject) === coordinates.subjectId)) a.fail(403, 'Subject is not in this mock class.');
  return { exam, term, cls: snapshotClass, canExtend, added, subjectsAdded };
}
exports.entry = async (user, query) => {
  const prepared = await prepareEntry(user, query);
  const sheet = prepared.exam._id ? await Sheet.findOne({ ...a.scope(user), exam: prepared.exam._id, class: query.classId, subject: query.subjectId }).lean() : null;
  return { exam: { ...summary(prepared.exam, [query.classId]), _id: prepared.exam._id || '' }, revision: sheet?.revision || 0, records: sheetRecords(prepared.exam, prepared.cls, sheet) };
};
exports.saveEntry = async (user, body) => {
  a.only(body, ['termId', 'mockNumber', 'classId', 'subjectId', 'expectedRevision', 'records']);
  const markBody = { classId: body.classId, subjectId: body.subjectId, expectedRevision: body.expectedRevision, records: body.records };
  const incoming = validatedMarks(markBody);
  const save = () => a.transaction(async session => {
    const prepared = await prepareEntry(user, body, session);
    let exam = prepared.exam;
    if (!exam._id) {
      if (!incoming.some(row => row.scoreHundredths !== null)) a.fail(400, 'Enter at least one score before saving.');
      // The server prepares the whole Basic 9 cohort; no administrator setup is needed.
      const classes = (await Class.find(a.scope(user)).populate('subjects', 'name shortName').session(session).lean()).filter(cls => g.isBasic9(cls.name));
      const roster = await snapshot(user, classes, session);
      [exam] = await Mock.create([{ ...a.scope(user), ...exam, classes: classes.map(definitionFor), roster, createdBy: user._id }], { session });
      await a.audit(user, exam, 'mock.started_from_marks', { mockNumber: exam.mockNumber, term: exam.term, students: roster.length }, session);
    } else if (prepared.added || prepared.subjectsAdded) {
      exam.revision += 1; await exam.save({ session });
      await a.audit(user, exam, 'cohort.updated_from_entry', { classId: body.classId, studentsAdded: prepared.added, subjectsAdded: prepared.subjectsAdded }, session);
    }
    const result = await commitMarks(user, exam, markBody, incoming, session);
    return { ...result, exam: summary(exam, [body.classId]) };
  });
  try { return await save(); } catch (error) { if (error.code !== 11000) throw error; return save(); }
};
async function calculate(user, exam, classIds, session) {
  const sheets = await Sheet.find({ ...a.scope(user), exam: exam._id, class: { $in: classIds } }).session(session || null).lean();
  const marks = new Map();
  sheets.forEach(sheet => sheet.records.forEach(row => marks.set(`${sheet.class}.${sheet.subject}.${row.student}`, row.scoreHundredths)));
  const students = exam.roster.filter(row => classIds.includes(str(row.class))).map(row => {
    const cls = exam.classes.find(item => str(item.class) === str(row.class));
    const subjects = cls.subjects.map(subject => {
      const value = marks.get(`${row.class}.${subject.subject}.${row.student}`);
      return { subjectId: subject.subject, name: subject.name, coreKey: subject.coreKey, score: value === null || value === undefined ? null : value / 100 };
    });
    return { studentId: row.student, name: row.name, admissionNumber: row.admissionNumber, classId: row.class, className: cls.name, ...g.studentResult(subjects) };
  });
  students.sort((left, right) => (left.aggregate ?? 999) - (right.aggregate ?? 999) || (right.average ?? -1) - (left.average ?? -1) || left.name.localeCompare(right.name));
  let lastAggregate, rank;
  students.forEach((row, index) => { if (row.aggregate === null) row.position = null; else { if (row.aggregate !== lastAggregate) rank = index + 1; row.position = rank; lastAggregate = row.aggregate; } });
  const subjects = [...new Set(students.flatMap(student => student.subjects.map(subject => str(subject.subjectId))))].map(subjectId => {
    const results = students.flatMap(student => student.subjects.filter(subject => str(subject.subjectId) === subjectId));
    const marked = results.filter(subject => subject.score !== null);
    return { subjectId, name: results[0].name, entered: marked.length, expected: results.length, average: marked.length ? Math.round(marked.reduce((sum, item) => sum + item.score, 0) / marked.length * 100) / 100 : null, gradeDistribution: Array.from({ length: 9 }, (_, index) => ({ grade: index + 1, count: marked.filter(item => item.grade === index + 1).length })) };
  });
  const complete = students.filter(row => row.complete);
  return { students, subjects, summary: { students: students.length, complete: complete.length, pending: students.length - complete.length, average: complete.length ? Math.round(complete.reduce((sum, row) => sum + row.average, 0) / complete.length * 100) / 100 : null, bestAggregate: complete.length ? Math.min(...complete.map(row => row.aggregate)) : null } };
}
exports.report = async (user, examId, query) => {
  const exam = await a.examFor(user, examId);
  const access = await a.allowedClasses(user);
  let ids = exam.classes.map(cls => str(cls.class)).filter(id => user.role === 'admin' || access.classes.some(cls => str(cls) === id));
  if (query.classId) { await a.authorize(user, exam, query.classId); ids = ids.filter(id => id === query.classId); }
  if (!ids.length) a.fail(403, 'No authorized Basic 9 classes for this mock.');
  await includeOpenEnrollment(user, exam, ids);
  const result = await calculate(user, exam, ids);
  const previous = await Mock.find({ ...a.scope(user), academicYear: exam.academicYear, mockNumber: { $lt: exam.mockNumber }, 'classes.class': { $in: ids.map(a.id) } }).sort({ mockNumber: 1 }).lean();
  const history = [];
  for (const older of previous) {
    const comparable = await calculate(user, older, ids);
    history.push({ examId: older._id, name: older.name, mockNumber: older.mockNumber, status: older.status, ...comparable.summary,
      students: comparable.students.map(row => ({ studentId: row.studentId, aggregate: row.aggregate, average: row.complete ? row.average : null })) });
  }
  if (query.classId && result.students.length) {
    const roster = await Student.find({ ...a.scope(user), _id: { $in: result.students.map(row => row.studentId) } })
      .select('profilePicture profilePictureThumbnail user')
      .populate({ path: 'user', select: 'profilePicture', match: a.scope(user) })
      .lean();
    const photos = new Map(roster.map(student => [
      str(student),
      student.profilePicture || student.user?.profilePicture || student.profilePictureThumbnail || '',
    ]));
    for (const student of result.students) {
      student.profilePicture = photos.get(str(student.studentId)) || '';
    }
  }
  if (query.classId && query.includeFeeArrears === 'true') await attachFeeArrears(user, exam, result.students, { includeNextTerm: true });
  return { exam: summary(exam, ids), ...result, history };
};
exports.setStatus = async (user, examId, body) => {
  a.admin(user); a.only(body, ['status']); if (!['open', 'published'].includes(body.status)) a.fail(400, 'Invalid mock status.');
  return a.transaction(async session => {
    const exam = await a.examFor(user, examId, session);
    if (exam.status === body.status) return { exam: summary(exam) };
    await Mock.updateOne({ ...a.scope(user), _id: exam._id }, { $inc: { revision: 1 } }, { session });
    if (body.status === 'published') {
      await includeOpenEnrollment(user, exam, exam.classes.map(cls => cls.class), session);
      const report = await calculate(user, exam, exam.classes.map(cls => str(cls.class)), session);
      if (!report.students.length || report.summary.pending) a.fail(409, 'Enter all offered subject marks for every student before publishing. Blank marks remain pending; zero is a real score.');
      exam.publishedAt = new Date(); exam.publishedBy = user._id;
    }
    exam.status = body.status; exam.revision += 1; await exam.save({ session });
    await a.audit(user, exam, body.status === 'published' ? 'mock.published' : 'mock.reopened', {}, session);
    return { exam: summary(exam) };
  });
};
