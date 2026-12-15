const Student = require('../../models/Student');
const School = require('../../models/School');
const { TermBill } = require('../../models/allModels');
const { getEffectivePermissions } = require('../../middlewares/permissionMiddleware');
const { getBillOutstandingBalance } = require('../../utils/termBillBalance');

function period(term, academicYear) {
  const year = String(academicYear).match(/^\s*(\d{4})/);
  const number = String(term).match(/^\s*(?:term\s*)?([1-3])\s*$/i);
  return year && number ? Number(year[1]) * 10 + Number(number[1]) : null;
}

async function attachFeeArrears(user, exam, students, { includeNextTerm = false } = {}) {
  if (!students.length || (user.role === 'admin' && !getEffectivePermissions(user).canViewFees)) return;
  const school = await School.findById(user.school).select('name schoolType').lean();
  if (school?.name?.trim().replace(/\s+/g, ' ').toLowerCase() !== 'mega serene international school' || school.schoolType === 'Government') return;
  const cutoff = period(exam.termName, exam.academicYear);
  if (cutoff === null) return;

  const roster = await Student.find({ school: user.school, _id: { $in: students.map(student => student.studentId) } })
    .select('isExemptFromTermFees').lean();
  const feeStatus = new Map(roster.map(student => [String(student._id), student.isExemptFromTermFees === true]));
  const liableIds = roster.filter(student => !student.isExemptFromTermFees).map(student => student._id);
  const bills = await TermBill.find({ school: user.school, student: { $in: liableIds } })
    .select('student term academicYear totalAmount totalPaid balance billingMode payments.amount')
    .sort({ updatedAt: -1, _id: -1 })
    .lean();

  const nextTerm = cutoff % 10 === 3 ? cutoff + 8 : cutoff + 1;
  const nextTermFees = new Map();
  const currentTermFees = new Map();
  const seen = new Set();
  const itemsByStudent = new Map();
  for (const bill of bills) {
    const order = period(bill.term, bill.academicYear);
    if (order === null || (order > cutoff && !(includeNextTerm && order === nextTerm))) continue;
    const studentId = String(bill.student);
    const key = `${studentId}:${order}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const fixedFeePesewas = bill.billingMode !== 'daily-variable' && Number.isFinite(bill.totalAmount) && bill.totalAmount >= 0
      ? Math.round(bill.totalAmount * 100)
      : undefined;
    if (order === nextTerm) {
      if (fixedFeePesewas !== undefined) nextTermFees.set(studentId, fixedFeePesewas);
      continue;
    }
    if (includeNextTerm && order === cutoff && fixedFeePesewas !== undefined) {
      currentTermFees.set(studentId, fixedFeePesewas);
    }
    const amountPesewas = Math.round(getBillOutstandingBalance(bill) * 100);
    if (amountPesewas <= 0) continue;
    const items = itemsByStudent.get(studentId) ?? [];
    items.push({ term: bill.term, academicYear: bill.academicYear, amountPesewas });
    itemsByStudent.set(studentId, items);
  }
  for (const student of students) {
    const exempt = feeStatus.get(String(student.studentId));
    if (exempt === undefined) continue;
    student.schoolFeesExempt = exempt;
    const nextTermFee = nextTermFees.get(String(student.studentId)) ?? currentTermFees.get(String(student.studentId));
    if (!exempt && nextTermFee !== undefined) student.nextTermFeePesewas = nextTermFee;
    const items = exempt ? [] : itemsByStudent.get(String(student.studentId)) ?? [];
    items.sort((left, right) => period(left.term, left.academicYear) - period(right.term, right.academicYear));
    student.schoolFeesArrears = items;
    student.schoolFeesArrearsPesewas = items.reduce((total, item) => total + item.amountPesewas, 0);
  }
}

module.exports = { attachFeeArrears };
