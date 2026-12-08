const express = require('express');
const { authenticate, authorize } = require('../middleware/auth');
const { createFileUploadMiddleware } = require('../middleware/fileUpload');
const materials = require('../controllers/learningMaterialController');

const router = express.Router();
const handleUpload = createFileUploadMiddleware();

router.use(authenticate);
router.get('/meta',authorize(['admin','teacher']),materials.getMeta);
router.get('/storage/usage',authorize(['admin']),materials.getStorageUsage);
router.get('/',authorize(['admin','teacher']),materials.listStaffMaterials);
router.post('/',authorize(['admin','teacher']),handleUpload,materials.createMaterial);
router.get('/:id/files/:fileId',authorize(['admin','teacher']),materials.downloadMaterialFile);

module.exports = router;
