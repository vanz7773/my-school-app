const { Types } = require('mongoose');
const smsService = require('../services/smsService');
const SmsLog = require('../models/SmsLog');
const SchoolSmsSettings = require('../models/SchoolSmsSettings');
const Student = require('../models/Student');
const User = require('../models/User');
const NonTeachingStaff = require('../models/NonTeachingStaff');

const { collectParentPhonesFromStudents } = require('../services/studentSmsRecipients');

exports.getSettings = async (req, res) => {
  try {
    const settings = await smsService.getSchoolSettings(req.user.school);
    res.json({ success: true, settings });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.updateSettings = async (req, res) => {
  try {
    const { smsEnabled, senderId, autoTriggers } = req.body;
    const settings = await SchoolSmsSettings.findOneAndUpdate(
      { school: req.user.school },
      { smsEnabled, senderId, autoTriggers },
      { new: true, upsert: true }
    );
    res.json({ success: true, settings, message: 'Settings updated successfully' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.getBalance = async (req, res) => {
  try {
    if (req.user.role === 'superadmin') {
      // Superadmin sees the actual Arkesel master balance
      const balanceData = await smsService.checkBalance();
      res.json({ success: true, balance: balanceData });
    } else if (req.user.role === 'admin') {
      // Show only the units this school can currently use.
      const settings = await SchoolSmsSettings.findOne({ school: req.user.school });
      res.json({ 
        success: true, 
        balance: { balance: await smsService.getAvailableUnits(settings?.smsBalance) }
      });
    } else {
      return res.status(403).json({ message: 'Unauthorized' });
    }
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.getLogs = async (req, res) => {
  try {
    const { page = 1, limit = 50, messageType, status, search } = req.query;
    
    const query = { school: req.user.school };
    if (messageType) query.messageType = messageType;
    if (status) query.status = status;
    if (search) {
      query.$or = [
        { recipientPhone: new RegExp(search, 'i') },
        { message: new RegExp(search, 'i') }
      ];
    }

    const logs = await SmsLog.find(query)
      .sort({ sentAt: -1 })
      .skip((page - 1) * limit)
      .limit(parseInt(limit));

    const total = await SmsLog.countDocuments(query);

    res.json({
      success: true,
      logs: logs.map(log => ({ ...log.toObject(), canRetry: smsService.canRetryLog(log) })),
      totalPages: Math.ceil(total / limit),
      currentPage: parseInt(page),
      total
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.getNonTeachingStaff = async (req, res) => {
  try {
    const staff = await NonTeachingStaff.find({ school: req.user.school })
      .sort({ name: 1 })
      .lean();

    res.json({ success: true, staff });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.createNonTeachingStaff = async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const phone = String(req.body.phone || '').trim();
    const position = String(req.body.position || '').trim();

    if (!name || !phone) {
      return res.status(400).json({ message: 'Name and phone number are required' });
    }

    const staff = await NonTeachingStaff.create({
      school: req.user.school,
      name,
      phone,
      position,
    });

    res.status(201).json({ success: true, staff, message: 'Non-teaching staff added' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.updateNonTeachingStaff = async (req, res) => {
  try {
    const updates = {};
    if (req.body.name !== undefined) updates.name = String(req.body.name || '').trim();
    if (req.body.phone !== undefined) updates.phone = String(req.body.phone || '').trim();
    if (req.body.position !== undefined) updates.position = String(req.body.position || '').trim();

    if (!updates.name || !updates.phone) {
      return res.status(400).json({ message: 'Name and phone number are required' });
    }

    const staff = await NonTeachingStaff.findOneAndUpdate(
      { _id: req.params.id, school: req.user.school },
      updates,
      { new: true, runValidators: true }
    );

    if (!staff) {
      return res.status(404).json({ message: 'Non-teaching staff not found' });
    }

    res.json({ success: true, staff, message: 'Non-teaching staff updated' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.deleteNonTeachingStaff = async (req, res) => {
  try {
    const staff = await NonTeachingStaff.findOneAndDelete({
      _id: req.params.id,
      school: req.user.school,
    });

    if (!staff) {
      return res.status(404).json({ message: 'Non-teaching staff not found' });
    }

    res.json({ success: true, message: 'Non-teaching staff deleted' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.sendBulkSms = async (req, res) => {
  try {
    const { message, messageType, recipientType } = req.body;
    const recipientIds = Array.isArray(req.body.recipientIds) ? req.body.recipientIds : [];

    if (!message || !messageType || !recipientType) {
      return res.status(400).json({ message: 'Missing required fields' });
    }

    if (
      ['student_parents', 'individual_teacher', 'individual_non_teaching_staff', 'direct_phones'].includes(recipientType) &&
      recipientIds.length === 0
    ) {
      return res.status(400).json({ message: 'Please select at least one recipient' });
    }

    // Determine phone numbers
    let phones = [];
    if (recipientType === 'student_parents') {
      const students = await Student.find({
        _id: { $in: recipientIds },
        school: req.user.school
      }).select('guardianPhone guardianPhone2 parent parentIds');

      phones = await collectParentPhonesFromStudents(students, req.user.school);
    } else if (recipientType === 'all_parents') {
      const [parents, students] = await Promise.all([
        User.find({
          role: 'parent',
          school: req.user.school,
          isActive: { $ne: false }
        }).select('phone'),
        Student.find({
          school: req.user.school,
          status: { $ne: 'withdrawn' }
        }).select('_id guardianPhone guardianPhone2 parent parentIds')
      ]);

      parents.forEach(parent => {
        if (parent.phone) phones.push(parent.phone);
      });

      const studentParentPhones = await collectParentPhonesFromStudents(students, req.user.school);
      phones.push(...studentParentPhones);
    } else if (recipientType === 'teachers') {
      const Teacher = require('../models/Teacher');
      const teachers = await Teacher.find({ school: req.user.school }).select('phone telNo user').populate('user', 'phone');
      teachers.forEach(t => {
        if (t.phone) phones.push(t.phone);
        if (t.telNo) phones.push(t.telNo);
        if (t.user && t.user.phone) phones.push(t.user.phone);
      });
    } else if (recipientType === 'individual_teacher') {
      const Teacher = require('../models/Teacher');
      const teachers = await Teacher.find({ _id: { $in: recipientIds }, school: req.user.school }).select('phone telNo user').populate('user', 'phone');
      teachers.forEach(t => {
        if (t.phone) phones.push(t.phone);
        if (t.telNo) phones.push(t.telNo);
        if (t.user && t.user.phone) phones.push(t.user.phone);
      });
    } else if (recipientType === 'non_teaching_staff') {
      const staff = await NonTeachingStaff.find({ school: req.user.school }).select('phone');
      staff.forEach(s => {
        if (s.phone) phones.push(s.phone);
      });
    } else if (recipientType === 'individual_non_teaching_staff') {
      const staff = await NonTeachingStaff.find({
        _id: { $in: recipientIds },
        school: req.user.school
      }).select('phone');
      staff.forEach(s => {
        if (s.phone) phones.push(s.phone);
      });
    } else if (recipientType === 'direct_phones') {
      phones = recipientIds; // Assuming recipientIds is actually an array of phone numbers
    }

    // Filter out empties and clean
    phones = [...new Set(phones.filter(Boolean))];

    if (phones.length === 0) {
      return res.status(400).json({ message: 'No valid phone numbers found for selected recipients' });
    }

    const result = await smsService.sendSms({
      schoolId: req.user.school,
      bulkBatchId: new Types.ObjectId(),
      recipients: phones,
      message,
      messageType,
      bypassDuplicateCheck: true
    });

    res.json({
      success: true,
      result: {
        ...result,
        resolvedRecipientsCount: phones.length
      },
      message: 'Bulk SMS processed'
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.retryBulkSms = async (req, res) => {
  const school = req.user.school;
  if (!school || !/^[a-f0-9]{24}$/i.test(req.params.id)) {
    return res.status(400).json({ message: 'Invalid SMS log or school.' });
  }
  let claim;
  let submitted = false;
  try {
    const log = await SmsLog.findOne({ school, _id: req.params.id });
    if (!log) return res.status(404).json({ message: 'SMS log not found.' });
    if (!smsService.canRetryLog(log)) {
      return res.status(409).json({ message: 'This message is no longer available for retry.' });
    }

    const group = log.bulkBatchId ? { bulkBatchId: log.bulkBatchId } : { _id: log._id };
    const retryAttemptId = new Types.ObjectId();
    claim = { school, ...group, retryAttemptId, status: 'pending' };
    await SmsLog.updateMany({ school, ...group, status: 'failed' }, {
      $set: { status: 'pending', retryAttemptId }
    });
    const phones = await SmsLog.distinct('recipientPhone', claim);
    if (!phones.length) return res.status(409).json({ message: 'Another retry has already started.' });

    const sentPhones = await SmsLog.distinct('recipientPhone', {
      school, message: log.message, status: 'sent', recipientPhone: { $in: phones },
      sentAt: { $gte: log.sentAt }
    });
    if (sentPhones.length) {
      await SmsLog.updateMany({ ...claim, recipientPhone: { $in: sentPhones } }, {
        $set: { status: 'skipped', apiResponse: 'Already sent since the original attempt.' }
      });
    }
    const alreadySent = new Set(sentPhones);
    const recipients = phones.filter(phone => !alreadySent.has(phone));
    if (recipients.length) {
      submitted = true;
      await smsService.sendSms({ schoolId: school, recipients, message: log.message,
        messageType: log.messageType, bypassDuplicateCheck: true, retryClaim: claim });
    }
    res.json({ success: true, sent: recipients.length, skipped: sentPhones.length });
  } catch (error) {
    if (claim && !submitted) {
      await SmsLog.updateMany(claim, { $set: { status: 'failed' } }).catch(console.error);
    }
    res.status(500).json({ message: error.message });
  }
};

exports.sendSingleSms = async (req, res) => {
  try {
    const { phone, message, messageType } = req.body;
    if (!phone || !message) {
      return res.status(400).json({ message: 'Phone and message are required' });
    }

    const result = await smsService.sendSms({
      schoolId: req.user.school,
      recipients: [phone],
      message,
      messageType: messageType || 'custom',
      bypassDuplicateCheck: true
    });

    res.json({ success: true, result, message: 'SMS processed' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.triggerOverdueFeesSms = async (req, res) => {
  try {
    const { TermBill } = require('../models/allModels');
    const Term = require('../models/term');
    const User = require('../models/User');

    const today = new Date();
    const currentTerm = await Term.findOne({ 
      school: req.user.school,
      startDate: { $lte: today },
      endDate: { $gte: today }
    });

    if (!currentTerm) {
      return res.status(400).json({ success: false, message: 'No active term found to calculate overdue fees.' });
    }

    const overdueBills = await TermBill.find({
      school: req.user.school,
      term: currentTerm.term,
      academicYear: currentTerm.academicYear,
      balance: { $gt: 0 }
    }).populate({
      path: 'student',
      populate: { path: 'user' }
    });

    if (overdueBills.length === 0) {
      return res.status(400).json({ success: false, message: 'No students have overdue balances for the current term.' });
    }

    const phoneMessages = {};
    let totalMessagesQueued = 0;
    
    for (const bill of overdueBills) {
      if (!bill.student) continue;
      
      const studentData = await Student.findOne({ _id: bill.student._id, school: req.user.school }).populate('parent parentIds');
      if (!studentData) continue;

      const studentName = bill.student.user?.name || studentData.name || 'Student';
      const message = `Fee Reminder: ${studentName} has an outstanding balance of GHS ${bill.balance}. Please arrange payment.`;

      const phones = await collectParentPhonesFromStudents([studentData], req.user.school);

      for (const phone of phones) {
        if (!phoneMessages[phone]) phoneMessages[phone] = [];
        phoneMessages[phone].push(message);
        totalMessagesQueued++;
      }
    }

    let sentCount = 0;
    for (const [phone, msgs] of Object.entries(phoneMessages)) {
      const combinedMessage = msgs.join(' ');
      try {
        await smsService.sendSms({
          schoolId: req.user.school,
          recipients: [phone],
          message: combinedMessage,
          messageType: 'fees'
        });
        sentCount++;
      } catch(err) {
        console.error('Failed to send manual overdue SMS:', err.message);
      }
    }

    res.json({ success: true, message: `Overdue fees SMS sent successfully to ${sentCount} parents.` });

  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.triggerWeeklyDailyFeesSms = async (req, res) => {
  try {
    const { Payment } = require('../models/allModels');
    const User = require('../models/User');

    const today = new Date();
    const oneWeekAgo = new Date(today);
    oneWeekAgo.setDate(today.getDate() - 7);

    // Fetch daily variable payments for this week
    const recentPayments = await Payment.find({
      school: req.user.school,
      billingMode: 'daily-variable',
      paymentDate: { $gte: oneWeekAgo, $lte: today }
    }).populate({
      path: 'student',
      populate: { path: 'parent parentIds user' }
    });

    if (recentPayments.length === 0) {
      return res.status(400).json({ success: false, message: 'No daily school fee payments found for the past week.' });
    }

    const studentTotals = {};

    for (const payment of recentPayments) {
      if (!payment.student) continue;
      const studentId = String(payment.student._id);
      
      if (!studentTotals[studentId]) {
        studentTotals[studentId] = {
          student: payment.student,
          total: 0
        };
      }
      studentTotals[studentId].total += payment.amount;
    }

    const phoneMessages = {}; // Maps phone -> array of strings like "Alice (GHS 50)"
    let totalMessagesQueued = 0;

    for (const data of Object.values(studentTotals)) {
      if (data.total <= 0) continue;

      const studentName = data.student.user?.name || data.student.name || 'Student';
      const summaryText = `${studentName} (GHS ${data.total})`;

      const phones = await collectParentPhonesFromStudents([data.student], req.user.school);

      for (const phone of phones) {
        if (!phoneMessages[phone]) phoneMessages[phone] = [];
        phoneMessages[phone].push(summaryText);
        totalMessagesQueued++;
      }
    }

    if (totalMessagesQueued === 0) {
      return res.status(400).json({ success: false, message: 'No valid phone numbers found for the payments recorded this week.' });
    }

    let sentCount = 0;
    for (const [phone, summaries] of Object.entries(phoneMessages)) {
      const combinedMessage = `Weekly Fee Summary: ${summaries.join(', ')} paid towards daily school fees this week. Thank you!`;
      try {
        await smsService.sendSms({
          schoolId: req.user.school,
          recipients: [phone],
          message: combinedMessage,
          messageType: 'fees'
        });
        sentCount++;
      } catch(err) {
        console.error('Failed to send weekly daily fees SMS:', err.message);
      }
    }

    res.json({ success: true, message: `Weekly daily fees summary sent to ${sentCount} parents.` });

  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.processAllWeeklyDailyFeesSMS = async () => {
  console.log('CRON: Processing Weekly Daily School Fees SMS for all opted-in schools...');
  try {
    const { Payment } = require('../models/allModels');
    const User = require('../models/User');

    // 1. Find all schools with weeklyDailyFeesSummary enabled
    const settingsList = await SchoolSmsSettings.find({ 'autoTriggers.weeklyDailyFeesSummary': true });
    if (settingsList.length === 0) {
      console.log('CRON: No schools have Weekly Daily School Fees SMS enabled.');
      return;
    }

    const today = new Date();
    const oneWeekAgo = new Date(today);
    oneWeekAgo.setDate(today.getDate() - 7);

    for (const settings of settingsList) {
      if (!settings.smsEnabled) continue;
      const schoolId = settings.school;

      const recentPayments = await Payment.find({
        school: schoolId,
        billingMode: 'daily-variable',
        paymentDate: { $gte: oneWeekAgo, $lte: today }
      }).populate({
        path: 'student',
        populate: { path: 'parent parentIds user' }
      });

      if (recentPayments.length === 0) continue;

      const studentTotals = {};
      for (const payment of recentPayments) {
        if (!payment.student) continue;
        const studentId = String(payment.student._id);
        if (!studentTotals[studentId]) {
          studentTotals[studentId] = { student: payment.student, total: 0 };
        }
        studentTotals[studentId].total += payment.amount;
      }

      const phoneMessages = {};

      for (const data of Object.values(studentTotals)) {
        if (data.total <= 0) continue;

        const studentName = data.student.user?.name || data.student.name || 'Student';
        const summaryText = `${studentName} (GHS ${data.total})`;

        const phones = await collectParentPhonesFromStudents([data.student], schoolId);

        for (const phone of phones) {
          if (!phoneMessages[phone]) phoneMessages[phone] = [];
          phoneMessages[phone].push(summaryText);
        }
      }

      for (const [phone, summaries] of Object.entries(phoneMessages)) {
        const combinedMessage = `Weekly Fee Summary: ${summaries.join(', ')} paid towards daily school fees this week. Thank you!`;
        try {
          await smsService.sendSms({
            schoolId: schoolId,
            recipients: [phone],
            message: combinedMessage,
            messageType: 'fees'
          });
        } catch(err) {
          console.error(`CRON Failed to send weekly daily fees SMS for school ${schoolId}:`, err.message);
        }
      }
    }
    console.log('CRON: Weekly Daily School Fees SMS processing completed.');
  } catch (err) {
    console.error('CRON: Error processing Weekly Daily School Fees SMS:', err);
  }
};
