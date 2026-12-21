import { Request, Response } from 'express';
import { body, param, query, validationResult } from 'express-validator';
import { prisma } from '../../lib/prisma';
import AppResponse from '../../models/AppResponse';
import AppError from '../../models/AppError';
import { Role, ServiceGender } from '../../generated/prisma/enums';
import { getPagination, getPaginationMeta } from '../../utils/pagination';
import {
  ALL_STANDARD_TIME_SLOTS,
  SECTION_DURATION_MINUTES,
  extractDateMatchKey,
  getTimeSlotsForDuration,
  isSlotInPast,
  normalizeTimeSlot,
} from '../staff/controller';

export const createService = async (req: Request, res: Response): Promise<void> => {
  try {
    await body('name').trim().notEmpty().withMessage('Name is required').run(req);
    await body('sacCode').trim().notEmpty().withMessage('SAC code is required').run(req);
    await body('shortDescription').optional().isString().withMessage('Short description must be a string').run(req);
    await body('nickName').optional().isString().withMessage('Nickname must be a string').run(req);
    await body('description').trim().notEmpty().withMessage('Description is required').run(req);
    await body('price').isFloat({ min: 0 }).withMessage('Price must be a positive number').run(req);
    await body('discountPrice').isFloat({ min: 0 }).withMessage('Discount price must be a positive number').run(req);
    await body('saloonId').isUUID().withMessage('Invalid saloon ID format').run(req);
    await body('primaryImage').optional().isString().withMessage('Primary image must be a string').run(req);
    await body('images').optional().isArray().withMessage('Images must be an array of strings').run(req);
    await body('serviceGender').optional().isIn(Object.values(ServiceGender)).withMessage('Invalid serviceGender').run(req);
    await body('categoryIds').optional().isArray().withMessage('categoryIds must be an array').run(req);
    await body('subCategoryIds').optional().isArray().withMessage('subCategoryIds must be an array').run(req);
    await body('stylistIds').optional().isArray().withMessage('stylistIds must be an array').run(req);
    await body('afterCareMessage').optional().isString().withMessage('AfterCare message must be a string').run(req);
    await body('duration').optional().isInt({ min: 0 }).withMessage('Duration must be a positive integer').run(req);
    await body('orderNo').optional().isInt({ min: 0 }).withMessage('Order number must be a positive integer').run(req);
    await body('isActive').optional().isBoolean().withMessage('isActive must be a boolean').run(req);
    await body('tags').optional().isArray().withMessage('tags must be an array').run(req);
    await body('relatedServiceIds').optional().isArray().withMessage('relatedServiceIds must be an array').run(req);

    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      res.json(new AppResponse(errors.array()[0].msg, {}, 400));
      return;
    }

    const {
      name,
      sacCode,
      shortDescription = '',
      nickName = '',
      description,
      price,
      discountPrice,
      saloonId,
      primaryImage = '',
      images = [],
      serviceGender = ServiceGender.UNI,
      categoryIds = [],
      subCategoryIds = [],
      stylistIds = [],
      afterCareMessage = '',
      duration = 0,
      orderNo = 0,
      isActive = true,
      tags = [],
      relatedServiceIds = [],
    } = req.body;

    const user = req.user;
    if (!user) {
      res.json(new AppResponse('Unauthorized', {}, 401));
      return;
    }

    const isSuperAdmin = user.roles.some((r: any) => r.role === Role.SUPER_ADMIN);
    const isAdmin = user.roles.some((r: any) => r.role === Role.ADMIN);

    if (!isSuperAdmin) {
      if (isAdmin) {
        if ((user as any).saloonId !== saloonId) {
          res.json(new AppResponse('Forbidden: You can only add services to your own saloon', {}, 403));
          return;
        }
      } else {
        res.json(new AppResponse('Forbidden', {}, 403));
        return;
      }
    }

    // Verify Saloon exists
    const saloonExists = await prisma.saloon.findUnique({
      where: { id: saloonId },
    });
    if (!saloonExists) {
      res.json(new AppResponse('Saloon not found', {}, 404));
      return;
    }

    // Verify related services belong to the selected saloon
    if (relatedServiceIds && relatedServiceIds.length > 0) {
      const uniqueRelatedServiceIds = [...new Set(relatedServiceIds as string[])];
      const count = await prisma.service.count({
        where: {
          id: { in: uniqueRelatedServiceIds },
          saloonId: saloonId,
        },
      });
      if (count !== uniqueRelatedServiceIds.length) {
        throw new AppError('One or more related services do not belong to the selected saloon', 400);
      }
    }

    const normalizedSacCode = sacCode.trim();
    const normalizedDiscountPrice =
      discountPrice !== undefined && discountPrice !== null && Number(discountPrice) > 0
        ? Math.round(Number(discountPrice))
        : 0;

    // Create service in database
    const service = await prisma.service.create({
      data: {
        name,
        sacCode: normalizedSacCode,
        shortDescription,
        nickName,
        description,
        price,
        discountPrice: normalizedDiscountPrice,
        serviceGender,
        primaryImage,
        images,
        afterCareMessage,
        duration,
        orderNo: Number(orderNo) || 0,
        isActive: isActive !== undefined ? Boolean(isActive) : true,
        tags: Array.isArray(tags) ? tags : [],
        saloon: { connect: { id: saloonId } },
        categories: {
          connect: categoryIds.map((id: string) => ({ id })),
        },
        subCategories: {
          connect: subCategoryIds.map((id: string) => ({ id })),
        },
        stylists: {
          connect: stylistIds.map((id: string) => ({ id })),
        },
        relatedServices: {
          connect: relatedServiceIds.map((id: string) => ({ id })),
        },
      },
      include: {
        saloon: true,
        categories: true,
        subCategories: true,
        stylists: {
          orderBy: [{ orderNo: 'asc' }, { createdAt: 'desc' }],
        },
        relatedServices: true,
      },
    });

    res.json(new AppResponse('Service created successfully', service, 201));
  } catch (error: any) {
    const status = error instanceof AppError ? error.status : 500;
    res.json(new AppResponse(error.message || 'Internal Server Error', {}, status));
  }
};

