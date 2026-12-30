const mongoose = require('mongoose');
const Timetable = require('../models/Timetable');
const Student = require('../models/Student');
const Teacher = require('../models/Teacher');
const Class = require('../models/Class');
const User = require('../models/User');
const Term = require('../models/term');
const School = require('../models/School');
const {
  sameId, isId, fail, className, teachingMode, assignedSubjects, lessonSubject,
  clock, period, checkClashes, sortLessons
} = require('../services/timetable');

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

// A class teacher plans the whole class, even if they have no subject assignment.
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

exports.getTeacherTimetable = handler(async (req, res) => {
  const { _id, school } = req.user;
  const teacher = await Teacher.findOne({ user: _id, school }).select(teacherFields).lean();
  const term = await timetableTerm(school, req.query.termId);
  const [timetable, classes] = await Promise.all([
    listLessons(school, term?._id, { teacher: _id }),
    timetableClasses({ school, $or: [
      { classTeacher: _id }, { coClassTeacher: _id }, { teachers: _id },
      { _id: { $in: teacher?.assignedClasses || [] } }
    ] })
  ]);
  const managed = classes.filter(cls =>
    sameId(cls.classTeacher, _id) && teachingMode(cls, req.school) === 'subject'
  );
  const choices = await subjectTeachersByClass(school, managed);
  res.json({
    success: true, timetable, term,
    classes: classes.map(cls => {
      const mode = teachingMode(cls, req.school);
      // Older teacher clients still use the signed-in teacher's personal subjects.
      const subjects = mode === 'subject' ? assignedSubjects(teacher, cls) : cls.subjects || [];
      const subjectTeachers = choices.get(String(cls._id));
      return {
        _id: cls._id, name: cls.name, stream: cls.stream, classDisplayName: className(cls),
        canManage: sameId(cls.classTeacher, _id), mode,
        subjects: subjects.map(subjectOption),
        ...(subjectTeachers && { subjectTeachers })
      };
    })
  });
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
      { $inc: { timetableRevision: 1 } }, { new: true, session }).select('timetableBasic46Mode');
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

async function checkClassTeacher(user, classId, session) {
  if (user.role !== 'teacher') return;
  const assigned = await Class.exists({
    school: user.school, _id: classId, classTeacher: user._id
  }).session(session);
  if (!assigned) fail(403, 'Only the assigned class teacher can manage this class timetable.');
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
  // checkClassTeacher has verified the editor. Subject teaching also verifies the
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
    await checkClassTeacher(user, classId, session);
    const cls = await Class.findOne({ school, _id: classId }).select(classFields)
      .populate('subjects', 'name shortName aliases').session(session);
    if (!cls) fail(404, 'Class not found.');
    const mode = teachingMode(cls, settings);
    const teacher = await resolveLessonTeacher(user, body, entry, cls, mode, session);
    let offered = cls.subjects;
    if (mode === 'subject') {
      const profile = await Teacher.findOne({ school, user: teacher }).select(teacherFields).session(session);
      offered = assignedSubjects(profile, cls);
    }
    const term = entry && body.termId === undefined
      ? entry.term : await resolveTerm(school, body.termId, session);
    if (user.role === 'teacher' && body.termId !== undefined) fail(403, 'Only an administrator can select a term.');
    const { day = entry?.day, startTime = entry?.startTime, endTime = entry?.endTime } = body;
    const lesson = {
      school, class: cls._id, teacher, term,
      ...lessonSubject(body, entry, offered, mode),
      ...period(day, startTime, endTime)
    };

    // Recurring entries apply in every term. A recurring write must therefore
    // check even terms outside the current calendar window.
    const resources = [{ class: cls._id }];
    if (teacher) resources.push({ teacher });
    const candidates = await Timetable.find({
      school, day: lesson.day, $or: resources,
      ...(entry && { _id: { $ne: entry._id } }),
      ...(term && { term: { $in: [term, null] } })
    }).select('class day startTime endTime subject')
      .populate({ path: 'class', match: { school }, select: 'name stream displayName' })
      .session(session).lean();
    checkClashes(lesson, candidates);
    const record = entry || new Timetable();
    record.set(lesson);
    await record.save({ session });
    await record.populate({ path: 'class', select: 'name stream displayName', match: { school } });
    await record.populate({ path: 'teacher', select: 'name email', match: { school } });
    return { ...record.toObject(), class: normalizeClass(record.class) };
  });

  res.status(id ? 200 : 201).json({
    success: true, message: id ? 'Timetable entry updated' : 'Timetable entry created', timetable: saved
  });
}

exports.createTimetableEntry = handler(saveLesson);
exports.createClassTeacherTimetable = handler(saveLesson);
exports.updateTimetableEntry = handler(saveLesson);

exports.deleteTimetableEntry = handler(async (req, res) => {
  await writeSchedule(req.user.school, async session => {
    const entry = await loadEntry(req.params.id, req.user.school, session);
    await checkClassTeacher(req.user, entry.class, session);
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
