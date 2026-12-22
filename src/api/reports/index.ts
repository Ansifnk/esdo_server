import { Router } from 'express';
import { authenticate, hasAuth } from '../../middlewares/auth';
import { Role } from '../../generated/prisma/enums';
import { dashboardReportController } from './reportsController';

const router = Router();

router.use(authenticate, hasAuth({ anyRole: [Role.ADMIN, Role.SUPER_ADMIN] }));

router.get('/dashboard', dashboardReportController);

export default router;
