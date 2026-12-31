const mongoose = require('mongoose');
const Timetable = require('../models/Timetable');
const Student = require('../models/Student');
const Teacher = require('../models/Teacher');
const Class = require('../models/Class');
const User = require('../models/User');
const Term = require('../models/term');
const School = require('../models/School');
const {
  sameId, isId, fail, className, teachingMode, teachesInClass, assignedSubjects, lessonSubject,
  activityOptions, activityName, lessonActivity, clock, period, checkClashes, sortLessons,
  days, isBreak, isBreakEntry, needsBreakWeek, planBreakWeek
} = require('../services/timetable');

const { timetableDocument } = require('../services/timetableDocument');

const classFields = 'name stream displayName subjects classTeacher coClassTeacher teachers';
const teacherFields = 'user assignedClasses subjects timetableSubjects';

function handler(work) {
  return async (req, res) => {
    try {
      if (!req.user.school) fail(403, 'School access required.');
      await work(req, res);
    } catch (error) {
      const status = error.status || 500;
      if (status === 500) console.error('Timetable error:', error);
      res.status(status).json({
        success: false,
        message: status === 500 ? 'Unable to process the timetable. Please try again.' : error.message
      });
    }
  };
}

function recordId(value) {
  if (!isId(value)) fail(400, 'Invalid timetable selection.');
  return value;
}

async function resolveTeacherUserId(candidateId, school, session = null) {
  if (!isId(candidateId)) return null;
  const user = await User.findOne({ _id: candidateId, role: 'teacher', school }).select('_id').session(session);
  if (user) return user._id;
  const profile = await Teacher.findOne({ _id: candidateId, school }).select('user').session(session);
  if (!profile) return null;
  const linked = await User.exists({ _id: profile.user, role: 'teacher', school }).session(session);
  return linked?._id;
}

function normalizeClass(cls) {
  return cls ? { ...(cls.toObject?.() ?? cls), classDisplayName: className(cls) } : null;
}

async function timetableTerm(school, termId, session = null) {
  if (termId === 'weekly') return null;
  const now = new Date();
  const filter = termId === undefined
    ? { startDate: { $lte: now }, endDate: { $gte: now } }
    : { _id: recordId(termId) };
  const term = await Term.findOne({ school, ...filter }).sort({ startDate: -1 }).select('term academicYear').session(session).lean();
  if (termId !== undefined && !term) fail(404, 'Term not found for this school.');
  return term;
}

async function resolveTerm(school, termId, session) {
  return (await timetableTerm(school, termId, session))?._id ?? null;
}

async function listLessons(school, term, filters) {
  const entries = await Timetable.find({
    school, term: term ? { $in: [term, null] } : null, ...filters
  })
    .populate({ path: 'class', match: { school }, select: 'name stream displayName' })
    .populate({ path: 'teacher', match: { school }, select: 'name email' })
    .lean();
  return sortLessons(entries.map(entry => ({
    ...entry, class: normalizeClass(entry.class),
    ...(needsBreakWeek(entry) && { breakWeekPending: true }),
    startTime: clock(entry.startTime), endTime: clock(entry.endTime)
  })));
}

function timetableClasses(filter) {
  return Class.find(filter).select(classFields).populate('subjects', 'name shortName aliases')
    .sort({ name: 1, stream: 1 }).lean();
}

function teacherLabels(users) {
  const names = new Map();
  for (const { name } of users) {
    const key = name.trim().toLowerCase();
    names.set(key, (names.get(key) || 0) + 1);
  }
  return users.map(({ _id, name, email }) => ({
    _id, name, displayName: names.get(name.trim().toLowerCase()) > 1 ? name + ' (' + email + ')' : name
  }));
}

const subjectOption = ({ _id, name }) => ({ _id, name });

function hasClassRole(cls, userId) {
  return sameId(cls.classTeacher, userId) || sameId(cls.coClassTeacher, userId);
}

// A class teacher or co-class teacher in any subject-taught Basic 4–9
// class plans the whole group, regardless of personal subject assignments.
function managesSubjectTimetables(classes, userId, settings) {
  return classes.some(cls => hasClassRole(cls, userId) && teachingMode(cls, settings) === 'subject');
}

