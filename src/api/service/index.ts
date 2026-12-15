import { Router } from 'express';
import {
  createService,
  getServices,
  getServiceById,
  getServiceReviews,
  updateService,
  deleteService,
} from './controller';
import { getDiscoveryServices } from './discovery';
import { authenticate, hasAuth, optionalAuthenticate } from '../../middlewares/auth';
import { Role } from '../../generated/prisma/enums';

const router = Router();

// Public routes for customer/visitor access
router.get('/discovery', optionalAuthenticate, getDiscoveryServices);
router.get('/', optionalAuthenticate, getServices);
router.get('/:id', optionalAuthenticate, getServiceById);
router.get('/:id/reviews', getServiceReviews);

// Protected routes (Admin / Super Admin only)
router.post('/', authenticate, hasAuth({ anyRole: [Role.SUPER_ADMIN, Role.ADMIN] }), createService);
router.put('/:id', authenticate, hasAuth({ anyRole: [Role.SUPER_ADMIN, Role.ADMIN] }), updateService);
router.delete('/:id', authenticate, hasAuth({ anyRole: [Role.SUPER_ADMIN, Role.ADMIN] }), deleteService);

export default router;
