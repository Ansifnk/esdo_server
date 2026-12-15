import { Request, Response } from 'express';
import { prisma } from '../../lib/prisma';
import AppResponse from '../../models/AppResponse';
import { BookingStatus, ServiceGender } from '../../generated/prisma/enums';

const SERVICE_DISCOVERY_SELECT = {
  id: true,
  orderNo: true,
  name: true,
  shortDescription: true,
  description: true,
  duration: true,
  primaryImage: true,
  price: true,
  discountPrice: true,
  serviceGender: true,
  avgRating: true,
  ratingCount: true,
  saloonId: true,
  tags: true,
  isActive: true,
  categories: {
    select: { id: true, name: true },
  },
  subCategories: {
    select: { id: true, name: true, categoryId: true },
  },
};

function buildBaseServiceWhere(gender: ServiceGender, saloonId?: string) {
  const where: any = {
    isActive: true,
    serviceGender: { in: [gender, ServiceGender.UNI] },
  };
  if (saloonId) {
    where.saloonId = saloonId;
  }
  return where;
}

async function hydrateAndBackfill(
  orderedIds: string[],
  countsMap: Map<string, number>,
  baseWhere: any,
  limit: number,
  countField?: 'bookingCount' | 'recentBookings'
) {
  const seen = new Set<string>();
  const results: any[] = [];

  if (orderedIds.length > 0) {
    const matched = await prisma.service.findMany({
      where: { ...baseWhere, id: { in: orderedIds } },
      select: SERVICE_DISCOVERY_SELECT,
    });
    const byId = new Map(matched.map((s) => [s.id, s]));
    for (const id of orderedIds) {
      const svc = byId.get(id);
      if (svc && !seen.has(id)) {
        seen.add(id);
        results.push(
          countField ? { ...svc, [countField]: countsMap.get(id) || 0 } : svc
        );
      }
    }
  }

  if (results.length < limit) {
    const remaining = limit - results.length;
    const fallback = await prisma.service.findMany({
      where: {
        ...baseWhere,
        ...(seen.size > 0 ? { id: { notIn: Array.from(seen) } } : {}),
      },
      select: SERVICE_DISCOVERY_SELECT,
      orderBy: [{ avgRating: 'desc' }, { ratingCount: 'desc' }, { orderNo: 'asc' }],
      take: remaining,
    });
    for (const svc of fallback) {
      if (!seen.has(svc.id)) {
        seen.add(svc.id);
        results.push(countField ? { ...svc, [countField]: 0 } : svc);
      }
    }
  }

  return results.slice(0, limit);
}

