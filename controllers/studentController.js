const mongoose = require('mongoose');
const User = require('../models/User');
const Student = require('../models/Student');
const Class = require('../models/Class');
const Notification = require('../models/Notification');
const StudentAttendance = require('../models/StudentAttendance');
const FeedingFeeRecord = require('../models/FeedingFeeRecord');
const enrollmentController = require('./enrollmentController'); // Ensure cache clearing support
const { uploadStudentPhoto } = require('../services/studentPhotos');

const formatPhoneNumber = (phone) => {
  if (!phone) return phone;
  const trimmed = String(phone).trim();
  if (trimmed.length === 9 && !trimmed.startsWith('0')) {
    return '0' + trimmed;
  }
  return trimmed;
};

const getAcademicYearVariants = (value) => {
  const raw = String(value || '').trim();
  if (!raw) return [];

  const hyphenFormat = raw.replace(/\s+to\s+/i, '-');
  const textFormat = raw.replace(/\s*-\s*/g, ' to ');
  return [...new Set([raw, hyphenFormat, textFormat].filter(Boolean))];
};
// ✅ Admin-only: Admit/enroll student (multi-school aware)
exports.createStudent = async (req, res) => {
  let createdUserId = null;
  try {
    const {
      name,
      email,
      password,
      gender,
      dob,
      guardianPhone,
      guardianPhone2,
      guardianOccupation,
      classId,
      academicYear,
      religion,
      hometown,
      languageSpoken,
      fatherName,
      fatherOccupation,
      motherName,
      motherOccupation,
      admissionNumber: manualAdmissionNumber
    } = req.body;

    console.log('📥 Creating student with data:', req.body);

    const existingUser = await User.findOne({ email });
    if (existingUser) {
      console.warn('⚠️ Duplicate email attempt:', email);
      return res.status(400).json({ message: 'Email already exists' });
    }

    // Helper to format gender to Title Case (Male/Female)
    const formatGender = (g) => {
      if (!g || typeof g !== 'string') return 'Male';
      const lower = g.toLowerCase().trim();
      if (lower === 'female' || lower === 'girl' || lower === 'f') return 'Female';
      return 'Male';
    };

    const formattedGender = formatGender(gender);

    const user = new User({
      name,
      email,
      password,
      gender: formattedGender, // ✅ Pass validated gender to User
      role: 'student',
      school: req.user.school
    });
    await user.save();
    createdUserId = user._id;
    console.log('✅ Created user:', user._id);

    let admissionNumber = "";

    if (manualAdmissionNumber) {
      // Check for uniqueness. If duplicate, we gracefully leave it blank instead of rejecting completely.
      const existing = await Student.findOne({ school: req.user.school, admissionNumber: String(manualAdmissionNumber).trim() });
      if (!existing) {
        admissionNumber = String(manualAdmissionNumber).trim();
      }
    }

    const studentData = {
      user: user._id,
      admissionNumber,
      gender: formattedGender,
      dateOfBirth: dob,
      guardianPhone: formatPhoneNumber(guardianPhone),
      guardianPhone2: formatPhoneNumber(guardianPhone2),
      guardianOccupation,
      academicYear,
      religion,
      hometown,
      languageSpoken,
      fatherName,
      fatherOccupation,
      motherName,
      motherOccupation,
      school: req.user.school
    };

    if (classId) {
      const selectedClass = await Class.findOne({ _id: classId, school: req.user.school });
      if (!selectedClass) return res.status(404).json({ message: 'Class not found' });
      studentData.class = classId;
    }

    if (req.file) {
      try {
        Object.assign(studentData, await uploadStudentPhoto(req.file, req.user.school));
      } catch (uploadErr) {
        console.warn('⚠️ Profile picture upload failed:', uploadErr.message);
      }
    }

    const student = new Student(studentData);
    await student.save();
    console.log('✅ Student saved:', student._id);

    try {
      const admins = await User.find({ role: 'admin', school: req.user.school }).select('_id');
      const adminIds = admins.map(admin => admin._id);

      await Promise.all([
        Notification.create({
          sender: req.user._id,
          recipientUsers: [user._id],
          message: `🎉 Welcome ${name}! Your student account has been created.`,
          school: req.user.school,
          audience: 'specific'
        }),
        Notification.create({
          sender: req.user._id,
          recipientUsers: adminIds,
          message: `📢 New student "${name}" has been enrolled.`,
          school: req.user.school,
          audience: 'specific'
        }),
      ]);

      console.log('✅ Notifications sent');
    } catch (notifyErr) {
      console.warn('⚠️ Notification failed:', notifyErr.message);
    }

    try {
      if (enrollmentController.clearEnrollmentCache) {
        enrollmentController.clearEnrollmentCache(req.user.school);
      }
    } catch (cacheErr) {
      console.warn('⚠️ Failed to clear enrollment cache:', cacheErr.message);
    }

    res.status(201).json({ message: 'Student created successfully', student });

  } catch (err) {
    if (createdUserId) {
      await User.findByIdAndDelete(createdUserId).catch(e => console.error("Rollback failed for single student:", e));
    }
    console.error('❌ Error creating student:', err);
    res.status(500).json({ message: 'Error creating student', error: err.message });
  }
};

