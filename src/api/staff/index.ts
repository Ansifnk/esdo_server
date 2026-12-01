import { Router } from 'express';
import {
  createStaff,
  getStaffs,
  getStaffById,
  getStaffBookedSlots,
  updateStaff,
  deleteStaff,
} from './controller';
import { authenticate, hasAuth, optionalAuthenticate } from '../../middlewares/auth';
import { Role } from '../../generated/prisma/enums';

const router = Router();

// Public routes for customer/visitor access
router.get('/', optionalAuthenticate, getStaffs);
router.get('/:id/booked-slots', optionalAuthenticate, getStaffBookedSlots);
router.get('/:id', optionalAuthenticate, getStaffById);

// Protected routes (Admin / Super Admin only)
router.post('/', authenticate, hasAuth({ anyRole: [Role.SUPER_ADMIN, Role.ADMIN] }), createStaff);
router.put('/:id', authenticate, hasAuth({ anyRole: [Role.SUPER_ADMIN, Role.ADMIN] }), updateStaff);
router.delete('/:id', authenticate, hasAuth({ anyRole: [Role.SUPER_ADMIN, Role.ADMIN] }), deleteStaff);

export default router;
