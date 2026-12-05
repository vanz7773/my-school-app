const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const express = require('express');
const jwt = require('jsonwebtoken');
const School = require('../models/School');
const User = require('../models/User');
const Teacher = require('../models/Teacher');
const Class = require('../models/Class');
const Student = require('../models/Student');
const Term = require('../models/term');
const Subject = require('../models/Subject');
const Mock = require('../models/BeceMock');
const Sheet = require('../models/BeceMockSheet');
const Audit = require('../models/BeceMockAudit');
const router = require('../routes/beceMockRoutes');
const id = () => new mongoose.Types.ObjectId();
const uri = process.env.BECE_TEST_URI;
test('BECE mocks use isolated school data and real transaction-backed routes', { skip: !uri, timeout: 120000 }, async t => {
 assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:27184\//);
 t.mock.method(console,'log',()=>{});t.mock.method(console,'warn',()=>{});t.mock.method(console,'error',()=>{});
 process.env.JWT_SECRET='bece-local-test-only';
 await mongoose.connect(uri,{dbName:`bece_mock_test_${process.pid}_${Date.now()}`,autoIndex:false});
 let server;
 t.after(async()=>{if(server)await new Promise(resolve=>server.close(resolve));await mongoose.connection.dropDatabase();await mongoose.disconnect();});
 for(const model of [School,User,Teacher,Class,Student,Term,Subject,Mock,Sheet,Audit])await model.createCollection();
 await Promise.all([Mock,Sheet,Audit].map(model=>model.createIndexes()));
 const app=express();app.use(express.json());app.use('/api/bece-mocks',router);
 server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
 const base=`http://127.0.0.1:${server.address().port}/api/bece-mocks`;
 async function call(user,method,path,body,status=200){const headers={'Content-Type':'application/json'};if(user)headers.Authorization=`Bearer ${jwt.sign({id:String(user._id)},process.env.JWT_SECRET)}`;const response=await fetch(base+path,{method,headers,...(body?{body:JSON.stringify(body)}:{})});const data=await response.json();assert.equal(response.status,status,JSON.stringify(data));return data;}
 const school=await School.create({name:'Basic 9 Test School',schoolType:'Government'}),other=await School.create({name:'Other School',schoolType:'Private'});
 async function user(role,schoolId=school._id){const value={_id:id(),school:schoolId,role,name:`${role} ${id()}`,email:`${id()}@test.invalid`,password:'unused',isActive:true};await User.collection.insertOne(value);return value;}
 const admin=await user('admin'),teacher=await user('teacher'),otherAdmin=await user('admin',other._id),parent=await user('parent');
 const names=['ENGLISH LANGUAGE','MATHEMATICS','SOCIAL STUDIES','SCIENCE','FRENCH','COMPUTING','CREATIVE ARTS'];
 const subjects=await Subject.create(names.map(name=>({name})));
 const cls=await Class.create({school:school._id,name:'BASIC 9',stream:'A',subjects:subjects.map(subject=>subject._id)});
 const second=await Class.create({school:school._id,name:'BASIC 9',stream:'B',subjects:subjects.map(subject=>subject._id)});
 const lower=await Class.create({school:school._id,name:'BASIC 8',subjects:subjects.map(subject=>subject._id)});
 const foreignClass=await Class.create({school:other._id,name:'BASIC 9',subjects:subjects.map(subject=>subject._id)});
 await Teacher.create({user:teacher._id,school:school._id,assignedClasses:[cls._id,second._id,lower._id],subjects:[subjects[0]._id]});
 const now=Date.now(),date=new Date().toISOString().slice(0,10);
 const term=await Term.create({school:school._id,academicYear:'2026-2027',term:'Term 1',startDate:new Date(now-86400000*10),endDate:new Date(now+86400000*20),weekStartDate:new Date(now-86400000*10),weeks:6,weekNumber:1});
 const pupils=[];
 for(let index=0;index<2;index++){const pupil=await user('student');pupils.push(await Student.create({school:school._id,user:pupil._id,class:cls._id,gender:'Male',academicYear:index?'2025 to 2026':'2026-2027',admissionNumber:`0${index+1}`}));}
 const definition=number=>({mockNumber:number,termId:String(term._id),examDate:date,classIds:[String(cls._id)]});
 let mock;
 await t.test('JWT, role, tenant and Basic 9-only setup are enforced',async()=>{
  await call(null,'GET','/context',null,401);await call(parent,'GET','/context',null,403);
  const context=await call(teacher,'GET','/context');assert.equal(context.classes.length,2);assert.equal(context.classes.find(row=>row._id===String(cls._id)).name,'BASIC 9A');assert.equal(context.classes.find(row=>row._id===String(cls._id)).subjects.length,1);
  await call(teacher,'POST','/',definition(1),403);
  await call(admin,'POST','/',{...definition(1),classIds:[String(lower._id)]},400);
  await call(admin,'POST','/',{...definition(1),classIds:[String(foreignClass._id)]},400);
  mock=(await call(admin,'POST','/',definition(1))).exam;assert.equal(mock.studentCount,2);
  await call(admin,'POST','/',definition(1),409);
  await call(otherAdmin,'GET',`/${mock._id}/report`,null,404);
 });
 const marksPath=subject=>`/${mock._id}/marks?classId=${cls._id}&subjectId=${subject._id}`;
 const body=(subject,score,revision=0)=>({classId:String(cls._id),subjectId:String(subject._id),expectedRevision:revision,records:pupils.map(pupil=>({studentId:String(pupil._id),score}))});
 await t.test('assigned subjects only, complete roster, blank marks and invalid payload protection',async()=>{
  const blank=await call(teacher,'GET',marksPath(subjects[0]));assert.equal(blank.records.length,2);assert.equal(blank.records[0].score,null);assert.equal(blank.records[0].grade,null);
  await call(teacher,'GET',marksPath(subjects[1]),null,403);
  await call(teacher,'POST',`/${mock._id}/marks`,body(subjects[1],90),403);
  await call(teacher,'POST',`/${mock._id}/marks`,body(subjects[0],101),400);
  await call(teacher,'POST',`/${mock._id}/marks`,{...body(subjects[0],90),records:[{studentId:String(id()),score:90}]},400);
  const saved=await call(teacher,'POST',`/${mock._id}/marks`,body(subjects[0],90));assert.equal(saved.revision,1);assert.equal(saved.records[0].grade,1);
  assert.equal((await call(teacher,'POST',`/${mock._id}/marks`,body(subjects[0],90))).revision,1);
  await call(teacher,'POST',`/${mock._id}/marks`,body(subjects[0],80),409);
  assert.equal((await Sheet.findOne({exam:mock._id,subject:subjects[0]._id})).records[0].scoreHundredths,9000);
  await call(teacher,'POST',`/${mock._id}/marks`,{...body(subjects[0],90,1),records:[{studentId:String(pupils[0]._id),score:-1}]},400);
 });
 await t.test('pending reports never invent zeroes, publishing locks marks and aggregates use four cores plus best two',async()=>{
  let report=await call(teacher,'GET',`/${mock._id}/report?classId=${cls._id}`);assert.equal(report.summary.pending,2);assert.equal(report.students[0].aggregate,null);
  await call(admin,'PATCH',`/${mock._id}/status`,{status:'published'},409);
  const scores=[90,80,70,60,55,95,85];
  for(let index=1;index<subjects.length;index++)await call(admin,'POST',`/${mock._id}/marks`,body(subjects[index],scores[index]));
  report=await call(teacher,'GET',`/${mock._id}/report?classId=${cls._id}`);assert.equal(report.summary.complete,2);assert.equal(report.students[0].aggregate,13);assert.equal(report.students[0].position,1);assert.equal(report.students[1].position,1);
  assert.equal(report.students[0].aggregateSubjects.length,6);assert.equal(report.students[0].aggregateSubjects.includes(String(subjects[4]._id)),false);
  await call(teacher,'PATCH',`/${mock._id}/status`,{status:'published'},403);
  await call(admin,'PATCH',`/${mock._id}/status`,{status:'published'});
  await call(teacher,'POST',`/${mock._id}/marks`,body(subjects[0],91,1),409);
  await call(admin,'PATCH',`/${mock._id}/status`,{status:'open'});
  await call(teacher,'POST',`/${mock._id}/marks`,body(subjects[0],91,1));
  assert.ok(await Audit.countDocuments({school:school._id,exam:mock._id,action:'marks.saved'}));
 });
 await t.test('mock histories remain separate and compare the same student without exposing another school',async()=>{
  const next=(await call(admin,'POST','/',definition(2))).exam;
  const report=await call(teacher,'GET',`/${next._id}/report?classId=${cls._id}`);assert.equal(report.students[0].aggregate,null);assert.equal(report.history.length,1);assert.equal(report.history[0].students[0].aggregate,13);
  assert.equal((await call(otherAdmin,'GET','/')).items.length,0);
  await call(otherAdmin,'POST',`/${next._id}/marks`,body(subjects[0],70),404);
 });
 await t.test('one assigned subject teacher can enter the same subject in multiple Basic 9 streams',async()=>{
  const pupil=await user('student');const student=await Student.create({school:school._id,user:pupil._id,class:second._id,gender:'Female',academicYear:'2026-2027',admissionNumber:'B01'});
  const otherMock=(await call(admin,'POST','/',{...definition(3),classIds:[String(second._id)]})).exam;
  const saved=await call(teacher,'POST',`/${otherMock._id}/marks`,{classId:String(second._id),subjectId:String(subjects[0]._id),expectedRevision:0,records:[{studentId:String(student._id),score:89.99}]});
  assert.equal(saved.records[0].grade,2);
  await call(teacher,'GET',`/${mock._id}/marks?classId=${second._id}&subjectId=${subjects[0]._id}`,null,403);
 });
 await t.test('roster updates add late students once without moving historical results or allowing published edits',async()=>{
  await Student.updateOne({_id:pupils[0]._id},{$set:{class:lower._id}});
  const pupil=await user('student');const late=await Student.create({school:school._id,user:pupil._id,class:cls._id,gender:'Female',academicYear:'2026-2027',admissionNumber:'late'});
  assert.equal((await call(admin,'POST',`/${mock._id}/roster`,{})).added,1);
  assert.equal((await call(admin,'POST',`/${mock._id}/roster`,{})).added,0);
  const sheet=await call(teacher,'GET',marksPath(subjects[0]));assert.equal(sheet.records.length,3);assert.equal(sheet.records.find(row=>row.studentId===String(pupils[0]._id)).score,91);assert.equal(sheet.records.find(row=>row.studentId===String(late._id)).score,null);
  assert.equal((await Mock.findById(mock._id)).roster.filter(row=>String(row.student)===String(pupils[0]._id)).length,1);
  await call(admin,'PATCH',`/${mock._id}/status`,{status:'published'},409);
 });
 await t.test('simultaneous different edits to the same mark sheet cannot overwrite one another',async()=>{
  const requests=[[admin,92],[teacher,93]];
  const responses=await Promise.all(requests.map(([actor,score])=>fetch(base+`/${mock._id}/marks`,{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${jwt.sign({id:String(actor._id)},process.env.JWT_SECRET)}`},body:JSON.stringify(body(subjects[0],score,2))})));
  assert.deepEqual(responses.map(response=>response.status).sort(),[200,409]);
  const sheet=await Sheet.findOne({exam:mock._id,subject:subjects[0]._id});assert.equal(sheet.revision,3);
 });
 await t.test('revoked subject authorization is checked on every request',async()=>{
  await Teacher.updateOne({user:teacher._id,school:school._id},{$pull:{subjects:subjects[0]._id}});
  await call(teacher,'GET',marksPath(subjects[0]),null,403);
  await call(teacher,'POST',`/${mock._id}/marks`,body(subjects[0],90,2),403);
 });

});