export const getServices = async (req: Request, res: Response): Promise<void> => {
  try {
    const search = req.query.search as string;
    const saloonIdQuery = req.query.saloonId as string;
    const categoryIdQuery = req.query.categoryId as string;
    const subCategoryIdQuery = req.query.subCategoryId as string;
    const staffIdQuery = req.query.staffId as string;
    const genderQuery = req.query.serviceGender as ServiceGender;
    const isActiveQuery = req.query.isActive as string;

    const roles = (req.user?.roles || []).map((r: any) => r.role);
    const isAdmin = roles.includes(Role.ADMIN) || roles.includes(Role.SUPER_ADMIN);

    const where: any = {};
    const andClauses: any[] = [];

    if (saloonIdQuery) {
      andClauses.push({ saloonId: saloonIdQuery });
    }

    if (subCategoryIdQuery) {
      andClauses.push({
        subCategories: { some: { id: subCategoryIdQuery } },
      });
    } else if (categoryIdQuery) {
      andClauses.push({
        OR: [
          { categories: { some: { id: categoryIdQuery } } },
          { subCategories: { some: { categoryId: categoryIdQuery } } },
        ],
      });
    }

    if (staffIdQuery) {
      andClauses.push({
        stylists: { some: { id: staffIdQuery } },
      });
    }

    if (genderQuery && Object.values(ServiceGender).includes(genderQuery)) {
      andClauses.push({
        serviceGender: { in: [genderQuery, ServiceGender.UNI] },
      });
    }

    if (!isAdmin) {
      // Non-admin / public website visitors should only ever see active services
      andClauses.push({ isActive: true });
    } else if (isActiveQuery !== undefined) {
      andClauses.push({ isActive: isActiveQuery === 'true' });
    }

    if (search) {
      andClauses.push({
        OR: [
          { name: { contains: search, mode: 'insensitive' } },
          { sacCode: { contains: search, mode: 'insensitive' } },
          { nickName: { contains: search, mode: 'insensitive' } },
          // { shortDescription: { contains: search, mode: 'insensitive' } },
          // { description: { contains: search, mode: 'insensitive' } },
        ],
      });
    }

    if (andClauses.length > 0) {
      where.AND = andClauses;
    }

    const pagination = getPagination(req);
    const isSummary = req.query.summary === 'true';

    const queryOptions: any = {
      where,
      skip: pagination.offset,
      take: pagination.limit,
      orderBy: [{ orderNo: 'asc' }, { createdAt: 'desc' }],
    };

    if (isSummary) {
      queryOptions.select = {
        id: true,
        orderNo: true,
        name: true,
        shortDescription: true,
        duration: true,
        primaryImage: true,
        price: true,
        discountPrice: true,
        serviceGender: true,
        avgRating: true,
        ratingCount: true,
        isActive: true,
        categories: {
          select: { id: true, name: true },
        },
        subCategories: {
          select: { id: true, name: true, categoryId: true },
        },
      };
    } else {
      queryOptions.include = {
        saloon: true,
        categories: true,
        subCategories: true,
        stylists: {
          where: isAdmin ? {} : { isActive: true },
          orderBy: [{ orderNo: 'asc' }, { createdAt: 'desc' }],
        },
        relatedServices: {
          where: isAdmin ? {} : { isActive: true },
        },
        _count: { select: { reviews: true } },
      };
    }

    const [services, total] = await Promise.all([
      prisma.service.findMany(queryOptions),
      prisma.service.count({ where }),
    ]);

    const formattedServices = services.map((s: any) => {
      const avg = s.avgRating ?? 0;
      const count = s.ratingCount ?? 0;
      return {
        ...s,
        avgRating: avg,
        ratingCount: count,
        rating: avg,
        reviewsCount: count,
      };
    });

    const meta = getPaginationMeta(total, pagination);
    res.json(new AppResponse('Services retrieved successfully', formattedServices, 200, meta));
  } catch (error: any) {
    const status = error instanceof AppError ? error.status : 500;
    res.json(new AppResponse(error.message || 'Internal Server Error', {}, status));
  }
};

