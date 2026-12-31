const Invoice = require('../models/Invoice');
const PDFDocument = require('pdfkit');
const asyncHandler = require('../utils/asyncHandler');
const { sendSuccess } = require('../utils/responseHelper');
const fs = require('fs');
const path = require('path');

const getInvoices = asyncHandler(async (req, res) => {
    const invoices = await Invoice.find().sort({ createdAt: -1 });
    const formattedInvoices = invoices.map(inv => {
        const doc = inv.toObject();
        if (doc.items) {
            const subTotal = doc.items.reduce((sum, item) => sum + (item.total || 0), 0);
            let cgstVal = 0;
            let sgstVal = 0;
            let igstVal = 0;

            if (doc.taxType === 'CGST_SGST') {
                cgstVal = subTotal * ((doc.cgstRate || 9) / 100);
                sgstVal = subTotal * ((doc.sgstRate || 9) / 100);
            } else if (doc.taxType === 'IGST') {
                igstVal = subTotal * ((doc.igstRate || 18) / 100);
            }
            doc.subTotal = doc.subTotal || subTotal;
            doc.grandTotal = doc.grandTotal || (subTotal + cgstVal + sgstVal + igstVal);
        }
        return doc;
    });
    return sendSuccess(res, formattedInvoices);
});

const createInvoice = asyncHandler(async (req, res) => {
    const { invoiceNo, referenceNo, districtName, items, taxType, cgstRate, sgstRate, igstRate, billRound } = req.body;
    
    const subTotal = (items || []).reduce((sum, item) => sum + (item.total || 0), 0);
    let cgstVal = 0;
    let sgstVal = 0;
    let igstVal = 0;

    if (taxType === 'CGST_SGST') {
        cgstVal = subTotal * ((cgstRate || 9) / 100);
        sgstVal = subTotal * ((sgstRate || 9) / 100);
    } else if (taxType === 'IGST') {
        igstVal = subTotal * ((igstRate || 18) / 100);
    }
    const grandTotal = subTotal + cgstVal + sgstVal + igstVal;
    
    req.body.subTotal = subTotal;
    req.body.grandTotal = grandTotal;

    const invoice = await Invoice.findOneAndUpdate(
        { invoiceNo },
        req.body,
        { new: true, upsert: true, runValidators: true }
    );

    // Update matching events' payment status and amount
    if (billRound) {
        const Event = require('../models/Event');
        const events = await Event.find({ billRound });
        for (const ev of events) {
            let eventAmount = 0;
            const isRGSA = (ev.trainingType || '').toLowerCase().includes('rgsa') || 
                           (ev.topic || '').toLowerCase().includes('rgsa') ||
                           (ev.eventName || '').toLowerCase().includes('rgsa');
            
            if (isRGSA) {
                eventAmount = 2879730;
            } else {
                const matchingItem = (items || []).find(item => 
                    (item.desc || '').toLowerCase().includes((ev.topic || '').toLowerCase()) ||
                    (item.desc || '').toLowerCase().includes((ev.eventName || '').toLowerCase())
                );
                if (matchingItem) {
                    eventAmount = matchingItem.rate;
                } else {
                    eventAmount = ev.amount || 1000;
                }
            }
            
            ev.amount = eventAmount;
            ev.paymentStatus = 'paid';
            await ev.save();
        }
    }

    return sendSuccess(res, invoice, 201);
});