async function getPopularForYou(
  customerId: string | undefined,
  baseWhere: any,
  limit: number
) {
  let preferredCategoryIds: string[] = [];

  if (customerId) {
    const pastItems = await prisma.bookingItem.findMany({
      where: {
        serviceId: { not: null },
        booking: {
          customerId,
          status: { not: BookingStatus.CANCELLED },
        },
      },
      select: {
        service: {
          select: {
            categories: { select: { id: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 25,
    });

    const catFreq = new Map<string, number>();
    for (const item of pastItems) {
      for (const cat of item.service?.categories || []) {
        catFreq.set(cat.id, (catFreq.get(cat.id) || 0) + 1);
      }
    }
    preferredCategoryIds = Array.from(catFreq.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([id]) => id);
  }

  const personalized: any[] =
    preferredCategoryIds.length > 0
      ? await prisma.service.findMany({
          where: {
            ...baseWhere,
            categories: { some: { id: { in: preferredCategoryIds } } },
          },
          select: SERVICE_DISCOVERY_SELECT,
          orderBy: [{ avgRating: 'desc' }, { ratingCount: 'desc' }, { orderNo: 'asc' }],
          take: limit,
        })
      : [];

  if (personalized.length >= limit) {
    return personalized.slice(0, limit);
  }

  const seenIds = personalized.map((s) => s.id);
  const fallback = await prisma.service.findMany({
    where: {
      ...baseWhere,
      ...(seenIds.length > 0 ? { id: { notIn: seenIds } } : {}),
    },
    select: SERVICE_DISCOVERY_SELECT,
    orderBy: [{ avgRating: 'desc' }, { ratingCount: 'desc' }, { orderNo: 'asc' }],
    take: limit - personalized.length,
  });

  return [...personalized, ...fallback];
}

async function getMostBooked(
  baseWhere: any,
  saloonId: string | undefined,
  limit: number
) {
  const grouped = await prisma.bookingItem.groupBy({
    by: ['serviceId'],
    where: {
      serviceId: { not: null },
      booking: {
        status: { not: BookingStatus.CANCELLED },
        ...(saloonId ? { saloonId } : {}),
      },
      service: baseWhere,
    },
    _count: { serviceId: true },
    orderBy: { _count: { serviceId: 'desc' } },
    take: limit,
  });

  const orderedIds = grouped
    .map((g) => g.serviceId)
    .filter((id): id is string => Boolean(id));
  const countsMap = new Map<string, number>();
  for (const g of grouped) {
    if (g.serviceId) countsMap.set(g.serviceId, g._count.serviceId);
  }

  return hydrateAndBackfill(orderedIds, countsMap, baseWhere, limit, 'bookingCount');
}

async function getPreWeddingPicks(baseWhere: any, limit: number) {
  const tagged = await prisma.service.findMany({
    where: {
      ...baseWhere,
      tags: { has: 'PRE_WEDDING' },
    },
    select: SERVICE_DISCOVERY_SELECT,
    orderBy: [{ orderNo: 'asc' }, { avgRating: 'desc' }],
    take: limit,
  });

  if (tagged.length > 0) {
    return tagged;
  }

  // Fallback to Bridal / Pre-wedding / Wedding / Groom categories or names
  const keywords = ['bridal', 'pre-wedding', 'pre wedding', 'wedding', 'groom'];
  const keywordOr = keywords.flatMap((kw) => [
    { name: { contains: kw, mode: 'insensitive' as const } },
    { nickName: { contains: kw, mode: 'insensitive' as const } },
    { categories: { some: { name: { contains: kw, mode: 'insensitive' as const } } } },
    { subCategories: { some: { name: { contains: kw, mode: 'insensitive' as const } } } },
  ]);

  return prisma.service.findMany({
    where: {
      ...baseWhere,
      OR: keywordOr,
    },
    select: SERVICE_DISCOVERY_SELECT,
    orderBy: [{ orderNo: 'asc' }, { avgRating: 'desc' }],
    take: limit,
  });
}

async function getTrendingNearYou(
  baseWhere: any,
  saloonId: string | undefined,
  limit: number
) {
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

  const grouped = await prisma.bookingItem.groupBy({
    by: ['serviceId'],
    where: {
      serviceId: { not: null },
      createdAt: { gte: thirtyDaysAgo },
      booking: {
        status: { not: BookingStatus.CANCELLED },
        ...(saloonId ? { saloonId } : {}),
      },
      service: baseWhere,
    },
    _count: { serviceId: true },
    orderBy: { _count: { serviceId: 'desc' } },
    take: limit,
  });

  const orderedIds = grouped
    .map((g) => g.serviceId)
    .filter((id): id is string => Boolean(id));
  const countsMap = new Map<string, number>();
  for (const g of grouped) {
    if (g.serviceId) countsMap.set(g.serviceId, g._count.serviceId);
  }

  return hydrateAndBackfill(orderedIds, countsMap, baseWhere, limit, 'recentBookings');
}

export const getDiscoveryServices = async (req: Request, res: Response): Promise<void> => {
  try {
    const rawGender = (req.query.gender as string)?.toUpperCase();
    const gender: ServiceGender =
      rawGender && Object.values(ServiceGender).includes(rawGender as ServiceGender)
        ? (rawGender as ServiceGender)
        : ServiceGender.FEMALE;

    const saloonId = (req.query.saloonId as string) || undefined;
    const rawLimit = parseInt(req.query.limit as string, 10);
    const limit = !isNaN(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 20) : 10;

    const customerId = req.user?.id;
    const baseWhere = buildBaseServiceWhere(gender, saloonId);

    const [popularForYou, mostBooked, preWeddingPicks, trendingNearYou] = await Promise.all([
      getPopularForYou(customerId, baseWhere, limit),
      getMostBooked(baseWhere, saloonId, limit),
      getPreWeddingPicks(baseWhere, limit),
      getTrendingNearYou(baseWhere, saloonId, limit),
    ]);

    res.json(
      new AppResponse('Discovery services fetched successfully', {
        popularForYou,
        mostBooked,
        preWeddingPicks,
        trendingNearYou,
      })
    );
  } catch (error) {
    console.error('Error fetching discovery services:', error);
    res.json(new AppResponse('Failed to fetch discovery services', {}, 500));
  }
};
