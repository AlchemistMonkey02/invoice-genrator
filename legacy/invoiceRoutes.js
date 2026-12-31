const express = require('express');
const { getInvoices, createInvoice, downloadInvoicePdf, deleteInvoice } = require('../controllers/invoiceController');

const router = express.Router();

router.get('/', getInvoices);
router.post('/', createInvoice);
router.get('/:id/download', downloadInvoicePdf);
router.delete('/:id', deleteInvoice);

module.exports = router;