// Helper for number to words
function numberToWords(num) {
    const a = ['', 'One ', 'Two ', 'Three ', 'Four ', 'Five ', 'Six ', 'Seven ', 'Eight ', 'Nine ', 'Ten ', 'Eleven ', 'Twelve ', 'Thirteen ', 'Fourteen ', 'Fifteen ', 'Sixteen ', 'Seventeen ', 'Eighteen ', 'Nineteen '];
    const b = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
    const g = ['', 'Thousand', 'Lakh', 'Crore'];

    const convertGroup = (n) => {
        let str = '';
        if (n > 99) {
            str += a[Math.floor(n / 100)] + 'Hundred ';
            n %= 100;
        }
        if (n > 19) {
            str += b[Math.floor(n / 10)] + ' ' + a[n % 10];
        } else if (n > 0) {
            str += a[n];
        }
        return str;
    };

    if (num === 0) return 'Zero Rupees Only';
    const mainNum = Math.floor(num);
    const paisaNum = Math.round((num - mainNum) * 100);

    let result = '';
    let temp = mainNum;
    let parts = [];
    
    parts.push(temp % 1000);
    temp = Math.floor(temp / 1000);

    if (temp > 0) {
        parts.push(temp % 100);
        temp = Math.floor(temp / 100);
    }
    if (temp > 0) {
        parts.push(temp % 100);
        temp = Math.floor(temp / 100);
    }
    if (temp > 0) {
        parts.push(temp);
    }

    for (let i = parts.length - 1; i >= 0; i--) {
        const p = parts[i];
        if (p > 0) {
            const groupWord = convertGroup(p);
            result += groupWord + (g[i] ? g[i] + ' ' : '');
        }
    }

    result = result.trim() + ' Rupees';
    if (paisaNum > 0) {
        const paisaWord = convertGroup(paisaNum);
        result += ' and ' + paisaWord.trim() + ' Paisa';
    }
    return result + ' Only.';
}

const { PDFDocument: PDFLibDoc, rgb, StandardFonts } = require('pdf-lib');

