const mongoose = require('mongoose');

const timetableSchema = new mongoose.Schema({
  class: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Class',
    required: true
  },
  teacher: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  // Missing or null term denotes a recurring weekly lesson.
  term: { type: mongoose.Schema.Types.ObjectId, ref: 'Term', default: null },
  // Keep subject as the display label for existing timetable readers.
  activity: { type: String, maxlength: 60 },
  // Once a Monday break has been filled, keep later weekday exceptions.
  breakWeekFilled: Boolean,
  subjectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Subject' },
  subject: {
    type: String,
    required: true
  },
  day: {
    type: String,
    enum: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
    required: true
  },
  startTime: {
    type: String,
    required: true
  },
  endTime: {
    type: String,
    required: true
  },
  school: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'School',
    required: true
  }
}, { timestamps: true });

timetableSchema.index({ school: 1, class: 1, day: 1, term: 1 });
timetableSchema.index({ school: 1, teacher: 1, day: 1, term: 1 });

module.exports = mongoose.model('Timetable', timetableSchema);
