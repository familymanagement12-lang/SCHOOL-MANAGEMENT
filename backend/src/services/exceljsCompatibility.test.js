const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');

test('ExcelJS report workbooks serialize and reload with supported archive overrides', async () => {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'McCarthy Hill School System';
  const worksheet = workbook.addWorksheet('Operations Register');
  worksheet.columns = [
    { header: 'Date', key: 'date', width: 14 },
    { header: 'Description', key: 'description', width: 32 },
    { header: 'Amount', key: 'amount', width: 14 },
  ];
  worksheet.addRow({ date: '2026-12-08', description: 'Synthetic regression row', amount: 125 });
  worksheet.getRow(1).font = { bold: true };

  const serialized = await workbook.xlsx.writeBuffer();
  const reloaded = new ExcelJS.Workbook();
  await reloaded.xlsx.load(serialized);

  assert.equal(reloaded.getWorksheet('Operations Register').getRow(2).getCell(2).value, 'Synthetic regression row');
  assert.equal(reloaded.getWorksheet('Operations Register').getRow(2).getCell(3).value, 125);
});