// ✅ View all students (optionally filtered by class, academicYear, search, and paginated)
const rosterStudent = student => {
  const row = student.toJSON?.() || student;
  return { ...row, name: row.user?.name || row.name || '' };
};

exports.getAllStudents = async (req, res) => {
  try {
    const filter = { school: req.user.school };
    if (req.query.excludeGraduated === 'true') filter.status = { $ne: 'graduated' };

    if (req.query.classId) filter.class = req.query.classId;
    if (req.query.academicYear) filter.academicYear = req.query.academicYear;

    // Handle search query
    if (req.query.search) {
      const searchRegex = new RegExp(req.query.search, 'i');
      const matchingUsers = await User.find({ school: req.user.school, name: searchRegex }).select('_id');
      const userIds = matchingUsers.map(u => u._id);

      filter.$or = [
        { admissionNumber: searchRegex },
        { user: { $in: userIds } }
      ];
    }

    // If pagination is explicitly requested
    if (req.query.page) {
      const page = parseInt(req.query.page, 10) || 1;
      const limit = parseInt(req.query.limit, 10) || 10;
      const skip = (page - 1) * limit;

      // Note: If an aggregation match filter includes ObjectIds, they must be cast properly.
      // But Mongoose handles basic filters well. Note: inside aggregate filter, $or needs care, but standard filters work.
      const matchFilter = { school: new mongoose.Types.ObjectId(req.user.school) };
      if (filter.status) matchFilter.status = filter.status;
      if (req.query.classId) matchFilter.class = new mongoose.Types.ObjectId(req.query.classId);
      if (req.query.academicYear) matchFilter.academicYear = req.query.academicYear;
      if (filter.$or) matchFilter.$or = filter.$or;

      const [students, totalStudents, statsData] = await Promise.all([
        Student.find(filter)
          .populate('user', 'name email')
          .populate('class', 'name displayName stream')
          .sort({ createdAt: -1, _id: -1 })
          .skip(skip)
          .limit(limit),
        Student.countDocuments(filter),
        Student.aggregate([
          { $match: matchFilter },
          { $group: { _id: "$gender", count: { $sum: 1 } } }
        ])
      ]);

      let maleCount = 0;
      let femaleCount = 0;
      statsData.forEach(stat => {
        if (stat._id === 'Male') maleCount = stat.count;
        if (stat._id === 'Female') femaleCount = stat.count;
      });

      return res.json({
        students: students.map(rosterStudent),
        totalStudents,
        maleCount,
        femaleCount,
        page,
        totalPages: Math.ceil(totalStudents / limit),
        limit
      });
    }

    // Default: return all students (backward compatibility)
    const students = await Student.find(filter)
      .populate('user', 'name email')
      .populate('class', 'name displayName stream')
      .sort({ 'user.name': 1 }); // Sort by user.name in ascending order

    res.json(students.map(rosterStudent));
  } catch (err) {
    console.error('❌ Error fetching students:', err);
    res.status(500).json({ message: 'Error fetching students', error: err.message });
  }
};


