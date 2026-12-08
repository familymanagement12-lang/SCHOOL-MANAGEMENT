const test = require('node:test');
const assert = require('node:assert/strict');
const pool = require('../config/db');
const storage = require('../services/assignmentStorage');
const databaseFileStorage = require('../services/databaseFileStorage');
const controller = require('./learningMaterialController');

const response = () => ({
  statusCode: 200,
  status(code) { this.statusCode=code; return this; },
  json(value) { this.body=value; return this; },
  setHeader(name,value) { (this.headers ||= {})[name]=value; },
});

test('teacher cannot publish Learning Materials for a class and subject outside their allocation', async () => {
  const originalConnect=pool.connect;
  const originalStore=databaseFileStorage.storeFile;
  const statements=[]; let stored=false;
  pool.connect=async()=>({
    async query(sql) {
      statements.push(sql);
      if(sql==='BEGIN'||sql==='ROLLBACK') return {rows:[],rowCount:0};
      if(/SELECT academic_year,term FROM timetable_terms/.test(sql)) return {rows:[{academic_year:'2026/2027',term:'Term 1'}],rowCount:1};
      if(/SELECT EXISTS/.test(sql)) return {rows:[{allowed:false}],rowCount:1};
      return {rows:[],rowCount:0};
    }, release(){},
  });
  databaseFileStorage.storeFile=async()=>{stored=true;throw new Error('not expected');};
  try {
    const res=response();
    await controller.createMaterial({
      user:{school_id:1,id:22,role:'teacher'},body:{title:'Notes',description:'',class_id:'3',subject_id:'7',term_id:'9'},
      files:[{originalname:'notes.pdf',buffer:Buffer.from('mock')}],
    },res,assert.fail);
    assert.equal(res.statusCode,403);
    assert.equal(stored,false);
    assert.ok(statements.includes('ROLLBACK'));
    assert.equal(statements.some((sql)=>/INSERT INTO learning_materials/.test(sql)),false);
  } finally { pool.connect=originalConnect; databaseFileStorage.storeFile=originalStore; }
});

test('authorized Learning Materials uploads link PostgreSQL file rows in the same transaction', async () => {
  const originalConnect=pool.connect;
  const originalStore=databaseFileStorage.storeFile;
  const statements=[];
  let stored=false;
  const client={
    async query(sql) {
      statements.push(sql);
      if(sql==='BEGIN'||sql==='COMMIT'||sql==='ROLLBACK') return {rows:[],rowCount:0};
      if(/SELECT academic_year,term FROM timetable_terms/.test(sql)) {
        return {rows:[{academic_year:'2026/2027',term:'Term 1'}],rowCount:1};
      }
      if(/SELECT EXISTS/.test(sql)) return {rows:[{allowed:true}],rowCount:1};
      if(/INSERT INTO learning_materials/.test(sql)) return {rows:[{id:55}],rowCount:1};
      if(/INSERT INTO learning_material_files/.test(sql)) return {rows:[{id:88}],rowCount:1};
      return {rows:[],rowCount:1};
    },
    release(){},
  };
  pool.connect=async()=>client;
  databaseFileStorage.storeFile=async({client:activeClient,schoolId,uploadedBy})=>{
    assert.equal(activeClient,client);
    assert.equal(schoolId,1);
    assert.equal(uploadedBy,22);
    stored=true;
    return {id:66};
  };
  try {
    const res=response();
    await controller.createMaterial({
      user:{school_id:1,id:22,role:'teacher'},
      body:{title:'Notes',description:'',class_id:'3',subject_id:'7',term_id:'9'},
      files:[{originalname:'notes.png',buffer:Buffer.from('mock')}],
    },res,assert.fail);
    assert.equal(res.statusCode,201);
    assert.equal(stored,true);
    assert.ok(statements.some((sql)=>/INSERT INTO learning_material_files\s*\(school_id,material_id,stored_file_id/.test(sql)));
    assert.equal(statements.at(-1),'COMMIT');
  } finally {
    pool.connect=originalConnect;
    databaseFileStorage.storeFile=originalStore;
  }
});

test('student file download refuses a resource outside the authenticated student scope before storage access', async () => {
  const originalQuery=pool.query, originalGet=storage.getPrivateFile;
  const statements=[];let storageRead=false;
  pool.query=async(sql,values)=>{statements.push({sql,values});return {rows:[],rowCount:0};};
  storage.getPrivateFile=async()=>{storageRead=true;throw new Error('not expected');};
  try {
    const res=response();
    await controller.downloadMaterialFile({user:{school_id:2,id:31,role:'student'},params:{id:'5',fileId:'8'}},res,assert.fail);
    assert.equal(res.statusCode,404);
    assert.equal(storageRead,false);
    assert.deepEqual(statements[0].values,[2,31,'5','8']);
    assert.match(statements[0].sql,/st\.user_id=\$2/);
  } finally { pool.query=originalQuery; storage.getPrivateFile=originalGet; }
});

test('administrator storage usage reports aggregate capacity without returning file data', async () => {
  const originalUsage=databaseFileStorage.getStorageUsage;
  databaseFileStorage.getStorageUsage=async({schoolId})=>({
    school_id:schoolId,file_count:2,stored_file_bytes:2048,database_bytes:4096,
  });
  try {
    const res=response();
    await controller.getStorageUsage({user:{school_id:1,id:1,role:'admin'}},res,assert.fail);
    assert.deepEqual(res.body,{school_id:1,file_count:2,stored_file_bytes:2048,database_bytes:4096});
    assert.equal(res.headers['Cache-Control'],'private, no-store, max-age=0');
    assert.equal(Object.prototype.hasOwnProperty.call(res.body,'file_data'),false);
  } finally { databaseFileStorage.getStorageUsage=originalUsage; }
});