export const getServiceById = async (req: Request, res: Response): Promise<void> => {
  try {
    await param('id').isUUID().withMessage('Invalid service ID format').run(req);

    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      res.json(new AppResponse(errors.array()[0].msg, {}, 400));
      return;
    }

    const roles = (req.user?.roles || []).map((r: any) => r.role);
    const isAdmin = roles.includes(Role.ADMIN) || roles.includes(Role.SUPER_ADMIN);

    const id = req.params.id as string;
    const service = await prisma.service.findUnique({
      where: { id },
      include: {
        saloon: true,
        categories: true,
        subCategories: true,
        stylists: {
          where: isAdmin ? {} : { isActive: true },
          orderBy: [{ orderNo: 'asc' }, { createdAt: 'desc' }],
        },
        relatedServices: {
          where: isAdmin ? {} : { isActive: true },
        },
        _count: { select: { reviews: true } },
      },
    });

    if (!service || (!service.isActive && !isAdmin)) {
      res.json(new AppResponse('Service not found or is currently unavailable', {}, 404));
      return;
    }

    const avg = service.avgRating ?? 0;
    const count = service.ratingCount ?? 0;
    const formattedService = {
      ...service,
      avgRating: avg,
      ratingCount: count,
      rating: avg,
      reviewsCount: count,
    };

    res.json(new AppResponse('Service retrieved successfully', formattedService, 200));
  } catch (error: any) {
    const status = error instanceof AppError ? error.status : 500;
    res.json(new AppResponse(error.message || 'Internal Server Error', {}, status));
  }
};

