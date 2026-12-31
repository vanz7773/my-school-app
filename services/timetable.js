const { getBasicLevel } = require('./reportSubjectOrder');

const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
const defaultActivities = ['BREAK', 'LIBRARY', 'WORSHIP', 'P.E', 'CLUB MEETING'];
const isBreak = label => /\bbreak(?:time|\d+)?\b/i.test(label);
const sameId = (a, b) => Boolean(a && b) && String(a._id || a) === String(b._id || b);
const isId = value => typeof value === 'string' && /^[a-f\d]{24}$/i.test(value);
function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function activityOptions(school) {
  return [...new Set([...defaultActivities, ...(school.timetableActivities || [])])];
}

function activityName(value) {
  const name = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').toUpperCase() : '';
  if (!/[\p{L}\p{N}]/u.test(name) || name.length > 60 || /[<>\p{Cc}]/u.test(name)) {
    fail(400, 'Enter an activity name of up to 60 characters.');
  }
  return name;
}

function lessonActivity(body, previous) {
  // A time-only edit retains the activity. Explicit null switches back to a lesson.
  const value = body.activity === undefined ? previous?.activity : body.activity;
  if (value == null) return undefined;
  if (body.teacherId != null || body.subjectId != null || body.subject != null) {
    fail(400, 'Choose an activity or a lesson with a subject.');
  }
  return activityName(value);
}

function className(cls) {
  if (!cls) return 'Unassigned';
  return cls.displayName || (cls.name + (cls.stream || ''));
}

function teachingMode(cls, school) {
  const level = getBasicLevel(cls.name) ?? getBasicLevel(cls.displayName);
  if (level >= 7) return 'subject';
  if (level >= 4) return school?.timetableBasic46Mode || 'legacy';
  return 'legacy';
}

// Use the same membership records as Manage Teachers and Manage Classes. A class
// teacher role on its own does not confer subject-teaching assignments.
function teachesInClass(teacher, cls) {
  return teacher?.assignedClasses?.some(id => sameId(id, cls)) ||
    cls.teachers?.some(id => sameId(id, teacher?.user));
}

function assignedSubjects(teacher, cls) {
  if (!teachesInClass(teacher, cls)) return [];
  const restriction = teacher.timetableSubjects?.find(row => sameId(row.class, cls));
  return (cls.subjects || []).filter(subject =>
    teacher.subjects?.some(id => sameId(id, subject)) &&
    (!restriction || restriction.subjects.some(id => sameId(id, subject)))
  );
}

function validSubjectSelections(rows, classes, subjects) {
  if (!Array.isArray(rows)) return false;
  const seen = new Set();
  return rows.every(row => {
    if (!isId(row?.class) || !Array.isArray(row.subjects)) return false;
    const cls = classes.find(item => sameId(item, row.class));
    if (!cls || seen.has(row.class)) return false;
    seen.add(row.class);
    return row.subjects.every(id => isId(id) && subjects.some(sub => sameId(sub, id)) &&
      cls.subjects.some(sub => sameId(sub, id)));
  });
}

function lessonSubject(body, previous, offered, mode) {
  const name = body.subject === undefined ? previous?.subject : body.subject;
  const requestedId = body.subjectId === undefined && body.subject === undefined
    ? previous?.subjectId : body.subjectId;
  if (body.subjectId !== undefined && !isId(body.subjectId)) fail(400, 'Select a valid subject.');
  const label = typeof name === 'string' ? name.trim() : '';
  const matches = subject => [subject.name, subject.shortName, ...(subject.aliases || [])]
    .some(text => text && text.trim().toLowerCase() === label.toLowerCase());
  const subject = requestedId
    ? offered.find(item => sameId(item, requestedId))
    : offered.find(matches);
  if (subject) {
    if (requestedId && body.subject !== undefined && !matches(subject)) {
      fail(400, 'The subject name and selection do not match.');
    }
    return { subjectId: subject._id, subject: subject.name };
  }
  if (mode === 'legacy' && label && !requestedId) return { subjectId: undefined, subject: label };
  if (mode === 'subject') fail(403, 'This teacher is not assigned to that subject in this class.');
  fail(400, 'Choose a subject offered by this class.');
}

