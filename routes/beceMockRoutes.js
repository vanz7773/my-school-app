const router = require('express').Router();
const { protect, restrictTo } = require('../middlewares/authMiddleware');
const c = require('../controllers/beceMockController');
router.use(protect, restrictTo('admin', 'teacher'));
router.get('/context', c.context);
router.get('/', c.list);
router.get('/entry', c.entry);
router.post('/entry/marks', c.saveEntry);
router.get('/:examId/marks', c.marks);
router.post('/:examId/marks', c.saveMarks);
router.get('/:examId/report', c.report);
// Restrict actual administrative operations, not unmatched teacher URLs.
router.patch('/:examId/status', restrictTo('admin'), c.status);
router.post('/:examId/roster', restrictTo('admin'), c.syncRoster);
module.exports = router;
