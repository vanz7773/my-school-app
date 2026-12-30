const User = require('../models/User');
const Teacher = require('../models/Teacher');
const Student = require('../models/Student');
const Notification = require('../models/Notification');
const Class = require('../models/Class');
const Subject = require('../models/Subject');
const AuditLog = require('../models/AuditLog');
const { validSubjectSelections, sameId } = require('../services/timetable');

const recordAudit = async (req, action, resourceType, resourceId, metadata = {}) => {
  try {
    if (!req.user?._id) return;
    await AuditLog.create({
      actor: req.user._id,
      school: req.user.school || null,
      action,
      resourceType,
      resourceId,
      metadata,
    });
  } catch (err) {
    console.error("Audit log write failed:", err.message);
  }
};

// ====================================================================================
//  CREATE TEACHER  (multi-class + multi-subject support)
// ====================================================================================
exports.createTeacher = async (req, res) => {
  try {
    const { name, email, password, gender, assignedClasses, subjects, phone, bio } = req.body;
    const currentSchool = req.user.school;

    if (!name || !email || !password) {
      return res.status(400).json({
        success: false,
        message: "Name, email, and password are required",
      });
    }

    // Check uniqueness on same school
    const existingUser = await User.findOne({ email, school: currentSchool });
    if (existingUser) {
      return res.status(400).json({
        success: false,
        message: "Email already exists in this school",
      });
    }

    // ---------------------------------------------
    // Validate assigned classes
    // ---------------------------------------------
    let classIds = [];
    let classDocs = [];

    if (Array.isArray(assignedClasses)) {
      classDocs = await Class.find({
        _id: { $in: assignedClasses },
        school: currentSchool,
      });

      if (classDocs.length !== assignedClasses.length) {
        return res.status(400).json({
          success: false,
          message: "One or more assigned classes are invalid or not in your school",
        });
      }

      classIds = assignedClasses;
    }

    // ---------------------------------------------
    // SUBJECT RESOLUTION (supports multi subjects)
    // ---------------------------------------------
    let subjectIds = [];

    const incomingSubjects = Array.isArray(subjects) ? subjects : (subjects ? [subjects] : []);

    for (let sub of incomingSubjects) {
      let subjDoc = null;

      // If direct ObjectId
      if (/^[0-9a-fA-F]{24}$/.test(sub)) {
        subjDoc = await Subject.findById(sub);
      }

      // Try match by name or alias
      if (!subjDoc) {
        const sName = sub.toString().trim().toUpperCase();
        subjDoc = await Subject.findOne({
          school: currentSchool,
          $or: [
            { name: sName },
            { shortName: sName },
            { aliases: sName }
          ]
        });
      }

      // Create new subject if not found
      if (!subjDoc) {
        const normalized = sub.toString().trim().toUpperCase();
        subjDoc = await Subject.create({
          school: currentSchool,
          name: normalized,
          shortName: normalized,
          aliases: []
        });
      }

      subjectIds.push(subjDoc._id);
    }

    // ---------------------------------------------
    const { timetableSubjects = [] } = req.body;
    if (!validSubjectSelections(timetableSubjects, classDocs, subjectIds)) {
      return res.status(400).json({ success: false, message: 'Check timetable subjects against the selected classes and subjects.' });
    }

    // Create User
    // ---------------------------------------------
    const user = new User({
      name,
      email,
      password,
      role: "teacher",
      gender: gender || null,
      school: currentSchool,
      audit: {
        createdBy: req.user._id,
        lastActionBy: req.user._id,
        lastActionAt: new Date(),
      },
    });
    await user.save();

    // ---------------------------------------------
    // Create Teacher Profile
    // ---------------------------------------------
    const teacher = new Teacher({
      user: user._id,
      assignedClasses: classIds,
      subjects: subjectIds,
      timetableSubjects,
      phone: phone || "",
      bio: bio || "",
      school: currentSchool,
    });
    await teacher.save();

    await recordAudit(req, "teacher.created", "Teacher", teacher._id, {
      teacherUserId: user._id,
      teacherName: name,
      email,
    });

    // Sync teacher to class teachers list
    if (classIds.length > 0) {
      await Class.updateMany(
        { _id: { $in: classIds }, school: currentSchool },
        { $addToSet: { teachers: user._id } }
      );
    }

    // Send notifications
    try {
      await Notification.create({
        sender: req.user._id,
        recipientUsers: [user._id],
        message: `🎉 Welcome ${name}! Your teacher account has been created.`,
        school: currentSchool,
        audience: 'specific'
      });

      const admins = await User.find({ role: "admin", school: currentSchool });
      if (admins.length > 0) {
        await Notification.create({
          sender: req.user._id,
          recipientUsers: admins.map(a => a._id),
          message: `📢 New teacher "${name}" has been added.`,
          school: currentSchool,
          audience: 'specific'
        });
      }
    } catch (err) {
      console.error("Notification send failed:", err);
    }

    const populatedTeacher = await Teacher.findById(teacher._id)
      .populate("user", "name email profilePicture")
      .populate("assignedClasses", "name")
      .populate("subjects", "name shortName")
      .lean();

    res.status(201).json({
      success: true,
      message: "Teacher created successfully",
      teacher: populatedTeacher
    });

  } catch (err) {
    console.error("Teacher creation error:", err);
    res.status(500).json({
      success: false,
      message: "Error creating teacher",
      error: err.message
    });
  }
};



