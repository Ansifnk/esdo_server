import { Request, Response } from 'express';
import AppResponse from '../../models/AppResponse';
import {
  CustomerTypeFilter,
  getAttendanceDrilldownReport,
  getDashboardReport,
  getGstReport,
  getPendingAmountsReport,
  getPerformanceReport,
  getSalesDrilldownReport,
  getSummaryDrilldownReport,
  ReportFilters,
  ReportPaginationOptions,
  resolveEffectiveSaloonId,
  SalesGranularity,
} from './reportsService';

const parseFilters = (req: Request): ReportFilters => {
  const q = req.query;
  return {
    startDate: q.startDate as string | undefined,
    endDate: q.endDate as string | undefined,
    saloonId: q.saloonId as string | undefined,
    staffId: q.staffId as string | undefined,
    categoryId: q.categoryId as string | undefined,
    paymentMode: q.paymentMode as string | undefined,
    source: q.source as string | undefined,
    status: q.status as string | undefined,
    gender: q.gender as string | undefined,
    customerType: q.customerType as CustomerTypeFilter | undefined,
    search: q.search as string | undefined,
    granularity: (q.granularity as SalesGranularity | undefined) || 'daily',
  };
};

const parsePagination = (req: Request): ReportPaginationOptions => {
  const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
  const limit = Math.max(1, Math.min(200, parseInt(req.query.limit as string, 10) || 20));
  const exportAll = req.query.export === 'true';
  return { page, limit, exportAll };
};

const handleReportRequest = (
  label: string,
  fetcher: (
    filters: ReportFilters,
    effectiveSaloonId: string | undefined,
    pagination: ReportPaginationOptions
  ) => Promise<any>
) => {
  return async (req: Request, res: Response) => {
    try {
      const filters = parseFilters(req);
      const pagination = parsePagination(req);
      const effectiveSaloonId = resolveEffectiveSaloonId(req.user, filters.saloonId);
      const data = await fetcher(filters, effectiveSaloonId, pagination);
      res.json(new AppResponse(`${label} fetched successfully`, data));
    } catch (error: any) {
      res
        .status(500)
        .json(new AppResponse(error.message || `Failed to fetch ${label.toLowerCase()}`, {}, 500));
    }
  };
};

export const dashboardReportController = async (req: Request, res: Response) => {
  try {
    const filters = parseFilters(req);
    const effectiveSaloonId = resolveEffectiveSaloonId(req.user, filters.saloonId);
    const data = await getDashboardReport(filters, effectiveSaloonId);
    res.json(new AppResponse('Dashboard report fetched successfully', data));
  } catch (error: any) {
    res
      .status(500)
      .json(new AppResponse(error.message || 'Failed to fetch dashboard report', {}, 500));
  }
};

export const summaryReportController = handleReportRequest(
  'Summary report',
  getSummaryDrilldownReport
);

export const salesReportController = handleReportRequest(
  'Sales report',
  getSalesDrilldownReport
);

export const gstReportController = handleReportRequest(
  'GST report',
  getGstReport
);

export const attendanceReportController = handleReportRequest(
  'Attendance report',
  getAttendanceDrilldownReport
);

export const pendingAmountsReportController = handleReportRequest(
  'Pending amounts report',
  getPendingAmountsReport
);

export const performanceReportController = handleReportRequest(
  'Performance report',
  getPerformanceReport
);
