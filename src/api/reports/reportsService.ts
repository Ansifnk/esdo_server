import { prisma } from '../../lib/prisma';
import {
  AttendanceStatus,
  BookingSource,
  BookingStatus,
  PaymentMode,
  PaymentStatus,
  Role,
  ServiceGender,
} from '../../generated/prisma/enums';

export type SalesGranularity =
  | 'hourly'
  | 'daily'
  | 'weekly'
  | 'monthly'
  | 'quarterly'
  | 'yearly';

export type CustomerTypeFilter = 'all' | 'member' | 'non_member';

export interface ReportFilters {
  startDate?: string;
  endDate?: string;
  saloonId?: string;
  staffId?: string;
  categoryId?: string;
  paymentMode?: string;
  source?: string;
  status?: string;
  gender?: string;
  customerType?: CustomerTypeFilter;
  search?: string;
  granularity?: SalesGranularity;
}

export interface ReportPaginationOptions {
  page: number;
  limit: number;
  exportAll?: boolean;
}

const STANDARD_SHIFT_HOURS = 9;

export const resolveEffectiveSaloonId = (
  user: any,
  requestedSaloonId?: string
): string | undefined => {
  const roles: string[] = Array.isArray(user?.roles)
    ? user.roles.map((r: any) => r.role)
    : [];
  const isSuperAdmin = roles.includes(Role.SUPER_ADMIN);

  if (!isSuperAdmin) {
    return user?.saloonId || '__UNASSIGNED_SALOON__';
  }
  if (requestedSaloonId && requestedSaloonId !== 'all') {
    return requestedSaloonId;
  }
  return undefined;
};

const parseDateRange = (startDate?: string, endDate?: string) => {
  const now = new Date();
  const defaultStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
  const defaultEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 23, 59, 59, 999));

  let start = defaultStart;
  let end = defaultEnd;

  if (startDate) {
    start = startDate.includes('T')
      ? new Date(startDate)
      : new Date(`${startDate}T00:00:00.000Z`);
  }
  if (endDate) {
    end = endDate.includes('T')
      ? new Date(endDate)
      : new Date(`${endDate}T23:59:59.999Z`);
  }

  const startDateStr = start.toISOString().slice(0, 10);
  const endDateStr = end.toISOString().slice(0, 10);

  const durationMs = Math.max(24 * 60 * 60 * 1000, end.getTime() - start.getTime() + 1);
  const prevEnd = new Date(start.getTime() - 1);
  const prevStart = new Date(prevEnd.getTime() - durationMs + 1);

  return { start, end, startDateStr, endDateStr, prevStart, prevEnd };
};

const calcPctDelta = (current: number, previous: number): number | null => {
  if (previous <= 0) return current > 0 ? 100 : 0;
  return Math.round(((current - previous) / previous) * 100);
};

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * Resolves 5% GST for a booking, preferring persisted Invoice.taxAmount when > 0
 * and falling back to InvoiceModal's 5% of netTaxable (subtotal - discount) when
 * historical booking invoices were saved with default taxAmount = 0.
 */
const resolveBookingTax = (b: {
  status?: BookingStatus | string;
  subtotal?: number | null;
  discount?: number | null;
  totalAmount?: number | null;
  invoice?: { taxAmount?: number | null } | null;
}) => {
  if (b.status === BookingStatus.DUMMY_BOOKING || b.status === BookingStatus.CANCELLED) {
    return 0;
  }
  if ((b.invoice?.taxAmount || 0) > 0) {
    return round2(b.invoice!.taxAmount!);
  }
  if ((b.totalAmount || 0) <= 0) {
    return 0;
  }
  const netTaxable = Math.max(0, round2((b.subtotal || 0) - (b.discount || 0)));
  return round2(netTaxable * 0.05);
};

const resolveInvoiceTax = (inv: {
  subtotal?: number | null;
  discount?: number | null;
  taxAmount?: number | null;
  totalAmount?: number | null;
}) => {
  if ((inv.taxAmount || 0) > 0) {
    return {
      taxableValue: round2(inv.subtotal || 0),
      totalTax: round2(inv.taxAmount!),
    };
  }
  if ((inv.totalAmount || 0) <= 0) {
    return { taxableValue: 0, totalTax: 0 };
  }
  const netTaxable = Math.max(0, round2((inv.subtotal || 0) - (inv.discount || 0)));
  return {
    taxableValue: netTaxable,
    totalTax: round2(netTaxable * 0.05),
  };
};

const buildBookingWhere = (
  filters: ReportFilters,
  effectiveSaloonId: string | undefined,
  options: { excludeDummy?: boolean; applyStatusFilter?: boolean } = {}
) => {
  const { excludeDummy = true, applyStatusFilter = true } = options;
  const { start, end } = parseDateRange(filters.startDate, filters.endDate);

  const where: any = {
    createdAt: { gte: start, lte: end },
  };

  if (effectiveSaloonId) {
    where.saloonId = effectiveSaloonId;
  }

  if (applyStatusFilter && filters.status && filters.status !== 'all') {
    where.status = filters.status as BookingStatus;
  } else if (excludeDummy) {
    where.status = { not: BookingStatus.DUMMY_BOOKING };
  }

  if (filters.paymentMode && filters.paymentMode !== 'all') {
    where.paymentMode = filters.paymentMode as PaymentMode;
  }

  if (filters.source && filters.source !== 'all') {
    where.source = filters.source as BookingSource;
  }

  const itemSome: any = {};
  let hasItemFilter = false;

  if (filters.staffId && filters.staffId !== 'all') {
    hasItemFilter = true;
    itemSome.OR = [
      { staffId: filters.staffId },
      { serviceAssignments: { some: { staffId: filters.staffId } } },
    ];
  }

  const serviceFilter: any = {};
  let hasServiceFilter = false;

  if (filters.categoryId && filters.categoryId !== 'all') {
    hasServiceFilter = true;
    serviceFilter.categories = { some: { id: filters.categoryId } };
  }

  if (filters.gender && filters.gender !== 'all') {
    hasServiceFilter = true;
    serviceFilter.serviceGender = filters.gender as ServiceGender;
  }

  if (hasServiceFilter) {
    hasItemFilter = true;
    itemSome.service = serviceFilter;
  }

  if (hasItemFilter) {
    where.items = { some: itemSome };
  }

  if (filters.customerType === 'member') {
    where.customer = {
      ...(where.customer || {}),
      memberships: { some: { isActive: true } },
    };
  } else if (filters.customerType === 'non_member') {
    where.customer = {
      ...(where.customer || {}),
      memberships: { none: { isActive: true } },
    };
  }

  const q = filters.search?.trim();
  if (q) {
    where.AND = [
      ...(where.AND || []),
      {
        OR: [
          { bookingNumber: { contains: q, mode: 'insensitive' } },
          { customer: { name: { contains: q, mode: 'insensitive' } } },
          { customer: { phone: { contains: q, mode: 'insensitive' } } },
        ],
      },
    ];
  }

  return where;
};