// An assignment grants management of that stream only. A class or co-class
// appointment in a subject-taught grade also grants the shared group above.
// The teacher chosen to teach a lesson is validated separately by subject.
function classTimetableAccess(cls, settings, editor, shared = false) {
  const mode = teachingMode(cls, settings);
  const isClassTeacher = hasClassRole(cls, editor.user);
  const assigned = Boolean(teachesInClass(editor, cls));
  const canManage = mode === 'subject'
    ? shared || isClassTeacher || assigned
    : sameId(cls.classTeacher, editor.user);
  return { mode, isClassTeacher, canManage, visible: canManage || isClassTeacher || assigned };
}

// Only include colleagues and subjects that can actually be scheduled in that stream.
async function subjectTeachersByClass(school, classes) {
  const choices = new Map();
  if (!classes.length) return choices;
  const profiles = await Teacher.find({
    school,
    $or: [
      { assignedClasses: { $in: classes.map(cls => cls._id) } },
      { user: { $in: classes.flatMap(cls => cls.teachers || []) } }
    ]
  }).select(teacherFields).populate({
    path: 'user', match: { school, role: 'teacher' }, select: 'name email'
  }).lean();

  for (const cls of classes) {
    const users = [];
    const byUser = new Map();
    for (const profile of profiles) {
      if (!profile.user) continue;
      const subjects = assignedSubjects(profile, cls);
      if (!subjects.length) continue;
      users.push(profile.user);
      byUser.set(String(profile.user._id), subjects.map(subjectOption));
    }
    const options = teacherLabels(users).map(user => ({
      ...user, subjects: byUser.get(String(user._id))
    }));
    choices.set(String(cls._id), options.sort((a, b) => a.displayName.localeCompare(b.displayName)));
  }
  return choices;
}

exports.getTimetableOptions = handler(async (req, res) => {
  const { school } = req.user;
  const [classes, teachers, profiles, terms] = await Promise.all([
    timetableClasses({ school }),
    User.find({ school, role: 'teacher' }).select('name email').sort({ name: 1, _id: 1 }).lean(),
    Teacher.find({ school }).select(teacherFields).lean(),
    Term.find({ school }).select('term academicYear startDate endDate').sort({ startDate: -1 }).lean()
  ]);
  const now = new Date();
  const current = terms.find(term => term.startDate <= now && term.endDate >= now);
  const byUser = new Map(profiles.map(profile => [String(profile.user), profile]));
  const subjectClasses = classes.filter(cls => teachingMode(cls, req.school) === 'subject');
  res.json({
    success: true,
    basic46Mode: req.school.timetableBasic46Mode ?? null,
    activities: activityOptions(req.school),
    terms,
    currentTermId: current?._id ?? null,
    classes: classes.map(cls => ({
      _id: cls._id, name: className(cls), mode: teachingMode(cls, req.school),
      classTeacher: cls.classTeacher || cls.coClassTeacher || null,
      subjects: (cls.subjects || []).map(subjectOption)
    })),
    teachers: teacherLabels(teachers).map(user => {
      const teacher = byUser.get(String(user._id));
      const assignments = [];
      for (const cls of subjectClasses) {
        const subjects = assignedSubjects(teacher, cls);
        if (subjects.length) assignments.push({ classId: cls._id, subjectIds: subjects.map(s => s._id) });
      }
      return { ...user, assignments };
    })
  });
});

// The school list is independent of the timetable. Older clients can still
// register a new name while saving a period in the schedule transaction.
async function rememberActivity(settings, activity, session = null) {
  const choices = activityOptions(settings);
  if (choices.includes(activity)) return choices;
  const updated = await School.findOneAndUpdate(
    { _id: settings._id }, { $addToSet: { timetableActivities: activity } },
    { new: true, session, runValidators: true }
  ).select('timetableActivities').lean();
  if (!updated) fail(404, 'School not found.');
  return activityOptions(updated);
}

