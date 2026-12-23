import { Router } from 'express';
import { authenticate, hasAuth } from '../../middlewares/auth';
import { Role } from '../../generated/prisma/enums';
import {
  attendanceReportController,
  dashboardReportController,
  gstReportController,
  pendingAmountsReportController,
  performanceReportController,
  salesReportController,
  summaryReportController,
} from './reportsController';

const router = Router();

router.use(authenticate, hasAuth({ anyRole: [Role.ADMIN, Role.SUPER_ADMIN] }));

router.get('/dashboard', dashboardReportController);
router.get('/summary', summaryReportController);
router.get('/sales', salesReportController);
router.get('/gst', gstReportController);
router.get('/attendance', attendanceReportController);
router.get('/pending-amounts', pendingAmountsReportController);
router.get('/performance', performanceReportController);

export default router;