export const updateService = async (req: Request, res: Response): Promise<void> => {
  try {
    await param('id').isUUID().withMessage('Invalid service ID format').run(req);
    await body('name').optional().trim().notEmpty().withMessage('Name cannot be empty').run(req);
    await body('sacCode').optional().trim().notEmpty().withMessage('SAC code cannot be empty').run(req);
    await body('shortDescription').optional().isString().withMessage('Short description must be a string').run(req);
    await body('nickName').optional().isString().withMessage('Nickname must be a string').run(req);
    await body('description').optional().trim().notEmpty().withMessage('Description cannot be empty').run(req);
    await body('price').optional().isFloat({ min: 0 }).withMessage('Price must be a positive number').run(req);
    await body('discountPrice').optional().isFloat({ min: 0 }).withMessage('Discount price must be a positive number').run(req);
    await body('saloonId').optional().isUUID().withMessage('Invalid saloon ID format').run(req);
    await body('primaryImage').optional().isString().withMessage('Primary image must be a string').run(req);
    await body('images').optional().isArray().withMessage('Images must be an array of strings').run(req);
    await body('serviceGender').optional().isIn(Object.values(ServiceGender)).withMessage('Invalid serviceGender').run(req);
    await body('categoryIds').optional().isArray().withMessage('categoryIds must be an array').run(req);
    await body('subCategoryIds').optional().isArray().withMessage('subCategoryIds must be an array').run(req);
    await body('stylistIds').optional().isArray().withMessage('stylistIds must be an array').run(req);
    await body('afterCareMessage').optional().isString().withMessage('AfterCare message must be a string').run(req);
    await body('duration').optional().isInt({ min: 0 }).withMessage('Duration must be a positive integer').run(req);
    await body('orderNo').optional().isInt({ min: 0 }).withMessage('Order number must be a positive integer').run(req);
    await body('isActive').optional().isBoolean().withMessage('isActive must be a boolean').run(req);
    await body('tags').optional().isArray().withMessage('tags must be an array').run(req);
    await body('relatedServiceIds').optional().isArray().withMessage('relatedServiceIds must be an array').run(req);

    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      res.json(new AppResponse(errors.array()[0].msg, {}, 400));
      return;
    }

    const id = req.params.id as string;
    const {
      name,
      sacCode,
      shortDescription,
      nickName,
      description,
      price,
      discountPrice,
      saloonId,
      primaryImage,
      images,
      serviceGender,
      categoryIds,
      subCategoryIds,
      stylistIds,
      afterCareMessage,
      duration,
      orderNo,
      isActive,
      tags,
      relatedServiceIds,
    } = req.body;

    const user = req.user;
    if (!user) {
      res.json(new AppResponse('Unauthorized', {}, 401));
      return;
    }

    const existingService = await prisma.service.findUnique({
      where: { id },
    });
    if (!existingService) {
      res.json(new AppResponse('Service not found', {}, 404));
      return;
    }

    const isSuperAdmin = user.roles.some((r: any) => r.role === Role.SUPER_ADMIN);
    const isAdmin = user.roles.some((r: any) => r.role === Role.ADMIN);

    if (!isSuperAdmin) {
      if (isAdmin) {
        if (existingService.saloonId !== (user as any).saloonId || (saloonId && saloonId !== (user as any).saloonId)) {
          res.json(new AppResponse('Forbidden: You can only update services belonging to your own saloon', {}, 403));
          return;
        }
      } else {
        res.json(new AppResponse('Forbidden', {}, 403));
        return;
      }
    }

    if (saloonId) {
      const saloonExists = await prisma.saloon.findUnique({
        where: { id: saloonId },
      });
      if (!saloonExists) {
        res.json(new AppResponse('Saloon not found', {}, 404));
        return;
      }
    }

    // Verify related services belong to the target saloon
    const targetSaloonId = saloonId !== undefined ? saloonId : existingService.saloonId;
    const servicesToCheck = relatedServiceIds !== undefined
      ? relatedServiceIds
      : (saloonId !== undefined && saloonId !== existingService.saloonId
        ? (await prisma.service.findUnique({
          where: { id },
          select: { relatedServices: { select: { id: true } } }
        }))?.relatedServices.map(s => s.id) || []
        : []);

    if (servicesToCheck.length > 0) {
      const uniqueServicesToCheck = [...new Set(servicesToCheck as string[])];
      const count = await prisma.service.count({
        where: {
          id: { in: uniqueServicesToCheck },
          saloonId: targetSaloonId,
        },
      });
      if (count !== uniqueServicesToCheck.length) {
        throw new AppError('One or more related services do not belong to the selected saloon', 400);
      }
    }

    const normalizedDiscountPrice =
      discountPrice !== undefined
        ? (discountPrice !== null && Number(discountPrice) > 0 ? Math.round(Number(discountPrice)) : 0)
        : existingService.discountPrice;

    const updatedService = await prisma.service.update({
      where: { id },
      data: {
        name: name !== undefined ? name : existingService.name,
        sacCode: sacCode !== undefined ? sacCode.trim() : existingService.sacCode,
        shortDescription: shortDescription !== undefined ? shortDescription : existingService.shortDescription,
        nickName: nickName !== undefined ? nickName : existingService.nickName,
        description: description !== undefined ? description : existingService.description,
        price: price !== undefined ? price : existingService.price,
        discountPrice: normalizedDiscountPrice,
        saloonId: saloonId !== undefined ? saloonId : existingService.saloonId,
        primaryImage: primaryImage !== undefined ? primaryImage : existingService.primaryImage,
        images: images !== undefined ? images : existingService.images,
        serviceGender: serviceGender !== undefined ? serviceGender : existingService.serviceGender,
        afterCareMessage: afterCareMessage !== undefined ? afterCareMessage : existingService.afterCareMessage,
        duration: duration !== undefined ? duration : existingService.duration,
        orderNo: orderNo !== undefined ? Number(orderNo) : existingService.orderNo,
        isActive: isActive !== undefined ? Boolean(isActive) : existingService.isActive,
        tags: tags !== undefined && Array.isArray(tags) ? tags : existingService.tags,
        categories: categoryIds !== undefined ? {
          set: categoryIds.map((cid: string) => ({ id: cid })),
        } : undefined,
        subCategories: subCategoryIds !== undefined ? {
          set: subCategoryIds.map((scid: string) => ({ id: scid })),
        } : undefined,
        stylists: stylistIds !== undefined ? {
          set: stylistIds.map((sid: string) => ({ id: sid })),
        } : undefined,
        relatedServices: relatedServiceIds !== undefined ? {
          set: relatedServiceIds.map((rsid: string) => ({ id: rsid })),
        } : undefined,
      },
      include: {
        saloon: true,
        categories: true,
        subCategories: true,
        stylists: {
          orderBy: [{ orderNo: 'asc' }, { createdAt: 'desc' }],
        },
        relatedServices: true,
      },
    });

    res.json(new AppResponse('Service updated successfully', updatedService, 200));
  } catch (error: any) {
    const status = error instanceof AppError ? error.status : 500;
    res.json(new AppResponse(error.message || 'Internal Server Error', {}, status));
  }
};