// ====================================================================================
//  BULK CREATE TEACHERS
// ====================================================================================
exports.bulkCreateTeachers = async (req, res) => {
  try {
    const { teachers } = req.body;
    const currentSchool = req.user.school;

    if (!Array.isArray(teachers) || teachers.length === 0) {
      return res.status(400).json({ message: 'No teachers provided for bulk enrollment' });
    }

    const results = {
      errors: [],
    };
    let successCount = 0;
    let errorCount = 0;

    for (let i = 0; i < teachers.length; i++) {
      const t = teachers[i];
      try {
        if (!t.name || !t.email || !t.password) {
          throw new Error('Name, email, and password are required');
        }

        // Check if email already exists in the same school
        const existingUser = await User.findOne({ email: t.email.toLowerCase().trim(), school: currentSchool });
        if (existingUser) {
          throw new Error(`Email ${t.email} already exists`);
        }

        // Create User
        const user = new User({
          name: t.name,
          email: t.email.toLowerCase().trim(),
          password: t.password,
          role: "teacher",
          gender: t.gender || null,
          school: currentSchool,
          audit: {
            createdBy: req.user._id,
            lastActionBy: req.user._id,
            lastActionAt: new Date(),
          },
        });
        await user.save();

        // Create Teacher Profile
        const teacher = new Teacher({
          user: user._id,
          assignedClasses: [], // Not mandatory for bulk
          subjects: [], // Not mandatory for bulk
          phone: t.phone || "",
          bio: t.bio || "",
          school: currentSchool,
        });
        await teacher.save();

        await recordAudit(req, "teacher.created", "Teacher", teacher._id, {
          teacherUserId: user._id,
          teacherName: t.name,
          email: t.email,
          source: "bulk",
        });

        successCount++;
      } catch (error) {
        errorCount++;
        results.errors.push({
          row: i + 1,
          name: t.name || 'Unknown',
          email: t.email || 'Unknown',
          message: error.message
        });
      }
    }

    // Send a single notification if at least one teacher was created
    if (successCount > 0) {
      try {
        const admins = await User.find({ role: "admin", school: currentSchool });
        if (admins.length > 0) {
          await Notification.create({
            sender: req.user._id,
            recipientUsers: admins.map(a => a._id),
            message: `📢 ${successCount} new teachers were added via bulk upload.`,
            school: currentSchool,
            audience: 'specific'
          });
        }
      } catch (err) {
        console.error("Bulk upload admin notification failed:", err);
      }
    }

    res.status(200).json({
      success: true,
      summary: {
        successCount,
        errorCount,
        totalProcessed: teachers.length
      },
      results
    });

  } catch (err) {
    console.error('❌ Error in bulkCreateTeachers:', err);
    res.status(500).json({ message: 'Error in bulk teacher creation', error: err.message });
  }
};



// ====================================================================================
//  GET ALL TEACHERS
// ====================================================================================
exports.getAllTeachers = async (req, res) => {
  try {
    const teachers = await Teacher.find({ school: req.user.school })
      .populate("user", "name email gender profilePicture")
      .populate({
        path: "assignedClasses",
        select: "name stream displayName subjects classTeacher coClassTeacher",
        populate: { path: "subjects", select: "name code" }
      })
      .populate("subjects", "name shortName")
      .populate("school", "name schoolType lockedFeatures");

    const valid = teachers.filter(t => t.user != null);

    res.json({
      success: true,
      count: valid.length,
      teachers: valid
    });

  } catch (err) {
    console.error("Error fetching teachers:", err);
    res.status(500).json({
      success: false,
      message: "Error fetching teachers",
      error: err.message
    });
  }
};