// ✅ Update student and linked user info
exports.updateStudent = async (req, res) => {
  const { id } = req.params;
  const {
    name,
    email,
    guardianPhone,
    guardianPhone2,
    guardianOccupation,
    gender,
    dob,
    classId,
    academicYear,
    religion,
    hometown,
    languageSpoken,
    fatherName,
    fatherOccupation,
    motherName,
    motherOccupation,
    // Admission Register Fields
    surname,
    otherNames,
    dateOfAdmission,
    lastSchoolAttended,
    dateOfLeaving,
    causeForLeaving,
    remarks,
    admissionNumber
  } = req.body;

  try {
    const student = await Student.findOne({ _id: id, school: req.user.school });
    if (!student) return res.status(404).json({ message: 'Student not found' });

    if (gender !== undefined) student.gender = gender;
    if (dob !== undefined) student.dateOfBirth = dob;
    if (guardianPhone !== undefined) student.guardianPhone = formatPhoneNumber(guardianPhone);
    if (guardianPhone2 !== undefined) student.guardianPhone2 = formatPhoneNumber(guardianPhone2);
    if (guardianOccupation !== undefined) student.guardianOccupation = guardianOccupation;
    if (academicYear !== undefined) student.academicYear = academicYear;
    if (religion !== undefined) student.religion = religion;
    if (hometown !== undefined) student.hometown = hometown;
    if (languageSpoken !== undefined) student.languageSpoken = languageSpoken;
    if (fatherName !== undefined) student.fatherName = fatherName;
    if (fatherOccupation !== undefined) student.fatherOccupation = fatherOccupation;
    if (motherName !== undefined) student.motherName = motherName;
    if (motherOccupation !== undefined) student.motherOccupation = motherOccupation;

    // Admission Register Fields
    if (surname !== undefined) student.surname = surname;
    if (otherNames !== undefined) student.otherNames = otherNames;
    if (dateOfAdmission !== undefined) student.dateOfAdmission = dateOfAdmission;
    if (lastSchoolAttended !== undefined) student.lastSchoolAttended = lastSchoolAttended;
    if (dateOfLeaving !== undefined) student.dateOfLeaving = dateOfLeaving;
    if (causeForLeaving !== undefined) student.causeForLeaving = causeForLeaving;
    if (remarks !== undefined) student.remarks = remarks;

    if (admissionNumber !== undefined) {
      const trimmedNo = String(admissionNumber).trim();
      if (trimmedNo !== "" && trimmedNo !== student.admissionNumber) {
        const existing = await Student.findOne({ school: req.user.school, admissionNumber: trimmedNo });
        if (existing && existing._id.toString() !== student._id.toString()) {
          return res.status(400).json({ message: 'Admission number already in use by another student' });
        }
      }
      student.admissionNumber = trimmedNo;
    }

    if (classId) {
      const selectedClass = await Class.findOne({ _id: classId, school: req.user.school });
      if (!selectedClass) return res.status(404).json({ message: 'Class not found' });
      student.class = classId;
    }

    if (req.file) {
      try {
        Object.assign(student, await uploadStudentPhoto(req.file, req.user.school));
      } catch (uploadErr) {
        console.warn('⚠️ Profile picture upload failed:', uploadErr.message);
      }
    }

    await student.save();

    const user = await User.findOne({ _id: student.user, school: req.user.school });
    if (user) {
      if (name !== undefined) user.name = name;
      if (email !== undefined) user.email = email;
      await user.save();
    }

    enrollmentController.clearEnrollmentCache(req.user.school);
    res.json({ message: 'Student updated successfully', student });
  } catch (err) {
    console.error('❌ Error updating student:', err);
    res.status(500).json({ message: 'Error updating student', error: err.message });
  }
};

