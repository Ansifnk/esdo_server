import { Request, Response } from 'express';
import { body, validationResult } from 'express-validator';
import { prisma } from '../../lib/prisma';
import AppResponse from '../../models/AppResponse';
import AppError from '../../models/AppError';
import {
  extractDateMatchKey,
  normalizeTimeSlot,
  isStaffSlotAvailable,
  isServiceSlotAvailable,
  isSlotInPast,
  getItemDuration,
  doSlotRangesOverlap,
} from '../staff/controller';
import { getCustomerMembershipSummary } from '../membership/membershipService';
import { rewardCoinService } from '../rewards/rewardCoinService';
import { rewardSettingService } from '../rewards/rewardSettingService';
import { referralService } from '../rewards/referralService';
import { evaluateTargetedOfferEligibility } from '../booking/bookingService';

/**
 * Helper to get the original standard price of a cart item
 */
export function getItemOriginalPrice(item: any): number {
  if (item.service?.price !== undefined && item.service?.price !== null) {
    return Number(item.service.price) || 0;
  }
  if (item.package?.price !== undefined && item.package?.price !== null) {
    return Number(item.package.price) || 0;
  }
  return Number(item.price) || 0;
}

/**
 * Helper to get the effective discounted price of a cart item
 */
export function getItemDiscountedPrice(item: any): number {
  if (item.service) {
    const srvPrice = Number(item.service.price) || 0;
    const srvDiscount = typeof item.service.discountPrice === 'number' ? item.service.discountPrice : null;
    if (srvDiscount !== null && srvDiscount > 0 && srvDiscount < srvPrice) {
      return srvDiscount;
    }
    return srvPrice;
  }
  if (item.package) {
    const pkgPrice = Number(item.package.price) || 0;
    const pkgDiscount = typeof item.package.discountPrice === 'number' ? item.package.discountPrice : null;
    if (pkgDiscount !== null && pkgDiscount > 0 && pkgDiscount < pkgPrice) {
      return pkgDiscount;
    }
    return pkgPrice;
  }
  return Number(item.price) || 0;
}

/**
 * Helper to calculate subtotal, discount, tax, and total for a cart
 */
