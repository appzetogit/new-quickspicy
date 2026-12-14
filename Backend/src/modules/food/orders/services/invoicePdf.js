import PDFDocument from 'pdfkit';

/**
 * The customer's bill as a PDF, for "download invoice" and "share bill"
 * (QA #221, #222: both handed the customer an .html file).
 *
 * Built from the same buildInvoice() data as the JSON and HTML bills, so the
 * three cannot disagree. pdfkit's built-in Helvetica has no rupee glyph, so
 * amounts print as "Rs." (as the payout statements do).
 */

const BRAND = '#E64100';
const INK = '#1F2937';
const MUTED = '#6B7280';
const LINE = '#E5E7EB';

const rs = (n) => {
    const v = Number(n) || 0;
    const sign = v < 0 ? '-' : '';
    return `${sign}Rs. ${Math.abs(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

const istDateTime = (d) =>
    new Date(d).toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
    });

const PAYMENT_LABELS = {
    cash: 'Cash on delivery', razorpay: 'Online', razorpay_qr: 'UPI QR on delivery', wallet: 'Wallet', card: 'Card',
};

/** @returns {Promise<Buffer>} */
export function renderInvoicePdf(inv) {
    return new Promise((resolve, reject) => {
        const doc = new PDFDocument({ size: 'A4', margin: 48, info: { Title: `Invoice ${inv.invoiceNumber}` } });
        const chunks = [];
        doc.on('data', (c) => chunks.push(c));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);

        const left = doc.page.margins.left;
        const width = doc.page.width - left - doc.page.margins.right;
        const right = left + width;
        const bottom = doc.page.height - doc.page.margins.bottom;

        // Starts a new page when the next block would run off this one.
        const room = (h) => {
            if (doc.y + h > bottom) {
                doc.addPage();
                doc.y = doc.page.margins.top;
            }
        };
        const rule = () => {
            doc.moveTo(left, doc.y).lineTo(right, doc.y).lineWidth(0.5).strokeColor(LINE).stroke();
            doc.y += 6;
        };
        // One row: a label on the left, an amount on the right.
        const row = (label, amount, { bold = false, color = INK, size = 10 } = {}) => {
            room(16);
            const y = doc.y;
            doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).fillColor(color);
            doc.text(label, left, y, { width: width - 130 });
            const after = doc.y;
            doc.text(amount, right - 130, y, { width: 130, align: 'right' });
            doc.y = Math.max(after, doc.y) + 3;
        };

        // Header band.
        doc.rect(0, 0, doc.page.width, 84).fill(BRAND);
        doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(22).text(inv.platform?.name || 'Quick Spicy', left, 24);
        doc.font('Helvetica').fontSize(11).text('Tax invoice', left, 54);
        doc.font('Helvetica-Bold').fontSize(11).text(inv.invoiceNumber, left, 30, { width, align: 'right' });
        doc.font('Helvetica').fontSize(10).text(istDateTime(inv.placedAt), left, 54, { width, align: 'right' });

        // Seller and buyer side by side.
        doc.y = 104;
        const colW = (width - 24) / 2;
        const top = doc.y;
        const r = inv.restaurant || {};
        doc.fillColor(MUTED).font('Helvetica-Bold').fontSize(9).text('SOLD BY', left, top);
        doc.fillColor(INK).font('Helvetica-Bold').fontSize(11).text(r.name || 'Restaurant', left, doc.y, { width: colW });
        doc.font('Helvetica').fontSize(9).fillColor(MUTED);
        if (r.address) doc.text(r.address, { width: colW });
        if (r.gstin) doc.text(`GSTIN: ${r.gstin}`, { width: colW });
        if (r.fssaiNumber) doc.text(`FSSAI: ${r.fssaiNumber}`, { width: colW });
        const leftEnd = doc.y;

        const c = inv.customer || {};
        const x2 = left + colW + 24;
        doc.fillColor(MUTED).font('Helvetica-Bold').fontSize(9).text('DELIVERED TO', x2, top);
        doc.fillColor(INK).font('Helvetica-Bold').fontSize(11).text(c.name || 'Customer', x2, doc.y, { width: colW });
        doc.font('Helvetica').fontSize(9).fillColor(MUTED);
        if (c.phone) doc.text(c.phone, x2, doc.y, { width: colW });
        if (c.address) doc.text(c.address, x2, doc.y, { width: colW });
        if (c.orderedBy) doc.text(`Ordered by ${c.orderedBy}`, x2, doc.y, { width: colW });
        doc.y = Math.max(leftEnd, doc.y) + 10;

        doc.fillColor(MUTED).font('Helvetica').fontSize(9)
            .text(`Order ${inv.orderId}  ·  Payment: ${PAYMENT_LABELS[inv.payment?.method] || inv.payment?.method || '-'}`
                + `${inv.payment?.paid ? ' (paid)' : ''}`, left, doc.y, { width });
        doc.y += 8;
        rule();

        // Items.
        doc.fillColor(MUTED).font('Helvetica-Bold').fontSize(9);
        const headY = doc.y;
        doc.text('ITEM', left, headY);
        doc.text('QTY', right - 200, headY, { width: 40, align: 'right' });
        doc.text('AMOUNT', right - 130, headY, { width: 130, align: 'right' });
        doc.y += 4;
        rule();

        for (const it of inv.items || []) {
            room(30);
            const y = doc.y;
            const name = `${it.name}${it.variant ? ` (${it.variant})` : ''}`;
            doc.fillColor(INK).font('Helvetica').fontSize(10).text(name, left, y, { width: width - 220 });
            const nameEnd = doc.y;
            doc.text(String(it.quantity), right - 200, y, { width: 40, align: 'right' });
            doc.text(rs(it.amount), right - 130, y, { width: 130, align: 'right' });
            doc.y = nameEnd;
            doc.fillColor(MUTED).fontSize(8.5).text(`${rs(it.unitPrice)} each`, left, doc.y, { width: width - 220 });
            for (const a of it.addons || []) {
                doc.text(`+ ${a.name}${a.price ? `  ${rs(a.price)}` : ''}`, left + 8, doc.y, { width: width - 228 });
            }
            doc.y += 5;
        }
        rule();

        // Charges and total.
        for (const line of inv.charges || []) {
            row(line.note ? `${line.label}  (${line.note})` : line.label, rs(line.amount));
        }
        doc.y += 2;
        rule();
        row('Total', rs(inv.total), { bold: true, size: 12 });

        for (const extra of inv.paidSeparately || []) {
            row(`${extra.label}${extra.note ? `  (${extra.note})` : ''}`, rs(extra.amount), { color: MUTED });
        }
        if (inv.payment?.refundAmount > 0) {
            row('Refunded', rs(inv.payment.refundAmount), { color: MUTED });
        }

        // Footer.
        doc.y += 14;
        room(40);
        const p = inv.platform || {};
        doc.fillColor(MUTED).font('Helvetica').fontSize(8.5)
            .text([p.name, p.address].filter(Boolean).join(', '), left, doc.y, { width })
            .text([p.email, p.phone].filter(Boolean).join('  ·  '), { width })
            .text('This is a computer-generated invoice and needs no signature.', { width });

        doc.end();
    });
}
