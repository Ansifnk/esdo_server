import { Request, Response } from 'express';
import AppResponse from '../../models/AppResponse';
import {
  getDashboardReport,
  ReportFilters,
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
    granularity: (q.granularity as SalesGranularity | undefined) || 'daily',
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