function minutes(value) {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^(\d{1,2}):([0-5]\d)\s*(?:([ap])\.?m\.?)?$/i);
  if (!match) return null;
  let hour = Number(match[1]);
  if (match[3]) {
    if (hour < 1 || hour > 12) return null;
    hour = hour % 12 + (match[3].toLowerCase() === 'p' ? 12 : 0);
  } else if (hour > 23) return null;
  return hour * 60 + Number(match[2]);
}

function clock(value) {
  const total = minutes(value);
  if (total === null) return value;
  return String(Math.floor(total / 60)).padStart(2, '0') + ':' + String(total % 60).padStart(2, '0');
}

function period(day, startTime, endTime) {
  if (!days.includes(day)) fail(400, 'Select a weekday from Monday to Friday.');
  const start = minutes(startTime);
  const end = minutes(endTime);
  if (start === null || end === null) fail(400, 'Enter valid start and end times.');
  if (end <= start) fail(400, 'End time must be after start time.');
  return { day, startTime: clock(startTime), endTime: clock(endTime) };
}

function describeTime(value) {
  const time = minutes(value);
  if (time === null) return value;
  return (Math.floor(time / 60) % 12 || 12) + ':' + clock(value).slice(3) +
    (time < 720 ? ' a.m.' : ' p.m.');
}

function checkClashes(lesson, candidates) {
  const start = minutes(lesson.startTime);
  const end = minutes(lesson.endTime);
  for (const other of candidates) {
    // Older Monday breaks reserve the rest of the week while the saved
    // weekday rows are being completed. A completed week allows exceptions.
    if (other.day !== lesson.day && !needsBreakWeek(other)) continue;
    const otherStart = minutes(other.startTime);
    const otherEnd = minutes(other.endTime);
    const where = other.subject + ' in ' + className(other.class) + ' on ' + lesson.day;
    if (otherStart === null || otherEnd === null || otherEnd <= otherStart) {
      fail(409, 'Correct the invalid times for ' + where + ' before scheduling.');
    }
    if (start < otherEnd && end > otherStart) {
      const slot = where + ' from ' + describeTime(other.startTime) + ' to ' + describeTime(other.endTime);
      if (!lesson.activity && sameId(lesson.class, other.class) && isBreakEntry(other)) {
        fail(409, slot + ' is reserved. Choose a time outside the break.');
      }
      const reason = sameId(lesson.class, other.class)
        ? 'This class already has ' : 'This teacher is already teaching ';
      fail(409, reason + slot);
    }
  }
}

function isBreakEntry(entry) {
  return isBreak(entry.activity || (!entry.subjectId && entry.subject));
}

function needsBreakWeek(entry) {
  return entry.day === days[0] && !entry.breakWeekFilled && !entry.teacher && !entry.subjectId && isBreakEntry(entry);
}

// The query already limits candidates to this class and the applicable
// terms. A recurring break covers a term, but a term-only entry cannot
// satisfy a request to reserve the time in every term.
function planBreakWeek(lesson, candidates) {
  const missing = [];
  let mondayId;
  for (const day of days) {
    const target = { ...lesson, day };
    const periods = candidates.filter(item => item.day === day);
    const existing = periods.find(item =>
      (!item.term || sameId(item.term, lesson.term)) && !item.teacher && !item.subjectId &&
      (item.activity || item.subject || '').trim().replace(/\s+/g, ' ').toUpperCase() === lesson.activity &&
      clock(item.startTime) === lesson.startTime && clock(item.endTime) === lesson.endTime
    );
    checkClashes(target, periods.filter(item => item !== existing));
    if (!existing) missing.push(target);
    else if (day === lesson.day) mondayId = existing._id;
  }
  return { missing, mondayId };
}

function sortLessons(entries) {
  return entries.sort((a, b) =>
    days.indexOf(a.day) - days.indexOf(b.day) || minutes(a.startTime) - minutes(b.startTime)
  );
}

module.exports = {
  days, minutes, isBreak, isBreakEntry, needsBreakWeek, planBreakWeek,
  sameId, isId, fail, className, teachingMode, teachesInClass, assignedSubjects, validSubjectSelections,
  activityOptions, activityName, lessonActivity, lessonSubject, clock, period, checkClashes, sortLessons
};
