const bands = Object.freeze([
  { min: 90, grade: 1, interpretation: 'Highest' }, { min: 80, grade: 2, interpretation: 'Higher' },
  { min: 70, grade: 3, interpretation: 'High' }, { min: 60, grade: 4, interpretation: 'High Average' },
  { min: 55, grade: 5, interpretation: 'Average' }, { min: 50, grade: 6, interpretation: 'Low Average' },
  { min: 45, grade: 7, interpretation: 'Low' }, { min: 40, grade: 8, interpretation: 'Lower' },
  { min: 0, grade: 9, interpretation: 'Lowest' }
]);
const coreKeys = ['english', 'mathematics', 'socialStudies', 'science'];
const normalize = value => String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
function coreKey(name) {
  const aliases = { ENGLISH: 'english', ENGLISHLANGUAGE: 'english', MATH: 'mathematics', MATHS: 'mathematics', MATHEMATICS: 'mathematics', SOCIAL: 'socialStudies', SOCIALSTUDIES: 'socialStudies', SCIENCE: 'science', INTEGRATEDSCIENCE: 'science', GENERALSCIENCE: 'science' };
  return aliases[normalize(name)] || null;
}
function isBasic9(name) {
  const value = String(name || '').trim().toUpperCase();
  return /^(?:BASIC|BS|B)\s*9(?:\s*[- ]?\s*[A-Z]+)?$/.test(value) || /^(?:JHS|JSS)\s*3(?:\s*[- ]?\s*[A-Z]+)?$/.test(value);
}
function scoreUnits(score) {
  if (score === null) return null;
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 100 || Math.abs(score * 100 - Math.round(score * 100)) > 1e-8) throw Object.assign(new Error('Scores must be numbers from 0 to 100 with at most two decimal places, or null for an unentered mark.'), { status: 400 });
  return Math.round(score * 100);
}
function gradeScore(score) {
  if (score === null || score === undefined) return { grade: null, interpretation: 'Pending' };
  scoreUnits(score);
  const band = bands.find(item => score >= item.min);
  return { grade: band.grade, interpretation: band.interpretation };
}
function studentResult(subjects) {
  const marked = subjects.filter(item => item.score !== null && item.score !== undefined);
  const scored = subjects.map(item => ({ ...item, ...gradeScore(item.score) }));
  const complete = scored.length >= 6 && marked.length === scored.length && coreKeys.every(key => scored.filter(item => item.coreKey === key).length === 1) && scored.filter(item => !item.coreKey).length >= 2;
  const cores = coreKeys.map(key => scored.find(item => item.coreKey === key));
  const others = scored.filter(item => !item.coreKey && item.grade !== null).sort((a, b) => a.grade - b.grade || b.score - a.score || a.name.localeCompare(b.name));
  const canAggregate = complete && cores.every(item => item?.grade !== null && item?.grade !== undefined) && others.length >= 2;
  const chosen = canAggregate ? [...cores, ...others.slice(0, 2)] : [];
  return { subjects: scored, complete, markedSubjects: marked.length, totalSubjects: subjects.length,
    average: marked.length ? Math.round(marked.reduce((sum, item) => sum + item.score, 0) / marked.length * 100) / 100 : null,
    aggregate: canAggregate ? chosen.reduce((sum, item) => sum + item.grade, 0) : null,
    aggregateSubjects: chosen.map(item => item.subjectId) };
}
module.exports = { bands, coreKeys, coreKey, isBasic9, scoreUnits, gradeScore, studentResult };
