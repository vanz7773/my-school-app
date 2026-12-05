# Basic 9 BECE mock grading and performance

This module is independent of SBA V2 records and Exam Fees. It uses the existing Express application, JWT middleware, School/Teacher/Class/Subject/Student/Term relationships and school tenant context. No existing schemas or financial workflows are replaced.

## Approved grading and aggregates

Scores: numeric 0–100, at most two decimal places; null = unentered. Stored as integer hundredths. Grade bands: 90–100 = 1 Highest; 80–89.99 = 2 Higher; 70–79.99 = 3 High; 60–69.99 = 4 High Average; 55–59.99 = 5 Average; 50–54.99 = 6 Low Average; 45–49.99 = 7 Low; 40–44.99 = 8 Lower; 0–39.99 = 9 Lowest. No SBA weighting. This is the school-requested mock scheme, not an official WAEC claim.

English, Mathematics, Social Studies and Science are compulsory. Add the two smallest grade values from other offered subjects; ties choose the higher raw score, then subject name. All offered marks must be entered before final aggregate/rank. Missing marks never become zero. Aggregate range is 6–54; lower is better. Competition ranks use aggregate, sharing positions for ties. Cohort-complete averages and per-subject entered/expected counts make pending results visible.

## Models

- BeceMock: tenant, mock number/name, academic term/year/date, Basic 9 class and subject snapshots, cohort snapshots, gradingVersion, status and revision. Unique school/year/mock-number index.
- BeceMockSheet: school/exam/class/subject unique sheet, per-student score hundredths, revision and actor. One student mark per sheet is enforced by the service.
- BeceMockAudit: school/exam/actor, action, original/new mark values and timestamps; no edit/delete endpoint.

Mocks start automatically on the first valid subject-teacher score save; administrators do not create them. Only school-scoped Basic 9 / BS9 / B9 / JHS3 / JSS3 classes and streams qualify. Marks can be entered as subjects become configured; final results require exactly one of each compulsory subject and at least two others. Global Subject definitions are referenced only through school-scoped Class.subjects. Current active class enrolment forms the initial cohort, rather than excluding stale student-year metadata. Creating mocks for expired terms is blocked. Saved names and original classes remain historical snapshots. New current-term subjects can be added during entry without deleting existing subject marks. Mock numbers are unique within an academic year; use the original term or another number if a number already belongs to another term.

## API

Prefix `/api/bece-mocks`. Responses use `{ success: true, ...data }` and errors `{ success: false, message }` with appropriate HTTP status. JWT required; student/parent/superadmin-without-tenant access is not exposed.

| Method | Path | Access / payload |
| --- | --- | --- |
| GET | `/context` | Admin/teacher; authorized Basic 9 classes, allowed teacher subjects, school terms, grading bands |
| GET | `/` | Admin/teacher; page/limit (1–100), optional termId; returns items/total/page/limit |
| GET | `/entry` | Teacher/admin; termId, mockNumber, classId, subjectId; read-only sheet preview, no record creation |
| POST | `/entry/marks` | Teacher/admin; `{termId,mockNumber,classId,subjectId,expectedRevision,records:[{studentId,score:number|null}]}`; starts shared mock on first nonblank save |
| GET | `/:examId/marks` | Admin/assigned subject teacher; required classId + subjectId; returns exam/revision/records |
| POST | `/:examId/marks` | `{classId,subjectId,expectedRevision,records:[{studentId,score:number|null}]}` |
| GET | `/:examId/report` | Admin/teacher authorized for the class; optional classId; returns exam/students/subjects/summary/history |
| PATCH | `/:examId/status` | Admin; `{status:'open'|'published'}` |
| POST | `/:examId/roster` | Admin; add current students while open and configured term not expired |

Teacher class access follows existing Teacher.assignedClasses or Class teacher references, within the authenticated school. Mark entry additionally requires Teacher.subjects AND current Class.subjects membership. Authorization is rechecked for every marks request. Teachers cannot publish/reopen or supply cohorts. Direct entry automatically snapshots the school’s Basic 9 cohort on first save, and adds current late enrolments when saving an open current-term sheet. GET previews never persist changes. Reports contain only authorized classes, including in previous-mock comparisons; lists omit unauthorized student rosters.

## Integrity

All mutations use snapshot/majority MongoDB transactions. An examination-document write serializes its sheet saves, publication and roster updates. Sheet revisions prevent lost updates. Exact repeated saved values are harmless; conflicting stale edits return 409. Duplicate mock numbers and sheets have compound unique indexes. Requests cannot submit grades, aggregates, positions, school IDs or actor IDs as authority. Scores/IDs/roster membership/classes/subjects are validated. Nulls are distinct from zero. Publishing is rejected for incomplete results; published marks are locked until administrator reopening. Late roster sync adds students once and retains existing marks, original classes and transferred students. No automatic notifications or payment integrations.

## Files and verification

New models: `models/BeceMock.js`, `BeceMockSheet.js`, `BeceMockAudit.js`.
Services: `services/beceMocks/{access,grading,service}.js`.
Controller/routes: `controllers/beceMockController.js`, `routes/beceMockRoutes.js`; registered in `server.js`.

Four grading/level unit tests and eight real isolated local replica-set integration checks passed, including roles, tenant isolation, subject authorization, multi-stream teachers, score validation, aggregates, missing marks, publishing/reopening, history, late enrolment, revoked permissions and simultaneous first saves/conflicting edits. No administrator creation route is exposed. No production database was used.

Reproduce grading: `node --test tests/beceMockGrading.test.js`.
Integration: `BECE_TEST_URI='mongodb://127.0.0.1:27184/?replicaSet=beceTest' node --test tests/beceMocks.integration.test.js`.
The integration test refuses remote hosts and drops only its uniquely named disposable database. Without the local URI it is explicitly skipped, not counted as passed.

No new environment variables for production, dependencies or destructive migration. Existing MongoDB must support transactions (Atlas replica set is suitable). New collections/indexes must exist before accepting production writes; normal Mongoose index creation may be disabled by a deployment, so verify unique indexes for school/year/mockNumber and school/exam/class/subject in release preparation. Backend deployment must precede dashboard/mobile; no deployment or OTA was performed. Live staging/device acceptance remains outstanding.
