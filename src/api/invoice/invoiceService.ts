import { prisma } from '../../lib/prisma';
import AppError from '../../models/AppError';

/**
 * Derive Indian Financial Year (e.g., "2026-27") for a given date.
 * Financial Year starts April 1 (month index 3).
 */
export function getFinancialYear(date: Date = new Date()): string {
  const d = new Date(date);
  const year = d.getFullYear();
  const startYear = d.getMonth() >= 3 ? year : year - 1;
  const endYearShort = String((startYear + 1) % 100).padStart(2, '0');
  return `${startYear}-${endYearShort}`;
}

export interface AllocatedInvoiceNumber {
  invoiceNumber: string;
  channelPrefix: string;
  seqNumber: number;
}

/**
 * Atomically allocate the next invoice number for a channel using InvoiceSequence.
 * Format:
 *  - Online (Website):  esdo_2026-27_1700, esdo_2026-27_1701...
 *  - Offline (Admin):   ESDO_2026-27_1000, ESDO_2026-27_1001...
 * Uses row-level locking on InvoiceSequence (O(1) fast path) and skips any
 * pre-existing sequence numbers (e.g., 1700–1715) via an indexed gap lookup.
 * Must be called inside a transaction (`tx`) that also inserts the Invoice row.
 */
export async function allocateNextInvoiceNumber(
  source: 'ADMIN' | 'WEBSITE' | string,
  date: Date = new Date(),
  tx: any = prisma
): Promise<AllocatedInvoiceNumber> {
  const isAdmin = typeof source === 'string' && source.trim().toUpperCase() === 'ADMIN';
  const prefix = isAdmin ? 'ESDO' : 'esdo';
  const defaultStart = isAdmin ? 1000 : 1700;
  const fy = getFinancialYear(date);

  await tx.$executeRaw`
    INSERT INTO "InvoiceSequence" ("prefix", "nextSeq", "updatedAt")
    VALUES (${prefix}, ${defaultStart}, CURRENT_TIMESTAMP)
    ON CONFLICT ("prefix") DO NOTHING
  `;

  const seqRows = await tx.$queryRaw<Array<{ nextSeq: number }>>`
    SELECT "nextSeq"
    FROM "InvoiceSequence"
    WHERE "prefix" = ${prefix}
    FOR UPDATE
  `;

  let candidate = Math.max(Number(seqRows[0]?.nextSeq ?? defaultStart), defaultStart);

  // Fast path: O(log N) unique index check; only run gap-finder when colliding with pre-existing numbers
  const existingAtCandidate = await tx.invoice.findFirst({
    where: { channelPrefix: prefix, seqNumber: candidate },
    select: { id: true },
  });

  if (existingAtCandidate) {
    const gapRows = await tx.$queryRaw<Array<{ nextFree: number }>>`
      SELECT i."seqNumber" + 1 AS "nextFree"
      FROM "Invoice" i
      WHERE i."channelPrefix" = ${prefix}
        AND i."seqNumber" >= ${candidate}
        AND NOT EXISTS (
          SELECT 1
          FROM "Invoice" i2
          WHERE i2."channelPrefix" = ${prefix}
            AND i2."seqNumber" = i."seqNumber" + 1
        )
      ORDER BY i."seqNumber" ASC
      LIMIT 1
    `;

    if (gapRows.length > 0 && Number.isInteger(Number(gapRows[0].nextFree))) {
      candidate = Number(gapRows[0].nextFree);
    }
  }

  await tx.$executeRaw`
    UPDATE "InvoiceSequence"
    SET "nextSeq" = ${candidate + 1}, "updatedAt" = CURRENT_TIMESTAMP
    WHERE "prefix" = ${prefix}
  `;

  return {
    invoiceNumber: `${prefix}_${fy}_${candidate}`,
    channelPrefix: prefix,
    seqNumber: candidate,
  };
}

/**
 * Determine the next invoice number based on booking source and financial year.
 */
export async function getNextInvoiceNumber(
  source: 'ADMIN' | 'WEBSITE' | string,
  date: Date = new Date(),
  tx: any = prisma
): Promise<string> {
  const { invoiceNumber } = await allocateNextInvoiceNumber(source, date, tx);
  return invoiceNumber;
}

