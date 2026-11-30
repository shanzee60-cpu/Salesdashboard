// Weekly commission invoice as a PDF, in the fixed layout already used with A&N Universal
// (US Letter; positions in points from the top). Deterministic: same data -> same layout.
// The layout is deliberately fixed: no due date, address or bank details are added.

const loadJsPdf = () => new Promise((resolve, reject) => {
  if (window.jspdf?.jsPDF) return resolve(window.jspdf.jsPDF);
  const s = document.createElement('script');
  s.src = 'https://cdn.jsdelivr.net/npm/jspdf@2.5.1/dist/jspdf.umd.min.js';
  s.onload = () => resolve(window.jspdf.jsPDF);
  s.onerror = () => reject(new Error('The PDF maker could not load. Check your connection.'));
  document.head.append(s);
});

const m = (c) => `${c < 0 ? '-' : ''}$${(Math.abs(c) / 100).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * @param {{number:number, date:string, profile:object, lines:{item,qty,rate_cents,amount_cents}[],
 *          subtotal_cents:number, gst_cents:number, total_cents:number}} inv
 */
export async function invoicePdf(inv) {
  const JsPDF = await loadJsPdf();
  const p = inv.profile;
  const doc = new JsPDF({ unit: 'pt', format: 'letter' });
  const DARK = '#333333', GREY = '#777777', BODY = 9.75, R = { align: 'right' };
  doc.setProperties({ title: `Invoice ${inv.number}`, author: p.legal_name });

  doc.setTextColor(DARK); doc.setFont('helvetica', 'bold'); doc.setFontSize(BODY);
  doc.text(p.legal_name, 46, 34.5);
  doc.setFont('helvetica', 'normal');
  if (p.abn) doc.text(`ABN: ${p.abn}`, 46, 46.5);
  doc.setFontSize(27.5); doc.text('INVOICE', 573, 50, R);
  doc.setTextColor(GREY); doc.setFontSize(12); if (inv.number) doc.text(`# ${inv.number}`, 570, 68, R);

  doc.setFontSize(BODY); doc.text('Date:', 461, 118.5, R);
  doc.setTextColor(DARK); doc.text(inv.date, 566, 118.5, R);

  doc.setFillColor('#f4f4f4'); doc.roundedRect(316, 127.5, 269, 25, 4, 4, 'F');
  doc.setTextColor(DARK); doc.setFont('helvetica', 'bold'); doc.setFontSize(11);
  doc.text('Balance Due:', 461, 142, R); doc.text(m(inv.total_cents), 566, 142, R);

  doc.setTextColor(GREY); doc.setFont('helvetica', 'normal'); doc.setFontSize(BODY); doc.text('Bill To:', 46, 131.5);
  doc.setTextColor(DARK); doc.setFont('helvetica', 'bold'); doc.text(p.bill_to_name, 46, 147.5);
  doc.setFont('helvetica', 'normal');
  if (p.bill_to_abn) doc.text(`ABN: ${p.bill_to_abn}`, 46, 160);
  if (p.bill_to_address) doc.text(p.bill_to_address, 46, 172);

  doc.setFillColor('#3a3a3a'); doc.roundedRect(27.5, 209.5, 554, 20.5, 4, 4, 'F');
  doc.setDrawColor('#555555'); doc.setLineWidth(0.6);
  for (const sx of [356, 431.5, 506.5]) doc.line(sx, 209.5, sx, 230);
  doc.setTextColor('#ffffff');
  doc.text('Item', 42.5, 222.5); doc.text('Quantity', 371.5, 222.5);
  doc.text('Rate', 491.5, 222.5, R); doc.text('Amount', 566, 222.5, R);

  let top = 247.5;
  for (const l of inv.lines) {
    doc.setTextColor(DARK); doc.setFont('helvetica', 'bold'); doc.text(String(l.item), 42.5, top);
    doc.setFont('helvetica', 'normal'); doc.text(String(l.qty), 371.5, top);
    doc.text(m(l.rate_cents), 491.5, top, R); doc.text(m(l.amount_cents), 566, top, R);
    top += 17;
  }
  const t0 = Math.max(364, top + 30);
  const rows = [['Subtotal:', m(inv.subtotal_cents)], [`Tax (${inv.gst_cents ? '10' : '0'}%):`, m(inv.gst_cents)], ['Total:', m(inv.total_cents)]];
  rows.forEach(([label, value], i) => {
    doc.setTextColor(GREY); doc.text(label, 461, t0 + i * 21.75, R);
    doc.setTextColor(DARK); doc.text(value, 566, t0 + i * 21.75, R);
  });
  return doc.output('blob');
}
