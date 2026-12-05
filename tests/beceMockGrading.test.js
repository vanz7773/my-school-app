const { test } = require('node:test');
const assert = require('node:assert/strict');
const g = require('../services/beceMocks/grading');
test('the exact approved grade bands include decimal boundaries and preserve blank versus zero', () => {
 for (const [score, grade] of [[100,1],[90,1],[89.99,2],[80,2],[79.99,3],[70,3],[69.99,4],[60,4],[59.99,5],[55,5],[54.99,6],[50,6],[49.99,7],[45,7],[44.99,8],[40,8],[39.99,9],[0,9]]) assert.equal(g.gradeScore(score).grade,grade);
 assert.equal(g.gradeScore(null).grade,null);
 for (const value of [-1,101,NaN,Infinity,'90',90.001]) assert.throws(()=>g.gradeScore(value));
});
const subjects = [
 {subjectId:'eng',name:'English',coreKey:'english',score:90},{subjectId:'math',name:'Mathematics',coreKey:'mathematics',score:80},
 {subjectId:'social',name:'Social Studies',coreKey:'socialStudies',score:70},{subjectId:'science',name:'Science',coreKey:'science',score:60},
 {subjectId:'french',name:'French',coreKey:null,score:55},{subjectId:'computing',name:'Computing',coreKey:null,score:95},{subjectId:'arts',name:'Creative Arts',coreKey:null,score:85}
];
test('aggregate is the four compulsory grades plus the best two OTHER grades',()=>{
 const result=g.studentResult(subjects);assert.equal(result.aggregate,13);
 assert.deepEqual(result.aggregateSubjects,['eng','math','social','science','computing','arts']);
 assert.equal(result.complete,true);
});
test('a blank subject cannot silently become zero or produce a premature aggregate',()=>{
 const pending=g.studentResult(subjects.map(subject=>subject.subjectId==='french'?{...subject,score:null}:subject));
 assert.equal(pending.aggregate,null);assert.equal(pending.complete,false);assert.equal(pending.markedSubjects,6);
 const zero=g.studentResult(subjects.map(subject=>({...subject,score:0})));assert.equal(zero.aggregate,54);
 const missingCore=g.studentResult(subjects.filter(subject=>subject.coreKey!=='science'));
 assert.equal(missingCore.aggregate,null);assert.equal(missingCore.complete,false);
 const tooFewOthers=g.studentResult(subjects.filter(subject=>subject.coreKey || subject.subjectId==='french'));
 assert.equal(tooFewOthers.aggregate,null);assert.equal(tooFewOthers.complete,false);
});
test('Basic 9 and its JHS3 equivalents accept streams and reject other year levels',()=>{
 for(const name of ['BASIC 9','Basic 9A','BS9','B9 B','JHS 3','JSS3C'])assert.equal(g.isBasic9(name),true,name);
 for(const name of ['BASIC 8','BASIC 90','BASIC 19','JHS 2','KG 9','Not BASIC 9'])assert.equal(g.isBasic9(name),false,name);
 assert.equal(g.coreKey('English Language'),'english');assert.equal(g.coreKey('Integrated Science'),'science');assert.equal(g.coreKey('French'),null);
});
