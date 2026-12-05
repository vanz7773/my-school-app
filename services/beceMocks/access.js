const mongoose = require('mongoose');
const Class = require('../../models/Class');
const Teacher = require('../../models/Teacher');
const Mock = require('../../models/BeceMock');
const Audit = require('../../models/BeceMockAudit');
const { isBasic9 } = require('./grading');
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
function id(value) { if (typeof value !== 'string' || !/^[a-f\d]{24}$/i.test(value)) fail(400, 'Invalid record ID.'); return new mongoose.Types.ObjectId(value); }
function scope(user) { if (!user.school || !['admin', 'teacher'].includes(user.role)) fail(403, 'School administrator or teacher access required.'); return { school: user.school }; }
function admin(user) { scope(user); if (user.role !== 'admin') fail(403, 'Administrator access required.'); }
function only(body, fields) { if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !fields.includes(key))) fail(400, 'Unexpected request fields.'); }
function page(query) { const page = Number(query.page || 1), limit = Number(query.limit || 50); if (!Number.isInteger(page) || page < 1 || page > 100000 || !Number.isInteger(limit) || limit < 1 || limit > 100) fail(400, 'Invalid pagination.'); return { page, limit }; }
async function allowedClasses(user, session) {
  const filter = scope(user);
  let teacher;
  if (user.role === 'teacher') {
    teacher = await Teacher.findOne({ ...filter, user: user._id }).session(session || null).lean();
    if (!teacher) return { classes: [], teacher: null };
    filter.$or = [{ _id: { $in: teacher.assignedClasses || [] } }, { teachers: user._id }, { classTeacher: user._id }, { coClassTeacher: user._id }];
  }
  const classes = (await Class.find(filter).populate('subjects', 'name shortName').session(session || null).lean()).filter(cls => isBasic9(cls.name));
  return { classes, teacher };
}
async function examFor(user, examId, session) {
  const exam = await Mock.findOne({ ...scope(user), _id: id(examId) }).session(session || null);
  if (!exam) fail(404, 'Mock examination not found.');
  return exam;
}
async function authorize(user, exam, classId, subjectId, session) {
  id(classId); if (subjectId) id(subjectId);
  const cls = exam.classes.find(item => String(item.class) === classId);
  if (!cls) fail(403, 'This Basic 9 class is not part of the examination.');
  if (subjectId && !cls.subjects.some(item => String(item.subject) === subjectId)) fail(403, 'Subject is not offered by this examination class.');
  if (user.role === 'teacher') {
    const access = await allowedClasses(user, session);
    const current = access.classes.find(item => String(item._id) === classId);
    if (!current) fail(403, 'You are not assigned to this Basic 9 class.');
    if (subjectId && (!(access.teacher?.subjects || []).some(value => String(value) === subjectId) || !(current.subjects || []).some(value => String(value._id) === subjectId))) fail(403, 'You are not assigned to teach this subject in this class.');
  }
  return cls;
}
async function transaction(work) {
  const session = await mongoose.startSession(); let result;
  try { await session.withTransaction(async () => { result = await work(session); }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary' }); return result; }
  finally { await session.endSession(); }
}
const audit = (user, exam, action, details, session) => Audit.create([{ ...scope(user), exam: exam._id, actor: user._id, action, details }], { session });
module.exports = { fail, id, scope, admin, only, page, allowedClasses, examFor, authorize, transaction, audit };
