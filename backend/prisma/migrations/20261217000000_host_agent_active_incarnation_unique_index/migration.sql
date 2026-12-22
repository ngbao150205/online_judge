CREATE UNIQUE INDEX "host_agent_registrations_active_instance_key"
ON "host_agent_registrations"("stableHostIdentity", "activeAgentInstanceId");
