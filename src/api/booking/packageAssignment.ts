import { prisma } from '../../lib/prisma';
import { StaffType } from '../../generated/prisma/enums';
import {
  ALL_STANDARD_TIME_SLOTS,
  extractDateMatchKey,
  getTimeSlotsForDuration,
  isServiceSlotAvailable,
  isSlotInPast,
  isStaffSlotAvailable,
  minutesToTimeSlot,
  normalizeTimeSlot,
  SECTION_DURATION_MINUTES,
  timeSlotToMinutes,
} from '../staff/controller';

const MIN_GRID_MINUTES = 8 * 60; // 08:00 AM
const MAX_GRID_MINUTES = 20 * 60 + 30; // 08:30 PM

export interface Reservation {
  staffId: string;
  dateKey: string;
  timeSlot: string;
  duration: number;
}

export interface AssignedPackageService {
  serviceId: string;
  packageId: string;
  staffId: string | null;
  date: string;
  timeSlot: string;
}

export interface AutoAssignPackageParams {
  tx?: any;
  packageId: string;
  saloonId?: string | null;
  date: string;
  initialTimeSlot: string;
  inMemoryReservations: Reservation[];
  excludeBookingId?: string;
}

/**
 * Snaps a minute-of-day value up to the nearest 30-minute slot boundary
 * and clamps it to the salon operating grid (08:00 AM - 08:30 PM).
 */
export function snapMinutesToSlotGrid(totalMinutes: number): number {
  const snapped = Math.ceil(totalMinutes / SECTION_DURATION_MINUTES) * SECTION_DURATION_MINUTES;
  return Math.min(MAX_GRID_MINUTES, Math.max(MIN_GRID_MINUTES, snapped));
}

/**
 * Checks whether assigning `staffId` at `(dateKey, candidateSlot, duration)`
 * overlaps with any reservation already recorded in `inMemoryReservations`.
 */