async function calculateCartSummary(cart: any, customerId?: string) {
  const items = cart.items || [];
  let discountedSubtotal = 0;
  let originalServiceTotal = 0;
  let hasPackage = false;

  for (const item of items) {
    if (item.packageId || item.package) {
      hasPackage = true;
    }

    const originalPrice = getItemOriginalPrice(item);
    const discountedPrice = getItemDiscountedPrice(item);

    originalServiceTotal += originalPrice;
    discountedSubtotal += discountedPrice;
  }

  let discount = 0;
  let couponError: string | null = null;
  let couponMinCartValue: number | null = null;

  if (cart.couponCode) {
    const trimmedCode = cart.couponCode.trim();
    // Check if there is an active offer coupon matching couponCode
    const offer = await prisma.offer.findFirst({
      where: {
        couponCode: { equals: trimmedCode, mode: 'insensitive' },
        isActive: true,
      },
      include: {
        customers: {
          select: { id: true },
        },
        services: {
          select: { id: true },
        },
        packages: {
          select: { id: true },
        },
      },
    });

    if (offer) {
      const activeCustomerId = customerId || cart.customerId || '';
      const isCustomerAllowed =
        !offer.customers ||
        offer.customers.length === 0 ||
        (Boolean(activeCustomerId) && offer.customers.some((c) => c.id === activeCustomerId));

      if (!isCustomerAllowed) {
        discount = 0;
        couponError = 'This coupon code is not valid for your account.';
      } else {
        let isFirstServiceEligible = true;
        if (offer.onlyForFirstService) {
          if (!activeCustomerId) {
            isFirstServiceEligible = false;
          } else {
            const existingBookingCount = await prisma.booking.count({
              where: {
                customerId: activeCustomerId,
                status: { notIn: ['CANCELLED', 'DUMMY_BOOKING'] },
              },
            });
            if (existingBookingCount > 0) {
              isFirstServiceEligible = false;
            }
          }
        }

        if (!isFirstServiceEligible) {
          discount = 0;
          couponError = 'This coupon is valid only for your first service.';
        } else {
          const { hasEligibleItem, eligibleSubtotal } = evaluateTargetedOfferEligibility(
            offer,
            items.map((item: any) => ({
              serviceId: item.serviceId || item.service?.id || null,
              packageId: item.packageId || item.package?.id || null,
              price: getItemDiscountedPrice(item),
            })),
            discountedSubtotal
          );
          couponMinCartValue = offer.minCartValue || 0;
          if (!hasEligibleItem) {
            discount = 0;
            couponError = 'This coupon code is not valid for the selected services or packages.';
          } else if (offer.minCartValue && offer.minCartValue > 0 && discountedSubtotal < offer.minCartValue) {
            discount = 0;
            couponError = `Minimum cart value of ₹${offer.minCartValue} is required to apply coupon ${offer.couponCode}.`;
          } else if (offer.discountType === 'PERCENTAGE') {
            discount = Math.min((eligibleSubtotal * offer.discountValue) / 100, eligibleSubtotal);
          } else if (offer.discountType === 'FIXED') {
            discount = Math.min(offer.discountValue, eligibleSubtotal);
          }
        }
      }
    } else {
      // Check if it's a valid friend referral code for first-time customer
      try {
        const referralCheck = await referralService.validateReferralCodeForWelcomeDiscount(
          customerId || cart.customerId || '',
          trimmedCode
        );
        if (referralCheck.valid) {
          if (discountedSubtotal >= referralCheck.minOrderAmount) {
            discount = referralCheck.discountAmount;
          } else {
            couponError = `Minimum order amount of ₹${referralCheck.minOrderAmount} is required for this referral code.`;
          }
        }
      } catch (_e) {
        // Not a referral code
      }
    }
  }

  discount = Math.min(discount, discountedSubtotal);
  const taxableBase = Math.max(0, discountedSubtotal - discount);
  const taxRate = 0.05;
  const taxAmount = Math.round(taxableBase * taxRate * 100) / 100;
  const onlineTotal = Math.round((taxableBase + taxAmount) * 100) / 100;

  return {
    hasPackage,
    originalServiceTotal,
    discountedSubtotal,
    subtotal: discountedSubtotal,
    discount,
    couponDiscount: discount,
    taxRate,
    taxAmount,
    taxableBase,
    onlineTotal,
    total: onlineTotal,
    couponCode: cart.couponCode || null,
    couponError,
    couponMinCartValue,
  };
}

/**
 * GET /api/cart
 * Get current customer's cart
 */