/**
 * Returns true when a booking was paid entirely using membership balance
 * (no invoice should be generated for such bookings).
 */
export function isMembershipOnlyBooking(booking: {
  paymentMode?: string | null;
  membershipUsed?: number | null;
  totalAmount?: number | null;
}): boolean {
  const mode = typeof booking.paymentMode === 'string' ? booking.paymentMode.trim().toUpperCase() : '';
  if (mode === 'MEMBERSHIP') {
    return true;
  }
  return Number(booking.membershipUsed || 0) > 0 && Number(booking.totalAmount || 0) === 0;
}

/**
 * Generate or retrieve an invoice for a completed booking
 */
export async function generateOrGetInvoiceForBooking(bookingId: string) {
  // Check if invoice already exists for this booking
  const existingInvoice = await prisma.invoice.findUnique({
    where: { bookingId },
    include: {
      customer: {
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
        },
      },
      saloon: true,
      booking: true,
    },
  });

  if (existingInvoice) {
    return existingInvoice;
  }

  // Fetch booking details
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: {
      customer: {
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
        },
      },
      saloon: true,
      items: {
        include: {
          service: true,
          package: true,
          staff: true,
        },
      },
      payment: true,
    },
  });

  if (!booking) {
    throw new AppError('Booking not found', 404);
  }

  if (booking.status !== 'CONFIRMED' && booking.status !== 'COMPLETED') {
    throw new AppError('Invoice can only be generated for confirmed bookings', 400);
  }

  if (!booking.customerId) {
    throw new AppError('Invoice can only be generated for bookings with a customer', 400);
  }

  if (booking.paymentStatus !== 'SUCCESS') {
    throw new AppError('Invoice can only be generated for paid bookings', 400);
  }

  if (isMembershipOnlyBooking(booking)) {
    throw new AppError('Invoices are not generated for bookings paid with membership balance', 400);
  }

  // Snapshot item details - store standard ISO strings in database
  const itemSnapshots = (booking.items || []).map((item) => {
    const actualPrice = Math.round((Number(item.service?.price ?? item.package?.price ?? item.price) || 0) * 100) / 100;
    const price = Math.round((Number(item.price) || 0) * 100) / 100;
    const discountAmount = Math.max(0, Math.round((actualPrice - price) * 100) / 100);
    return {
      id: item.id,
      name: item.service?.name || item.package?.name || 'Appointment Item',
      type: item.packageId ? 'Package' : 'Service',
      gender: item.service?.serviceGender || item.package?.gender || null,
      sacCode: item.service?.sacCode || null,
      staffName: item.staff?.name || null,
      date: item.date || new Date().toISOString(),
      timeSlot: item.timeSlot || '',
      actualPrice,
      discountAmount,
      price,
    };
  });

  const invoiceInclude = {
    customer: {
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
      },
    },
    saloon: true,
    booking: true,
  };

  try {
    return await prisma.$transaction(async (tx) => {
      const allocated = await allocateNextInvoiceNumber(
        booking.source || 'WEBSITE',
        booking.createdAt || new Date(),
        tx
      );

      return tx.invoice.create({
        data: {
          invoiceNumber: allocated.invoiceNumber,
          channelPrefix: allocated.channelPrefix,
          seqNumber: allocated.seqNumber,
          bookingId: booking.id,
          customerId: booking.customerId!,
          saloonId: booking.saloonId || null,
          subtotal: booking.subtotal,
          discount: booking.discount,
          couponDiscount: booking.couponDiscount ?? 0,
          rewardDiscount: booking.rewardDiscount ?? 0,
          totalAmount: booking.totalAmount,
          items: itemSnapshots,
        },
        include: invoiceInclude,
      });
    });
  } catch (err: any) {
    if (err.code === 'P2002') {
      const target = err.meta?.target;
      const targetStr = Array.isArray(target) ? target.join(',') : String(target || '');

      if (targetStr.includes('bookingId')) {
        const alreadyCreated = await prisma.invoice.findUnique({
          where: { bookingId },
          include: invoiceInclude,
        });
        if (alreadyCreated) return alreadyCreated;
      }
    }
    throw err;
  }
}