exports.addTimetableActivity = handler(async (req, res) => {
  const { _id, role, school } = req.user;
  const activity = activityName(req.body?.activity);
  // The picker works before choosing a class. A teacher must currently be
  // allowed to manage at least one timetable at this school.
  if (role === 'teacher') {
    const [profile, classes] = await Promise.all([
      Teacher.findOne({ school, user: _id }).select('user assignedClasses').lean(),
      Class.find({ school }).select('name displayName classTeacher coClassTeacher teachers').lean()
    ]);
    const editor = profile || { user: _id };
    if (!classes.some(cls => classTimetableAccess(cls, req.school, editor).canManage)) {
      fail(403, 'You do not have permission to add timetable activities.');
    }
  }
  const activities = await rememberActivity(req.school, activity);
  res.json({ success: true, activity, activities });
});

exports.setTeachingMode = handler(async (req, res) => {
  const mode = req.body?.basic46Mode;
  if (!['class', 'subject'].includes(mode)) fail(400, 'Choose class teaching or subject teaching.');
  await School.updateOne({ _id: req.user.school }, { $set: { timetableBasic46Mode: mode } });
  res.json({ success: true, basic46Mode: mode });
});

exports.getFilteredTimetable = handler(async (req, res) => {
  const { classId, teacherId, day, termId } = req.query;
  const { school } = req.user;
  const filter = {};
  if (classId) filter.class = recordId(classId);
  if (day) {
    if (typeof day !== 'string') fail(400, 'Invalid weekday.');
    filter.day = day;
  }
  if (teacherId) {
    filter.teacher = await resolveTeacherUserId(teacherId, school);
    if (!filter.teacher) fail(400, 'Invalid teacher.');
  }
  const term = await resolveTerm(school, termId);
  res.json({ success: true, results: await listLessons(school, term, filter) });
});

// An explicit class anchors the sheet. From My lessons (or admin By teacher),
// prefer the teacher's own class, then their subject-teaching arrangement.
async function previewScope(req, classes) {
  const { school, role } = req.user;
  const { classId, teacherId } = req.query;
  if (role === 'teacher' && teacherId !== undefined) fail(403, 'Use your own timetable.');
  if (classId !== undefined && teacherId !== undefined) fail(400, 'Choose a class or a teacher.');
  const subjectTaught = cls => teachingMode(cls, req.school) === 'subject';
  let selected;
  if (classId !== undefined) {
    const id = recordId(classId);
    selected = classes.find(cls => sameId(cls, id));
    if (!selected) fail(404, 'Class not found for this school.');
  }

  let userId = role === 'teacher' ? req.user._id : null;
  if (teacherId !== undefined) {
    userId = await resolveTeacherUserId(recordId(teacherId), school);
    if (!userId) fail(404, 'Teacher not found for this school.');
  }
  if (userId) {
    const profile = await Teacher.findOne({ user: userId, school }).select('user assignedClasses').lean();
    const editor = profile || { user: userId };
    const shared = managesSubjectTimetables(classes, userId, req.school);
    const visible = classes.filter(cls => classTimetableAccess(cls, req.school, editor, shared).visible);
    if (selected && !visible.includes(selected)) fail(403, 'This class is not in your timetable.');
    if (!selected) {
      // A teacher can have both a standalone class and a shared subject group.
      // Keep the standalone timetable as their default regardless of name casing.
      const own = visible.filter(cls => sameId(cls.classTeacher, userId));
      const co = visible.filter(cls => sameId(cls.coClassTeacher, userId));
      selected = own.find(cls => !subjectTaught(cls)) || own[0]
        || co.find(cls => !subjectTaught(cls)) || co[0] || visible.find(subjectTaught) || visible[0];
    }
  }
  if (!selected) {
    if (!userId) fail(400, 'Choose a class or teacher to preview a timetable.');
    return { classes: [], scopeLabel: '' };
  }
  // The printed subject timetable covers the entire teaching group, including
  // colleagues' lessons. This does not grant permission to edit other classes.
  return subjectTaught(selected)
    ? { classes: classes.filter(subjectTaught), scopeLabel: 'Subject teaching' }
    : { classes: [selected], scopeLabel: className(selected) };
}

