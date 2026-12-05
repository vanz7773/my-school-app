const service = require('../services/beceMocks/service');
const wrap = fn => async (req, res) => {
  try { res.json({ success: true, ...await fn(req) }); }
  catch (error) { const status = error.status || (error.code === 11000 ? 409 : error.name === 'ValidationError' ? 400 : 500); console.error('BECE mock request failed:', error.message); res.status(status).json({ success: false, message: error.status ? error.message : status === 409 ? 'This mock number already exists for the academic year.' : status === 400 ? 'Invalid mock examination data.' : 'Unable to process the mock examination request.' }); }
};
exports.context = wrap(req => service.context(req.user));
exports.list = wrap(req => service.list(req.user, req.query));
exports.marks = wrap(req => service.marks(req.user, req.params.examId, req.query));
exports.saveMarks = wrap(req => service.saveMarks(req.user, req.params.examId, req.body));
exports.report = wrap(req => service.report(req.user, req.params.examId, req.query));
exports.status = wrap(req => service.setStatus(req.user, req.params.examId, req.body));
exports.syncRoster = wrap(req => service.syncRoster(req.user, req.params.examId));

exports.entry = wrap(req => service.entry(req.user, req.query));
exports.saveEntry = wrap(req => service.saveEntry(req.user, req.body));
