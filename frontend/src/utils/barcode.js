import JsBarcode from 'jsbarcode';

export function normalizeBarcodeCode(rawCode) {
  return String(rawCode || '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
    .toUpperCase();
}

export function code39Svg(rawCode) {
  const code = normalizeBarcodeCode(rawCode).replace(/[^A-Z0-9 .$/+%-]/g, '-').slice(0, 40);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  JsBarcode(svg, code, {
    format: 'CODE39',
    lineColor: '#111827',
    width: 2,
    height: 54,
    displayValue: true,
    font: 'Arial',
    fontSize: 12,
    textMargin: 4,
    margin: 10,
  });
  return new XMLSerializer().serializeToString(svg);
}
export async function printBarcodeLabel(book) {
  const w = window.open('', '_blank', 'width=480,height=300');
  if (!w) return;
  try {
    const code = normalizeBarcodeCode(book.book_code);
    const { default: QRCode } = await import('qrcode');
    const qrCode = await QRCode.toDataURL(code, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 180,
    });
    const svg = code39Svg(code);
    const escapeHtml = (value) => String(value || '').replace(/[&<>"']/g, (character) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[character]);
    w.document.write(`<!doctype html><html><head><title>Book label</title><style>body{font:14px Arial,sans-serif;text-align:center;padding:20px;color:#111827}.label{border:1px dashed #94a3b8;padding:16px;display:inline-block}h3{margin:0 0 8px}.qr{display:block;width:130px;height:130px;margin:0 auto 8px}p{margin:6px 0}@media print{button{display:none}.label{border:0}}</style></head><body><div class="label"><h3>${escapeHtml(book.title)}</h3><img class="qr" src="${qrCode}" alt="QR code for ${escapeHtml(book.book_code)}">${svg}<p>${escapeHtml(book.book_code)}</p></div><p><button onclick="window.print()">Print label</button></p></body></html>`);
    w.document.close();
  } catch (error) {
    w.close();
    throw error;
  }
}
