-- CreateIndex
CREATE INDEX "notification_deliveries_notification_id_status_idx" ON "notification_deliveries"("notification_id", "status");

-- CreateIndex
CREATE INDEX "notification_attempts_delivery_id_created_at_idx" ON "notification_attempts"("delivery_id", "created_at");

-- CreateIndex
CREATE INDEX "dead_letter_jobs_replayed_at_created_at_idx" ON "dead_letter_jobs"("replayed_at", "created_at");