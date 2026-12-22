CREATE INDEX "host_agent_registrations_status_lease_idx"
ON "host_agent_registrations"("status", "leaseUntil");
