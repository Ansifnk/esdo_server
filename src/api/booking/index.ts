import { Router } from 'express';
import {
  getBookings,
  getBookingById,
  getCustomerBookings,
  getCustomerBookingById,
  getAdminBookings,
  getAdminBookingById,
  updateBookingStatus,
  createAdminBooking,
  validateAdminBookingCoupon,
  updatePackageItemServiceStaffs,
} from './bookingController';
import { authenticate, hasAuth } from '../../middlewares/auth';
import { Role } from '../../generated/prisma/enums';

const router = Router();

router.get('/', authenticate, getBookings);
router.get('/admin/all', authenticate, hasAuth({ anyRole: [Role.ADMIN, Role.SUPER_ADMIN] }), getAdminBookings);
router.post('/admin/validate-coupon', authenticate, hasAuth({ anyRole: [Role.ADMIN, Role.SUPER_ADMIN] }), validateAdminBookingCoupon);
router.post('/admin', authenticate, hasAuth({ anyRole: [Role.ADMIN, Role.SUPER_ADMIN] }), createAdminBooking);
router.get('/:id', authenticate, getBookingById);
router.put('/:id/status', authenticate, hasAuth({ anyRole: [Role.ADMIN, Role.SUPER_ADMIN] }), updateBookingStatus);
router.put('/:id/items/:itemId/service-staffs', authenticate, hasAuth({ anyRole: [Role.ADMIN, Role.SUPER_ADMIN] }), updatePackageItemServiceStaffs);

export default router;


