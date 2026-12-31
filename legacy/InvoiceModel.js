const mongoose = require('mongoose');

const InvoiceSchema = new mongoose.Schema({
    invoiceNo: { type: String, required: true },
    referenceNo: String,
    districtName: String,
    invoiceDate: { type: String, required: true },
    billRound: String,
    seller: {
        name: String,
        subtitle: String,
        website: String,
        address: String,
        phone: String,
        gstin: String,
        pan: String
    },
    consignee: {
        name: String,
        address: String,
        gstin: String,
        state: String,
        code: String
    },
    woNo: String,
    poDate: String,
    shippingAddress: String,
    items: [{
        sno: Number,
        desc: String,
        qty: Number,
        rate: Number,
        total: Number,
        topic: String,
        type: { type: String },
        location: String,
        count: Number
    }],
    taxType: String,
    cgstRate: Number,
    sgstRate: Number,
    igstRate: Number,
    subTotal: Number,
    grandTotal: Number,
    bank: {
        bankName: String,
        bankBranch: String,
        bankAccountNo: String,
        bankIFSC: String,
        bankMICR: String,
        dueDateDays: Number
    },
    copies: {
        original: { type: Boolean, default: true },
        duplicate: { type: Boolean, default: true },
        account: { type: Boolean, default: true }
    }
}, { timestamps: true });

module.exports = mongoose.model('Invoice', InvoiceSchema);