export const getCart = async (req: Request, res: Response): Promise<void> => {
  try {
    const customerId = req.user?.id;
    if (!customerId) {
      throw new AppError('Authentication required', 401);
    }

    let cart = await prisma.cart.findUnique({
      where: { customerId },
      include: {
        items: {
          include: {
            service: true,
            package: true,
            staff: true,
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!cart) {
      cart = await prisma.cart.create({
        data: { customerId },
        include: {
          items: {
            include: {
              service: true,
              package: true,
              staff: true,
            },
            orderBy: { createdAt: 'desc' },
          },
        },
      });
    }

    // Sync cart item prices with live service/package pricing
    for (const item of cart.items) {
      const currentPrice = getItemDiscountedPrice(item);
      if (item.price !== currentPrice) {
        await prisma.cartItem.update({
          where: { id: item.id },
          data: { price: currentPrice },
        });
        item.price = currentPrice;
      }
    }

    const [summary, membershipSummary, customer, rewardSettings, activeBatches] = await Promise.all([
      calculateCartSummary(cart),
      getCustomerMembershipSummary(customerId),
      prisma.customer.findUnique({ where: { id: customerId }, select: { points: true } }),
      rewardSettingService.getSettings(),
      prisma.rewardTransaction.findMany({
        where: {
          customerId,
          status: 'ACTIVE' as any,
          remainingCoins: { gt: 0 },
        },
        select: {
          type: true,
          remainingCoins: true,
        },
      }),
    ]);

    let rewardPoints = 0;
    let referralPoints = 0;
    for (const b of activeBatches) {
      if (b.type === 'SPEND_EARN') rewardPoints += b.remainingCoins;
      else if (b.type === 'REFERRAL_EARN') referralPoints += b.remainingCoins;
    }
    const userPoints = customer?.points || 0;
    if (rewardPoints + referralPoints < userPoints) {
      rewardPoints += (userPoints - (rewardPoints + referralPoints));
    }

    const estimatedCoinsEarned = await rewardCoinService.calculateCoinsEarned(summary.subtotal);
    const maxRedeemableCash = (summary.subtotal * rewardSettings.maxRedemptionPercentage) / 100;
    const maxRedeemableCoins = Math.min(
      userPoints,
      Math.floor(maxRedeemableCash / rewardSettings.coinRedemptionValue)
    );
    const canRedeemCoins =
      rewardSettings.isSpendRewardEnabled &&
      userPoints >= rewardSettings.minRedemptionCoins &&
      (!cart.couponCode || rewardSettings.allowCombineWithCoupon);

    res.json(
      new AppResponse('Cart retrieved successfully', {
        cart,
        summary: {
          ...summary,
          estimatedCoinsEarned,
        },
        membership: membershipSummary,
        userPoints,
        rewardPoints,
        referralPoints,
        rewardProgram: {
          isSpendRewardEnabled: rewardSettings.isSpendRewardEnabled,
          coinRedemptionValue: rewardSettings.coinRedemptionValue,
          minRedemptionCoins: rewardSettings.minRedemptionCoins,
          maxRedemptionPercentage: rewardSettings.maxRedemptionPercentage,
          allowCombineWithCoupon: rewardSettings.allowCombineWithCoupon,
          maxRedeemableCoins,
          canRedeemCoins,
          estimatedCoinsEarned,
        },
      })
    );
  } catch (error: any) {
    const statusCode = error instanceof AppError ? error.status : (error.status || 500);
    res.json(new AppResponse(error.message || 'Failed to retrieve cart', {}, statusCode));
  }
};

/**
 * POST /api/cart/add
 * Add item to cart
 */
export const addToCart = async (req: Request, res: Response): Promise<void> => {
  try {
    const customerId = req.user?.id;
    if (!customerId) {
      throw new AppError('Authentication required', 401);
    }

    await body('date')
      .notEmpty().withMessage('Date is required')
      .isISO8601().withMessage('Date must be a valid ISO 8601 date string')
      .run(req);
    await body('timeSlot')
      .notEmpty().withMessage('Time slot is required')
      .isString().withMessage('Time slot must be a string')
      .run(req);

    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      res.json(new AppResponse(errors.array()[0].msg, {}, 400));
      return;
    }

    const { serviceId, packageId, staffId, date, timeSlot } = req.body;

    if (!serviceId && !packageId) {
      throw new AppError('Either serviceId or packageId is required', 400);
    }

    if (date && timeSlot && isSlotInPast(date, timeSlot)) {
      throw new AppError('Cannot book an appointment for a past date or time slot.', 400);
    }

    let price = 0;
    let itemDuration = 30;
    if (serviceId) {
      const service = await prisma.service.findUnique({ where: { id: serviceId } });
      if (!service) {
        throw new AppError('Service not found', 404);
      }
      if (!service.isActive) {
        throw new AppError('This service is currently unavailable', 400);
      }
      price = (service.discountPrice && service.discountPrice > 0 && service.discountPrice < service.price)
        ? service.discountPrice
        : service.price;
      if (typeof service.duration === 'number' && service.duration > 0) {
        itemDuration = service.duration;
      }
    } else if (packageId) {
      const pkg = await prisma.package.findUnique({
        where: { id: packageId },
        include: { services: true },
      });
      if (!pkg) {
        throw new AppError('Package not found', 404);
      }
      price = (pkg.discountPrice && pkg.discountPrice > 0 && pkg.discountPrice < pkg.price)
        ? pkg.discountPrice
        : pkg.price;
      const totalPkgDuration = pkg.services?.reduce((sum, s) => sum + (s.duration || 0), 0) || 0;
      if (totalPkgDuration > 0) {
        itemDuration = totalPkgDuration;
      }
    }

    if (staffId) {
      const staff = await prisma.staff.findUnique({ where: { id: staffId } });
      if (!staff) {
        throw new AppError('Stylist not found', 404);
      }
      if (!staff.isActive) {
        throw new AppError('This stylist is currently unavailable', 400);
      }
    }

    if (staffId && date && timeSlot) {
      const slotCheck = await isStaffSlotAvailable(staffId, date, timeSlot, itemDuration);
      if (!slotCheck.available) {
        throw new AppError(
          slotCheck.reason || 'This time slot is not available for this stylist. Please choose another time slot.',
          400
        );
      }
    }

    if (serviceId && date && timeSlot) {
      const serviceCheck = await isServiceSlotAvailable(serviceId, date, timeSlot, itemDuration);
      if (!serviceCheck.available) {
        throw new AppError(
          serviceCheck.reason || 'This time slot is blocked for this service. Please choose another time slot.',
          400
        );
      }
    }

    let cart = await prisma.cart.findUnique({
      where: { customerId },
      include: {
        items: {
          include: {
            service: true,
            package: {
              include: {
                services: true,
              },
            },
          },
        },
      },
    });

    if (!cart) {
      cart = await prisma.cart.create({
        data: { customerId },
        include: {
          items: {
            include: {
              service: true,
              package: {
                include: {
                  services: true,
                },
              },
            },
          },
        },
      });
    }

    if (staffId && date && timeSlot) {
      const targetDateKey = extractDateMatchKey(date);

      const existingConflict = cart.items?.find((it) => {
        if (it.staffId !== staffId || extractDateMatchKey(it.date || '') !== targetDateKey) {
          return false;
        }
        const existingDuration = getItemDuration(it);
        return doSlotRangesOverlap(timeSlot, itemDuration, it.timeSlot || '', existingDuration);
      });

      if (existingConflict) {
        throw new AppError(
          `This stylist is already selected in your cart for an overlapping time window (${existingConflict.timeSlot}). A stylist can only serve one client at a time.`,
          400
        );
      }
    }

    const newItem = await prisma.cartItem.create({
      data: {
        cartId: cart.id,
        serviceId: serviceId || null,
        packageId: packageId || null,
        staffId: staffId || null,
        date: new Date(date).toISOString(),
        timeSlot: timeSlot,
        price,
      },
      include: {
        service: true,
        package: true,
        staff: true,
      },
    });

    // Fetch full updated cart
    const updatedCart = await prisma.cart.findUnique({
      where: { id: cart.id },
      include: {
        items: {
          include: {
            service: true,
            package: true,
            staff: true,
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    const summary = await calculateCartSummary(updatedCart, customerId);

    res.json(
      new AppResponse('Item added to cart successfully', {
        item: newItem,
        cart: updatedCart,
        summary,
      })
    );
  } catch (error: any) {
    const statusCode = error instanceof AppError ? error.status : (error.status || 500);
    res.json(new AppResponse(error.message || 'Failed to add item to cart', {}, statusCode));
  }
};

/**
 * DELETE /api/cart/items/:itemId
 * Remove item from cart
 */
export const removeCartItem = async (req: Request, res: Response): Promise<void> => {
  try {
    const customerId = req.user?.id;
    if (!customerId) {
      throw new AppError('Authentication required', 401);
    }

    const itemId = String(req.params.itemId);

    const cart = await prisma.cart.findUnique({
      where: { customerId },
    });

    if (!cart) {
      throw new AppError('Cart not found', 404);
    }

    const item = await prisma.cartItem.findFirst({
      where: { id: itemId, cartId: cart.id },
    });

    if (!item) {
      throw new AppError('Item not found in cart', 404);
    }

    await prisma.cartItem.delete({
      where: { id: itemId },
    });

    const updatedCart = await prisma.cart.findUnique({
      where: { id: cart.id },
      include: {
        items: {
          include: {
            service: true,
            package: true,
            staff: true,
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    const summary = await calculateCartSummary(updatedCart, customerId);

    res.json(
      new AppResponse('Item removed from cart', {
        cart: updatedCart,
        summary,
      })
    );
  } catch (error: any) {
    const statusCode = error instanceof AppError ? error.status : (error.status || 500);
    res.json(new AppResponse(error.message || 'Failed to remove item', {}, statusCode));
  }
};

/**
 * POST /api/cart/coupon
 * Apply or clear coupon code
 */
export const applyCoupon = async (req: Request, res: Response): Promise<void> => {
  try {
    const customerId = req.user?.id;
    if (!customerId) {
      throw new AppError('Authentication required', 401);
    }

    const { couponCode } = req.body;

    let cart = await prisma.cart.findUnique({
      where: { customerId },
      include: {
        items: {
          include: {
            service: true,
            package: true,
            staff: true,
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!cart) {
      cart = await prisma.cart.create({
        data: { customerId },
        include: {
          items: {
            include: {
              service: true,
              package: true,
              staff: true,
            },
            orderBy: { createdAt: 'desc' },
          },
        },
      });
    }

    if (couponCode && couponCode.trim()) {
      const trimmed = couponCode.trim();
      const offer = await prisma.offer.findFirst({
        where: { couponCode: { equals: trimmed, mode: 'insensitive' }, isActive: true },
        include: {
          customers: {
            select: { id: true },
          },
          services: {
            select: { id: true },
          },
          packages: {
            select: { id: true },
          },
        },
      });

      if (!offer) {
        // Test referral code
        try {
          const refResult = await referralService.validateReferralCodeForWelcomeDiscount(
            customerId,
            trimmed
          );
          if (refResult.valid) {
            // Check minimum order amount for referral code
            let currentSubtotal = 0;
            for (const item of cart.items) {
              currentSubtotal += getItemDiscountedPrice(item);
            }
            if (currentSubtotal < refResult.minOrderAmount) {
              throw new AppError(`Minimum order amount of ₹${refResult.minOrderAmount} is required to apply this referral code`, 400);
            }
            // Link referral if customer not yet linked
            try {
              await referralService.applyReferralCode(customerId, trimmed);
            } catch (_err) {
              // Might already be linked
            }
          }
        } catch (refErr: any) {
          throw new AppError(refErr.message || 'Invalid coupon or referral code', 400);
        }
      } else {
        // Check customer restriction
        if (offer.customers && offer.customers.length > 0) {
          const isCustomerAllowed = offer.customers.some((c) => c.id === customerId);
          if (!isCustomerAllowed) {
            throw new AppError('This coupon is not valid for your account', 400);
          }
        }

        // Check first-service-only restriction
        if (offer.onlyForFirstService) {
          const existingBookingCount = await prisma.booking.count({
            where: {
              customerId,
              status: { notIn: ['CANCELLED', 'DUMMY_BOOKING'] },
            },
          });
          if (existingBookingCount > 0) {
            throw new AppError('This coupon is valid only for your first service.', 400);
          }
        }

        // Check date validity
        const now = new Date();
        if (offer.startDate && new Date(offer.startDate) > now) {
          throw new AppError('This coupon is not active yet', 400);
        }
        if (offer.endDate && new Date(offer.endDate) < now) {
          throw new AppError('This coupon has expired', 400);
        }

        // Calculate cart subtotal
        let currentSubtotal = 0;
        for (const item of cart.items) {
          currentSubtotal += getItemDiscountedPrice(item);
        }

        if (offer.minCartValue && offer.minCartValue > 0 && currentSubtotal < offer.minCartValue) {
          throw new AppError(
            `Minimum cart value of ₹${offer.minCartValue} is required to apply this coupon code.`,
            400
          );
        }

        const { hasEligibleItem } = evaluateTargetedOfferEligibility(
          offer,
          cart.items.map((item: any) => ({
            serviceId: item.serviceId || item.service?.id || null,
            packageId: item.packageId || item.package?.id || null,
            price: getItemDiscountedPrice(item),
          })),
          currentSubtotal
        );
        if (!hasEligibleItem) {
          throw new AppError('This coupon code is not valid for the selected services or packages.', 400);
        }
      }
    }

    // Update couponCode on cart
    cart = await prisma.cart.update({
      where: { id: cart.id },
      data: { couponCode: couponCode ? couponCode.trim() : '' },
      include: {
        items: {
          include: {
            service: true,
            package: true,
            staff: true,
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    const summary = await calculateCartSummary(cart, customerId);

    res.json(
      new AppResponse(couponCode ? 'Code applied successfully' : 'Coupon removed', {
        cart,
        summary,
      })
    );
  } catch (error: any) {
    const statusCode = error instanceof AppError ? error.status : (error.status || 500);
    res.status(statusCode).json(new AppResponse(error.message || 'Failed to apply code', {}, statusCode));
  }
};
