const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const express = require('express');
const jwt = require('jsonwebtoken');
const School = require('../models/School'), User = require('../models/User'), Teacher = require('../models/Teacher');
const Class = require('../models/Class'), Student = require('../models/Student'), Term = require('../models/term'), Subject = require('../models/Subject');
const Mock = require('../models/BeceMock'), Sheet = require('../models/BeceMockSheet'), Audit = require('../models/BeceMockAudit');
const router = require('../routes/beceMockRoutes');
const id = () => new mongoose.Types.ObjectId();
const uri = process.env.BECE_TEST_URI;
test('teacher-led BECE score entry on an isolated replica set', { skip: !uri, timeout: 120000 }, async t => {
 assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:27184\//);
 for (const name of ['log','warn','error']) t.mock.method(console,name,()=>{});
 process.env.JWT_SECRET='bece-local-test-only';
 await mongoose.connect(uri,{dbName:`bece_mock_test_${process.pid}_${Date.now()}`,autoIndex:false});
 let server;
 t.after(async()=>{if(server)await new Promise(resolve=>server.close(resolve));await mongoose.connection.dropDatabase();await mongoose.disconnect();});
 for(const model of [School,User,Teacher,Class,Student,Term,Subject,Mock,Sheet,Audit])await model.createCollection();
 await Promise.all([Mock,Sheet,Audit].map(model=>model.createIndexes()));
 const app=express();app.use(express.json());app.use('/api/bece-mocks',router);app.use((req,res)=>res.status(404).json({message:'Not found'}));
 server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
 const base=`http://127.0.0.1:${server.address().port}/api/bece-mocks`;
 const headers=user=>({'Content-Type':'application/json',...(user?{Authorization:`Bearer ${jwt.sign({id:String(user._id)},process.env.JWT_SECRET)}`}:{})});
 async function call(user,method,path,body,status=200){const response=await fetch(base+path,{method,headers:headers(user),...(body?{body:JSON.stringify(body)}:{})});const data=await response.json();assert.equal(response.status,status,JSON.stringify(data));return data;}
 const school=await School.create({name:'Basic 9 Test School',schoolType:'Government'}),other=await School.create({name:'Other School',schoolType:'Private'});
 async function user(role,schoolId=school._id){const value={_id:id(),school:schoolId,role,name:`${role} ${id()}`,email:`${id()}@test.invalid`,password:'unused',isActive:true};await User.collection.insertOne(value);return value;}
 const admin=await user('admin'),otherAdmin=await user('admin',other._id),parent=await user('parent');
 const subjects=await Subject.create(['ENGLISH LANGUAGE','MATHEMATICS','SOCIAL STUDIES','SCIENCE','FRENCH','COMPUTING','CREATIVE ARTS'].map(name=>({name})));
 const cls=await Class.create({school:school._id,name:'BASIC 9',stream:'A',subjects:subjects.map(subject=>subject._id)});
 const second=await Class.create({school:school._id,name:'BASIC 9',stream:'B',subjects:subjects.map(subject=>subject._id)});
 const lower=await Class.create({school:school._id,name:'BASIC 8',subjects:subjects.map(subject=>subject._id)});
 const teachers=[];
 for(const subject of subjects){const teacher=await user('teacher');await Teacher.create({user:teacher._id,school:school._id,assignedClasses:[cls._id,second._id,lower._id],subjects:[subject._id]});teachers.push(teacher);}
 const teacher=teachers[0],now=Date.now();
 const term=await Term.create({school:school._id,academicYear:'2026-2027',term:'Term 1',startDate:new Date(now-86400000*10),endDate:new Date(now+86400000*20),weekStartDate:new Date(now-86400000*10),weeks:6,weekNumber:1});
 async function pupil(classId,number,year='2026-2027'){const person=await user('student');return Student.create({school:school._id,user:person._id,class:classId,gender:'Male',academicYear:year,admissionNumber:number});}
 const pupils=[await pupil(cls._id,'01'),await pupil(cls._id,'02','2025 to 2026')],bPupil=await pupil(second._id,'B01');
 const coordinates=(index=0,mockNumber=1,classId=cls._id)=>({termId:String(term._id),mockNumber,classId:String(classId),subjectId:String(subjects[index]._id)});
 const path=(index=0,number=1,classId=cls._id)=>'/entry?'+new URLSearchParams(coordinates(index,number,classId));
 const marks=(index=0,score=90,revision=0,number=1,classId=cls._id,students=pupils)=>({...coordinates(index,number,classId),expectedRevision:revision,records:students.map(student=>({studentId:String(student._id),score}))});
 let mock;
 await t.test('teachers select term, class and subject without an administrator-created mock',async()=>{
  await call(null,'GET','/context',null,401);await call(parent,'GET','/context',null,403);
  const ctx=await call(teacher,'GET','/context');assert.equal(ctx.classes.length,2);assert.equal(ctx.classes.find(row=>row._id===String(cls._id)).subjects.length,1);
  assert.equal((await call(admin,'GET','/')).total,0);
  await call(admin,'POST','/',{mockNumber:1},404);
  await call(teacher,'GET','/unknown-endpoint',null,404);
  await call(teacher,'GET',path(0,1,lower._id),null,403);
  await call(teacher,'GET',path(1),null,403);
  const blank=await call(teacher,'GET',path());assert.equal(blank.exam._id,'');assert.equal(blank.records.length,2);assert.equal(blank.records[0].score,null);
  assert.equal(await Mock.countDocuments(),0);
  await call(teacher,'POST','/entry/marks',marks(0,null),400);assert.equal(await Mock.countDocuments(),0);
  const saved=await call(teacher,'POST','/entry/marks',marks());mock=saved.exam;
  assert.ok(mock._id);assert.equal(saved.revision,1);assert.equal(saved.records[0].grade,1);
  assert.equal(await Mock.countDocuments(),1);assert.equal((await Mock.findById(mock._id)).roster.length,3);
  assert.equal(await Audit.countDocuments({exam:mock._id,action:'mock.started_from_marks'}),1);
 });
 await t.test('retries, invalid marks, stale revisions and cross-school access are safe',async()=>{
  assert.equal((await call(teacher,'POST','/entry/marks',marks())).revision,1);
  await call(teacher,'POST','/entry/marks',marks(0,80),409);
  await call(teacher,'POST','/entry/marks',marks(0,101,1),400);
  await call(teacher,'POST','/entry/marks',{...marks(0,90,1),records:[{studentId:String(id()),score:90}]},400);
  await call(otherAdmin,'GET',`/${mock._id}/report`,null,404);
  await call(otherAdmin,'GET',path(),null,404);
  const zero=await call(teacher,'POST','/entry/marks',marks(0,0,1));assert.equal(zero.records[0].grade,9);
  await call(teacher,'POST','/entry/marks',marks(0,90,2));
  assert.equal((await Sheet.findOne({exam:mock._id,subject:subjects[0]._id,class:cls._id})).revision,3);
 });
 await t.test('each subject teacher contributes to the same mock and report cards aggregate automatically',async()=>{
  const pending=await call(teacher,'GET',`/${mock._id}/report?classId=${cls._id}`);assert.equal(pending.summary.pending,2);assert.equal(pending.students[0].aggregate,null);
  await call(admin,'PATCH',`/${mock._id}/status`,{status:'published'},409);
  const scores=[90,80,70,60,55,95,85];
  for(let index=0;index<subjects.length;index++){
    if(index)assert.equal((await call(teachers[index],'POST','/entry/marks',marks(index,scores[index]))).exam._id,mock._id);
    assert.equal((await call(teachers[index],'POST','/entry/marks',marks(index,scores[index],0,1,second._id,[bPupil]))).exam._id,mock._id);
  }
  assert.equal(await Mock.countDocuments(),1);
  const report=await call(teacher,'GET',`/${mock._id}/report?classId=${cls._id}`);assert.equal(report.summary.complete,2);assert.equal(report.students[0].aggregate,13);assert.equal(report.students[0].position,1);assert.equal(report.students[1].position,1);
  assert.equal(report.students[0].aggregateSubjects.includes(String(subjects[4]._id)),false);
  await call(teacher,'PATCH',`/${mock._id}/status`,{status:'published'},403);
  await call(admin,'PATCH',`/${mock._id}/status`,{status:'published'});
  await call(teacher,'POST','/entry/marks',marks(0,91,3),409);
  await call(admin,'PATCH',`/${mock._id}/status`,{status:'open'});
  await call(teacher,'POST','/entry/marks',marks(0,91,3));
 });
 await t.test('new mock selection starts independently and comparisons use the same student',async()=>{
  assert.equal((await call(teacher,'GET',path(0,2))).exam._id,'');
  const next=(await call(teacher,'POST','/entry/marks',marks(0,90,0,2))).exam;
  const report=await call(teacher,'GET',`/${next._id}/report?classId=${cls._id}`);assert.equal(report.students[0].aggregate,null);assert.equal(report.history.length,1);assert.equal(report.history[0].students[0].aggregate,13);
  assert.equal((await call(otherAdmin,'GET','/')).items.length,0);
 });
 await t.test('late students appear during entry without admin setup and previous class marks remain intact',async()=>{
  await Student.updateOne({_id:pupils[0]._id},{$set:{class:lower._id}});
  const late=await pupil(cls._id,'late');
  const preview=await call(teacher,'GET',path());assert.equal(preview.records.length,3);assert.equal((await Mock.findById(mock._id)).roster.length,3);
  const report=await call(teacher,'GET',`/${mock._id}/report?classId=${cls._id}`);
  const newcomer=report.students.find(row=>row.studentId===String(late._id));
  assert.ok(newcomer);assert.equal(newcomer.aggregate,null);
  assert.equal(report.students.length,3);
  const old=preview.records.find(row=>row.studentId===String(pupils[0]._id));assert.equal(old.score,91);
  await call(teacher,'POST','/entry/marks',{...marks(0,90,preview.revision),records:preview.records.map(row=>({studentId:row.studentId,score:row.studentId===String(late._id)?90:row.score}))});
  const stored=await Mock.findById(mock._id);assert.equal(stored.roster.length,4);assert.equal(String(stored.roster.find(row=>String(row.student)===String(pupils[0]._id)).class),String(cls._id));
  await call(admin,'PATCH',`/${mock._id}/status`,{status:'published'},409);
 });
 await t.test('simultaneous first subject saves join one mock and conflicting sheet edits are rejected',async()=>{
  const request=(actor,body)=>fetch(base+'/entry/marks',{method:'POST',headers:headers(actor),body:JSON.stringify(body)});
  const responses=await Promise.all([request(teacher,marks(0,90,0,3,cls._id,[pupils[1]])),request(teachers[3],marks(3,60,0,3,cls._id,[pupils[1]]))]);
  assert.deepEqual(responses.map(response=>response.status),[200,200]);
  const exam=await Mock.findOne({school:school._id,mockNumber:3});assert.equal(await Mock.countDocuments({school:school._id,mockNumber:3}),1);assert.equal(await Audit.countDocuments({exam:exam._id,action:'mock.started_from_marks'}),1);
  const conflicting=await Promise.all([request(teacher,marks(0,92,1,3,cls._id,[pupils[1]])),request(teacher,marks(0,93,1,3,cls._id,[pupils[1]]))]);
  assert.deepEqual(conflicting.map(response=>response.status).sort(),[200,409]);
  await call(teacher,'POST','/entry/marks',{...marks(0,90,0,4),records:[{studentId:String(id()),score:90}]},400);
  assert.equal(await Mock.countDocuments({school:school._id,mockNumber:4}),0);
 });
 await t.test('revoked subject access is rechecked on the direct entry endpoints',async()=>{
  await Teacher.updateOne({user:teacher._id,school:school._id},{$pull:{subjects:subjects[0]._id}});
  await call(teacher,'GET',path(),null,403);await call(teacher,'POST','/entry/marks',marks(),403);
 });
});
