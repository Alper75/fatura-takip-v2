import express from 'express';
import { authMiddleware, permissionMiddleware } from '../auth.js';
import { upload } from '../utils/shared.js';
import * as ctrl from '../controllers/invoiceController.js';

const router = express.Router();

const anyInvoiceOrBankPermission = (req, res, next) => {
  if (!req.user) return res.status(401).json({ success: false, message: 'Unauthorized' });
  if (req.user.role === 'super_admin' || req.user.role === 'admin') return next();
  const p = req.user.permissions || {};
  if (p.satisFaturalari === true || p.alisFaturalari === true || p.bankaFinans === true) return next();
  return res.status(403).json({ success: false, message: 'Bu işlem için yetkiniz bulunmamaktadır.' });
};

router.post('/api/luca/mark-transferred', authMiddleware, permissionMiddleware('muhasebeLuca'), ctrl.markLucaTransferred);
router.get('/api/faturalar/:id/odemeler', authMiddleware, anyInvoiceOrBankPermission, ctrl.getFaturaOdemeler);
router.post('/api/faturalar/:id/odeme-ekle', authMiddleware, anyInvoiceOrBankPermission, ctrl.addFaturaOdeme);
router.delete('/api/faturalar/:faturaId/odemeler/:paymentId', authMiddleware, anyInvoiceOrBankPermission, ctrl.deleteFaturaOdeme);
router.post('/api/invoices/import-satis', authMiddleware, permissionMiddleware('satisFaturalari'), ctrl.importSatis);
router.post('/api/invoices/bulk-import-satis', authMiddleware, permissionMiddleware('satisFaturalari'), ctrl.bulkImportSatis);
router.post('/api/invoices/import-from-logo', authMiddleware, anyInvoiceOrBankPermission, ctrl.importFromLogo);
router.post('/api/invoices/import-from-uyumsoft', authMiddleware, anyInvoiceOrBankPermission, ctrl.importFromLogo);
router.post('/api/invoices/parse-xml', authMiddleware, anyInvoiceOrBankPermission, upload.single('file'), ctrl.parseInvoiceXml);
router.get('/api/satis-faturalari', authMiddleware, permissionMiddleware('satisFaturalari'), ctrl.getSatisFaturalari);
router.post('/api/satis-faturalari', authMiddleware, permissionMiddleware('satisFaturalari'), ctrl.createSatisFatura);
router.put('/api/satis-faturalari/:id', authMiddleware, permissionMiddleware('satisFaturalari'), ctrl.updateSatisFatura);
router.delete('/api/satis-faturalari/:id', authMiddleware, permissionMiddleware('satisFaturalari'), ctrl.deleteSatisFatura);
router.post('/api/satis-faturalari/:id/iade-olustur', authMiddleware, permissionMiddleware('satisFaturalari'), ctrl.createSatisIade);
router.get('/api/alis-faturalari', authMiddleware, permissionMiddleware('alisFaturalari'), ctrl.getAlisFaturalari);
router.get('/api/alis-faturalari/:id', authMiddleware, permissionMiddleware('alisFaturalari'), ctrl.getAlisFaturaById);
router.post('/api/alis-faturalari', authMiddleware, permissionMiddleware('alisFaturalari'), ctrl.createAlisFatura);
router.put('/api/alis-faturalari/:id', authMiddleware, permissionMiddleware('alisFaturalari'), ctrl.updateAlisFatura);
router.delete('/api/alis-faturalari/:id', authMiddleware, permissionMiddleware('alisFaturalari'), ctrl.deleteAlisFatura);
router.post('/api/alis-faturalari/:id/iade-olustur', authMiddleware, permissionMiddleware('alisFaturalari'), ctrl.createAlisIade);

export default router;
