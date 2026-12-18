const express = require('express');
const router = express.Router();
const { protect, restrictTo } = require('../middlewares/authMiddleware');
const {
  createClass,
  getAllClasses,
  deleteClass,
  updateClass,
  bulkAddSubjectsToClasses,
  assignClassTeacher,
  getTeacherClassesWithStudents,
  getTeacherClasses,
  mergeStreams
} = require('../controllers/classController');

// ---------------- Admin Routes ----------------
router.post('/merge-streams', protect, restrictTo('admin'), mergeStreams);
router.post('/', protect, restrictTo('admin'), createClass);
router.get('/', protect, restrictTo('admin'), getAllClasses);
router.patch('/bulk-subjects', protect, restrictTo('admin'), bulkAddSubjectsToClasses);
router.put('/:id', protect, restrictTo('admin'), updateClass);
router.delete('/:id', protect, restrictTo('admin'), deleteClass);

// Assigning a class teacher also grants access to active exam collections.
router.post('/:classId/assign-class-teacher', protect, restrictTo('admin'), assignClassTeacher);

// ---------------- Teacher Routes ----------------
// For assignments/homework: only return class _id and name
router.get('/teacher/:teacherId/classes', protect, restrictTo('teacher'), getTeacherClasses);



module.exports = router;