// ====================================================================================
//  GET ONE TEACHER BY ID
// ====================================================================================
exports.getTeacherById = async (req, res) => {
  try {
    const teacher = await Teacher.findOne({
      _id: req.params.id,
      school: req.user.school
    })
      .populate("user", "name email role gender profilePicture")
      .populate({
        path: "assignedClasses",
        select: "name stream displayName subjects classTeacher coClassTeacher",
        populate: { path: "subjects", select: "name code" }
      })
      .populate("subjects", "name shortName")
      .populate("school", "name schoolType lockedFeatures");

    if (!teacher) {
      return res.status(404).json({
        success: false,
        message: "Teacher not found",
      });
    }

    res.json({ success: true, teacher });

  } catch (err) {
    console.error("Error fetching teacher:", err);
    res.status(500).json({
      success: false,
      message: "Error fetching teacher",
      error: err.message
    });
  }
};



// ====================================================================================
//  UPDATE TEACHER (multi-subject support)
// ====================================================================================
exports.updateTeacher = async (req, res) => {
  try {
    const { name, email, gender, phone, bio, assignedClasses, subjects, password } = req.body;
    const teacherId = req.params.id;
    const currentSchool = req.user.school;

    const teacher = await Teacher.findOne({ _id: teacherId, school: currentSchool });
    if (!teacher) return res.status(404).json({ success: false, message: "Teacher not found" });

    const user = await User.findOne({ _id: teacher.user, school: currentSchool });
    if (!user) return res.status(404).json({ success: false, message: "Linked user not found" });

    const nextClasses = Array.isArray(assignedClasses) ? assignedClasses : teacher.assignedClasses;
    const nextSubjects = subjects ? [].concat(subjects) : teacher.subjects;
    if (Array.isArray(assignedClasses) || req.body.timetableSubjects !== undefined) {
      const classDocs = await Class.find({ _id: { $in: nextClasses }, school: currentSchool }).select('subjects');
      if (classDocs.length !== nextClasses.length) {
        return res.status(400).json({ success: false, message: 'One or more assigned classes are invalid' });
      }
      if (req.body.timetableSubjects !== undefined) {
        if (!validSubjectSelections(req.body.timetableSubjects, classDocs, nextSubjects)) {
          return res.status(400).json({ success: false, message: 'Check timetable subjects against the selected classes and subjects.' });
        }
        teacher.timetableSubjects = req.body.timetableSubjects;
      }
    }
    // Clients that only know about the original lists must preserve any narrower assignment.
    if (req.body.timetableSubjects === undefined && (assignedClasses || subjects)) {
      teacher.timetableSubjects = teacher.timetableSubjects
        .filter(row => nextClasses.some(id => sameId(row.class, id)))
        .map(row => ({ class: row.class, subjects: row.subjects.filter(id => nextSubjects.some(sub => sameId(id, sub))) }));
    }

    // Update user fields
    if (name) user.name = name;
    if (email) user.email = email;
    if (gender) user.gender = gender;
    const nextPassword = password !== undefined ? String(password).trim() : "";
    if (nextPassword) {
      if (nextPassword.length < 6) {
        return res.status(400).json({
          success: false,
          message: "Password must be at least 6 characters",
        });
      }
      user.password = nextPassword;
    }
    user.audit = {
      ...(user.audit?.toObject ? user.audit.toObject() : user.audit || {}),
      updatedBy: req.user._id,
      lastActionBy: req.user._id,
      lastActionAt: new Date(),
    };
    await user.save();

    // Update teacher fields
    if (phone) teacher.phone = phone;

    // Update government particulars
    const govFields = [
      'staffId', 'regNo', 'academicQualification', 'professional',
      'classTaught', 'presentRank', 'datePromotedToPresentRank',
      'dateOfFirstAppointment', 'yearOfCertification', 'dateOfBirth',
      'sex', 'placeOfBirth', 'nationality', 'residentialAddress',
      'institutionAttended', 'teachingExperience', 'previousSchoolTaught',
      'bank', 'bankAccount', 'datePostedToPresentStation',
      'expectedDateOfRetirement', 'telNo', 'religiousDenomination',
      'maritalStatus', 'languageSpoken', 'nextOfKin', 'rank',
      'ssnitNumber', 'tinNumber', 'digitalAddress', 'hometown',
      'district', 'region', 'ghanaCard', 'ntcNumber'
    ];

    const dateFields = [
      'datePromotedToPresentRank', 'dateOfFirstAppointment', 'dateOfBirth',
      'datePostedToPresentStation', 'expectedDateOfRetirement'
    ];

    govFields.forEach(field => {
      if (req.body[field] !== undefined) {
        let val = req.body[field];
        if (dateFields.includes(field) && val === "") {
          val = null;
        }
        teacher[field] = val;
      }
    });

    // Update subjects
    if (subjects) {
      teacher.subjects = Array.isArray(subjects) ? subjects : [subjects];
    }

    // Update assigned classes (sync Class.teachers)
    if (Array.isArray(assignedClasses)) {
      const prevClasses = teacher.assignedClasses.map(id => id.toString());
      const newClasses = assignedClasses;

      const removed = prevClasses.filter(id => !newClasses.includes(id));
      const added = newClasses.filter(id => !prevClasses.includes(id));

      if (removed.length > 0) {
        await Class.updateMany(
          { _id: { $in: removed }, school: currentSchool },
          { $pull: { teachers: user._id } }
        );
      }

      if (added.length > 0) {
        await Class.updateMany(
          { _id: { $in: added }, school: currentSchool },
          { $addToSet: { teachers: user._id } }
        );
      }

      teacher.assignedClasses = newClasses;
    }

    await teacher.save();

    await recordAudit(req, "teacher.updated", "Teacher", teacher._id, {
      teacherUserId: user._id,
      teacherName: user.name,
      email: user.email,
    });

    const populatedTeacher = await Teacher.findById(teacher._id)
      .populate("subjects", "name shortName");

    res.json({
      success: true,
      message: "Teacher updated successfully",
      teacher: {
        ...populatedTeacher.toObject(),
        user: {
          _id: user._id,
          name: user.name,
          email: user.email
        }
      }
    });

  } catch (err) {
    console.error("Teacher update error:", err);
    let message = "Error updating teacher";

    // 🛡️ Format Mongoose Validation/Cast Errors
    if (err.name === 'ValidationError') {
      message = Object.values(err.errors).map(val => val.message).join(', ');
    } else if (err.name === 'CastError') {
      message = `Invalid value for ${err.path}`;
    }

    res.status(400).json({
      success: false,
      message,
      error: err.message
    });
  }
};



