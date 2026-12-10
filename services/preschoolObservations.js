const mongoose = require('mongoose');
const Class = require('../models/Class');
const { getTermStudents } = require('./sbaReportHistory');

const schema = new mongoose.Schema({
  _id: String,
  school: mongoose.Schema.Types.ObjectId,
  class: mongoose.Schema.Types.ObjectId,
  term: mongoose.Schema.Types.ObjectId,
  student: mongoose.Schema.Types.ObjectId,
  observations: [{ _id: false, rating: String, remark: String }],
}, { timestamps: true });
schema.index({ school: 1, class: 1, term: 1 });
const Observation = mongoose.model('PreschoolObservation', schema);
const ratings = ['excellent', 'veryGood', 'good', 'average', 'fair'];
const isPreschool = name => /^(?:creche|(?:nursery|kg)\s*[12])(?:\s*[- ]?\s*[a-z])?$/i.test(
  String(name ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim()
);
const isClassTeacher = (user, cls) => user.role === 'teacher' &&
  String(cls?.classTeacher?._id || cls?.classTeacher || '') === String(user._id);

async function readObservations(schoolId, classId, termId) {
  const records = await Observation.find({ school: schoolId, class: classId, term: termId })
    .select('student observations').lean();
  return new Map(records.map(record => [String(record.student), record.observations]));
}

async function saveObservations(req, res) {
  try {
    const { classId, termId, studentId, observations } = req.body || {};
    const schoolId = req.user.school?._id || req.user.school;
    if (!schoolId || ![classId, termId, studentId].every(id => typeof id === 'string' && /^[a-f0-9]{24}$/i.test(id))) {
      return res.status(400).json({ message: 'Select a valid class, term, and student.' });
    }
    const cls = await Class.findOne({ _id: classId, school: schoolId }).select('name displayName classTeacher').lean();
    if (!isClassTeacher(req.user, cls) || ![cls.name, cls.displayName].some(isPreschool)) {
      return res.status(403).json({ message: 'Only the assigned preschool class teacher can save observations.' });
    }
    if (!Array.isArray(observations) || observations.length !== 9 || observations.some(row =>
      !row || (row.rating !== '' && !ratings.includes(row.rating)) ||
      typeof row.remark !== 'string' || row.remark.length > 80)) {
      return res.status(400).json({ message: 'Provide a valid rating and up to 80 remark characters for each observation.' });
    }
    const students = await getTermStudents({ schoolId, classId, termId });
    if (!students.some(student => String(student._id) === studentId)) {
      return res.status(404).json({ message: 'Student not found for this class and term.' });
    }
    const values = observations.map(({ rating, remark }) => ({ rating, remark: remark.trim() }));
    await Observation.updateOne(
      { _id: [schoolId, classId, termId, studentId].join(':') },
      { $set: { school: schoolId, class: classId, term: termId, student: studentId, observations: values } },
      { upsert: true }
    );
    return res.json({ success: true });
  } catch (error) {
    if (error.statusCode === 404) return res.status(404).json({ message: error.message });
    console.error('Unable to save preschool observations:', error.message);
    return res.status(500).json({ message: 'Unable to save observations. Please try again.' });
  }
}

module.exports = { isPreschool, isClassTeacher, readObservations, saveObservations };