export function hasInMemoryConflict(
  reservations: Reservation[],
  staffId: string,
  dateKey: string,
  candidateSlot: string,
  duration: number
): boolean {
  const requiredSet = new Set(getTimeSlotsForDuration(candidateSlot, duration));
  for (const res of reservations) {
    if (res.staffId !== staffId || res.dateKey !== dateKey) continue;
    const reservedSlots = getTimeSlotsForDuration(res.timeSlot, res.duration);
    for (const slot of reservedSlots) {
      if (requiredSet.has(slot)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Records a stylist reservation in the shared in-memory guard list.
 */
export function recordInMemoryReservation(
  reservations: Reservation[],
  staffId: string | null | undefined,
  dateStr: string,
  timeSlot: string,
  duration: number
): void {
  if (!staffId || !dateStr || !timeSlot) return;
  const dateKey = extractDateMatchKey(dateStr);
  if (!dateKey) return;
  reservations.push({
    staffId,
    dateKey,
    timeSlot: normalizeTimeSlot(timeSlot),
    duration: duration > 0 ? duration : SECTION_DURATION_MINUTES,
  });
}

/**
 * Expands a package into its active constituent services and assigns an available
 * stylist to each service using:
 * 1. Timing-first sequential back-to-back scheduling from `initialTimeSlot`
 * 2. Previous-stylist preference at the target slot when timing is preserved
 * 3. Earliest-available same-day fallback across 08:00 AM - 08:30 PM
 * 4. Unassigned (`staffId: null`) fallback when no stylist is free all day
 */
export async function autoAssignPackageServices(
  params: AutoAssignPackageParams
): Promise<AssignedPackageService[]> {
  const db = params.tx || prisma;
  const {
    packageId,
    date,
    initialTimeSlot,
    inMemoryReservations,
    excludeBookingId,
  } = params;

  const pkg = await db.package.findUnique({
    where: { id: packageId },
    include: {
      services: {
        where: { isActive: true },
        orderBy: [{ orderNo: 'asc' }, { name: 'asc' }],
        select: {
          id: true,
          duration: true,
        },
      },
    },
  });

  if (!pkg || !Array.isArray(pkg.services) || pkg.services.length === 0) {
    return [];
  }

  const effectiveSaloonId = params.saloonId || pkg.saloonId;
  const dateKey = extractDateMatchKey(date);
  const parsedInitial = timeSlotToMinutes(initialTimeSlot);
  let currentMinutes: number | null = parsedInitial;
  let previousStaffId: string | null = null;

  const standardSlots = ALL_STANDARD_TIME_SLOTS.map((s) => normalizeTimeSlot(s));
  const assignments: AssignedPackageService[] = [];

  for (const service of pkg.services) {
    const serviceDuration =
      typeof service.duration === 'number' && service.duration > 0
        ? service.duration
        : SECTION_DURATION_MINUTES;

    const targetSlot =
      currentMinutes !== null
        ? minutesToTimeSlot(snapMinutesToSlotGrid(currentMinutes))
        : normalizeTimeSlot(initialTimeSlot) || '';

    // If no date or timeSlot was provided, create an unassigned entry
    if (!date || !targetSlot || !effectiveSaloonId) {
      assignments.push({
        serviceId: service.id,
        packageId,
        staffId: null,
        date,
        timeSlot: targetSlot,
      });
      if (currentMinutes !== null) {
        currentMinutes += serviceDuration;
      }
      continue;
    }

    const eligibleStylists: Array<{ id: string; name: string; orderNo: number }> =
      await db.staff.findMany({
        where: {
          type: StaffType.STYLIST,
          isActive: true,
          saloonId: effectiveSaloonId,
          services: {
            some: { id: service.id },
          },
        },
        orderBy: [{ orderNo: 'asc' }, { name: 'asc' }],
        select: {
          id: true,
          name: true,
          orderNo: true,
        },
      });

    const isStylistFreeAtSlot = async (staffId: string, candidateSlot: string): Promise<boolean> => {
      if (isSlotInPast(date, candidateSlot)) return false;
      if (hasInMemoryConflict(inMemoryReservations, staffId, dateKey, candidateSlot, serviceDuration)) {
        return false;
      }
      const check = await isStaffSlotAvailable(
        staffId,
        date,
        candidateSlot,
        serviceDuration,
        excludeBookingId,
        db
      );
      return check.available;
    };

    const isServiceOpenAtSlot = async (candidateSlot: string): Promise<boolean> => {
      if (isSlotInPast(date, candidateSlot)) return false;
      const serviceCheck = await isServiceSlotAvailable(
        service.id,
        date,
        candidateSlot,
        serviceDuration,
        excludeBookingId,
        db
      );
      return serviceCheck.available;
    };

    let assignedStaffId: string | null = null;
    let assignedSlot: string = targetSlot;

    if (eligibleStylists.length > 0) {
      // 1. Try targetSlot first (prioritizing previousStaffId if eligible)
      if (await isServiceOpenAtSlot(targetSlot)) {
        const prioritizedStylists: Array<{ id: string; name: string; orderNo: number }> =
          previousStaffId && eligibleStylists.some((s) => s.id === previousStaffId)
            ? [
              ...eligibleStylists.filter((s) => s.id === previousStaffId),
              ...eligibleStylists.filter((s) => s.id !== previousStaffId),
            ]
            : eligibleStylists;

        for (const stylist of prioritizedStylists) {
          if (await isStylistFreeAtSlot(stylist.id, targetSlot)) {
            assignedStaffId = stylist.id;
            assignedSlot = targetSlot;
            break;
          }
        }
      }

      // 2. Earliest available same-day fallback (08:00 AM -> 08:30 PM)
      if (!assignedStaffId) {
        for (const candidateSlot of standardSlots) {
          if (candidateSlot === targetSlot) continue;
          if (!(await isServiceOpenAtSlot(candidateSlot))) continue;

          for (const stylist of eligibleStylists) {
            if (await isStylistFreeAtSlot(stylist.id, candidateSlot)) {
              assignedStaffId = stylist.id;
              assignedSlot = candidateSlot;
              break;
            }
          }
          if (assignedStaffId) break;
        }
      }
    }

    if (assignedStaffId) {
      recordInMemoryReservation(
        inMemoryReservations,
        assignedStaffId,
        date,
        assignedSlot,
        serviceDuration
      );
      previousStaffId = assignedStaffId;
    }

    assignments.push({
      serviceId: service.id,
      packageId,
      staffId: assignedStaffId,
      date,
      timeSlot: assignedSlot,
    });

    if (currentMinutes !== null) {
      currentMinutes += serviceDuration;
    }
  }

  return assignments;
}