// ====================================================================================
//  UPDATE LOGGED-IN TEACHER'S PROFILE
// ====================================================================================
exports.updateMyProfile = async (req, res) => {
  try {
    const userId = req.user._id;
    const currentSchool = req.user.school;

    const teacher = await Teacher.findOne({ user: userId, school: currentSchool });
    if (!teacher) {
      return res.status(404).json({
        success: false,
        message: "Teacher profile not found"
      });
    }

    // List of fields teachers are allowed to update themselves
    const allowedFields = [
      'phone', 'ghanaCard', 'ntcNumber', 'staffId', 'regNo', 'academicQualification', 'professional',
      'classTaught', 'presentRank', 'datePromotedToPresentRank',
      'dateOfFirstAppointment', 'yearOfCertification', 'dateOfBirth',
      'sex', 'placeOfBirth', 'nationality', 'residentialAddress',
      'institutionAttended', 'teachingExperience', 'previousSchoolTaught',
      'bank', 'bankAccount', 'datePostedToPresentStation',
      'expectedDateOfRetirement', 'telNo', 'religiousDenomination',
      'maritalStatus', 'languageSpoken', 'nextOfKin', 'rank',
      'ssnitNumber', 'tinNumber', 'digitalAddress', 'hometown',
      'district', 'region', 'ghanaCard', 'ntcNumber'
    ];

    const dateFields = [
      'datePromotedToPresentRank', 'dateOfFirstAppointment', 'dateOfBirth',
      'datePostedToPresentStation', 'expectedDateOfRetirement'
    ];

    allowedFields.forEach(field => {
      if (req.body[field] !== undefined) {
        let val = req.body[field];
        // 🛡️ Prevent Mongoose Date casting error for empty strings
        if (dateFields.includes(field) && val === "") {
          val = null;
        }
        teacher[field] = val;
      }
    });

    await teacher.save();

    res.json({
      success: true,
      message: "Profile updated successfully",
      teacher
    });

  } catch (err) {
    console.error("Profile update error:", err);
    let message = "Error updating profile";

    // 🛡️ Format Mongoose Validation/Cast Errors
    if (err.name === 'ValidationError') {
      message = Object.values(err.errors).map(val => val.message).join(', ');
    } else if (err.name === 'CastError') {
      message = `Invalid value for ${err.path}`;
    }

    res.status(400).json({
      success: false,
      message: message || err.message,
      error: err.message
    });
  }
};