// ✅ Delete student and linked user
exports.deleteStudent = async (req, res) => {
  const { id } = req.params;

  let session;
  try {
    session = await mongoose.startSession();
    session.startTransaction();

    // delete the student (scoped to school)
    const student = await Student.findOneAndDelete({ _id: id, school: req.user.school }).session(session);
    if (!student) {
      await session.abortTransaction();
      session.endSession();
      return res.status(404).json({ message: 'Student not found' });
    }

    // delete linked user
    const deletedUser = await User.findOneAndDelete({ _id: student.user, school: req.user.school }).session(session);

    // delete dependent feeding fee and attendance records (using the exact models your app uses)
    const feeDeleteRes = await FeedingFeeRecord.deleteMany({ student: student._id }).session(session);
    const attendanceDeleteRes = await StudentAttendance.deleteMany({ student: student._id }).session(session);

    await session.commitTransaction();
    session.endSession();

    console.info(`Deleted student ${student._id}. FeedingFeeRecords deleted: ${feeDeleteRes.deletedCount}. StudentAttendance deleted: ${attendanceDeleteRes.deletedCount}`);

    return res.json({
      message: 'Student deleted',
      studentId: student._id,
      userDeleted: !!deletedUser,
      deletedFeedingFees: feeDeleteRes.deletedCount,
      deletedAttendances: attendanceDeleteRes.deletedCount
    });
  } catch (err) {
    // Transaction failed or not supported: fallback best-effort
    console.error('Error deleting student (transaction attempt failed):', err);
    try {
      if (session) {
        try { await session.abortTransaction(); } catch (e) { /* ignore */ }
        session.endSession();
      }
    } catch (e) { /* ignore session cleanup errors */ }

    // Best-effort fallback (non-transactional)
    try {
      const student = await Student.findOneAndDelete({ _id: id, school: req.user.school });
      if (!student) return res.status(404).json({ message: 'Student not found (fallback attempt)' });

      const deletedUser = await User.findOneAndDelete({ _id: student.user, school: req.user.school });
      const feeDeleteRes = await FeedingFeeRecord.deleteMany({ student: student._id });
      const attendanceDeleteRes = await StudentAttendance.deleteMany({ student: student._id });

      console.info(`Fallback: Deleted student ${student._id}. FeedingFeeRecords deleted: ${feeDeleteRes.deletedCount}. StudentAttendance deleted: ${attendanceDeleteRes.deletedCount}`);

      return res.json({
        message: 'Student deleted (fallback)',
        studentId: student._id,
        userDeleted: !!deletedUser,
        deletedFeedingFees: feeDeleteRes.deletedCount,
        deletedAttendances: attendanceDeleteRes.deletedCount,
        note: 'Transaction failed; performed best-effort deletions.'
      });
    } catch (fallbackErr) {
      console.error('Fallback deletion also failed:', fallbackErr);
      return res.status(500).json({ message: 'Error deleting student', error: fallbackErr.message || err.message });
    }
  }
};

