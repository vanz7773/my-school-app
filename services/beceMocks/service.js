const Mock = require('../../models/BeceMock');
const Sheet = require('../../models/BeceMockSheet');
const Student = require('../../models/Student');
const Term = require('../../models/term');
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
exports.create = async (user, body) => {
  a.admin(user); a.only(body, ['termId', 'mockNumber', 'examDate', 'classIds']); a.id(body.termId);
  if (!Number.isInteger(body.mockNumber) || body.mockNumber < 1 || body.mockNumber > 100) a.fail(400, 'Mock number must be 1–100.');
  if (!Array.isArray(body.classIds) || !body.classIds.length || body.classIds.length > 50 || new Set(body.classIds).size !== body.classIds.length) a.fail(400, 'Select distinct Basic 9 classes.');
  body.classIds.forEach(a.id);
  const date = new Date(body.examDate);
  if (typeof body.examDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.examDate) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== body.examDate) a.fail(400, 'Enter a valid examination date.');
  return a.transaction(async session => {
    const term = await Term.findOne({ ...a.scope(user), _id: body.termId }).session(session);
    if (!term) a.fail(404, 'Term not found.');
    const today = new Date(); today.setUTCHours(0, 0, 0, 0);
    const end = new Date(term.endDate); end.setUTCHours(23, 59, 59, 999);
    if (end < today) a.fail(400, 'Create mocks for a current or upcoming term. Historical results remain available in their original mock.');
    const start = new Date(term.startDate); start.setUTCHours(0, 0, 0, 0);
    if (date < start || date > end) a.fail(400, 'The examination date must fall within the selected term.');
    const access = await a.allowedClasses(user, session);
    const classes = body.classIds.map(id => access.classes.find(cls => str(cls) === id));
    if (classes.some(cls => !cls)) a.fail(400, 'Only this school’s Basic 9 classes can be selected.');
    const definitions = classes.map(cls => {
      const subjects = [...new Map((cls.subjects || []).filter(Boolean).map(subject => [str(subject), { subject: subject._id, name: subject.name, coreKey: g.coreKey(subject.name) || g.coreKey(subject.shortName) }])).values()];
      if (subjects.length < 6 || g.coreKeys.some(key => subjects.filter(subject => subject.coreKey === key).length !== 1) || subjects.filter(subject => !subject.coreKey).length < 2) a.fail(400, `${className(cls)}: assign English, Mathematics, Social Studies, Science and at least two other distinct subjects before creating the mock.`);
      return { class: cls._id, name: className(cls), subjects };
    });
    const roster = await snapshot(user, classes, session);
    if (!roster.length) a.fail(400, 'No active students are enrolled in these Basic 9 classes.');
    const [exam] = await Mock.create([{ ...a.scope(user), name: `BECE Mock ${body.mockNumber}`, mockNumber: body.mockNumber, term: term._id, termName: term.term, academicYear: term.academicYear, examDate: date, classes: definitions, roster, createdBy: user._id }], { session });
    await a.audit(user, exam, 'mock.created', { students: roster.length, classIds: body.classIds }, session);
    return { exam: summary(exam) };
  });
};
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
    const current = await snapshot(user, classes, session), known = new Set(exam.roster.map(row => str(row.student)));
    const additions = current.filter(row => !known.has(str(row.student)));
    if (additions.length) { exam.roster.push(...additions); exam.revision += 1; await exam.save({ session }); }
    await a.audit(user, exam, 'roster.updated', { added: additions.length }, session);
    return { added: additions.length };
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
  const sheet = await Sheet.findOne({ ...a.scope(user), exam: exam._id, class: query.classId, subject: query.subjectId }).lean();
  return { exam: summary(exam, [query.classId]), revision: sheet?.revision || 0, records: sheetRecords(exam, cls, sheet) };
};
exports.saveMarks = async (user, examId, body) => {
  a.only(body, ['classId', 'subjectId', 'expectedRevision', 'records']); a.id(body.classId); a.id(body.subjectId);
  if (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0 || !Array.isArray(body.records) || !body.records.length || body.records.length > 1000) a.fail(400, 'Supply the sheet revision and 1–1,000 student marks.');
  const seen = new Set();
  const incoming = body.records.map(row => { a.only(row, ['studentId', 'score']); a.id(row.studentId); if (seen.has(row.studentId)) a.fail(400, 'Duplicate student mark.'); seen.add(row.studentId); return { student: row.studentId, scoreHundredths: g.scoreUnits(row.score) }; });
  return a.transaction(async session => {
    const exam = await a.examFor(user, examId, session);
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
  });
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
  const result = await calculate(user, exam, ids);
  const previous = await Mock.find({ ...a.scope(user), academicYear: exam.academicYear, mockNumber: { $lt: exam.mockNumber }, 'classes.class': { $in: ids.map(a.id) } }).sort({ mockNumber: 1 }).lean();
  const history = [];
  for (const older of previous) {
    const comparable = await calculate(user, older, ids);
    history.push({ examId: older._id, name: older.name, mockNumber: older.mockNumber, status: older.status, ...comparable.summary,
      students: comparable.students.map(row => ({ studentId: row.studentId, aggregate: row.aggregate, average: row.complete ? row.average : null })) });
  }
  return { exam: summary(exam, ids), ...result, history };
};
exports.setStatus = async (user, examId, body) => {
  a.admin(user); a.only(body, ['status']); if (!['open', 'published'].includes(body.status)) a.fail(400, 'Invalid mock status.');
  return a.transaction(async session => {
    const exam = await a.examFor(user, examId, session);
    if (exam.status === body.status) return { exam: summary(exam) };
    await Mock.updateOne({ ...a.scope(user), _id: exam._id }, { $inc: { revision: 1 } }, { session });
    if (body.status === 'published') {
      const report = await calculate(user, exam, exam.classes.map(cls => str(cls.class)), session);
      if (!report.students.length || report.summary.pending) a.fail(409, 'Enter all offered subject marks for every student before publishing. Blank marks remain pending; zero is a real score.');
      exam.publishedAt = new Date(); exam.publishedBy = user._id;
    }
    exam.status = body.status; exam.revision += 1; await exam.save({ session });
    await a.audit(user, exam, body.status === 'published' ? 'mock.published' : 'mock.reopened', {}, session);
    return { exam: summary(exam) };
  });
};
