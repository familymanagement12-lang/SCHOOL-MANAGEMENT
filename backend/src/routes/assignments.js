const express = require('express');
const { authenticate, authorize } = require('../middleware/auth');
const { createFileUploadMiddleware } = require('../middleware/fileUpload');
const assignments = require('../controllers/assignmentController');

const router = express.Router();
const handleUpload = createFileUploadMiddleware();

router.use(authenticate);
router.get('/meta', authorize(['admin', 'teacher']), assignments.getMeta);
router.get('/', authorize(['admin', 'teacher']), assignments.listAssignments);
router.post('/', authorize(['admin', 'teacher']), assignments.createAssignment);
router.put('/:id', authorize(['admin', 'teacher']), assignments.updateAssignment);
router.post('/:id/publish', authorize(['admin', 'teacher']), assignments.publishAssignment);
router.get('/:id/submissions', authorize(['admin', 'teacher']), assignments.getSubmissions);
router.put('/:id/submissions/:submissionId/mark', authorize(['admin', 'teacher']), assignments.markSubmission);
router.post('/:id/attachments', authorize(['admin', 'teacher']), handleUpload, assignments.uploadAssignmentFiles);
router.get('/:id/attachments/:fileId', authorize(['admin', 'teacher', 'student']), assignments.downloadAssignmentFile);
router.get('/:id/submission-files/:fileId', authorize(['admin', 'teacher', 'student']), (req, res, next) => {
  req.params.fileType = 'submission';
  assignments.downloadAssignmentFile(req, res, next);
});

module.exports = router;