export const deleteService = async (req: Request, res: Response): Promise<void> => {
  try {
    await param('id').isUUID().withMessage('Invalid service ID format').run(req);

    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      res.json(new AppResponse(errors.array()[0].msg, {}, 400));
      return;
    }

    const id = req.params.id as string;
    const user = req.user;

    if (!user) {
      res.json(new AppResponse('Unauthorized', {}, 401));
      return;
    }

    const existingService = await prisma.service.findUnique({
      where: { id },
    });
    if (!existingService) {
      res.json(new AppResponse('Service not found', {}, 404));
      return;
    }

    const isSuperAdmin = user.roles.some((r: any) => r.role === Role.SUPER_ADMIN);
    const isAdmin = user.roles.some((r: any) => r.role === Role.ADMIN);

    if (!isSuperAdmin) {
      if (isAdmin) {
        if (existingService.saloonId !== (user as any).saloonId) {
          res.json(new AppResponse('Forbidden: You can only delete services from your own saloon', {}, 403));
          return;
        }
      } else {
        res.json(new AppResponse('Forbidden', {}, 403));
        return;
      }
    }

    await prisma.service.delete({
      where: { id },
    });

    res.json(new AppResponse('Service deleted successfully', {}, 200));
  } catch (error: any) {
    const status = error instanceof AppError ? error.status : 500;
    res.json(new AppResponse(error.message || 'Internal Server Error', {}, status));
  }
};

