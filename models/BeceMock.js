const mongoose = require('mongoose');
const ref = model => ({ type: mongoose.Schema.Types.ObjectId, ref: model, required: true });
const schema = new mongoose.Schema({
  school: ref('School'), name: { type: String, required: true, maxlength: 100 }, mockNumber: { type: Number, min: 1, max: 100, required: true },
  academicYear: { type: String, required: true }, term: ref('Term'), termName: String, examDate: { type: Date, required: true },
  classes: [{ _id: false, class: ref('Class'), name: String, subjects: [{ _id: false, subject: ref('Subject'), name: String, coreKey: { type: String, default: null } }] }],
  roster: [{ _id: false, student: ref('Student'), class: ref('Class'), name: String, admissionNumber: String }],
  gradingVersion: { type: String, default: 'school-bece-90-v1', immutable: true },
  status: { type: String, enum: ['open', 'published'], default: 'open' }, createdBy: ref('User'),
  publishedAt: Date, publishedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }, revision: { type: Number, default: 0 }
}, { timestamps: true });
schema.index({ school: 1, academicYear: 1, mockNumber: 1 }, { unique: true });
schema.index({ school: 1, 'classes.class': 1, examDate: -1 });
module.exports = mongoose.model('BeceMock', schema);
