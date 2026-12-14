import { Router } from 'express';
import {
  getInvoiceByBookingId,
  getInvoiceByMembershipId,
  getInvoiceById,
} from './invoiceController';
import { authenticate } from '../../middlewares/auth';

const router = Router();

router.get('/booking/:bookingId', authenticate, getInvoiceByBookingId);
router.get('/membership/:membershipId', authenticate, getInvoiceByMembershipId);
router.get('/:id', authenticate, getInvoiceById);

export default router;
