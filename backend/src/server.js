const { loadLocalEnvironment } = require('./config/envLoader');
loadLocalEnvironment();
const { validateRuntimeConfig } = require('./config/runtimeConfig');
validateRuntimeConfig(process.env);

const app = require('./app');
const { startCurriculumSelectionScheduler } = require('./services/curriculumSelectionScheduler');
const fileStorageProvider = require('./services/fileStorageProvider');
const {
  startReconciliationWorker,
  verifyCoordinationSchema,
} = require('./services/storageReconciliation');
const pool = require('./config/db');
const PORT = process.env.PORT || 5000;

async function startServer() {
  const client = await pool.connect();
  try {
    if (String(process.env.FILE_STORAGE_PROVIDER || 'database').trim().toLowerCase() === 'neon') {
      await verifyCoordinationSchema(client);
    }
  } catch (error) {
    client.release(error);
    throw error;
  }
  client.release();
  app.listen(PORT, () => {
    console.log(`The McCarthy Hill School API listening on http://localhost:${PORT}`);
    startCurriculumSelectionScheduler();
    startReconciliationWorker({
      pool,
      deleteObject: (record, signal) => fileStorageProvider.deleteFile({
        storageKey: record.objectKey,
        schoolId: record.schoolId,
        resource: record.resource,
        resourceId: record.resourceId,
        kind: record.kind,
        signal,
      }),
    }).catch((error) => {
      console.error('[storage-reconciliation] worker could not start', {
        reason: String(error?.code || error?.name || 'unknown_error').slice(0, 120),
      });
    });
  });
}

startServer().catch(async (error) => {
  console.error('API startup refused because runtime database verification failed:', error.message);
  await pool.end().catch(() => undefined);
  process.exitCode = 1;
});
