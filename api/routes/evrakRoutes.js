import express from 'express';
import { authMiddleware } from '../auth.js';
import { upload } from '../utils/shared.js';
import * as ctrl from '../controllers/evrakController.js';

const router = express.Router();

const anyEvrakPermission = (req, res, next) => {
  if (!req.user) return res.status(401).json({ success: false, message: 'Unauthorized' });
  if (req.user.role === 'super_admin' || req.user.role === 'admin') return next();
  const p = req.user.permissions || {};
  if (p.alisFaturalari === true || p.satisFaturalari === true || p.muhasebeLuca === true) return next();
  return res.status(403).json({ success: false, message: 'Bu işlem için yetkiniz bulunmamaktadır (alisFaturalari/satisFaturalari/muhasebeLuca).' });
};

router.get('/api/evrak-havuzu', authMiddleware, anyEvrakPermission, ctrl.listEvrakHavuzu);
router.post('/api/evrak-havuzu/upload', authMiddleware, anyEvrakPermission, upload.array('files', 50), ctrl.uploadEvrakHavuzu);
router.get('/api/evrak-havuzu/:id/file', authMiddleware, anyEvrakPermission, ctrl.getEvrakFile);
router.put('/api/evrak-havuzu/:id', authMiddleware, anyEvrakPermission, ctrl.updateEvrakHavuzu);
router.post('/api/evrak-havuzu/:id/reanalyze', authMiddleware, anyEvrakPermission, ctrl.reanalyzeEvrak);
router.post('/api/evrak-havuzu/:id/approve', authMiddleware, anyEvrakPermission, ctrl.approveEvrak);
router.post('/api/evrak-havuzu/bulk-approve', authMiddleware, anyEvrakPermission, ctrl.bulkApproveEvrak);
router.delete('/api/evrak-havuzu/:id', authMiddleware, anyEvrakPermission, ctrl.deleteEvrakHavuzu);

export default router;