exports.getTimetablePreview = handler(async (req, res) => {
  const { school, role } = req.user;
  if (role === 'teacher' && req.school.lockedFeatures?.includes('teacher_timetable_card')) {
    fail(403, 'Timetables are disabled for teachers at this school.');
  }
  const [term, classes] = await Promise.all([
    timetableTerm(school, req.query.termId),
    Class.find({ school }).select('name stream displayName classTeacher coClassTeacher teachers')
      .sort({ name: 1, stream: 1 }).lean()
  ]);
  const scope = await previewScope(req, classes);
  const entries = await Timetable.find({
    school, term: term ? { $in: [term._id, null] } : null,
    class: { $in: scope.classes.map(cls => cls._id) }
  }).select('class day startTime endTime subject activity -_id').lean();
  const preview = await timetableDocument({ schoolName: req.school.name, term, ...scope, entries });
  res.set('Cache-Control', 'private, no-store').json({ success: true, ...preview });
});

exports.getTeacherTimetable = handler(async (req, res) => {
  const { _id, school } = req.user;
  const [teacher, term, classes] = await Promise.all([
    Teacher.findOne({ user: _id, school }).select(teacherFields).lean(),
    timetableTerm(school, req.query.termId),
    timetableClasses({ school })
  ]);
  const shared = managesSubjectTimetables(classes, _id, req.school);
  const editor = teacher || { user: _id };
  const plannable = [];
  const options = [];
  for (const cls of classes) {
    const { mode, isClassTeacher, canManage, visible } = classTimetableAccess(cls, req.school, editor, shared);
    if (!visible) continue;
    if (canManage && mode === 'subject') plannable.push(cls);
    const subjects = mode === 'subject' ? assignedSubjects(teacher, cls) : cls.subjects || [];
    options.push({
      _id: cls._id, name: cls.name, stream: cls.stream, classDisplayName: className(cls),
      isClassTeacher, canManage, canAdd: canManage, mode, subjects: subjects.map(subjectOption)
    });
  }
  const [timetable, choices] = await Promise.all([
    listLessons(school, term?._id, { teacher: _id }),
    subjectTeachersByClass(school, plannable)
  ]);
  for (const option of options) {
    const teachers = choices.get(String(option._id));
    if (teachers) option.subjectTeachers = teachers;
  }
  res.json({ success: true, timetable, term, classes: options, activities: activityOptions(req.school) });
});

exports.getTeacherClassTimetable = handler(async (req, res) => {
  const { school } = req.user;
  const term = await resolveTerm(school, req.query.termId);
  const timetable = await listLessons(school, term, { class: recordId(req.query.classId) });
  res.json({ success: true, timetable });
});

exports.getStudentTimetable = handler(async (req, res) => {
  if (req.user.role !== 'student') fail(403, 'Access denied.');
  const { school } = req.user;
  const student = await Student.findOne({ user: req.user._id, school }).select('class').lean();
  if (!student?.class) fail(404, 'Student class not found.');
  const term = await resolveTerm(school);
  res.json({ success: true, timetable: await listLessons(school, term, { class: student.class }) });
});

exports.getParentTimetables = handler(async (req, res) => {
  const { school } = req.user;
  const children = await Student.find({ parent: req.user._id, school }).select('class user')
    .populate({ path: 'user', match: { school }, select: 'name' }).lean();
  if (!children.length) fail(404, 'No linked children found.');
  const term = await resolveTerm(school);
  const timetables = {};
  for (const child of children) {
    timetables[child.user?.name || String(child._id)] = child.class
      ? await listLessons(school, term, { class: child.class }) : [];
  }
  res.json({ success: true, message: 'Parent timetables fetched successfully', timetables });
});