const downloadInvoicePdf = asyncHandler(async (req, res) => {
    const invoice = await Invoice.findById(req.params.id);
    if (!invoice) {
        return res.status(404).json({ success: false, message: 'Invoice not found' });
    }

    const doc = new PDFDocument({ margin: 40, size: 'A4', autoFirstPage: false });
    const formatDateString = (dateStr) => {
        if (!dateStr) return '';
        if (/^\d{2}\.\d{2}\.\d{4}$/.test(dateStr)) return dateStr;
        const d = new Date(dateStr);
        if (isNaN(d.getTime())) return dateStr;
        return d.toLocaleDateString('en-GB').replace(/\//g, '.');
    };

    const chunks = [];
    doc.on('data', chunk => chunks.push(chunk));
    doc.on('end', async () => {
        try {
            const pdfkitBuffer = Buffer.concat(chunks);
            const finalPdf = await PDFLibDoc.create();
            const helveticaBold = await finalPdf.embedFont(StandardFonts.HelveticaBold);
            
            const letterPath = 'c:/Users/DELL/Desktop/tmpv2/Revised_Invoice_letter.pdf';
            if (fs.existsSync(letterPath)) {
                const letterBytes = fs.readFileSync(letterPath);
                const letterDoc = await PDFLibDoc.load(letterBytes);
                
                // Draw entire letter body
                const pages = letterDoc.getPages();
                if (pages.length > 0) {
                    const firstPage = pages[0];
                    const refNo = invoice.referenceNo || '';
                    const dateStr = invoice.invoiceDate ? new Date(invoice.invoiceDate).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : '';
                    const district = invoice.districtName || 'Baran';
                    const invNo = invoice.invoiceNo || '';
                    const woNo = invoice.woNo || '';
                    const poDate = invoice.poDate ? new Date(invoice.poDate).toLocaleDateString('en-GB').replace(/\//g, '.') : '';
                    
                    const fontBold = helveticaBold;
                    const fontRegular = await finalPdf.embedFont(StandardFonts.Helvetica);
                    
                    // 1. Ref & Date at top
                    if (refNo) {
                        firstPage.drawText(`Reference Number: ${refNo}`, { x: 50, y: firstPage.getHeight() - 150, size: 10, font: fontBold, color: rgb(0, 0, 0) });
                    }
                    if (dateStr) {
                        firstPage.drawText(`Date: ${dateStr}`, { x: firstPage.getWidth() - 150, y: firstPage.getHeight() - 150, size: 10, font: fontBold, color: rgb(0, 0, 0) });
                    }
                    
                    // 2. To Address
                    let currY = firstPage.getHeight() - 180;
                    firstPage.drawText('To,', { x: 50, y: currY, size: 11, font: fontBold, color: rgb(0, 0, 0) });
                    currY -= 15;
                    firstPage.drawText('The Secretary,', { x: 50, y: currY, size: 11, font: fontRegular, color: rgb(0, 0, 0) });
                    currY -= 15;
                    firstPage.drawText('Panchayati Raj Department,', { x: 50, y: currY, size: 11, font: fontRegular, color: rgb(0, 0, 0) });
                    currY -= 15;
                    firstPage.drawText('Government of Rajasthan.', { x: 50, y: currY, size: 11, font: fontRegular, color: rgb(0, 0, 0) });
                    
                    currY -= 40;
                    
                    // 3. Subject
                    firstPage.drawText('Sub: ', { x: 50, y: currY, size: 11, font: fontBold, color: rgb(0, 0, 0) });
                    firstPage.drawText(`Submission of Invoice for Capacity Building Trainings and Exposure Visit under RGSA Scheme for`, { x: 80, y: currY, size: 11, font: fontRegular, color: rgb(0, 0, 0) });
                    currY -= 15;
                    firstPage.drawText(`FY 2025-2026 in ${district}.`, { x: 80, y: currY, size: 11, font: fontRegular, color: rgb(0, 0, 0) });
                    
                    currY -= 40;
                    
                    // 4. Ref line
                    firstPage.drawText('Ref: ', { x: 50, y: currY, size: 11, font: fontBold, color: rgb(0, 0, 0) });
                    firstPage.drawText(woNo, { x: 80, y: currY, size: 11, font: fontRegular, color: rgb(0, 0, 0) });
                    firstPage.drawText(`Date: ${poDate}`, { x: firstPage.getWidth() - 200, y: currY, size: 11, font: fontBold, color: rgb(0, 0, 0) });
                    
                    currY -= 40;
                    
                    // 5. Salutation & Body
                    firstPage.drawText('Sir,', { x: 50, y: currY, size: 11, font: fontRegular, color: rgb(0, 0, 0) });
                    currY -= 25;
                    
                    const p1 = `We hereby submit our invoice for the District Level Capacity Building Trainings conducted under Job Work for Capacity Building & Training and IEC Activities, as per the approved Annual Action Plan for the Financial Year 2025-2026 under RGSA. These trainings were successfully organized in District ${district}.`;
                    
                    // Manual simple text wrapping
                    const words = p1.split(' ');
                    let line = '';
                    for(let i = 0; i < words.length; i++) {
                        const testLine = line + words[i] + ' ';
                        const textWidth = fontRegular.widthOfTextAtSize(testLine, 11);
                        if(textWidth > (firstPage.getWidth() - 100) && i > 0) {
                            firstPage.drawText(line, { x: 50, y: currY, size: 11, font: fontRegular, color: rgb(0, 0, 0) });
                            line = words[i] + ' ';
                            currY -= 15;
                        } else {
                            line = testLine;
                        }
                    }
                    firstPage.drawText(line, { x: 50, y: currY, size: 11, font: fontRegular, color: rgb(0, 0, 0) });
                    
                    currY -= 30;
                    firstPage.drawText('In support of this submission, we are enclosing the following documents:', { x: 50, y: currY, size: 11, font: fontRegular, color: rgb(0, 0, 0) });
                    
                    currY -= 25;
                    firstPage.drawText('1. Invoice details (', { x: 60, y: currY, size: 11, font: fontRegular, color: rgb(0, 0, 0) });
                    firstPage.drawText(invNo, { x: 60 + fontRegular.widthOfTextAtSize('1. Invoice details (', 11), y: currY, size: 11, font: fontBold, color: rgb(0, 0, 0) });
                    firstPage.drawText(`) - for the trainings conducted in ${district} district along with`, { x: 60 + fontRegular.widthOfTextAtSize('1. Invoice details (', 11) + fontBold.widthOfTextAtSize(invNo, 11), y: currY, size: 11, font: fontRegular, color: rgb(0, 0, 0) });
                    currY -= 15;
                    firstPage.drawText('   Panchayati Raj Department.', { x: 60, y: currY, size: 11, font: fontRegular, color: rgb(0, 0, 0) });
                    
                    currY -= 20;
                    const enc2 = '2. Training details - including the chain of documents issued by the CEO and BDO, along with';
                    firstPage.drawText(enc2, { x: 60, y: currY, size: 11, font: fontRegular, color: rgb(0, 0, 0) });
                    currY -= 15;
                    firstPage.drawText('   their corresponding signed letters and supporting documents. (Annexure).', { x: 60, y: currY, size: 11, font: fontRegular, color: rgb(0, 0, 0) });
                    
                    currY -= 50;
                    firstPage.drawText('Yours sincerely,', { x: 50, y: currY, size: 11, font: fontBold, color: rgb(0, 0, 0) });
                    
                    // Sign-off signature goes below...
                }

                const letterPages = await finalPdf.copyPages(letterDoc, letterDoc.getPageIndices());
                letterPages.forEach(page => finalPdf.addPage(page));
            }

            const invoiceDoc = await PDFLibDoc.load(pdfkitBuffer);
            const invoicePages = await finalPdf.copyPages(invoiceDoc, invoiceDoc.getPageIndices());
            invoicePages.forEach(page => finalPdf.addPage(page));

            const pdfBytes = await finalPdf.save();
            const safeFilename = invoice.invoiceNo.replace(/[^a-zA-Z0-9]/g, '_');
            const dispositionType = req.query.inline === 'true' ? 'inline' : 'attachment';
            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader('Content-Disposition', `${dispositionType}; filename="Invoice_${safeFilename}.pdf"`);
            res.send(Buffer.from(pdfBytes));
        } catch (error) {
            console.error('Error merging PDF:', error);
            if (!res.headersSent) {
                res.status(500).json({ success: false, message: 'Failed to generate PDF' });
            }
        }
    });

    const activeCopies = [];
    if (invoice.copies) {
        if (invoice.copies.original) activeCopies.push('original');
        if (invoice.copies.duplicate) activeCopies.push('duplicate');
        if (invoice.copies.account) activeCopies.push('account');
    }
    if (activeCopies.length === 0) {
        activeCopies.push('original');
    }

        activeCopies.forEach((copyName, index) => {
        doc.addPage();
        doc.fillColor('black');

        const margin = 30;
        const pageW = 595;
        const width = pageW - margin * 2;
        const rightEdge = margin + width;
        
        // Title
        doc.fontSize(12).font('Helvetica-Bold').text('BILL OF SUPPLY', margin, 30, { align: 'center', width });

        // Row 1 (y: 45 to 130)
        let row1Y = 45;
        let row2Y = 130;
        let row3Y = 200;
        let tableTop = 300;

        let col1 = margin;
        let col2 = margin + 250;
        let col3 = col2 + 140;
        
        doc.fontSize(9).font('Helvetica-Bold').text('U.P. Industrial Consultants Ltd.', col1 + 5, row1Y + 5);
        doc.fontSize(8).font('Helvetica').text('5th Floor, Kabir Bhawan\nG.T. Road, Kanpur-208002, Uttar Pradesh', col1 + 5, row1Y + 17);
        
        doc.font('Helvetica-Bold').text('Invoice No.', col2 + 5, row1Y + 5);
        doc.font('Helvetica').text(invoice.invoiceNo || 'UPICO/751/25-26', col2 + 5, row1Y + 15);
        
        doc.font('Helvetica-Bold').text('Dated: ', col3 + 5, row1Y + 5, { continued: true }).font('Helvetica').text(formatDateString(invoice.invoiceDate));
        
        doc.font('Helvetica-Bold').text('Delivery Note', col2 + 5, row1Y + 40);
        doc.font('Helvetica').text('Mode/Terms of Payment', col3 + 5, row1Y + 40);

        doc.font('Helvetica-Bold').text('GSTIN/UIN: ', col1 + 5, row2Y + 5, { continued: true }).font('Helvetica').text('09AAACU1882B2ZH');
        doc.font('Helvetica-Bold').text('State Name: ', col1 + 5, row2Y + 17, { continued: true }).font('Helvetica').text('Uttar Pradesh, Code: 09');
        doc.font('Helvetica-Bold').text('CIN: ', col1 + 5, row2Y + 29, { continued: true }).font('Helvetica').text('U51109UP1974PLC003879');
        doc.font('Helvetica-Bold').text('E-Mail: ', col1 + 5, row2Y + 50, { continued: true }).font('Helvetica').text('info@upicon.in');

        doc.font('Helvetica-Bold').text('Work Order No. & Date. ', col2 + 5, row2Y + 5);
        doc.font('Helvetica').text(invoice.woNo || 'F4 () PRD/DP/RGSA/TRAINING/2024-25/39004, Date: 30/04/2025', col2 + 5, row2Y + 15, { width: 130 });
        
        doc.font('Helvetica-Bold').text(`Buyer's Order No.-`, col2 + 5, row2Y + 50, { continued: true }).font('Helvetica').text('39004');
        
        doc.font('Helvetica-Bold').text('Other References: ', col3 + 5, row2Y + 5).font('Helvetica').text('RajKaj Ref. No.: 15011576', col3 + 5, row2Y + 15);
        doc.font('Helvetica-Bold').text('Dated:', col3 + 5, row2Y + 50, { continued: true }).font('Helvetica').text(formatDateString(invoice.poDate || '30.04.2025'));

        doc.font('Helvetica-Bold').text('Consignee (Ship to)', col1 + 5, row3Y + 5);
        doc.font('Helvetica').text('State Government\nSecretary, Panchayati Raj, Secretariat Premises\nJaipur, Rajasthan', col1 + 5, row3Y + 17);
        doc.font('Helvetica-Bold').text('State Name      : Rajasthan, Code: 08', col1 + 5, row3Y + 45);

        doc.font('Helvetica-Bold').text('Buyer (Bill to)', col1 + 5, row3Y + 55);
        doc.font('Helvetica').text('State Government\nSecretary, Panchayati Raj, Secretariat Premises\nJaipur, Rajasthan', col1 + 5, row3Y + 67);
        doc.font('Helvetica-Bold').text('State Name      : Rajasthan, Code: 08', col1 + 5, row3Y + 95);

        doc.font('Helvetica-Bold').text('Dispatch Doc No. - ', col2 + 5, row3Y + 5, { continued: true }).font('Helvetica').text('NA');
        doc.font('Helvetica-Bold').text('Delivery Note Date- ', col3 + 5, row3Y + 5, { continued: true }).font('Helvetica').text('NA');
        
        doc.font('Helvetica-Bold').text('Dispatched through', col2 + 5, row3Y + 35);
        doc.font('Helvetica-Bold').text('Destination', col3 + 5, row3Y + 35);
        doc.font('Helvetica').text('Terms of Delivery', col2 + 5, row3Y + 60);

        doc.lineWidth(0.5).strokeColor('black');
        doc.rect(margin, row1Y, width, tableTop - row1Y).stroke();
        doc.moveTo(margin, row2Y).lineTo(rightEdge, row2Y).stroke();
        doc.moveTo(margin, row3Y).lineTo(rightEdge, row3Y).stroke();
        doc.moveTo(col2, row1Y).lineTo(col2, tableTop).stroke();
        doc.moveTo(col3, row1Y).lineTo(col3, tableTop).stroke();
        doc.moveTo(col2, row1Y + 35).lineTo(rightEdge, row1Y + 35).stroke();
        doc.moveTo(col1, row2Y + 45).lineTo(rightEdge, row2Y + 45).stroke();
        doc.moveTo(col2, row3Y + 30).lineTo(rightEdge, row3Y + 30).stroke();
        doc.moveTo(col2, row3Y + 55).lineTo(rightEdge, row3Y + 55).stroke();
        
        let colSNo = margin;
        let colDesc = margin + 35;
        let colHSN = margin + 265;
        let colQty = margin + 335;
        let colRate = margin + 400;
        let colAmount = margin + 460;
        
        doc.font('Helvetica-Bold');
        let headerY = tableTop + 5;
        doc.text('S. No.', colSNo, headerY, { width: 35, align: 'center' });
        doc.text('Particulars', colDesc + 5, headerY);
        doc.text('HSN/SAC', colHSN, headerY, { width: 70, align: 'center' });
        doc.text('Quantity', colQty, headerY, { width: 65, align: 'center' });
        doc.text('Rate', colRate, headerY, { width: 60, align: 'center' });
        doc.text('Amount', colAmount, headerY, { width: rightEdge - colAmount, align: 'center' });
        
        doc.moveTo(margin, tableTop + 20).lineTo(rightEdge, tableTop + 20).stroke();

        let currentY = tableTop + 30;
        const subTotal = invoice.items.reduce((sum, item) => sum + (item.total || 0), 0);
        
        invoice.items.forEach(item => {
            doc.fontSize(8).font('Helvetica');
            doc.text(item.sno.toString(), colSNo, currentY, { width: 35, align: 'center' });
            
            doc.font('Helvetica-Bold').text(item.desc || '', colDesc + 10, currentY, { width: 210 });
            
            doc.font('Helvetica').text('999294', colHSN, currentY, { width: 70, align: 'center' });
            doc.text(item.qty.toString(), colQty, currentY, { width: 65, align: 'center' });
            doc.text(item.rate.toString(), colRate, currentY, { width: 60, align: 'center' });
            doc.font('Helvetica-Bold').text(item.total.toLocaleString('en-IN', { minimumFractionDigits: 2 }), colAmount, currentY, { width: rightEdge - colAmount - 5, align: 'right' });
            
            const lines = Math.ceil((item.desc || '').length / 35);
            currentY += Math.max(lines * 12, 30);
        });
        
        let tableBottom = Math.max(currentY + 10, 500);
        
        doc.rect(margin, tableTop, width, tableBottom - tableTop).stroke();
        doc.moveTo(colDesc, tableTop).lineTo(colDesc, tableBottom).stroke();
        doc.moveTo(colHSN, tableTop).lineTo(colHSN, tableBottom).stroke();
        doc.moveTo(colQty, tableTop).lineTo(colQty, tableBottom).stroke();
        doc.moveTo(colRate, tableTop).lineTo(colRate, tableBottom).stroke();
        doc.moveTo(colAmount, tableTop).lineTo(colAmount, tableBottom).stroke();
        
        let footY = tableBottom;
        doc.font('Helvetica-Bold').text('Total', colRate, footY + 5, { width: 60, align: 'right' });
        doc.text(`₹ ${subTotal.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`, colAmount, footY + 5, { width: rightEdge - colAmount - 5, align: 'right' });
        doc.moveTo(margin, footY + 20).lineTo(rightEdge, footY + 20).stroke();
        footY += 20;
        
        doc.font('Helvetica').text('Amount Chargeable (in words)', margin + 5, footY + 5);
        doc.font('Helvetica-Bold').text(numberToWords(subTotal), margin + 5, footY + 15);
        doc.font('Helvetica-Oblique').text('E. & O. E.', colHSN, footY + 15);
        doc.font('Helvetica-Bold').text('HSN/SAC: 999294', margin + 5, footY + 30);
        doc.moveTo(margin, footY + 45).lineTo(rightEdge, footY + 45).stroke();
        footY += 45;
        
        doc.font('Helvetica-Bold').text('Taxable Value', colRate, footY + 5, { width: 60, align: 'right' });
        doc.font('Helvetica').text('0.00', colAmount, footY + 5, { width: rightEdge - colAmount - 5, align: 'right' });
        doc.moveTo(colRate, footY + 15).lineTo(rightEdge, footY + 15).stroke();
        doc.font('Helvetica-Bold').text('Total', colRate, footY + 20, { width: 60, align: 'right' });
        doc.text(subTotal.toLocaleString('en-IN', { minimumFractionDigits: 2 }), colAmount, footY + 20, { width: rightEdge - colAmount - 5, align: 'right' });
        doc.moveTo(margin, footY + 35).lineTo(rightEdge, footY + 35).stroke();
        footY += 35;
        
        doc.font('Helvetica').text('Tax Amount (in words): ', margin + 5, footY + 5, { continued: true }).font('Helvetica-Bold').text('NIL');
        doc.font('Helvetica-Bold').text(`Company's CST No.    : `, margin + 5, footY + 30, { continued: true }).font('Helvetica').text('09437510490');
        doc.font('Helvetica-Bold').text(`Company's PAN        : `, margin + 5, footY + 40, { continued: true }).font('Helvetica').text('AAACU1882B');
        doc.font('Helvetica-Bold').text('Declaration', margin + 5, footY + 50);
        doc.font('Helvetica').text('We declare that this invoice shows the actual price of\nthe service described and that all particulars are true\nand correct.', margin + 5, footY + 65, { width: 240 });
        
        const rightPanelX = margin + 250;
        doc.moveTo(rightPanelX, footY).lineTo(rightPanelX, footY + 140).stroke();
        
        doc.font('Helvetica-Bold').text(`Company's Bank Details`, rightPanelX + 5, footY + 5);
        doc.font('Helvetica').text(`Bank Name          : `, rightPanelX + 5, footY + 15, { continued: true }).font('Helvetica-Bold').text(`UBI A/C 644501010050164`);
        doc.font('Helvetica').text(`A/c No.            : `, rightPanelX + 5, footY + 25, { continued: true }).font('Helvetica-Bold').text(`644501010050164`);
        doc.font('Helvetica').text(`Branch & IFS Code: Vibhuti Khand Gomti Nagar Lucknow &\nUBIN0564451`, rightPanelX + 5, footY + 35);
        
        doc.moveTo(rightPanelX, footY + 60).lineTo(rightEdge, footY + 60).stroke();
        
        doc.font('Helvetica-Bold').text('for U.P. Industrial Consultants Ltd.', rightPanelX, footY + 65, { width: rightEdge - rightPanelX, align: 'center' });
        doc.font('Helvetica-Bold').text('Authorized Signatory', rightPanelX, footY + 125, { width: rightEdge - rightPanelX, align: 'center' });
        
        doc.rect(margin, tableBottom, width, footY + 140 - tableBottom).stroke();
        
        doc.font('Helvetica').text('SUBJECT TO LUCKNOW JURISDICTION', margin, footY + 145, { align: 'center', width });
    });

    doc.end();
});

const deleteInvoice = asyncHandler(async (req, res) => {
    const invoice = await Invoice.findByIdAndDelete(req.params.id);
    if (!invoice) {
        return res.status(404).json({ success: false, message: 'Invoice not found' });
    }
    return sendSuccess(res, { message: 'Invoice deleted successfully' });
});

module.exports = {
    getInvoices,
    createInvoice,
    downloadInvoicePdf,
    deleteInvoice
};