// ✅ Assign student to class
exports.assignStudentToClass = async (req, res) => {
  const { id } = req.params;
  const { classId } = req.body;

  try {
    const student = await Student.findOne({ _id: id, school: req.user.school });
    if (!student) return res.status(404).json({ message: 'Student not found' });

    const selectedClass = await Class.findOne({ _id: classId, school: req.user.school });
    if (!selectedClass) return res.status(404).json({ message: 'Class not found' });

    student.class = classId;
    await student.save();

    enrollmentController.clearEnrollmentCache(req.user.school);
    res.json({ message: 'Student assigned to class successfully', student });
  } catch (err) {
    console.error('❌ Error assigning class:', err);
    res.status(500).json({ message: 'Error assigning student to class', error: err.message });
  }
};
// ✅ Get students by classId
exports.getStudentsByClassId = async (req, res) => {
  try {
    const { classId } = req.params;
    const filter = {
      class: classId,
      school: req.user.school
    };

    if (req.query.academicYear) {
      filter.academicYear = { $in: getAcademicYearVariants(req.query.academicYear) };
    }

    const students = await Student.find(filter)
      .populate('user', 'name email')
      .populate('class', 'name')
      .sort({ 'user.name': 1 }); // Sort by user.name in ascending order

    res.status(200).json(students.map(rosterStudent));
  } catch (err) {
    console.error('❌ Error fetching students by class:', err);
    res.status(500).json({ message: 'Failed to fetch students by class', error: err.message });
  }
};
exports.getStudentByUserId = async (req, res) => {
  const { userId } = req.params;
  try {
    const student = await Student.findOne({ user: userId }).populate("class");
    if (!student) return res.status(404).json({ message: "Student not found" });
    res.json(student);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};
exports.getStudentById = async (req, res) => {
  try {
    const { id } = req.params;

    // Populate related user, class, and school data
    const student = await Student.findById(id)
      .populate("user", "name email profilePicture")
      .populate("class", "name")
      .populate("school", "name");

    if (!student) {
      return res.status(404).json({ message: "Student not found" });
    }

    // Format the response to include child name and related data
    const formatted = {
      _id: student._id,
      name: student.user?.name || "Unnamed Student",
      admissionNumber: student.admissionNumber,
      profilePicture: student.profilePicture || student.user?.profilePicture || "",
      profilePictureThumbnail: student.profilePictureThumbnail || "",
      email: student.user?.email || "",
      class: student.class?.name || "Unassigned",
      school: student.school?.name || "",
      academicYear: student.academicYear,
      gender: student.gender,
      guardianPhone: student.guardianPhone,
      guardianOccupation: student.guardianOccupation,
      religion: student.religion,
      hometown: student.hometown,
      languageSpoken: student.languageSpoken,
      fatherName: student.fatherName,
      fatherOccupation: student.fatherOccupation,
      motherName: student.motherName,
      motherOccupation: student.motherOccupation,
    };

    res.json(formatted);
  } catch (error) {
    console.error("❌ Error fetching student by ID:", error);
    res.status(500).json({
      message: "Failed to fetch student details",
      error: error.message,
    });
  }
};

// ✅ BULK Admit/enroll students
exports.bulkCreateStudents = async (req, res) => {
  try {
    const { students: studentList } = req.body;
    if (!Array.isArray(studentList) || studentList.length === 0) {
      return res.status(400).json({ message: 'No students provided for bulk enrollment' });
    }

    console.log(`📥 Bulk creating ${studentList.length} students`);

    const results = {
      success: [],
      errors: []
    };

    // Helper to format gender
    const formatGender = (g) => {
      if (!g || typeof g !== 'string') return 'Male';
      const lower = g.toLowerCase().trim();
      if (lower === 'female' || lower === 'girl' || lower === 'f') return 'Female';
      return 'Male';
    };

    // Admission numbers are no longer auto-generated.
    // We rely solely on the CSV provided data, leaving it blank if not provided or duplicate.

    // 1.5. Prepare Class mapping (Name -> ID) for easier lookup
    const allClasses = await Class.find({ school: req.user.school }).select('name _id displayName stream');
    const classMap = {};
    
    const addToMap = (str, id) => {
      if (!str) return;
      const lower = str.toLowerCase().trim();
      const normalized = lower.replace(/\s+/g, ' ');
      classMap[lower] = id;
      classMap[normalized] = id;
    };

    allClasses.forEach(c => {
      // Map both name (e.g. "BASIC 1") and displayName (e.g. "BASIC 1A")
      addToMap(c.name, c._id);
      addToMap(c.displayName, c._id);
      
      // Also handle "Name Stream" combinations if relevant
      if (c.name && c.stream) {
        addToMap(`${c.name} ${c.stream}`, c._id);
      }
    });

    // 2. Process each student
    for (const data of studentList) {
      const { 
        name, email, password, gender, dob, classId, className, academicYear, 
        guardianPhone, guardianPhone2, guardianOccupation, religion, hometown, 
        languageSpoken, fatherName, fatherOccupation, motherName, motherOccupation 
      } = data;

      let createdUserId = null;

      try {
        
        // Parse DD/MM/YYYY or DD-MM-YYYY dates
        let parsedDob = dob;
        if (parsedDob && typeof parsedDob === 'string') {
          const parts = parsedDob.split(/[-\/]/); 
          if (parts.length === 3 && parts[2].length === 4) {
               // Assuming DD/MM/YYYY
               parsedDob = new Date(`${parts[2]}-${parts[1]}-${parts[0]}`);
          }
        }
        // Validation basic
        if (!name || !email || !password || !className || !gender || !academicYear) {
          throw new Error(`Missing required fields (Name, Email, Password, Class, Gender, Academic Year) for student: ${name || 'Unknown'}`);
        }

        const existingUser = await User.findOne({ email });
        if (existingUser) {
          // Instead of throwing an error, we treat this as a BULK UPDATE for optional fields
          const studentProfile = await Student.findOne({ user: existingUser._id });
          if (!studentProfile) {
            throw new Error(`Email already exists for a non-student user: ${email}`);
          }

          // Phone number formatting
          let formattedPhone = formatPhoneNumber(guardianPhone);
          let formattedPhone2 = formatPhoneNumber(guardianPhone2);

          // Update only provided optional fields (Do NOT overwrite name, email, password, class, gender, academicYear)
          if (formattedPhone) studentProfile.guardianPhone = formattedPhone;
          if (formattedPhone2) studentProfile.guardianPhone2 = formattedPhone2;
          if (guardianOccupation) studentProfile.guardianOccupation = guardianOccupation;
          if (religion) studentProfile.religion = religion;
          if (hometown) studentProfile.hometown = hometown;
          if (languageSpoken) studentProfile.languageSpoken = languageSpoken;
          if (fatherName) studentProfile.fatherName = fatherName;
          if (fatherOccupation) studentProfile.fatherOccupation = fatherOccupation;
          if (motherName) studentProfile.motherName = motherName;
          if (motherOccupation) studentProfile.motherOccupation = motherOccupation;
          if (parsedDob) studentProfile.dateOfBirth = parsedDob;

          // Safely handle admission number (only if they don't have one)
          if (data.admissionNumber && !studentProfile.admissionNumber) {
            const trimmedNo = String(data.admissionNumber).trim();
            const existingNo = await Student.findOne({ school: req.user.school, admissionNumber: trimmedNo });
            if (!existingNo) {
              studentProfile.admissionNumber = trimmedNo;
            }
          }

          await studentProfile.save();
          results.success.push({ name: existingUser.name, email, admissionNumber: studentProfile.admissionNumber, updated: true });
          continue; // Skip the creation logic below and move to the next row!
        }

        // Admission Number Handling
        let studentAdmissionNumber = "";
        if (data.admissionNumber) {
          const trimmedNo = String(data.admissionNumber).trim();
          // Find if it exists
          const existingNo = await Student.findOne({ school: req.user.school, admissionNumber: trimmedNo });
          if (!existingNo) {
            studentAdmissionNumber = trimmedNo;
          } else {
            console.warn(`⚠️ Bulk Creation: Admission number ${trimmedNo} already in use. Proceeding with blank.`);
          }
        }

        const formattedGender = formatGender(gender);

        // Create User
        const user = new User({
          name,
          email,
          password: password || 'Student123!', // Default password if none provided
          gender: formattedGender,
          role: 'student',
          school: req.user.school
        });
        await user.save();
        createdUserId = user._id;

        // Removed buggy nextNum++ logic and unused admissionNumber local variable

        // Phone number formatting (Excel strips leading zeros from 10-digit numbers making them 9 digits)
        let formattedPhone = formatPhoneNumber(guardianPhone);
        let formattedPhone2 = formatPhoneNumber(guardianPhone2);

        // Create Student
        const studentData = {
          user: user._id,
          admissionNumber: studentAdmissionNumber,
          gender: formattedGender,
          dateOfBirth: parsedDob,
          guardianPhone: formattedPhone,
          guardianPhone2: formattedPhone2,
          guardianOccupation,
          academicYear,
          religion,
          hometown,
          languageSpoken,
          fatherName,
          fatherOccupation,
          motherName,
          motherOccupation,
          school: req.user.school
        };

        if (classId) {
          if (!allClasses.some(cls => String(cls._id) === String(classId))) {
            throw new Error('Class not found in your school.');
          }
          studentData.class = classId;
        } else if (className) {
          const lookupName = String(className).toLowerCase().trim();
          // Remove multiple internal spaces just in case (e.g. "BASIC   9" -> "basic 9")
          const normalizedLookup = lookupName.replace(/\s+/g, ' ');
          if (classMap[normalizedLookup]) {
            studentData.class = classMap[normalizedLookup];
          } else if (classMap[lookupName]) {
            studentData.class = classMap[lookupName];
          } else {
            throw new Error(`Class name "${className}" not found in your school. Please create it first or check spelling.`);
          }
        } else {
            throw new Error(`Class is required for student ${name}.`);
        }

        const student = new Student(studentData);
        await student.save();

        results.success.push({ name, email, admissionNumber: studentAdmissionNumber });

        // Optional: Single notifications for student (async non-blocking)
        Notification.create({
          sender: req.user._id,
          recipientUsers: [user._id],
          message: `🎉 Welcome ${name}! Your student account has been created.`,
          school: req.user.school,
          audience: 'specific'
        }).catch(err => console.warn('Individual student notification failed', err.message));

      } catch (err) {
        if (createdUserId) {
          await User.findByIdAndDelete(createdUserId).catch(e => console.error("Rollback failed:", e));
        }
        results.errors.push({ name: data.name || 'Unknown', email: data.email || 'N/A', message: err.message });
      }
    }

    // 3. Batch notification for Admin
    if (results.success.length > 0) {
      try {
        const admins = await User.find({ role: 'admin', school: req.user.school }).select('_id');
        const adminIds = admins.map(admin => admin._id);
        
        await Notification.create({
          sender: req.user._id,
          recipientUsers: adminIds,
          message: `📢 Bulk Enrollment Complete: ${results.success.length} students added.`,
          school: req.user.school,
          audience: 'specific'
        });

        if (enrollmentController.clearEnrollmentCache) {
          enrollmentController.clearEnrollmentCache(req.user.school);
        }
      } catch (postProcessErr) {
        console.warn('Post-bulk creation processing failed:', postProcessErr.message);
      }
    }

    res.status(201).json({
      message: `Processed ${studentList.length} students`,
      summary: {
        total: studentList.length,
        successCount: results.success.length,
        errorCount: results.errors.length
      },
      results
    });

  } catch (err) {
    console.error('❌ Error in bulkCreateStudents:', err);
    res.status(500).json({ message: 'Error in bulk student creation', error: err.message });
  }
};


// ✅ Delete all students in a specific class
exports.deleteStudentsByClass = async (req, res) => {
  try {
    const { classId } = req.params;
    const currentSchool = req.user.school;

    if (!classId) {
      return res.status(400).json({ message: 'Class ID is required' });
    }

    // 1. Find all students in this class for this school
    const students = await Student.find({ class: classId, school: currentSchool });
    
    if (students.length === 0) {
      return res.status(404).json({ message: 'No students found in this class' });
    }

    // Extract user IDs to delete their accounts
    const userIds = students.map(s => s.user).filter(id => id);
    const studentIds = students.map(s => s._id);

    // 2. Delete the associated User documents
    if (userIds.length > 0) {
      await User.deleteMany({ _id: { $in: userIds }, school: currentSchool });
    }

    // 3. Delete the Student documents
    await Student.deleteMany({ _id: { $in: studentIds }, school: currentSchool });

    res.status(200).json({
      success: true,
      message: `Successfully deleted ${students.length} students from the class.`,
      deletedCount: students.length
    });

  } catch (error) {
    console.error('❌ Error deleting students by class:', error);
    res.status(500).json({ message: 'Error deleting students', error: error.message });
  }
};

// ✅ Bulk upload profile pictures
exports.bulkUploadPictures = async (req, res) => {
  try {
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ message: 'No pictures provided for bulk upload' });
    }

    console.log(`📸 Bulk uploading ${req.files.length} pictures`);

    const results = {
      success: [],
      errors: []
    };

    // Prepare list of files
    for (const file of req.files) {
      const originalName = file.originalname;
      const fileNameWithoutExt = originalName.substring(0, originalName.lastIndexOf('.')).trim();
      
      if (!fileNameWithoutExt) {
        results.errors.push({ file: originalName, message: "Invalid filename" });
        continue;
      }

      // Try to match student by admission number or full name
      let student = await Student.findOne({ 
        school: req.user.school, 
        admissionNumber: fileNameWithoutExt 
      }).populate('user', 'name');

      if (!student) {
        // Fallback to name search
        const users = await User.find({ 
          school: req.user.school, 
          role: 'student', 
          name: new RegExp(`^${fileNameWithoutExt}$`, 'i') 
        });
        
        if (users.length === 1) {
          student = await Student.findOne({ school: req.user.school, user: users[0]._id }).populate('user', 'name');
        } else if (users.length > 1) {
          results.errors.push({ file: originalName, message: `Multiple students found with name "${fileNameWithoutExt}". Please use Admission Number instead.` });
          continue;
        }
      }

      if (!student) {
        results.errors.push({ file: originalName, message: `Student not found for identifier "${fileNameWithoutExt}"` });
        continue;
      }

      // Upload the picture
      try {
        Object.assign(student, await uploadStudentPhoto(file, req.user.school));
        await student.save();
        results.success.push({ 
          file: originalName, 
          name: student.user?.name || "Unknown", 
          admissionNumber: student.admissionNumber || "" 
        });
      } catch (uploadErr) {
        console.error(`Upload error for ${originalName}:`, uploadErr);
        results.errors.push({ file: originalName, message: "Failed to upload image to storage" });
      }
    }

    res.status(200).json({
      message: `Processed ${req.files.length} pictures`,
      summary: {
        total: req.files.length,
        successCount: results.success.length,
        errorCount: results.errors.length
      },
      results
    });

  } catch (err) {
    console.error('❌ Error in bulkUploadPictures:', err);
    res.status(500).json({ message: 'Error in bulk picture upload', error: err.message });
  }
};