// Acquire the same school document before reading the schedule on every write.
// MongoDB retries a conflicting transaction against a fresh snapshot, even
// when two different app instances are inserting different lesson documents.
async function writeSchedule(schoolId, work) {
  let result;
  await mongoose.connection.transaction(async session => {
    const school = await School.findOneAndUpdate({ _id: schoolId },
      { $inc: { timetableRevision: 1 } }, { new: true, session }).select('timetableBasic46Mode timetableActivities');
    if (!school) fail(404, 'School not found.');
    result = await work(session, school);
  }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary' });
  return result;
}

async function loadEntry(id, school, session) {
  const entry = await Timetable.findOne({ _id: recordId(id), school }).session(session);
  if (!entry) fail(404, 'Timetable entry not found.');
  return entry;
}

// Check the signed-in editor's current assignments in the same transaction
// as the write, even when the lesson is being taught by a different teacher.
async function checkLessonEditor(user, cls, settings, session) {
  if (user.role !== 'teacher') return;
  if (!cls) fail(403, 'Class not available.');
  const editor = await Teacher.findOne({ school: user.school, user: user._id })
    .select('user assignedClasses').session(session).lean();
  const access = classTimetableAccess(cls, settings, editor || { user: user._id });
  if (access.canManage) return;
  if (access.mode === 'subject') {
    const appointments = await Class.find({
      school: user.school,
      $or: [{ classTeacher: user._id }, { coClassTeacher: user._id }]
    }).select('name displayName classTeacher coClassTeacher').session(session).lean();
    if (managesSubjectTimetables(appointments, user._id, settings)) return;
  }
  fail(403, 'You do not have permission to manage this class timetable.');
}

async function resolveLessonTeacher(user, body, entry, cls, mode, session) {
  let requested;
  if (body.teacherId !== undefined) {
    requested = await resolveTeacherUserId(body.teacherId, user.school, session);
    if (!requested) fail(400, 'Choose a teacher from this school.');
  }
  if (mode === 'class') {
    const assigned = cls.classTeacher || cls.coClassTeacher || null;
    if (requested && !sameId(assigned, requested)) fail(400, 'This lesson uses the assigned class teacher.');
    if (assigned && !await resolveTeacherUserId(String(assigned), user.school, session)) {
      fail(400, 'Update the class teacher in Manage Teachers.');
    }
    return assigned;
  }
  const existing = entry?.teacher || (user.role === 'teacher' ? user._id : null);
  // checkLessonEditor has verified the editor. Subject teaching also verifies the
  // chosen teacher against this exact class and subject inside the transaction.
  if (mode !== 'subject' && user.role === 'teacher' && requested && !sameId(requested, existing)) {
    fail(403, 'Only an administrator can change the assigned teacher.');
  }
  if (requested) return requested;
  const teacherId = existing || (mode === 'legacy' && cls.classTeacher);
  const resolved = teacherId && await resolveTeacherUserId(String(teacherId), user.school, session);
  if (!resolved) fail(400, 'Select a teacher for this lesson.');
  return resolved;
}

async function saveBreakPlan(school, { missing, mondayId }, session) {
  if (!mondayId) missing[0].breakWeekFilled = true;
  const inserted = missing.length ? await Timetable.insertMany(missing, { session }) : [];
  if (!mondayId) return inserted[0];
  return Timetable.findOneAndUpdate({ _id: mondayId, school },
    { $set: { breakWeekFilled: true } }, { new: true, session, timestamps: false });
}

// Older timetables may contain just Monday, or several hand-entered days.
// Re-read the source periods under the same school lock used for new lessons.
// Never infer break times from empty periods or accept them from the client.
exports.completeBreakWeeks = handler(async (req, res) => {
  const { school, role } = req.user;
  const classId = recordId(req.body?.classId);
  const termId = req.body?.termId;
  if (role === 'teacher' && termId !== undefined) fail(403, 'Only an administrator can select a term.');
  if (role === 'teacher' && req.school.lockedFeatures?.includes('teacher_timetable_card')) {
    fail(403, 'Timetables are disabled for teachers at this school.');
  }
  const { term, conflicts } = await writeSchedule(school, async (session, settings) => {
    const cls = await Class.findOne({ school, _id: classId }).select(classFields).session(session).lean();
    if (!cls) fail(role === 'teacher' ? 403 : 404, 'Class not available.');
    await checkLessonEditor(req.user, cls, settings, session);
    const term = await resolveTerm(school, termId, session);
    // Every-term breaks must also be checked against lessons in other terms.
    const entries = await Timetable.find({ school, class: classId })
      .select('day startTime endTime subject activity term teacher subjectId breakWeekFilled')
      .session(session).lean();
    const rows = entries.map(entry => ({ ...entry, class: cls }));
    const conflicts = [];
    for (const source of rows) {
      if (!needsBreakWeek(source) || (source.term && !sameId(source.term, term))) continue;
      const candidates = source.term
        ? rows.filter(row => !row.term || sameId(row.term, source.term)) : rows;
      let plan;
      try {
        const activity = activityName(source.activity || source.subject);
        plan = planBreakWeek({
          school, class: cls._id, teacher: null, term: source.term || null, activity, subject: activity,
          ...period(source.day, source.startTime, source.endTime)
        }, candidates);
      } catch (err) {
        if (err.status !== 400 && err.status !== 409) throw err;
        conflicts.push(err.message);
        continue;
      }
      await saveBreakPlan(school, plan, session);
    }
    return { term, conflicts };
  });
  res.json({ success: true, conflicts, timetable: await listLessons(school, term, { class: classId }) });
});

async function saveLesson(req, res) {
  const { user, body = {} } = req;
  const { school } = user;
  const id = req.params.id;
  const saved = await writeSchedule(school, async (session, settings) => {
    const entry = id ? await loadEntry(id, school, session) : null;
    const classId = body.classId === undefined && entry ? entry.class : recordId(body.classId);
    if (entry && user.role === 'teacher' && !sameId(entry.class, classId)) {
      fail(403, 'Only an administrator can move a lesson to another class.');
    }
    const cls = await Class.findOne({ school, _id: classId }).select(classFields)
      .populate('subjects', 'name shortName aliases').session(session);
    if (!cls) fail(user.role === 'teacher' ? 403 : 404, 'Class not available.');
    const mode = teachingMode(cls, settings);
    await checkLessonEditor(user, cls, settings, session);
    const activity = lessonActivity(body, entry);
    let teacher = null;
    let details;
    if (activity) {
      // Reserve the class only. Clear old staffing when converting a lesson.
      details = { activity, subject: activity, subjectId: undefined };
    } else {
      const previousLesson = entry?.activity ? null : entry;
      teacher = await resolveLessonTeacher(user, body, previousLesson, cls, mode, session);
      let offered = cls.subjects;
      if (mode === 'subject') {
        const profile = await Teacher.findOne({ school, user: teacher }).select(teacherFields).session(session);
        offered = assignedSubjects(profile, cls);
      }
      details = { activity: undefined, ...lessonSubject(body, previousLesson, offered, mode) };
    }
    const term = entry && body.termId === undefined
      ? entry.term : await resolveTerm(school, body.termId, session);
    if (user.role === 'teacher' && body.termId !== undefined) fail(403, 'Only an administrator can select a term.');
    const { day = entry?.day, startTime = entry?.startTime, endTime = entry?.endTime } = body;
    const lesson = {
      school, class: cls._id, teacher, term,
      ...details,
      ...period(day, startTime, endTime)
    };

    // Recurring entries apply in every term. A recurring write must therefore
    // check even terms outside the current calendar window.
    // A new Monday break reserves the week in this one class. An edit
    // still affects only the selected record, including weekday exceptions.
    const breakWeek = !entry && lesson.day === days[0] && isBreak(activity);
    const resources = [{ class: cls._id, day: breakWeek ? { $in: days } : lesson.day }];
    if (teacher) resources.push({ teacher, day: lesson.day });
    if (!activity && lesson.day !== days[0]) {
      // Include Monday reservations even before the class timetable is opened.
      resources.push({ class: cls._id, day: days[0], teacher: null, subjectId: null, breakWeekFilled: { $ne: true } });
    }
    // Turning a break into a lesson must check the original reserved time too.
    const replacingBreak = entry && !activity && isBreakEntry(entry);
    const candidates = await Timetable.find({
      school, $or: resources,
      ...(entry && !replacingBreak && { _id: { $ne: entry._id } }),
      ...(term && { term: { $in: [term, null] } })
    }).select('class day startTime endTime subject activity term teacher subjectId breakWeekFilled')
      .populate({ path: 'class', match: { school }, select: 'name stream displayName' })
      .session(session).lean();
    let record;
    if (breakWeek) {
      record = await saveBreakPlan(school, planBreakWeek(lesson, candidates), session);
    } else {
      checkClashes(lesson, candidates);
      record = entry || new Timetable();
      record.set(lesson);
      // Editing a single period is not a request to copy it to other days.
      if (entry && lesson.day === days[0] && isBreak(activity)) record.breakWeekFilled = true;
      await record.save({ session });
    }
    if (activity) await rememberActivity(settings, activity, session);
    await record.populate({ path: 'class', select: 'name stream displayName', match: { school } });
    await record.populate({ path: 'teacher', select: 'name email', match: { school } });
    return {
      timetable: { ...record.toObject(), class: normalizeClass(record.class) },
      ...(breakWeek && { scheduledDays: days })
    };
  });

  res.status(id ? 200 : 201).json({
    success: true, message: id ? 'Timetable entry updated' : 'Timetable entry created', ...saved
  });
}

exports.createTimetableEntry = handler(saveLesson);
exports.createClassTeacherTimetable = handler(saveLesson);
exports.updateTimetableEntry = handler(saveLesson);

exports.deleteTimetableEntry = handler(async (req, res) => {
  await writeSchedule(req.user.school, async (session, settings) => {
    const entry = await loadEntry(req.params.id, req.user.school, session);
    if (req.user.role === 'teacher') {
      const cls = await Class.findOne({ _id: entry.class, school: req.user.school })
        .select('name displayName classTeacher coClassTeacher teachers').session(session).lean();
      await checkLessonEditor(req.user, cls, settings, session);
    }
    await entry.deleteOne({ session });
  });
  res.json({ success: true, message: 'Timetable entry deleted successfully' });
});

// ----------------------
// Get the classTeacher for a class
exports.getClassTeacher = async (req, res) => {
  try {
    const { classId } = req.params;
    if (!classId) return res.status(400).json({ success: false, message: 'classId is required' });

    const cls = await Class.findOne({ _id: classId, school: req.user.school })
      .populate('classTeacher', 'name email')
      .populate('teachers', 'name email');

    if (!cls) return res.status(404).json({ success: false, message: 'Class not found' });

    // ✅ USE normalizeClass for the class data
    const normalizedClass = normalizeClass(cls);

    // try to also fetch Teacher profile (if exists) that corresponds to classTeacher user
    let teacherProfile = null;
    if (cls.classTeacher) {
      teacherProfile = await Teacher.findOne({ user: cls.classTeacher._id, school: req.user.school })
        .select('-__v')
        .populate('user', 'name email');
    }

    res.json({
      success: true,
      classId: cls._id,
      className: normalizedClass.name,
      classDisplayName: normalizedClass.classDisplayName,
      classTeacher: cls.classTeacher || null,
      teacherProfile: teacherProfile || null,
      subjectTeachers: cls.teachers || []
    });
  } catch (err) {
    console.error('Error fetching class teacher:', err);
    res.status(500).json({ success: false, message: 'Error fetching class teacher', error: err.message });
  }
};

// ----------------------
// Get classes assigned to a teacher
exports.getTeacherAssignedClasses = async (req, res) => {
  try {
    const { teacherId } = req.params;
    if (!teacherId) return res.status(400).json({ success: false, message: 'teacherId is required' });

    // resolve teacher user id (accepts either Teacher doc id or User id)
    const resolvedTeacherUserId = await resolveTeacherUserId(teacherId, req.user.school);
    if (!resolvedTeacherUserId) return res.status(404).json({ success: false, message: 'Teacher not found' });

    const classes = await Class.find({
      school: req.user.school,
      $or: [
        { classTeacher: resolvedTeacherUserId },
        { teachers: resolvedTeacherUserId }
      ]
    }).select('_id name classTeacher teachers stream displayName').populate('classTeacher', 'name email');

    // ✅ USE normalizeClass for each class
    const normalizedClasses = classes.map(cls => {
  const name = cls.name || "Unknown Class";
  const stream = cls.stream || null;

  return {
    ...cls.toObject(),
    name,
    stream,
    classDisplayName:
      cls.displayName ||
      (stream ? `${name}${stream}` : name),
  };
});


    res.json({ success: true, total: normalizedClasses.length, classes: normalizedClasses });
  } catch (err) {
    console.error('Error fetching teacher assigned classes:', err);
    res.status(500).json({ success: false, message: 'Error fetching classes', error: err.message });
  }
};