// ============================================================================
// 1. SUMMARY REPORT
// ============================================================================
export const getSummaryReport = async (
  filters: ReportFilters,
  effectiveSaloonId: string | undefined
) => {
  const { start, end, prevStart, prevEnd } = parseDateRange(filters.startDate, filters.endDate);
  const whereAll = buildBookingWhere(filters, effectiveSaloonId, {
    excludeDummy: false,
    applyStatusFilter: false,
  });

  const prevWhere: any = {
    ...whereAll,
    createdAt: { gte: prevStart, lte: prevEnd },
    status: { notIn: [BookingStatus.DUMMY_BOOKING, BookingStatus.CANCELLED] },
  };

  const [bookings, invoiceCount, prevBookings, prevInvoiceCount] = await Promise.all([
    prisma.booking.findMany({
      where: whereAll,
      select: {
        id: true,
        status: true,
        subtotal: true,
        discount: true,
        totalAmount: true,
        customerId: true,
        createdAt: true,
        invoice: { select: { id: true, taxAmount: true } },
      },
      orderBy: { createdAt: 'asc' },
    }),
    prisma.invoice.count({
      where: {
        issuedAt: { gte: start, lte: end },
        ...(effectiveSaloonId ? { saloonId: effectiveSaloonId } : {}),
      },
    }),
    prisma.booking.findMany({
      where: prevWhere,
      select: { totalAmount: true, customerId: true },
    }),
    prisma.invoice.count({
      where: {
        issuedAt: { gte: prevStart, lte: prevEnd },
        ...(effectiveSaloonId ? { saloonId: effectiveSaloonId } : {}),
      },
    }),
  ]);

  let totalSales = 0;
  let totalTax = 0;
  let opened = 0;
  let attended = 0;
  let cancelled = 0;
  let dummy = 0;
  const uniqueCustomersSet = new Set<string>();
  const trendMap = new Map<
    string,
    { date: string; sales: number; bookings: number; cancelled: number }
  >();

  for (const b of bookings) {
    const dayKey = b.createdAt.toISOString().slice(0, 10);
    if (!trendMap.has(dayKey)) {
      trendMap.set(dayKey, { date: dayKey, sales: 0, bookings: 0, cancelled: 0 });
    }
    const bucket = trendMap.get(dayKey)!;

    if (b.status === BookingStatus.DUMMY_BOOKING) {
      dummy += 1;
      continue;
    }

    if (b.customerId) {
      uniqueCustomersSet.add(b.customerId);
    }

    if (b.status === BookingStatus.PENDING || b.status === BookingStatus.CONFIRMED) {
      opened += 1;
      totalSales += b.totalAmount;
      totalTax += resolveBookingTax(b);
      bucket.sales += b.totalAmount;
      bucket.bookings += 1;
    } else if (b.status === BookingStatus.COMPLETED) {
      attended += 1;
      totalSales += b.totalAmount;
      totalTax += resolveBookingTax(b);
      bucket.sales += b.totalAmount;
      bucket.bookings += 1;
    } else if (b.status === BookingStatus.CANCELLED) {
      cancelled += 1;
      bucket.cancelled += 1;
    }
  }

  const dailyTrend = Array.from(trendMap.values()).map((d) => ({
    ...d,
    sales: round2(d.sales),
  }));

  const prevSales = prevBookings.reduce((s, b) => s + (b.totalAmount || 0), 0);
  const prevUniqueCustomers = new Set(prevBookings.map((b) => b.customerId).filter(Boolean)).size;

  return {
    kpis: {
      totalSales: round2(totalSales),
      totalTax: round2(totalTax),
      billsGenerated: invoiceCount,
      uniqueCustomers: uniqueCustomersSet.size,
      openedAppointments: opened,
      attendedAppointments: attended,
      cancelledAppointments: cancelled,
      dummySlotsExcluded: dummy,
      totalAppointments: opened + attended + cancelled,
      deltas: {
        totalSales: calcPctDelta(totalSales, prevSales),
        billsGenerated: calcPctDelta(invoiceCount, prevInvoiceCount),
        uniqueCustomers: calcPctDelta(uniqueCustomersSet.size, prevUniqueCustomers),
      },
    },
    statusBreakdown: [
      { name: 'Opened', value: opened, key: 'opened' },
      { name: 'Attended', value: attended, key: 'attended' },
      { name: 'Cancelled', value: cancelled, key: 'cancelled' },
    ],
    dailyTrend,
  };
};

// ============================================================================
// 2. SALES REPORT
// ============================================================================
const getBucketKeyAndLabel = (date: Date, granularity: SalesGranularity) => {
  const iso = date.toISOString();
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth(); // 0-11
  const d = date.getUTCDate();

  switch (granularity) {
    case 'hourly': {
      const hour = String(date.getUTCHours()).padStart(2, '0');
      const day = iso.slice(0, 10);
      return { key: `${day} ${hour}:00`, label: `${day.slice(5)} ${hour}:00` };
    }
    case 'weekly': {
      const tmp = new Date(Date.UTC(y, m, d));
      const dayNum = tmp.getUTCDay() || 7;
      tmp.setUTCDate(tmp.getUTCDate() - dayNum + 1);
      const weekStart = tmp.toISOString().slice(0, 10);
      return { key: weekStart, label: `Wk ${weekStart}` };
    }
    case 'monthly': {
      const ym = `${y}-${String(m + 1).padStart(2, '0')}`;
      return { key: ym, label: ym };
    }
    case 'quarterly': {
      const q = Math.floor(m / 3) + 1;
      return { key: `${y}-Q${q}`, label: `Q${q} ${y}` };
    }
    case 'yearly': {
      return { key: `${y}`, label: `${y}` };
    }
    case 'daily':
    default: {
      const day = iso.slice(0, 10);
      return { key: day, label: day };
    }
  }
};