// ====================================================================================
//  DELETE TEACHER
// ====================================================================================
exports.deleteTeacher = async (req, res) => {
  try {
    const teacher = await Teacher.findOne({
      _id: req.params.id,
      school: req.user.school,
    });

    if (!teacher) {
      return res.status(404).json({
        success: false,
        message: "Teacher not found",
      });
    }

    const linkedUser = await User.findById(teacher.user).select("name email");
    await User.findByIdAndDelete(teacher.user);
    await Teacher.findByIdAndDelete(req.params.id);

    await recordAudit(req, "teacher.deleted", "Teacher", teacher._id, {
      teacherUserId: teacher.user,
      teacherName: linkedUser?.name || null,
      email: linkedUser?.email || null,
    });

    res.json({
      success: true,
      message: "Teacher and user account deleted successfully"
    });

  } catch (err) {
    console.error("Error deleting teacher:", err);
    res.status(500).json({
      success: false,
      message: "Error deleting teacher",
      error: err.message
    });
  }
};



// ====================================================================================
//  GET TEACHER STUDENTS
// ====================================================================================
exports.getMyStudents = async (req, res) => {
  try {
    const teacher = await Teacher.findOne({
      user: req.user._id,
      school: req.user.school
    });

    if (!teacher) {
      return res.status(404).json({
        success: false,
        message: "Teacher profile not found"
      });
    }

    const students = await Student.find({
      class: { $in: teacher.assignedClasses },
      school: req.user.school
    })
      .populate("user", "name email profilePicture")
      .populate("class", "name");

    res.json({
      success: true,
      assignedClasses: teacher.assignedClasses,
      totalStudents: students.length,
      students,
    });

  } catch (err) {
    console.error("Error fetching students:", err);
    res.status(500).json({
      success: false,
      message: "Error fetching students",
      error: err.message
    });
  }
};



// ====================================================================================
//  GET LOGGED-IN TEACHER'S PROFILE
// ====================================================================================
exports.getMyProfile = async (req, res) => {
  try {
    const userId = req.user._id;
    const currentSchool = req.user.school;

    const teacher = await Teacher.findOne({ user: userId, school: currentSchool })
      .populate({
        path: "assignedClasses",
        select: "name stream displayName subjects classTeacher coClassTeacher",
        populate: { path: "subjects", select: "name code" }
      })
      .populate("subjects", "name shortName")
      .populate("school", "name schoolType lockedFeatures")
      .populate("user", "name email role gender profilePicture");

    if (!teacher) {
      return res.status(404).json({
        success: false,
        message: "Teacher profile not found"
      });
    }

    res.json({ success: true, teacher });

  } catch (err) {
    console.error("Error fetching my profile:", err);
    res.status(500).json({
      success: false,
      message: "Error fetching my profile",
      error: err.message
    });
  }
};



// ====================================================================================
//  GET TEACHER BY USER ID
// ====================================================================================
exports.getTeacherByUser = async (req, res) => {
  try {
    const teacher = await Teacher.findOne({ user: req.params.userId })
      .populate({
        path: "assignedClasses",
        select: "name stream displayName subjects classTeacher coClassTeacher",
        populate: { path: "subjects", select: "name code" }
      })
      .populate("subjects", "name shortName")
      .populate("school", "name schoolType lockedFeatures")
      .populate("user", "name email role gender profilePicture");

    if (!teacher) {
      return res.status(404).json({
        success: false,
        message: "Teacher not found"
      });
    }

    res.json({ success: true, teacher });

  } catch (err) {
    console.error("Error fetching teacher by user:", err);
    res.status(500).json({
      success: false,
      message: "Error fetching teacher by user",
      error: err.message
    });
  }
};



// ====================================================================================
//  GET CLASSES WHERE TEACHER IS CLASS TEACHER
// ====================================================================================
exports.getTeacherClasses = async (req, res) => {
  try {
    const { teacherId } = req.params;
    if (!teacherId) {
      return res.status(400).json({
        success: false,
        message: "teacherId is required"
      });
    }

    const teacher = await Teacher.findById(teacherId).populate("user", "_id");
    if (!teacher) {
      return res.status(404).json({
        success: false,
        message: "Teacher not found"
      });
    }

    const assigned = await Class.find({
      $or: [
        { classTeacher: teacher.user._id },
        { coClassTeacher: teacher.user._id }
      ]
    })
      .select("name classTeacher coClassTeacher classDisplayName displayName stream subjects")
      .populate("subjects", "name code");

    res.json({
      success: true,
      totalClasses: assigned.length,
      classes: assigned
    });

  } catch (err) {
    console.error("Error fetching teacher classes:", err);
    res.status(500).json({
      success: false,
      message: "Error fetching teacher classes",
      error: err.message
    });
  }
};