export const getServiceReviews = async (req: Request, res: Response): Promise<void> => {
  try {
    const serviceId = req.params.id as string;
    const reviews = await prisma.review.findMany({
      where: { serviceId },
      include: {
        customer: {
          select: { id: true, name: true },
        },
        user: {
          select: { id: true, name: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json(new AppResponse('Service reviews retrieved successfully', reviews, 200));
  } catch (error: any) {
    const status = error instanceof AppError ? error.status : 500;
    res.json(new AppResponse(error.message || 'Failed to fetch reviews', [], status));
  }
};

/**
 * GET /api/services/:id/booked-slots?date=...&duration=...
 * Returns unavailable / dummy-blocked slots for a specific service on a date.
 */
export const getServiceBookedSlots = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const { date, duration } = req.query;

    const service = await prisma.service.findUnique({
      where: { id },
      select: { id: true, name: true, isActive: true, duration: true },
    });

    const roles = (req.user?.roles || []).map((r: any) => r.role);
    const isAdmin = roles.includes(Role.ADMIN) || roles.includes(Role.SUPER_ADMIN);

    if (!service || (!service.isActive && !isAdmin)) {
      res.json(new AppResponse('Service not found or is currently unavailable', {}, 404));
      return;
    }

    const dummyItems = await prisma.bookingItem.findMany({
      where: {
        serviceId: id,
        booking: {
          status: 'DUMMY_BOOKING',
        },
      },
      select: {
        date: true,
        timeSlot: true,
      },
    });

    const targetDateKey = date ? extractDateMatchKey(String(date)) : null;
    const blockedSlotsForDate: string[] = [];

    // 1. Block slots held by service-level DUMMY_BOOKING records
    for (const item of dummyItems) {
      if (!targetDateKey || extractDateMatchKey(item.date || '') === targetDateKey) {
        if (item.timeSlot) {
          const bookedSlots = getTimeSlotsForDuration(item.timeSlot, SECTION_DURATION_MINUTES);
          for (const bSlot of bookedSlots) {
            const norm = normalizeTimeSlot(bSlot);
            if (norm && !blockedSlotsForDate.includes(norm)) {
              blockedSlotsForDate.push(norm);
            }
          }
        }
      }
    }

    // 2. Block any time slots that have already passed
    if (targetDateKey) {
      for (const slot of ALL_STANDARD_TIME_SLOTS) {
        if (isSlotInPast(date ? String(date) : '', slot)) {
          const norm = normalizeTimeSlot(slot);
          if (norm && !blockedSlotsForDate.includes(norm)) {
            blockedSlotsForDate.push(norm);
          }
        }
      }
    }

    // 3. If duration is provided (> 30 mins), block candidate start slots that cannot accommodate it
    const requestedDuration = duration ? Number(duration) : 0;
    if (requestedDuration > 30) {
      const standardSlotsNorm = ALL_STANDARD_TIME_SLOTS.map(normalizeTimeSlot);
      for (const slot of ALL_STANDARD_TIME_SLOTS) {
        const norm = normalizeTimeSlot(slot);
        if (!blockedSlotsForDate.includes(norm)) {
          const candidateSlots = getTimeSlotsForDuration(slot, requestedDuration);
          const cannotFit = candidateSlots.some(
            (reqSlot) => blockedSlotsForDate.includes(reqSlot) || !standardSlotsNorm.includes(reqSlot)
          );
          if (cannotFit) {
            blockedSlotsForDate.push(norm);
          }
        }
      }
    }

    res.json(
      new AppResponse('Service booked slots retrieved successfully', {
        serviceId: id,
        serviceName: service.name,
        date: date || null,
        blockedSlots: blockedSlotsForDate,
      }, 200)
    );
  } catch (error: any) {
    res.json(new AppResponse(error.message || 'Internal Server Error', {}, 500));
  }
};

