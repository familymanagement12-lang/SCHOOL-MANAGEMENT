const express = require('express');
const { authenticate, authorize } = require('../middleware/auth');
const {
  getDashboard,
  getProfile,
  getSubjects,
  getTimetable,
  getAttendance,
  getResults,
  getAnnouncements,
} = require('../controllers/studentPortalController');
const assignments = require('../controllers/assignmentController');
const learningMaterials = require('../controllers/learningMaterialController');
const { createFileUploadMiddleware } = require('../middleware/fileUpload');

const router = express.Router();
const handleUpload = createFileUploadMiddleware();

router.use(authenticate, authorize(['student']));
router.get('/dashboard', getDashboard);
router.get('/profile', getProfile);
router.get('/subjects', getSubjects);
router.get('/timetable', getTimetable);
router.get('/attendance', getAttendance);
router.get('/results', getResults);
router.get('/announcements', getAnnouncements);
router.get('/assignments', assignments.getStudentAssignments);
router.get('/materials', learningMaterials.listStudentMaterials);
router.get('/materials/:id/files/:fileId', learningMaterials.downloadMaterialFile);
router.get('/assignments/:id', assignments.getStudentAssignment);
router.put('/assignments/:id/draft', assignments.saveStudentDraft);
router.post('/assignments/:id/files', handleUpload, assignments.uploadStudentSubmissionFiles);
router.post('/assignments/:id/submit', assignments.submitStudentAssignment);
router.get('/assignments/:id/attachments/:fileId', (req, res, next) => {
  req.params.fileType = 'reference';
  assignments.downloadAssignmentFile(req, res, next);
});
router.get('/assignments/:id/submission-files/:fileId', (req, res, next) => {
  req.params.fileType = 'submission';
  assignments.downloadAssignmentFile(req, res, next);
});

module.exports = router;
