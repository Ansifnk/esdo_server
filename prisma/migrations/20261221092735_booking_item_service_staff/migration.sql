-- CreateTable
CREATE TABLE "BookingItemServiceStaff" (
    "id" TEXT NOT NULL,
    "bookingItemId" TEXT NOT NULL,
    "serviceId" TEXT NOT NULL,
    "staffId" TEXT,
    "date" TEXT DEFAULT '',
    "timeSlot" TEXT DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BookingItemServiceStaff_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BookingItemServiceStaff_staffId_idx" ON "BookingItemServiceStaff"("staffId");

-- CreateIndex
CREATE UNIQUE INDEX "BookingItemServiceStaff_bookingItemId_serviceId_key" ON "BookingItemServiceStaff"("bookingItemId", "serviceId");

-- AddForeignKey
ALTER TABLE "BookingItemServiceStaff" ADD CONSTRAINT "BookingItemServiceStaff_bookingItemId_fkey" FOREIGN KEY ("bookingItemId") REFERENCES "BookingItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BookingItemServiceStaff" ADD CONSTRAINT "BookingItemServiceStaff_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "Service"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BookingItemServiceStaff" ADD CONSTRAINT "BookingItemServiceStaff_staffId_fkey" FOREIGN KEY ("staffId") REFERENCES "Staff"("id") ON DELETE SET NULL ON UPDATE CASCADE;
