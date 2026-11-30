-- CreateIndex
CREATE INDEX "Service_isActive_serviceGender_orderNo_idx" ON "Service"("isActive", "serviceGender", "orderNo");

-- CreateIndex
CREATE INDEX "Service_saloonId_isActive_serviceGender_idx" ON "Service"("saloonId", "isActive", "serviceGender");