export const getSalesReport = async (
  filters: ReportFilters,
  effectiveSaloonId: string | undefined
) => {
  const { start, end, prevStart, prevEnd } = parseDateRange(filters.startDate, filters.endDate);
  const granularity: SalesGranularity = filters.granularity || 'daily';
  const where = buildBookingWhere(filters, effectiveSaloonId, {
    excludeDummy: true,
    applyStatusFilter: true,
  });

  // Exclude cancelled bookings from sales revenue unless user explicitly filtered for CANCELLED
  if (!filters.status || filters.status === 'all') {
    where.status = {
      notIn: [BookingStatus.DUMMY_BOOKING, BookingStatus.CANCELLED],
    };
  }

  const prevWhere: any = {
    ...where,
    createdAt: { gte: prevStart, lte: prevEnd },
  };

  const membershipWhere: any = {
    createdAt: { gte: start, lte: end },
  };
  if (filters.source && filters.source !== 'all') {
    membershipWhere.source = filters.source as BookingSource;
  }
  if (effectiveSaloonId) {
    membershipWhere.customer = { defaultSaloonId: effectiveSaloonId };
  }

  const prevMembershipWhere: any = {
    ...membershipWhere,
    createdAt: { gte: prevStart, lte: prevEnd },
  };

  const [bookings, memberships, prevBookings, prevMemberships] = await Promise.all([
    prisma.booking.findMany({
      where,
      include: {
        customer: { select: { id: true, name: true, phone: true } },
        saloon: { select: { id: true, name: true } },
        invoice: { select: { invoiceNumber: true, taxAmount: true, subtotal: true } },
        items: {
          include: {
            service: { select: { id: true, name: true, serviceGender: true, sacCode: true } },
            package: { select: { id: true, name: true } },
            staff: { select: { id: true, name: true, image: true } },
            serviceAssignments: {
              include: { staff: { select: { id: true, name: true, image: true } } },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.membership.findMany({
      where: membershipWhere,
      select: {
        id: true,
        amount: true,
        source: true,
        createdAt: true,
        invoice: { select: { taxAmount: true } },
      },
    }),
    prisma.booking.findMany({
      where: prevWhere,
      select: {
        subtotal: true,
        discount: true,
        totalAmount: true,
        invoice: { select: { taxAmount: true } },
        items: { select: { serviceId: true, price: true } },
      },
    }),
    prisma.membership.findMany({
      where: prevMembershipWhere,
      select: {
        amount: true,
        invoice: { select: { taxAmount: true } },
      },
    }),
  ]);

  let grossSales = 0;
  let gstCollected = 0;
  let serviceSales = 0;
  let packageSales = 0;
  let membershipSales = 0;
  let walletSales = 0;

  const seriesMap = new Map<
    string,
    {
      key: string;
      label: string;
      sales: number;
      gst: number;
      bills: number;
      serviceSales: number;
      packageSales: number;
      membershipSales: number;
      walletSales: number;
    }
  >();

  const paymentModeMap = new Map<string, { mode: string; amount: number; count: number }>();
  const sourceMap = new Map<string, { source: string; amount: number; count: number }>();
  const genderMap = new Map<string, { gender: string; amount: number; count: number }>();
  const stylistMap = new Map<
    string,
    { staffId: string; staffName: string; staffImage: string | null; count: number; revenue: number }
  >();

  const dailySparkMap = new Map<
    string,
    { date: string; sales: number; gst: number; bills: number; serviceSales: number }
  >();

  for (const b of bookings) {
    const tax = resolveBookingTax(b);
    const total = b.totalAmount || 0;
    const wallet = b.membershipUsed || 0;
    const dayKey = b.createdAt.toISOString().slice(0, 10);

    if (!dailySparkMap.has(dayKey)) {
      dailySparkMap.set(dayKey, { date: dayKey, sales: 0, gst: 0, bills: 0, serviceSales: 0 });
    }
    const sparkDay = dailySparkMap.get(dayKey)!;
    sparkDay.sales += total;
    sparkDay.gst += tax;
    sparkDay.bills += 1;

    grossSales += total;
    gstCollected += tax;
    walletSales += wallet;

    const { key, label } = getBucketKeyAndLabel(b.createdAt, granularity);
    if (!seriesMap.has(key)) {
      seriesMap.set(key, {
        key,
        label,
        sales: 0,
        gst: 0,
        bills: 0,
        serviceSales: 0,
        packageSales: 0,
        membershipSales: 0,
        walletSales: 0,
      });
    }
    const bucket = seriesMap.get(key)!;
    bucket.sales += total;
    bucket.gst += tax;
    bucket.bills += 1;
    bucket.walletSales += wallet;

    // Payment Mode
    const mode = b.paymentMode || 'OTHER';
    if (!paymentModeMap.has(mode)) {
      paymentModeMap.set(mode, { mode, amount: 0, count: 0 });
    }
    const pm = paymentModeMap.get(mode)!;
    pm.amount += total;
    pm.count += 1;

    // Source
    const src = b.source === BookingSource.WEBSITE ? 'Online (Website)' : 'Walk-in (Admin)';
    if (!sourceMap.has(src)) {
      sourceMap.set(src, { source: src, amount: 0, count: 0 });
    }
    const sm = sourceMap.get(src)!;
    sm.amount += total;
    sm.count += 1;

    for (const item of b.items) {
      const itemPrice = item.price || 0;
      if (item.serviceId && item.service) {
        serviceSales += itemPrice;
        bucket.serviceSales += itemPrice;
        sparkDay.serviceSales += itemPrice;

        const g = item.service.serviceGender || 'UNI';
        if (!genderMap.has(g)) {
          genderMap.set(g, { gender: g, amount: 0, count: 0 });
        }
        const gm = genderMap.get(g)!;
        gm.amount += itemPrice;
        gm.count += 1;
      } else if (item.packageId && item.package) {
        packageSales += itemPrice;
        bucket.packageSales += itemPrice;
      }

      // Stylist attribution
      const assignedStaff =
        item.serviceAssignments && item.serviceAssignments.length > 0
          ? item.serviceAssignments.map((sa) => sa.staff).filter(Boolean)
          : item.staff
          ? [item.staff]
          : [];

      if (assignedStaff.length > 0) {
        const share = itemPrice / assignedStaff.length;
        for (const st of assignedStaff) {
          if (!st) continue;
          if (!stylistMap.has(st.id)) {
            stylistMap.set(st.id, {
              staffId: st.id,
              staffName: st.name,
              staffImage: st.image || null,
              count: 0,
              revenue: 0,
            });
          }
          const smEntry = stylistMap.get(st.id)!;
          smEntry.count += 1;
          smEntry.revenue += share;
        }
      }
    }
  }

  // Include Membership plan purchases in membershipSales & timeSeries
  for (const m of memberships) {
    const amt = m.amount || 0;
    const mTax = m.invoice?.taxAmount || 0;
    membershipSales += amt;
    grossSales += amt;
    gstCollected += mTax;

    const dayKey = m.createdAt.toISOString().slice(0, 10);
    if (!dailySparkMap.has(dayKey)) {
      dailySparkMap.set(dayKey, { date: dayKey, sales: 0, gst: 0, bills: 0, serviceSales: 0 });
    }
    const sparkDay = dailySparkMap.get(dayKey)!;
    sparkDay.sales += amt;
    sparkDay.gst += mTax;
    sparkDay.bills += 1;

    const { key, label } = getBucketKeyAndLabel(m.createdAt, granularity);
    if (!seriesMap.has(key)) {
      seriesMap.set(key, {
        key,
        label,
        sales: 0,
        gst: 0,
        bills: 0,
        serviceSales: 0,
        packageSales: 0,
        membershipSales: 0,
        walletSales: 0,
      });
    }
    const bucket = seriesMap.get(key)!;
    bucket.sales += amt;
    bucket.gst += mTax;
    bucket.bills += 1;
    bucket.membershipSales += amt;
  }

  const timeSeries = Array.from(seriesMap.values())
    .sort((a, b) => a.key.localeCompare(b.key))
    .map((s) => ({
      ...s,
      sales: round2(s.sales),
      gst: round2(s.gst),
      serviceSales: round2(s.serviceSales),
      packageSales: round2(s.packageSales),
      membershipSales: round2(s.membershipSales),
      walletSales: round2(s.walletSales),
    }));

  const billCount = bookings.length + memberships.length;
  const prevGross =
    prevBookings.reduce((s, b) => s + (b.totalAmount || 0), 0) +
    prevMemberships.reduce((s, m) => s + (m.amount || 0), 0);
  const prevGst =
    prevBookings.reduce((s, b) => s + resolveBookingTax(b), 0) +
    prevMemberships.reduce((s, m) => s + (m.invoice?.taxAmount || 0), 0);
  const prevNet = prevGross - prevGst;
  const prevBills = prevBookings.length + prevMemberships.length;
  const prevServiceSales = prevBookings.reduce(
    (s, b) => s + b.items.filter((i) => i.serviceId).reduce((x, i) => x + (i.price || 0), 0),
    0
  );

  return {
    totals: {
      grossSales: round2(grossSales),
      netSales: round2(grossSales - gstCollected),
      gstCollected: round2(gstCollected),
      billCount,
      avgBillValue: billCount > 0 ? round2(grossSales / billCount) : 0,
      serviceSales: round2(serviceSales),
      packageSales: round2(packageSales),
      membershipSales: round2(membershipSales),
      walletSales: round2(walletSales),
      deltas: {
        grossSales: calcPctDelta(grossSales, prevGross),
        netSales: calcPctDelta(grossSales - gstCollected, prevNet),
        gstCollected: calcPctDelta(gstCollected, prevGst),
        billCount: calcPctDelta(billCount, prevBills),
        serviceSales: calcPctDelta(serviceSales, prevServiceSales),
      },
    },
    timeSeries,
    dailySparkline: Array.from(dailySparkMap.values())
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((d) => ({
        ...d,
        sales: round2(d.sales),
        gst: round2(d.gst),
        serviceSales: round2(d.serviceSales),
      })),
    byPaymentMode: Array.from(paymentModeMap.values()).map((x) => ({
      ...x,
      amount: round2(x.amount),
    })),
    bySource: Array.from(sourceMap.values()).map((x) => ({
      ...x,
      amount: round2(x.amount),
    })),
    byGender: Array.from(genderMap.values()).map((x) => ({
      ...x,
      amount: round2(x.amount),
    })),
    byStylist: Array.from(stylistMap.values())
      .map((x) => ({ ...x, revenue: round2(x.revenue) }))
      .sort((a, b) => b.revenue - a.revenue),
  };
};

// ============================================================================
// 3. ATTENDANCE REPORT
// ============================================================================
const parseTimeToMinutes = (val?: string | null): number | null => {
  if (!val) return null;
  const trimmed = val.trim();
  if (!trimmed) return null;

  // ISO timestamp
  if (trimmed.includes('T')) {
    const dt = new Date(trimmed);
    if (!Number.isNaN(dt.getTime())) {
      return dt.getHours() * 60 + dt.getMinutes();
    }
  }

  // "HH:mm" or "HH:mm:ss" or "hh:mm AM/PM"
  const ampmMatch = trimmed.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$/i);
  if (ampmMatch) {
    let h = parseInt(ampmMatch[1], 10);
    const m = parseInt(ampmMatch[2], 10);
    const meridiem = ampmMatch[3]?.toUpperCase();
    if (meridiem === 'PM' && h < 12) h += 12;
    if (meridiem === 'AM' && h === 12) h = 0;
    return h * 60 + m;
  }

  return null;
};

export const getAttendanceReport = async (
  filters: ReportFilters,
  effectiveSaloonId: string | undefined
) => {
  const { startDateStr, endDateStr } = parseDateRange(filters.startDate, filters.endDate);

  const where: any = {
    date: { gte: startDateStr, lte: endDateStr },
  };
  if (effectiveSaloonId) {
    where.saloonId = effectiveSaloonId;
  }
  if (filters.staffId && filters.staffId !== 'all') {
    where.staffId = filters.staffId;
  }

  const records = await prisma.staffAttendance.findMany({
    where,
    include: {
      staff: { select: { id: true, name: true, type: true, phone: true } },
      saloon: { select: { id: true, name: true } },
    },
    orderBy: [{ date: 'desc' }],
  });

  const staffMap = new Map<
    string,
    {
      staffId: string;
      staffName: string;
      staffType: string;
      saloonName: string;
      daysWorked: number;
      lateDays: number;
      halfDays: number;
      absentDays: number;
      onLeaveDays: number;
      totalHours: number;
      overtimeHours: number;
    }
  >();

  let totalWorked = 0;
  let totalAbsent = 0;
  let totalHalfDay = 0;
  let totalOnLeave = 0;
  let totalOvertimeHours = 0;

  for (const r of records) {
    if (!staffMap.has(r.staffId)) {
      staffMap.set(r.staffId, {
        staffId: r.staffId,
        staffName: r.staff?.name || 'Unknown',
        staffType: r.staff?.type || 'STYLIST',
        saloonName: r.saloon?.name || '-',
        daysWorked: 0,
        lateDays: 0,
        halfDays: 0,
        absentDays: 0,
        onLeaveDays: 0,
        totalHours: 0,
        overtimeHours: 0,
      });
    }
    const entry = staffMap.get(r.staffId)!;

    if (r.status === AttendanceStatus.PRESENT) {
      entry.daysWorked += 1;
      totalWorked += 1;
    } else if (r.status === AttendanceStatus.LATE) {
      entry.daysWorked += 1;
      entry.lateDays += 1;
      totalWorked += 1;
    } else if (r.status === AttendanceStatus.HALF_DAY) {
      entry.halfDays += 1;
      totalHalfDay += 1;
    } else if (r.status === AttendanceStatus.ABSENT) {
      entry.absentDays += 1;
      totalAbsent += 1;
    } else if (r.status === AttendanceStatus.ON_LEAVE) {
      entry.onLeaveDays += 1;
      totalOnLeave += 1;
    }

    const inMin = parseTimeToMinutes(r.checkIn);
    const outMin = parseTimeToMinutes(r.checkOut);
    if (inMin !== null && outMin !== null && outMin > inMin) {
      const hours = (outMin - inMin) / 60;
      const ot = Math.max(0, hours - STANDARD_SHIFT_HOURS);
      entry.totalHours += hours;
      entry.overtimeHours += ot;
      totalOvertimeHours += ot;
    }
  }

  const allRows = Array.from(staffMap.values())
    .map((e) => ({
      ...e,
      totalHours: round2(e.totalHours),
      overtimeHours: round2(e.overtimeHours),
    }))
    .sort((a, b) => b.daysWorked - a.daysWorked);

  return {
    totals: {
      employeesCount: allRows.length,
      totalWorked,
      totalAbsent,
      totalHalfDay,
      totalOnLeave,
      totalOvertimeHours: round2(totalOvertimeHours),
    },
    chartData: allRows.slice(0, 15),
    allRows,
  };
};

// ============================================================================
// 4. UNIFIED DASHBOARD REPORT
// ============================================================================
export const getDashboardReport = async (
  filters: ReportFilters,
  effectiveSaloonId: string | undefined
) => {
  const [summary, sales, attendance] = await Promise.all([
    getSummaryReport(filters, effectiveSaloonId),
    getSalesReport(filters, effectiveSaloonId),
    getAttendanceReport(filters, effectiveSaloonId),
  ]);

  return { summary, sales, attendance };
};

// ============================================================================
// 5. DRILL-DOWN & FULL-EXPORT REPORTS (CONFIGURED MODULES)
// ============================================================================
const paginateList = <T>(items: T[], pagination: ReportPaginationOptions) => {
  const total = items.length;
  if (pagination.exportAll) {
    return {
      rows: items,
      pagination: {
        total,
        totalPages: 1,
        currentPage: 1,
        limit: total || pagination.limit,
      },
    };
  }
  const limit = Math.max(1, pagination.limit || 20);
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const currentPage = Math.min(Math.max(1, pagination.page || 1), totalPages);
  const offset = (currentPage - 1) * limit;
  return {
    rows: items.slice(offset, offset + limit),
    pagination: {
      total,
      totalPages,
      currentPage,
      limit,
    },
  };
};

// 5A. Summary Drill-Down (Daily summary + KPIs)
export const getSummaryDrilldownReport = async (
  filters: ReportFilters,
  effectiveSaloonId: string | undefined,
  pagination: ReportPaginationOptions
) => {
  const summary = await getSummaryReport(filters, effectiveSaloonId);
  const where = buildBookingWhere(filters, effectiveSaloonId, {
    excludeDummy: false,
    applyStatusFilter: false,
  });

  const bookings = await prisma.booking.findMany({
    where,
    select: {
      id: true,
      status: true,
      subtotal: true,
      discount: true,
      totalAmount: true,
      customerId: true,
      createdAt: true,
      invoice: { select: { id: true, taxAmount: true } },
    },
    orderBy: { createdAt: 'desc' },
  });

  const dayMap = new Map<
    string,
    {
      date: string;
      totalSales: number;
      taxCollected: number;
      billsGenerated: number;
      openedAppointments: number;
      attendedAppointments: number;
      cancelledAppointments: number;
      dummySlotsExcluded: number;
      customerIds: Set<string>;
    }
  >();

  for (const b of bookings) {
    const dateKey = b.createdAt.toISOString().slice(0, 10);
    if (!dayMap.has(dateKey)) {
      dayMap.set(dateKey, {
        date: dateKey,
        totalSales: 0,
        taxCollected: 0,
        billsGenerated: 0,
        openedAppointments: 0,
        attendedAppointments: 0,
        cancelledAppointments: 0,
        dummySlotsExcluded: 0,
        customerIds: new Set<string>(),
      });
    }
    const day = dayMap.get(dateKey)!;

    if (b.status === BookingStatus.DUMMY_BOOKING) {
      day.dummySlotsExcluded += 1;
      continue;
    }

    if (b.status === BookingStatus.PENDING || b.status === BookingStatus.CONFIRMED) {
      day.openedAppointments += 1;
    } else if (b.status === BookingStatus.COMPLETED) {
      day.attendedAppointments += 1;
    } else if (b.status === BookingStatus.CANCELLED) {
      day.cancelledAppointments += 1;
    }

    if (b.status !== BookingStatus.CANCELLED) {
      day.totalSales += b.totalAmount || 0;
      day.taxCollected += resolveBookingTax(b);
      if (b.invoice?.id) day.billsGenerated += 1;
      if (b.customerId) day.customerIds.add(b.customerId);
    }
  }

  const allRows = Array.from(dayMap.values())
    .sort((a, b) => b.date.localeCompare(a.date))
    .map((d) => ({
      date: d.date,
      totalSales: round2(d.totalSales),
      taxCollected: round2(d.taxCollected),
      billsGenerated: d.billsGenerated,
      openedAppointments: d.openedAppointments,
      attendedAppointments: d.attendedAppointments,
      cancelledAppointments: d.cancelledAppointments,
      uniqueCustomers: d.customerIds.size,
      dummySlotsExcluded: d.dummySlotsExcluded,
    }));

  const paged = paginateList(allRows, pagination);
  return {
    kpis: summary.kpis,
    rows: paged.rows,
    pagination: paged.pagination,
  };
};

// 5B. Sales Drill-Down (Bill-wise + Item-wise for Excel)
export const getSalesDrilldownReport = async (
  filters: ReportFilters,
  effectiveSaloonId: string | undefined,
  pagination: ReportPaginationOptions
) => {
  const sales = await getSalesReport(filters, effectiveSaloonId);
  const where = buildBookingWhere(filters, effectiveSaloonId, {
    excludeDummy: true,
    applyStatusFilter: true,
  });
  if (!filters.status || filters.status === 'all') {
    where.status = { notIn: [BookingStatus.DUMMY_BOOKING, BookingStatus.CANCELLED] };
  }

  const bookings = await prisma.booking.findMany({
    where,
    include: {
      customer: { select: { id: true, name: true, phone: true } },
      saloon: { select: { id: true, name: true } },
      invoice: { select: { invoiceNumber: true, taxAmount: true, subtotal: true } },
      items: {
        include: {
          service: { select: { id: true, name: true, serviceGender: true } },
          package: { select: { id: true, name: true } },
          staff: { select: { id: true, name: true } },
          serviceAssignments: { include: { staff: { select: { id: true, name: true } } } },
        },
      },
    },
    orderBy: { createdAt: 'desc' },
  });

  const billRows = bookings.map((b) => {
    const discountTotal = round2((b.discount || 0) + (b.couponDiscount || 0) + (b.rewardDiscount || 0));
    const tax = resolveBookingTax(b);
    const total = round2(b.totalAmount || 0);
    const netSales = round2(total - tax);
    const serviceAmount = round2(
      b.items.filter((i) => i.serviceId).reduce((s, i) => s + (i.price || 0), 0)
    );
    const packageAmount = round2(
      b.items.filter((i) => i.packageId && !i.serviceId).reduce((s, i) => s + (i.price || 0), 0)
    );
    const staffNames = Array.from(
      new Set(
        b.items
          .flatMap((i) => [
            i.staff?.name,
            ...i.serviceAssignments.map((a) => a.staff?.name),
          ])
          .filter(Boolean)
      )
    ).join(', ');

    return {
      id: b.id,
      date: b.createdAt.toISOString().slice(0, 10),
      bookingNumber: b.bookingNumber,
      invoiceNumber: b.invoice?.invoiceNumber || '-',
      customerName: b.customer?.name || 'Walk-in Customer',
      customerPhone: b.customer?.phone || '-',
      saloonName: b.saloon?.name || '-',
      source: b.source === BookingSource.WEBSITE ? 'Online (Website)' : 'Walk-in (Admin)',
      paymentMode: b.paymentMode || 'CASH',
      paymentStatus: b.paymentStatus,
      status: b.status,
      stylists: staffNames || '-',
      serviceSales: serviceAmount,
      packageSales: packageAmount,
      walletUsed: round2(b.membershipUsed || 0),
      discount: discountTotal,
      netSales,
      gstCollected: tax,
      totalAmount: total,
    };
  });

  const itemRows = pagination.exportAll
    ? bookings.flatMap((b) =>
        b.items.map((item) => ({
          date: b.createdAt.toISOString().slice(0, 10),
          bookingNumber: b.bookingNumber,
          invoiceNumber: b.invoice?.invoiceNumber || '-',
          saloonName: b.saloon?.name || '-',
          itemType: item.packageId && !item.serviceId ? 'Package' : 'Service',
          itemName: item.service?.name || item.package?.name || 'Item',
          gender: item.service?.serviceGender || '-',
          stylist:
            item.staff?.name ||
            item.serviceAssignments.map((a) => a.staff?.name).filter(Boolean).join(', ') ||
            '-',
          price: round2(item.price || 0),
          paymentMode: b.paymentMode || 'CASH',
          source: b.source,
        }))
      )
    : undefined;

  const paged = paginateList(billRows, pagination);
  return {
    totals: sales.totals,
    rows: paged.rows,
    itemRows,
    pagination: paged.pagination,
  };
};

// 5C. GST / Invoice Tax Summary Report
export const getGstReport = async (
  filters: ReportFilters,
  effectiveSaloonId: string | undefined,
  pagination: ReportPaginationOptions
) => {
  const { start, end } = parseDateRange(filters.startDate, filters.endDate);
  const where: any = {
    issuedAt: { gte: start, lte: end },
  };
  if (effectiveSaloonId) {
    where.saloonId = effectiveSaloonId;
  }
  const q = filters.search?.trim();
  if (q) {
    where.OR = [
      { invoiceNumber: { contains: q, mode: 'insensitive' } },
      { customer: { name: { contains: q, mode: 'insensitive' } } },
      { customer: { phone: { contains: q, mode: 'insensitive' } } },
    ];
  }

  const invoices = await prisma.invoice.findMany({
    where,
    include: {
      customer: { select: { id: true, name: true, phone: true } },
      saloon: { select: { id: true, name: true } },
      booking: { select: { id: true, bookingNumber: true, paymentMode: true, source: true } },
      membership: { select: { id: true } },
    },
    orderBy: { issuedAt: 'desc' },
  });

  let totalTaxableValue = 0;
  let totalDiscount = 0;
  let totalGst = 0;
  let totalInvoiceValue = 0;

  const channelMap = new Map<
    string,
    { channel: string; invoiceCount: number; taxableValue: number; cgst: number; sgst: number; totalTax: number; totalAmount: number }
  >();

  const allRows = invoices.map((inv) => {
    const discount = round2((inv.discount || 0) + (inv.couponDiscount || 0) + (inv.rewardDiscount || 0));
    const { taxableValue, totalTax } = resolveInvoiceTax(inv);
    const cgst = round2(totalTax / 2);
    const sgst = round2(totalTax - cgst);
    const totalAmount = round2(inv.totalAmount || 0);
    const channel = inv.channelPrefix || (inv.membershipId ? 'MEM' : 'INV');

    totalTaxableValue += taxableValue;
    totalDiscount += discount;
    totalGst += totalTax;
    totalInvoiceValue += totalAmount;

    if (!channelMap.has(channel)) {
      channelMap.set(channel, {
        channel,
        invoiceCount: 0,
        taxableValue: 0,
        cgst: 0,
        sgst: 0,
        totalTax: 0,
        totalAmount: 0,
      });
    }
    const ch = channelMap.get(channel)!;
    ch.invoiceCount += 1;
    ch.taxableValue += taxableValue;
    ch.cgst += cgst;
    ch.sgst += sgst;
    ch.totalTax += totalTax;
    ch.totalAmount += totalAmount;

    return {
      id: inv.id,
      issuedAt: inv.issuedAt.toISOString().slice(0, 10),
      invoiceNumber: inv.invoiceNumber,
      channel,
      referenceNumber: inv.booking?.bookingNumber || (inv.membershipId ? 'Membership' : '-'),
      customerName: inv.customer?.name || 'Customer',
      customerPhone: inv.customer?.phone || '-',
      saloonName: inv.saloon?.name || '-',
      taxRatePct: totalTax > 0 ? 5 : 0,
      taxableValue,
      discount,
      cgst,
      sgst,
      totalTax,
      totalAmount,
    };
  });

  const paged = paginateList(allRows, pagination);
  return {
    totals: {
      invoiceCount: allRows.length,
      taxableValue: round2(totalTaxableValue),
      totalDiscount: round2(totalDiscount),
      cgst: round2(totalGst / 2),
      sgst: round2(totalGst - round2(totalGst / 2)),
      totalTax: round2(totalGst),
      totalInvoiceValue: round2(totalInvoiceValue),
    },
    channelSummary: Array.from(channelMap.values()).map((c) => ({
      ...c,
      taxableValue: round2(c.taxableValue),
      cgst: round2(c.cgst),
      sgst: round2(c.sgst),
      totalTax: round2(c.totalTax),
      totalAmount: round2(c.totalAmount),
    })),
    rows: paged.rows,
    pagination: paged.pagination,
  };
};

// 5D. Attendance Drill-Down Report
export const getAttendanceDrilldownReport = async (
  filters: ReportFilters,
  effectiveSaloonId: string | undefined,
  pagination: ReportPaginationOptions
) => {
  const attendance = await getAttendanceReport(filters, effectiveSaloonId);
  const q = filters.search?.trim().toLowerCase();
  const filteredRows = q
    ? attendance.allRows.filter(
        (r) =>
          r.staffName.toLowerCase().includes(q) ||
          r.saloonName.toLowerCase().includes(q) ||
          r.staffType.toLowerCase().includes(q)
      )
    : attendance.allRows;

  const paged = paginateList(filteredRows, pagination);
  return {
    totals: attendance.totals,
    rows: paged.rows,
    pagination: paged.pagination,
  };
};

// 5E. Pending Amounts (Customer Receivables)
export const getPendingAmountsReport = async (
  filters: ReportFilters,
  effectiveSaloonId: string | undefined,
  pagination: ReportPaginationOptions
) => {
  const { start, end } = parseDateRange(filters.startDate, filters.endDate);
  const where: any = {
    createdAt: { gte: start, lte: end },
    paymentStatus: PaymentStatus.PENDING,
    status: { notIn: [BookingStatus.CANCELLED, BookingStatus.DUMMY_BOOKING] },
  };
  if (effectiveSaloonId) {
    where.saloonId = effectiveSaloonId;
  }
  const q = filters.search?.trim();
  if (q) {
    where.OR = [
      { bookingNumber: { contains: q, mode: 'insensitive' } },
      { customer: { name: { contains: q, mode: 'insensitive' } } },
      { customer: { phone: { contains: q, mode: 'insensitive' } } },
    ];
  }

  const pendingBookings = await prisma.booking.findMany({
    where,
    include: {
      customer: { select: { id: true, name: true, phone: true, email: true } },
      saloon: { select: { id: true, name: true } },
      invoice: { select: { invoiceNumber: true } },
    },
    orderBy: { createdAt: 'asc' },
  });

  const nowMs = Date.now();
  let totalOutstanding = 0;
  let overdueCount = 0;

  const allRows = pendingBookings.map((b) => {
    const balance = round2(b.totalAmount || 0);
    const ageDays = Math.max(0, Math.floor((nowMs - b.createdAt.getTime()) / (24 * 60 * 60 * 1000)));
    const isOverdue = ageDays > 0;
    if (isOverdue) overdueCount += 1;
    totalOutstanding += balance;

    return {
      id: b.id,
      date: b.createdAt.toISOString().slice(0, 10),
      bookingNumber: b.bookingNumber,
      invoiceNumber: b.invoice?.invoiceNumber || '-',
      customerName: b.customer?.name || 'Customer',
      customerPhone: b.customer?.phone || '-',
      saloonName: b.saloon?.name || '-',
      bookingStatus: b.status,
      paymentMode: b.paymentMode || 'CASH',
      ageDays,
      isOverdue,
      amountDue: balance,
    };
  });

  const paged = paginateList(allRows, pagination);
  return {
    totals: {
      pendingCount: allRows.length,
      overdueCount,
      totalOutstanding: round2(totalOutstanding),
    },
    rows: paged.rows,
    pagination: paged.pagination,
  };
};

// 5F. Branch & Stylist Performance Report
export const getPerformanceReport = async (
  filters: ReportFilters,
  effectiveSaloonId: string | undefined,
  pagination: ReportPaginationOptions
) => {
  const { start, end } = parseDateRange(filters.startDate, filters.endDate);
  const where = buildBookingWhere(filters, effectiveSaloonId, {
    excludeDummy: true,
    applyStatusFilter: false,
  });
  where.status = { notIn: [BookingStatus.DUMMY_BOOKING, BookingStatus.CANCELLED] };

  const [bookings, reviews] = await Promise.all([
    prisma.booking.findMany({
      where,
      include: {
        saloon: { select: { id: true, name: true, location: true } },
        items: {
          include: {
            staff: { select: { id: true, name: true, type: true } },
            serviceAssignments: { include: { staff: { select: { id: true, name: true, type: true } } } },
          },
        },
      },
    }),
    prisma.review.findMany({
      where: {
        createdAt: { gte: start, lte: end },
        ...(effectiveSaloonId ? { saloonId: effectiveSaloonId } : {}),
      },
      select: { saloonId: true, staffId: true, rating: true },
    }),
  ]);

  const branchMap = new Map<
    string,
    { saloonId: string; saloonName: string; location: string; bookingsCount: number; revenue: number; ratingSum: number; ratingCount: number }
  >();
  const stylistMap = new Map<
    string,
    { staffId: string; staffName: string; staffType: string; saloonName: string; servicesCount: number; revenue: number; ratingSum: number; ratingCount: number }
  >();

  for (const b of bookings) {
    const sId = b.saloonId || 'unassigned';
    if (!branchMap.has(sId)) {
      branchMap.set(sId, {
        saloonId: sId,
        saloonName: b.saloon?.name || 'Unassigned Branch',
        location: b.saloon?.location || '-',
        bookingsCount: 0,
        revenue: 0,
        ratingSum: 0,
        ratingCount: 0,
      });
    }
    const br = branchMap.get(sId)!;
    br.bookingsCount += 1;
    br.revenue += b.totalAmount || 0;

    for (const item of b.items) {
      const assignees =
        item.serviceAssignments.length > 0
          ? item.serviceAssignments.map((a) => a.staff).filter(Boolean)
          : item.staff
          ? [item.staff]
          : [];
      const share = assignees.length > 0 ? (item.price || 0) / assignees.length : 0;
      for (const st of assignees) {
        if (!st) continue;
        if (!stylistMap.has(st.id)) {
          stylistMap.set(st.id, {
            staffId: st.id,
            staffName: st.name,
            staffType: st.type,
            saloonName: b.saloon?.name || '-',
            servicesCount: 0,
            revenue: 0,
            ratingSum: 0,
            ratingCount: 0,
          });
        }
        const stEntry = stylistMap.get(st.id)!;
        stEntry.servicesCount += 1;
        stEntry.revenue += share;
      }
    }
  }

  for (const rev of reviews) {
    if (rev.saloonId && branchMap.has(rev.saloonId)) {
      const br = branchMap.get(rev.saloonId)!;
      br.ratingSum += rev.rating;
      br.ratingCount += 1;
    }
    if (rev.staffId && stylistMap.has(rev.staffId)) {
      const st = stylistMap.get(rev.staffId)!;
      st.ratingSum += rev.rating;
      st.ratingCount += 1;
    }
  }

  const branchRows = Array.from(branchMap.values())
    .map((b) => ({
      saloonId: b.saloonId,
      saloonName: b.saloonName,
      location: b.location,
      bookingsCount: b.bookingsCount,
      revenue: round2(b.revenue),
      avgTicketSize: b.bookingsCount > 0 ? round2(b.revenue / b.bookingsCount) : 0,
      avgRating: b.ratingCount > 0 ? round2(b.ratingSum / b.ratingCount) : null,
      reviewsCount: b.ratingCount,
    }))
    .sort((a, b) => b.revenue - a.revenue);

  const q = filters.search?.trim().toLowerCase();
  const stylistRowsAll = Array.from(stylistMap.values())
    .map((s) => ({
      staffId: s.staffId,
      staffName: s.staffName,
      staffType: s.staffType,
      saloonName: s.saloonName,
      servicesCount: s.servicesCount,
      revenue: round2(s.revenue),
      avgServiceValue: s.servicesCount > 0 ? round2(s.revenue / s.servicesCount) : 0,
      avgRating: s.ratingCount > 0 ? round2(s.ratingSum / s.ratingCount) : null,
      reviewsCount: s.ratingCount,
    }))
    .filter((s) =>
      q ? s.staffName.toLowerCase().includes(q) || s.saloonName.toLowerCase().includes(q) : true
    )
    .sort((a, b) => b.revenue - a.revenue);

  const paged = paginateList(stylistRowsAll, pagination);
  return {
    totals: {
      branchesCount: branchRows.length,
      stylistsCount: stylistRowsAll.length,
      totalRevenue: round2(branchRows.reduce((s, b) => s + b.revenue, 0)),
      totalBookings: branchRows.reduce((s, b) => s + b.bookingsCount, 0),
    },
    branchRows,
    rows: paged.rows,
    pagination: paged.pagination,
  };
};
