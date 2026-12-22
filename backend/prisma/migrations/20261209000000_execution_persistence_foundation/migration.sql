-- BE-2.1 additive Prisma-generated DDL. Legacy schema objects and rows are retained.
BEGIN;

-- CreateEnum
CREATE TYPE "ExecutionType" AS ENUM ('PLAYGROUND', 'PROBLEM_TRIAL', 'PROBLEM_SUBMIT');

-- CreateEnum
CREATE TYPE "ParentStatus" AS ENUM ('CREATED', 'BUILDING', 'DISPATCHING', 'RUNNING', 'FINALIZING', 'STOPPING', 'COMPLETED', 'CANCELLED', 'EXPIRED', 'INTERRUPTED', 'SYSTEM_ERROR');

-- CreateEnum
CREATE TYPE "BuildJobStatus" AS ENUM ('PENDING', 'QUEUED', 'RUNNING', 'RETRY_WAIT', 'INTERRUPTED', 'SUCCEEDED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "BuildFailureKind" AS ENUM ('COMPILE_ERROR', 'BUILD_TIMEOUT', 'SYSTEM_ERROR', 'CONFIGURATION_ERROR');

-- CreateEnum
CREATE TYPE "ArtifactLifecycle" AS ENUM ('BUILDING', 'READY', 'FAILED', 'EXPIRED', 'DELETED');

-- CreateEnum
CREATE TYPE "InteractiveSessionStatus" AS ENUM ('PENDING', 'QUEUED', 'STARTING', 'RUNNING', 'STOPPING', 'COMPLETED', 'FAILED', 'EXPIRED', 'CANCELLED', 'INTERRUPTED');

-- CreateEnum
CREATE TYPE "CheckerExecutionStatus" AS ENUM ('PENDING', 'QUEUED', 'RUNNING', 'INTERRUPTED', 'COMPLETED', 'COMPLETED_WITH_SYSTEM_ERRORS', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "CheckerTaskStatus" AS ENUM ('PENDING', 'QUEUED', 'RUNNING', 'INTERRUPTED', 'AC', 'WA', 'RE', 'TLE', 'MLE', 'OUTPUT_LIMIT_EXCEEDED', 'SYSTEM_ERROR', 'CANCELLED');

-- CreateEnum
CREATE TYPE "OfficialEvaluationState" AS ENUM ('PENDING', 'FINAL', 'INCOMPLETE');

-- CreateEnum
CREATE TYPE "OfficialVerdict" AS ENUM ('ACCEPTED', 'WRONG_ANSWER', 'RUNTIME_ERROR', 'TIME_LIMIT_EXCEEDED', 'MEMORY_LIMIT_EXCEEDED', 'OUTPUT_LIMIT_EXCEEDED', 'COMPILE_ERROR');

-- CreateEnum
CREATE TYPE "IncompleteCause" AS ENUM ('USER_CANCELLED', 'PARENT_DEADLINE', 'INTERRUPTED', 'BUILD_TIMEOUT', 'BUILD_SYSTEM_ERROR', 'CHECKER_SYSTEM_ERROR', 'FATAL_CHECKER_ERROR', 'SYSTEM_FAILURE');

-- CreateEnum
CREATE TYPE "RuntimeSettlementStatus" AS ENUM ('PENDING', 'UNRESOLVED', 'SETTLED');

-- CreateEnum
CREATE TYPE "WorkerPool" AS ENUM ('BUILD', 'INTERACTIVE', 'CHECKER');

-- CreateEnum
CREATE TYPE "WorkerRegistrationStatus" AS ENUM ('ACTIVE', 'DRAINING', 'OFFLINE', 'DISABLED');

-- CreateEnum
CREATE TYPE "ReservationStatus" AS ENUM ('RESERVED', 'CLAIMED', 'RELEASED', 'REVOKED');

-- CreateEnum
CREATE TYPE "InputDisposition" AS ENUM ('RECEIVED', 'WRITTEN', 'PARTIALLY_WRITTEN', 'REJECTED', 'DELIVERY_UNKNOWN');

-- CreateEnum
CREATE TYPE "InputCommandType" AS ENUM ('STDIN_WRITE', 'STDIN_EOF');

-- CreateEnum
CREATE TYPE "InteractiveTerminationReason" AS ENUM ('NORMAL_EXIT', 'RUNTIME_ERROR', 'TIMEOUT', 'MEMORY_LIMIT_EXCEEDED', 'OUTPUT_LIMIT_EXCEEDED', 'USER_CANCELLED', 'PARENT_DEADLINE', 'WORKER_LOST', 'SYSTEM_FAILURE');

-- CreateEnum
CREATE TYPE "ArtifactConsumerKind" AS ENUM ('INTERACTIVE', 'CHECKER');

-- CreateEnum
CREATE TYPE "TestcaseVisibility" AS ENUM ('PUBLIC', 'HIDDEN');

-- CreateEnum
CREATE TYPE "InboxDisposition" AS ENUM ('APPLIED', 'REJECTED', 'STALE', 'QUARANTINED');

-- CreateEnum
CREATE TYPE "ProjectionKind" AS ENUM ('BUSINESS_EFFECT', 'TASK_VIEW');

-- CreateEnum
CREATE TYPE "ProjectionStatus" AS ENUM ('PENDING', 'APPLIED', 'RETRY_WAIT', 'FAILED');

-- CreateEnum
CREATE TYPE "MetricCoverageState" AS ENUM ('FULL', 'SINCE_CUTOFF', 'PARTIAL');

-- CreateEnum
CREATE TYPE "MetricCutoverStatus" AS ENUM ('CAPTURING', 'REBUILDING', 'RECONCILING', 'ACTIVE', 'PAUSED');

-- CreateEnum
CREATE TYPE "RequestType" AS ENUM ('PLAYGROUND', 'PROBLEM_TRIAL', 'PROBLEM_SUBMIT');

-- CreateEnum
CREATE TYPE "RequestProtocol" AS ENUM ('LEGACY', 'CANONICAL');

-- CreateEnum
CREATE TYPE "ReservationScopeKind" AS ENUM ('GLOBAL', 'USER', 'EXECUTION', 'POOL', 'PROFILE', 'WORKER');

-- AlterTable
ALTER TABLE "submissions" ADD COLUMN     "executionId" UUID;

-- CreateTable
CREATE TABLE "interactive_executions" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "problemId" UUID,
    "type" "ExecutionType" NOT NULL,
    "status" "ParentStatus" NOT NULL DEFAULT 'CREATED',
    "sourceCode" TEXT NOT NULL,
    "sourceDigest" BYTEA NOT NULL,
    "language" TEXT NOT NULL,
    "limits" JSONB NOT NULL,
    "targetProfile" TEXT NOT NULL,
    "policyVersion" TEXT NOT NULL,
    "idempotencyScope" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "requestDigest" BYTEA NOT NULL,
    "interactiveRequired" BOOLEAN NOT NULL DEFAULT false,
    "checkerRequired" BOOLEAN NOT NULL DEFAULT false,
    "snapshotRevision" INTEGER NOT NULL DEFAULT 0,
    "snapshotCount" INTEGER NOT NULL DEFAULT 0,
    "snapshotSealedAt" TIMESTAMPTZ(3),
    "interactiveDisposition" TEXT,
    "checkerDisposition" TEXT,
    "gateClosedAt" TIMESTAMPTZ(3),
    "closeCause" TEXT,
    "cancellationId" TEXT,
    "cancelGeneration" BIGINT NOT NULL DEFAULT 0,
    "version" BIGINT NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMPTZ(3),
    "completedAt" TIMESTAMPTZ(3),
    "deadlineAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "interactive_executions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "execution_testcase_snapshots" (
    "id" UUID NOT NULL,
    "executionId" UUID NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "sourceTestcaseId" UUID,
    "sourceVersion" INTEGER,
    "visibility" "TestcaseVisibility" NOT NULL,
    "inputData" TEXT NOT NULL,
    "expectedOutput" TEXT NOT NULL,
    "checkerConfig" JSONB NOT NULL,
    "digest" BYTEA NOT NULL,
    "capturedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "execution_testcase_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "build_jobs" (
    "id" UUID NOT NULL,
    "executionId" UUID NOT NULL,
    "status" "BuildJobStatus" NOT NULL DEFAULT 'PENDING',
    "failureKind" "BuildFailureKind",
    "failureCode" TEXT,
    "profile" TEXT NOT NULL,
    "currentAttemptId" UUID,
    "currentGeneration" BIGINT NOT NULL DEFAULT 0,
    "selectedArtifactId" UUID,
    "retryBudget" INTEGER NOT NULL DEFAULT 0,
    "retryPolicy" JSONB NOT NULL,
    "nextEligibleAt" TIMESTAMPTZ(3),
    "deadlineAt" TIMESTAMPTZ(3) NOT NULL,
    "version" BIGINT NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMPTZ(3),
    "completedAt" TIMESTAMPTZ(3),

    CONSTRAINT "build_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "build_attempts" (
    "id" UUID NOT NULL,
    "buildJobId" UUID NOT NULL,
    "generation" BIGINT NOT NULL,
    "outcome" TEXT,
    "workerId" TEXT,
    "workerBootId" TEXT,
    "runtimeIdentity" TEXT,
    "claimRequestId" TEXT,
    "claimDigest" BYTEA,
    "leaseId" TEXT,
    "leaseTokenDigest" BYTEA,
    "renewalSequence" BIGINT NOT NULL DEFAULT 0,
    "leaseUntil" TIMESTAMPTZ(3),
    "launchGrantedAt" TIMESTAMPTZ(3),
    "fencedAt" TIMESTAMPTZ(3),
    "terminationVerifiedAt" TIMESTAMPTZ(3),
    "settlementStatus" "RuntimeSettlementStatus" NOT NULL DEFAULT 'PENDING',
    "outcomeEventId" TEXT,
    "outcomeDigest" BYTEA,
    "currentReservationId" UUID,
    "version" BIGINT NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMPTZ(3),
    "completedAt" TIMESTAMPTZ(3),

    CONSTRAINT "build_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "execution_artifacts" (
    "id" UUID NOT NULL,
    "executionId" UUID NOT NULL,
    "buildAttemptId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "objectKey" TEXT NOT NULL,
    "manifestKey" TEXT NOT NULL,
    "sizeBytes" BIGINT,
    "checksumSha256" BYTEA,
    "language" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "abiProfile" TEXT NOT NULL,
    "toolchainDigest" TEXT NOT NULL,
    "runtimeDigest" TEXT NOT NULL,
    "lifecycle" "ArtifactLifecycle" NOT NULL DEFAULT 'BUILDING',
    "readyAt" TIMESTAMPTZ(3),
    "expiresAt" TIMESTAMPTZ(3),
    "deletedAt" TIMESTAMPTZ(3),
    "quarantineCause" TEXT,
    "versionGuard" BIGINT NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "execution_artifacts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "execution_artifact_uses" (
    "id" UUID NOT NULL,
    "artifactId" UUID NOT NULL,
    "executionId" UUID NOT NULL,
    "consumerKind" "ArtifactConsumerKind" NOT NULL,
    "consumerId" UUID NOT NULL,
    "interactiveAttemptId" UUID,
    "checkerTaskAttemptId" UUID,
    "acquiredAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "releasedAt" TIMESTAMPTZ(3),
    "evidenceRef" TEXT,

    CONSTRAINT "execution_artifact_uses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "official_evaluations" (
    "id" UUID NOT NULL,
    "submissionId" UUID NOT NULL,
    "executionId" UUID NOT NULL,
    "state" "OfficialEvaluationState" NOT NULL,
    "verdict" "OfficialVerdict",
    "incompleteCause" "IncompleteCause",
    "policyVersion" TEXT NOT NULL,
    "sourceBuildGeneration" BIGINT,
    "sourceCheckerRevision" BIGINT,
    "requiredCount" INTEGER NOT NULL DEFAULT 0,
    "adjudicatedCount" INTEGER NOT NULL DEFAULT 0,
    "acceptedCount" INTEGER NOT NULL DEFAULT 0,
    "metrics" JSONB NOT NULL,
    "metricsAvailable" BOOLEAN NOT NULL DEFAULT false,
    "committedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "digest" BYTEA NOT NULL,

    CONSTRAINT "official_evaluations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "execution_final_results" (
    "id" UUID NOT NULL,
    "executionId" UUID NOT NULL,
    "officialEvaluationId" UUID,
    "parentStatus" "ParentStatus" NOT NULL,
    "buildStatus" "BuildJobStatus",
    "buildFailureKind" "BuildFailureKind",
    "interactiveStatus" "InteractiveSessionStatus",
    "checkerStatus" "CheckerExecutionStatus",
    "checkerVerdict" "OfficialVerdict",
    "officialState" "OfficialEvaluationState",
    "officialVerdict" "OfficialVerdict",
    "submissionStatus" "SubmissionStatus",
    "runtimeSettlement" "RuntimeSettlementStatus" NOT NULL,
    "formatVersion" INTEGER NOT NULL,
    "interactiveSummary" JSONB NOT NULL,
    "checkerSummary" JSONB NOT NULL,
    "safeMetrics" JSONB NOT NULL,
    "safeOutputRef" TEXT,
    "runtimeSettlementAt" TIMESTAMPTZ(3),
    "committedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "execution_final_results_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "interactive_sessions" (
    "id" UUID NOT NULL,
    "executionId" UUID NOT NULL,
    "artifactId" UUID NOT NULL,
    "status" "InteractiveSessionStatus" NOT NULL DEFAULT 'PENDING',
    "currentAttemptId" UUID,
    "currentGeneration" BIGINT NOT NULL DEFAULT 0,
    "terminationReason" "InteractiveTerminationReason",
    "exitCode" INTEGER,
    "technicalErrorRef" TEXT,
    "runtimeMetrics" JSONB,
    "inputNextSequence" BIGINT NOT NULL DEFAULT 1,
    "inputBytesAdmitted" BIGINT NOT NULL DEFAULT 0,
    "inputByteLimit" BIGINT NOT NULL,
    "stdinEofSequence" BIGINT,
    "inputFrozenAt" TIMESTAMPTZ(3),
    "outputGapDetected" BOOLEAN NOT NULL DEFAULT false,
    "outputFinalSequence" BIGINT,
    "currentControlGeneration" BIGINT NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMPTZ(3),
    "completedAt" TIMESTAMPTZ(3),

    CONSTRAINT "interactive_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "interactive_attempts" (
    "id" UUID NOT NULL,
    "sessionId" UUID NOT NULL,
    "generation" BIGINT NOT NULL,
    "workerId" TEXT,
    "workerBootId" TEXT,
    "runtimeIdentity" TEXT,
    "claimRequestId" TEXT,
    "claimDigest" BYTEA,
    "leaseId" TEXT,
    "leaseTokenDigest" BYTEA,
    "renewalSequence" BIGINT NOT NULL DEFAULT 0,
    "leaseUntil" TIMESTAMPTZ(3),
    "launchGrantedAt" TIMESTAMPTZ(3),
    "fencedAt" TIMESTAMPTZ(3),
    "processStartedAt" TIMESTAMPTZ(3),
    "processEndedAt" TIMESTAMPTZ(3),
    "terminationVerifiedAt" TIMESTAMPTZ(3),
    "settlementStatus" "RuntimeSettlementStatus" NOT NULL DEFAULT 'PENDING',
    "terminalPayload" JSONB,
    "finalOutputSequence" BIGINT,
    "outputLossReason" TEXT,
    "outputEpoch" TEXT NOT NULL,
    "outcomeEventId" TEXT,
    "outcomeDigest" BYTEA,
    "version" BIGINT NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "interactive_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "interactive_control_leases" (
    "id" UUID NOT NULL,
    "sessionId" UUID NOT NULL,
    "controllerId" TEXT NOT NULL,
    "controlGeneration" BIGINT NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "revokedAt" TIMESTAMPTZ(3),
    "lastRenewalId" TEXT,
    "lastCommandId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "interactive_control_leases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "interactive_input_commands" (
    "id" UUID NOT NULL,
    "sessionId" UUID NOT NULL,
    "commandId" TEXT NOT NULL,
    "inputSequence" BIGINT NOT NULL,
    "controlGeneration" BIGINT NOT NULL,
    "parentCancelGeneration" BIGINT NOT NULL,
    "type" "InputCommandType" NOT NULL,
    "digest" BYTEA NOT NULL,
    "byteLength" BIGINT NOT NULL,
    "disposition" "InputDisposition" NOT NULL DEFAULT 'RECEIVED',
    "bytesWritten" BIGINT,
    "acknowledgement" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "retentionUntil" TIMESTAMPTZ(3),

    CONSTRAINT "interactive_input_commands_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "checker_executions" (
    "id" UUID NOT NULL,
    "executionId" UUID NOT NULL,
    "artifactId" UUID NOT NULL,
    "status" "CheckerExecutionStatus" NOT NULL DEFAULT 'PENDING',
    "snapshotRevision" INTEGER NOT NULL,
    "profile" TEXT NOT NULL,
    "policyVersion" TEXT NOT NULL,
    "requiredCount" INTEGER NOT NULL,
    "shardCount" INTEGER NOT NULL,
    "aggregateRevision" BIGINT NOT NULL DEFAULT 0,
    "progressSummary" JSONB,
    "verdict" "OfficialVerdict",
    "resultCode" TEXT,
    "committedAt" TIMESTAMPTZ(3),
    "closureCause" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMPTZ(3),
    "completedAt" TIMESTAMPTZ(3),

    CONSTRAINT "checker_executions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "checker_tasks" (
    "id" UUID NOT NULL,
    "checkerExecutionId" UUID NOT NULL,
    "snapshotId" UUID NOT NULL,
    "profile" TEXT NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "shardId" INTEGER NOT NULL,
    "status" "CheckerTaskStatus" NOT NULL DEFAULT 'PENDING',
    "verdict" "OfficialVerdict",
    "failureCode" TEXT,
    "currentAttemptId" UUID,
    "currentGeneration" BIGINT NOT NULL DEFAULT 0,
    "nextEligibleAt" TIMESTAMPTZ(3),
    "retryBudget" INTEGER NOT NULL DEFAULT 0,
    "retryPolicy" JSONB NOT NULL,
    "terminalEventId" TEXT,
    "terminalDigest" BYTEA,
    "counterAppliedAt" TIMESTAMPTZ(3),
    "runtimeMetrics" JSONB,
    "workShare" BIGINT NOT NULL DEFAULT 0,
    "workReleasedAt" TIMESTAMPTZ(3),
    "version" BIGINT NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMPTZ(3),

    CONSTRAINT "checker_tasks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "checker_task_attempts" (
    "id" UUID NOT NULL,
    "taskId" UUID NOT NULL,
    "generation" BIGINT NOT NULL,
    "outcome" TEXT,
    "workerId" TEXT,
    "workerBootId" TEXT,
    "runtimeIdentity" TEXT,
    "claimRequestId" TEXT,
    "claimDigest" BYTEA,
    "leaseId" TEXT,
    "leaseTokenDigest" BYTEA,
    "renewalSequence" BIGINT NOT NULL DEFAULT 0,
    "leaseUntil" TIMESTAMPTZ(3),
    "launchGrantedAt" TIMESTAMPTZ(3),
    "fencedAt" TIMESTAMPTZ(3),
    "terminationVerifiedAt" TIMESTAMPTZ(3),
    "settlementStatus" "RuntimeSettlementStatus" NOT NULL DEFAULT 'PENDING',
    "resultProofVerifier" BYTEA,
    "journalEventId" TEXT,
    "journalDigest" BYTEA,
    "nextReconcileAt" TIMESTAMPTZ(3),
    "currentReservationId" UUID,
    "version" BIGINT NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMPTZ(3),
    "completedAt" TIMESTAMPTZ(3),

    CONSTRAINT "checker_task_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "checker_counter_shards" (
    "id" UUID NOT NULL,
    "checkerExecutionId" UUID NOT NULL,
    "shardId" INTEGER NOT NULL,
    "requiredCount" INTEGER NOT NULL,
    "terminalCount" INTEGER NOT NULL DEFAULT 0,
    "acceptedCount" INTEGER NOT NULL DEFAULT 0,
    "wrongAnswerCount" INTEGER NOT NULL DEFAULT 0,
    "runtimeErrorCount" INTEGER NOT NULL DEFAULT 0,
    "timeLimitCount" INTEGER NOT NULL DEFAULT 0,
    "memoryLimitCount" INTEGER NOT NULL DEFAULT 0,
    "outputLimitCount" INTEGER NOT NULL DEFAULT 0,
    "systemErrorCount" INTEGER NOT NULL DEFAULT 0,
    "cancelledCount" INTEGER NOT NULL DEFAULT 0,
    "peakMemoryMaxBytes" BIGINT NOT NULL DEFAULT 0,
    "validWallTimeSumMs" BIGINT NOT NULL DEFAULT 0,
    "validWallTimeMaxMs" BIGINT NOT NULL DEFAULT 0,
    "revision" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "checker_counter_shards_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "worker_registrations" (
    "workerId" TEXT NOT NULL,
    "stableHostIdentity" TEXT NOT NULL,
    "pool" "WorkerPool" NOT NULL,
    "profile" TEXT NOT NULL,
    "certificateIdentity" TEXT NOT NULL,
    "certificateKeyRef" TEXT NOT NULL,
    "bootId" TEXT NOT NULL,
    "ownerBackendId" TEXT,
    "connectionEpoch" BIGINT NOT NULL DEFAULT 0,
    "ownerLeaseUntil" TIMESTAMPTZ(3),
    "reconciliationReady" BOOLEAN NOT NULL DEFAULT false,
    "heartbeatSequence" BIGINT NOT NULL DEFAULT 0,
    "lastHeartbeatAt" TIMESTAMPTZ(3),
    "renewalSequence" BIGINT NOT NULL DEFAULT 0,
    "capabilities" JSONB NOT NULL,
    "resourceCapacity" JSONB NOT NULL,
    "status" "WorkerRegistrationStatus" NOT NULL DEFAULT 'OFFLINE',
    "draining" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "worker_registrations_pkey" PRIMARY KEY ("workerId")
);

-- CreateTable
CREATE TABLE "runtime_settlement_evidence" (
    "id" UUID NOT NULL,
    "evidenceId" TEXT NOT NULL,
    "executionId" UUID NOT NULL,
    "generation" BIGINT NOT NULL,
    "runtimeIdentity" TEXT,
    "buildAttemptId" UUID,
    "interactiveAttemptId" UUID,
    "checkerTaskAttemptId" UUID,
    "noLaunchVerified" BOOLEAN NOT NULL DEFAULT false,
    "fencingVerified" BOOLEAN NOT NULL DEFAULT false,
    "terminationVerified" BOOLEAN NOT NULL DEFAULT false,
    "resourceCleanupVerified" BOOLEAN NOT NULL DEFAULT false,
    "evidenceDigest" BYTEA NOT NULL,
    "evidenceRef" TEXT,
    "observedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "settlement" "RuntimeSettlementStatus" NOT NULL,

    CONSTRAINT "runtime_settlement_evidence_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "execution_reservations" (
    "id" UUID NOT NULL,
    "executionId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "pool" "WorkerPool" NOT NULL,
    "profile" TEXT NOT NULL,
    "workerId" TEXT,
    "buildAttemptId" UUID,
    "interactiveAttemptId" UUID,
    "checkerTaskAttemptId" UUID,
    "generation" BIGINT NOT NULL,
    "resourceVector" JSONB NOT NULL,
    "status" "ReservationStatus" NOT NULL DEFAULT 'RESERVED',
    "dispatchExpiresAt" TIMESTAMPTZ(3),
    "claimedAt" TIMESTAMPTZ(3),
    "releasedAt" TIMESTAMPTZ(3),
    "evidenceRef" TEXT,
    "drrCost" BIGINT NOT NULL DEFAULT 0,
    "drrRefundedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "execution_reservations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "execution_outbox" (
    "id" UUID NOT NULL,
    "eventId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "eventVersion" INTEGER NOT NULL,
    "executionId" UUID NOT NULL,
    "aggregateId" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "availableAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseUntil" TIMESTAMPTZ(3),
    "leaseToken" UUID,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "deliveredAt" TIMESTAMPTZ(3),
    "acknowledgedAt" TIMESTAMPTZ(3),
    "cancelledAt" TIMESTAMPTZ(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "execution_outbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "execution_inbox" (
    "id" UUID NOT NULL,
    "consumer" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "digest" BYTEA NOT NULL,
    "disposition" "InboxDisposition" NOT NULL,
    "aggregateId" TEXT NOT NULL,
    "aggregateVersion" BIGINT,
    "committedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "execution_inbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "execution_inbox_conflicts" (
    "id" UUID NOT NULL,
    "consumer" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "originalDigest" BYTEA NOT NULL,
    "conflictingDigest" BYTEA NOT NULL,
    "aggregateId" TEXT NOT NULL,
    "observedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "execution_inbox_conflicts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "submission_projection_markers" (
    "id" UUID NOT NULL,
    "submissionId" UUID NOT NULL,
    "officialEvaluationId" UUID NOT NULL,
    "projectionKind" "ProjectionKind" NOT NULL,
    "status" "ProjectionStatus" NOT NULL DEFAULT 'PENDING',
    "formatVersion" INTEGER NOT NULL,
    "appliedAt" TIMESTAMPTZ(3),
    "nextAttemptAt" TIMESTAMPTZ(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "taskViewCursor" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "submission_projection_markers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "roadmap_progress_metrics" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "roadmapId" UUID NOT NULL,
    "problemId" UUID NOT NULL,
    "metricVersion" TEXT NOT NULL,
    "adjudicatedAttemptCount" INTEGER NOT NULL DEFAULT 0,
    "earliestAcceptedAt" TIMESTAMPTZ(3),
    "earliestAcceptedSubmissionId" UUID,
    "latestAcceptedAt" TIMESTAMPTZ(3),
    "latestAcceptedSubmissionId" UUID,
    "coverageStartAt" TIMESTAMPTZ(3),
    "coverageState" "MetricCoverageState" NOT NULL,
    "isSolved" BOOLEAN NOT NULL DEFAULT false,
    "rowVersion" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "roadmap_progress_metrics_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "derived_metric_cutovers" (
    "metricVersion" TEXT NOT NULL,
    "activatedAt" TIMESTAMPTZ(3) NOT NULL,
    "cutoffAt" TIMESTAMPTZ(3),
    "coverageState" "MetricCoverageState" NOT NULL,
    "status" "MetricCutoverStatus" NOT NULL,
    "rebuildCursor" TEXT,
    "scannedCount" BIGINT NOT NULL DEFAULT 0,
    "appliedCount" BIGINT NOT NULL DEFAULT 0,
    "skippedCount" BIGINT NOT NULL DEFAULT 0,
    "lastReconciledAt" TIMESTAMPTZ(3),
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "derived_metric_cutovers_pkey" PRIMARY KEY ("metricVersion")
);

-- CreateTable
CREATE TABLE "scheduler_profile_states" (
    "profile" TEXT NOT NULL,
    "roundCursor" BIGINT NOT NULL DEFAULT 0,
    "userCursor" TEXT,
    "policyVersion" TEXT NOT NULL,
    "leaseOwner" TEXT,
    "leaseUntil" TIMESTAMPTZ(3),
    "version" BIGINT NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "scheduler_profile_states_pkey" PRIMARY KEY ("profile")
);

-- CreateTable
CREATE TABLE "scheduler_user_states" (
    "profile" TEXT NOT NULL,
    "userId" UUID NOT NULL,
    "deficit" BIGINT NOT NULL DEFAULT 0,
    "cost" BIGINT NOT NULL DEFAULT 0,
    "executionCursor" TEXT,
    "lastEligibleAt" TIMESTAMPTZ(3),
    "revision" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "scheduler_user_states_pkey" PRIMARY KEY ("profile","userId")
);

-- CreateTable
CREATE TABLE "admission_work_quotas" (
    "executionId" UUID NOT NULL,
    "ownerId" UUID NOT NULL,
    "totalWorkUnits" BIGINT NOT NULL,
    "remainingWorkUnits" BIGINT NOT NULL,
    "releasedAt" TIMESTAMPTZ(3),
    "version" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "admission_work_quotas_pkey" PRIMARY KEY ("executionId")
);

-- CreateTable
CREATE TABLE "capacity_budgets" (
    "scopeKind" "ReservationScopeKind" NOT NULL,
    "scopeId" TEXT NOT NULL,
    "profileKey" TEXT NOT NULL,
    "ownerUserId" UUID,
    "configuredLimit" JSONB NOT NULL,
    "allocatedVector" JSONB NOT NULL,
    "version" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "capacity_budgets_pkey" PRIMARY KEY ("scopeKind","scopeId","profileKey")
);

-- CreateTable
CREATE TABLE "execution_request_receipts" (
    "ownerId" UUID NOT NULL,
    "requestType" "RequestType" NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "requestDigest" BYTEA NOT NULL,
    "protocol" "RequestProtocol" NOT NULL,
    "acceptedResourceId" TEXT NOT NULL,
    "acceptedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "execution_request_receipts_pkey" PRIMARY KEY ("ownerId","requestType","idempotencyKey")
);

-- CreateTable
CREATE TABLE "execution_progress_scopes" (
    "executionId" UUID NOT NULL,
    "roadmapId" UUID NOT NULL,
    "membershipEvidence" JSONB NOT NULL,
    "capturedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "execution_progress_scopes_pkey" PRIMARY KEY ("executionId","roadmapId")
);

-- CreateTable
CREATE TABLE "derived_metric_effects" (
    "metricVersion" TEXT NOT NULL,
    "submissionId" UUID NOT NULL,
    "scopeKey" TEXT NOT NULL,
    "sourceDispositionId" UUID NOT NULL,
    "sourceDigest" BYTEA NOT NULL,
    "outcome" TEXT NOT NULL,
    "coverage" TEXT NOT NULL,
    "appliedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "derived_metric_effects_pkey" PRIMARY KEY ("metricVersion","submissionId","scopeKey")
);

-- CreateTable
CREATE TABLE "submission_task_view_links" (
    "submissionId" UUID NOT NULL,
    "snapshotId" UUID NOT NULL,
    "legacyResultId" UUID,
    "projectionState" TEXT NOT NULL,
    "projectionDigest" BYTEA,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "submission_task_view_links_pkey" PRIMARY KEY ("submissionId","snapshotId")
);

-- CreateIndex
CREATE INDEX "interactive_executions_userId_type_createdAt_id_idx" ON "interactive_executions"("userId", "type", "createdAt" DESC, "id");

-- CreateIndex
CREATE INDEX "interactive_executions_userId_createdAt_id_idx" ON "interactive_executions"("userId", "createdAt" DESC, "id");

-- CreateIndex
CREATE INDEX "interactive_executions_status_deadlineAt_idx" ON "interactive_executions"("status", "deadlineAt");

-- CreateIndex
CREATE UNIQUE INDEX "interactive_executions_userId_idempotencyScope_idempotencyK_key" ON "interactive_executions"("userId", "idempotencyScope", "idempotencyKey");

-- CreateIndex
CREATE INDEX "execution_testcase_snapshots_executionId_visibility_ordinal_idx" ON "execution_testcase_snapshots"("executionId", "visibility", "ordinal");

-- CreateIndex
CREATE UNIQUE INDEX "execution_testcase_snapshots_executionId_ordinal_key" ON "execution_testcase_snapshots"("executionId", "ordinal");

-- CreateIndex
CREATE UNIQUE INDEX "execution_testcase_snapshots_executionId_sourceTestcaseId_key" ON "execution_testcase_snapshots"("executionId", "sourceTestcaseId");

-- CreateIndex
CREATE UNIQUE INDEX "build_jobs_executionId_key" ON "build_jobs"("executionId");

-- CreateIndex
CREATE UNIQUE INDEX "build_jobs_selectedArtifactId_key" ON "build_jobs"("selectedArtifactId");

-- CreateIndex
CREATE INDEX "build_jobs_status_nextEligibleAt_createdAt_idx" ON "build_jobs"("status", "nextEligibleAt", "createdAt");

-- CreateIndex
CREATE INDEX "build_attempts_leaseUntil_idx" ON "build_attempts"("leaseUntil");

-- CreateIndex
CREATE INDEX "build_attempts_settlementStatus_createdAt_idx" ON "build_attempts"("settlementStatus", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "build_attempts_buildJobId_generation_key" ON "build_attempts"("buildJobId", "generation");

-- CreateIndex
CREATE UNIQUE INDEX "execution_artifacts_buildAttemptId_key" ON "execution_artifacts"("buildAttemptId");

-- CreateIndex
CREATE UNIQUE INDEX "execution_artifacts_objectKey_key" ON "execution_artifacts"("objectKey");

-- CreateIndex
CREATE UNIQUE INDEX "execution_artifacts_manifestKey_key" ON "execution_artifacts"("manifestKey");

-- CreateIndex
CREATE INDEX "execution_artifacts_lifecycle_expiresAt_idx" ON "execution_artifacts"("lifecycle", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "execution_artifacts_executionId_version_key" ON "execution_artifacts"("executionId", "version");

-- CreateIndex
CREATE INDEX "execution_artifact_uses_artifactId_releasedAt_idx" ON "execution_artifact_uses"("artifactId", "releasedAt");

-- CreateIndex
CREATE UNIQUE INDEX "execution_artifact_uses_artifactId_consumerKind_consumerId_key" ON "execution_artifact_uses"("artifactId", "consumerKind", "consumerId");

-- CreateIndex
CREATE UNIQUE INDEX "official_evaluations_submissionId_key" ON "official_evaluations"("submissionId");

-- CreateIndex
CREATE UNIQUE INDEX "official_evaluations_executionId_key" ON "official_evaluations"("executionId");

-- CreateIndex
CREATE INDEX "official_evaluations_state_verdict_committedAt_idx" ON "official_evaluations"("state", "verdict", "committedAt");

-- CreateIndex
CREATE UNIQUE INDEX "execution_final_results_executionId_key" ON "execution_final_results"("executionId");

-- CreateIndex
CREATE UNIQUE INDEX "execution_final_results_officialEvaluationId_key" ON "execution_final_results"("officialEvaluationId");

-- CreateIndex
CREATE UNIQUE INDEX "interactive_sessions_executionId_key" ON "interactive_sessions"("executionId");

-- CreateIndex
CREATE INDEX "interactive_sessions_status_createdAt_idx" ON "interactive_sessions"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "interactive_attempts_sessionId_key" ON "interactive_attempts"("sessionId");

-- CreateIndex
CREATE INDEX "interactive_attempts_leaseUntil_idx" ON "interactive_attempts"("leaseUntil");

-- CreateIndex
CREATE INDEX "interactive_attempts_settlementStatus_createdAt_idx" ON "interactive_attempts"("settlementStatus", "createdAt");

-- CreateIndex
CREATE INDEX "interactive_control_leases_sessionId_expiresAt_idx" ON "interactive_control_leases"("sessionId", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "interactive_control_leases_sessionId_controlGeneration_key" ON "interactive_control_leases"("sessionId", "controlGeneration");

-- CreateIndex
CREATE INDEX "interactive_input_commands_sessionId_createdAt_idx" ON "interactive_input_commands"("sessionId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "interactive_input_commands_sessionId_commandId_key" ON "interactive_input_commands"("sessionId", "commandId");

-- CreateIndex
CREATE UNIQUE INDEX "interactive_input_commands_sessionId_inputSequence_key" ON "interactive_input_commands"("sessionId", "inputSequence");

-- CreateIndex
CREATE UNIQUE INDEX "checker_executions_executionId_key" ON "checker_executions"("executionId");

-- CreateIndex
CREATE INDEX "checker_executions_status_createdAt_idx" ON "checker_executions"("status", "createdAt");

-- CreateIndex
CREATE INDEX "checker_tasks_profile_status_nextEligibleAt_checkerExecutio_idx" ON "checker_tasks"("profile", "status", "nextEligibleAt", "checkerExecutionId", "ordinal");

-- CreateIndex
CREATE UNIQUE INDEX "checker_tasks_checkerExecutionId_snapshotId_key" ON "checker_tasks"("checkerExecutionId", "snapshotId");

-- CreateIndex
CREATE INDEX "checker_task_attempts_leaseUntil_idx" ON "checker_task_attempts"("leaseUntil");

-- CreateIndex
CREATE INDEX "checker_task_attempts_settlementStatus_nextReconcileAt_idx" ON "checker_task_attempts"("settlementStatus", "nextReconcileAt");

-- CreateIndex
CREATE UNIQUE INDEX "checker_task_attempts_taskId_generation_key" ON "checker_task_attempts"("taskId", "generation");

-- CreateIndex
CREATE UNIQUE INDEX "checker_counter_shards_checkerExecutionId_shardId_key" ON "checker_counter_shards"("checkerExecutionId", "shardId");

-- CreateIndex
CREATE INDEX "worker_registrations_pool_profile_status_ownerLeaseUntil_idx" ON "worker_registrations"("pool", "profile", "status", "ownerLeaseUntil");

-- CreateIndex
CREATE UNIQUE INDEX "runtime_settlement_evidence_evidenceId_key" ON "runtime_settlement_evidence"("evidenceId");

-- CreateIndex
CREATE INDEX "runtime_settlement_evidence_buildAttemptId_observedAt_idx" ON "runtime_settlement_evidence"("buildAttemptId", "observedAt");

-- CreateIndex
CREATE INDEX "runtime_settlement_evidence_interactiveAttemptId_observedAt_idx" ON "runtime_settlement_evidence"("interactiveAttemptId", "observedAt");

-- CreateIndex
CREATE INDEX "runtime_settlement_evidence_checkerTaskAttemptId_observedAt_idx" ON "runtime_settlement_evidence"("checkerTaskAttemptId", "observedAt");

-- CreateIndex
CREATE INDEX "execution_reservations_profile_status_dispatchExpiresAt_idx" ON "execution_reservations"("profile", "status", "dispatchExpiresAt");

-- CreateIndex
CREATE INDEX "execution_reservations_executionId_status_idx" ON "execution_reservations"("executionId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "execution_outbox_eventId_key" ON "execution_outbox"("eventId");

-- CreateIndex
CREATE INDEX "execution_inbox_aggregateId_committedAt_idx" ON "execution_inbox"("aggregateId", "committedAt");

-- CreateIndex
CREATE UNIQUE INDEX "execution_inbox_consumer_eventId_key" ON "execution_inbox"("consumer", "eventId");

-- CreateIndex
CREATE UNIQUE INDEX "execution_inbox_conflicts_consumer_eventId_conflictingDiges_key" ON "execution_inbox_conflicts"("consumer", "eventId", "conflictingDigest");

-- CreateIndex
CREATE INDEX "submission_projection_markers_status_nextAttemptAt_idx" ON "submission_projection_markers"("status", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "submission_projection_markers_submissionId_officialEvaluati_key" ON "submission_projection_markers"("submissionId", "officialEvaluationId", "projectionKind");

-- CreateIndex
CREATE INDEX "roadmap_progress_metrics_roadmapId_problemId_metricVersion_idx" ON "roadmap_progress_metrics"("roadmapId", "problemId", "metricVersion");

-- CreateIndex
CREATE UNIQUE INDEX "roadmap_progress_metrics_userId_roadmapId_problemId_metricV_key" ON "roadmap_progress_metrics"("userId", "roadmapId", "problemId", "metricVersion");

-- CreateIndex
CREATE INDEX "scheduler_user_states_profile_lastEligibleAt_userId_idx" ON "scheduler_user_states"("profile", "lastEligibleAt", "userId");

-- CreateIndex
CREATE INDEX "execution_request_receipts_acceptedResourceId_idx" ON "execution_request_receipts"("acceptedResourceId");

-- CreateIndex
CREATE UNIQUE INDEX "submission_task_view_links_legacyResultId_key" ON "submission_task_view_links"("legacyResultId");

-- CreateIndex
CREATE UNIQUE INDEX "submissions_executionId_key" ON "submissions"("executionId");

-- AddForeignKey
ALTER TABLE "submissions" ADD CONSTRAINT "submissions_executionId_fkey" FOREIGN KEY ("executionId") REFERENCES "interactive_executions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "interactive_executions" ADD CONSTRAINT "interactive_executions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "interactive_executions" ADD CONSTRAINT "interactive_executions_problemId_fkey" FOREIGN KEY ("problemId") REFERENCES "problems"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_testcase_snapshots" ADD CONSTRAINT "execution_testcase_snapshots_executionId_fkey" FOREIGN KEY ("executionId") REFERENCES "interactive_executions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "build_jobs" ADD CONSTRAINT "build_jobs_executionId_fkey" FOREIGN KEY ("executionId") REFERENCES "interactive_executions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "build_jobs" ADD CONSTRAINT "build_jobs_selectedArtifactId_fkey" FOREIGN KEY ("selectedArtifactId") REFERENCES "execution_artifacts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "build_attempts" ADD CONSTRAINT "build_attempts_buildJobId_fkey" FOREIGN KEY ("buildJobId") REFERENCES "build_jobs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_artifacts" ADD CONSTRAINT "execution_artifacts_executionId_fkey" FOREIGN KEY ("executionId") REFERENCES "interactive_executions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_artifacts" ADD CONSTRAINT "execution_artifacts_buildAttemptId_fkey" FOREIGN KEY ("buildAttemptId") REFERENCES "build_attempts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_artifact_uses" ADD CONSTRAINT "execution_artifact_uses_artifactId_fkey" FOREIGN KEY ("artifactId") REFERENCES "execution_artifacts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_artifact_uses" ADD CONSTRAINT "execution_artifact_uses_executionId_fkey" FOREIGN KEY ("executionId") REFERENCES "interactive_executions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_artifact_uses" ADD CONSTRAINT "execution_artifact_uses_interactiveAttemptId_fkey" FOREIGN KEY ("interactiveAttemptId") REFERENCES "interactive_attempts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_artifact_uses" ADD CONSTRAINT "execution_artifact_uses_checkerTaskAttemptId_fkey" FOREIGN KEY ("checkerTaskAttemptId") REFERENCES "checker_task_attempts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "official_evaluations" ADD CONSTRAINT "official_evaluations_submissionId_fkey" FOREIGN KEY ("submissionId") REFERENCES "submissions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "official_evaluations" ADD CONSTRAINT "official_evaluations_executionId_fkey" FOREIGN KEY ("executionId") REFERENCES "interactive_executions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_final_results" ADD CONSTRAINT "execution_final_results_executionId_fkey" FOREIGN KEY ("executionId") REFERENCES "interactive_executions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_final_results" ADD CONSTRAINT "execution_final_results_officialEvaluationId_fkey" FOREIGN KEY ("officialEvaluationId") REFERENCES "official_evaluations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "interactive_sessions" ADD CONSTRAINT "interactive_sessions_executionId_fkey" FOREIGN KEY ("executionId") REFERENCES "interactive_executions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "interactive_sessions" ADD CONSTRAINT "interactive_sessions_artifactId_fkey" FOREIGN KEY ("artifactId") REFERENCES "execution_artifacts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "interactive_attempts" ADD CONSTRAINT "interactive_attempts_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "interactive_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "interactive_control_leases" ADD CONSTRAINT "interactive_control_leases_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "interactive_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "interactive_input_commands" ADD CONSTRAINT "interactive_input_commands_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "interactive_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "checker_executions" ADD CONSTRAINT "checker_executions_executionId_fkey" FOREIGN KEY ("executionId") REFERENCES "interactive_executions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "checker_executions" ADD CONSTRAINT "checker_executions_artifactId_fkey" FOREIGN KEY ("artifactId") REFERENCES "execution_artifacts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "checker_tasks" ADD CONSTRAINT "checker_tasks_checkerExecutionId_fkey" FOREIGN KEY ("checkerExecutionId") REFERENCES "checker_executions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "checker_tasks" ADD CONSTRAINT "checker_tasks_snapshotId_fkey" FOREIGN KEY ("snapshotId") REFERENCES "execution_testcase_snapshots"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "checker_task_attempts" ADD CONSTRAINT "checker_task_attempts_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "checker_tasks"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "checker_counter_shards" ADD CONSTRAINT "checker_counter_shards_checkerExecutionId_fkey" FOREIGN KEY ("checkerExecutionId") REFERENCES "checker_executions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "runtime_settlement_evidence" ADD CONSTRAINT "runtime_settlement_evidence_executionId_fkey" FOREIGN KEY ("executionId") REFERENCES "interactive_executions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "runtime_settlement_evidence" ADD CONSTRAINT "runtime_settlement_evidence_buildAttemptId_fkey" FOREIGN KEY ("buildAttemptId") REFERENCES "build_attempts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "runtime_settlement_evidence" ADD CONSTRAINT "runtime_settlement_evidence_interactiveAttemptId_fkey" FOREIGN KEY ("interactiveAttemptId") REFERENCES "interactive_attempts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "runtime_settlement_evidence" ADD CONSTRAINT "runtime_settlement_evidence_checkerTaskAttemptId_fkey" FOREIGN KEY ("checkerTaskAttemptId") REFERENCES "checker_task_attempts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_reservations" ADD CONSTRAINT "execution_reservations_executionId_fkey" FOREIGN KEY ("executionId") REFERENCES "interactive_executions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_reservations" ADD CONSTRAINT "execution_reservations_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_reservations" ADD CONSTRAINT "execution_reservations_workerId_fkey" FOREIGN KEY ("workerId") REFERENCES "worker_registrations"("workerId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_reservations" ADD CONSTRAINT "execution_reservations_buildAttemptId_fkey" FOREIGN KEY ("buildAttemptId") REFERENCES "build_attempts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_reservations" ADD CONSTRAINT "execution_reservations_interactiveAttemptId_fkey" FOREIGN KEY ("interactiveAttemptId") REFERENCES "interactive_attempts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_reservations" ADD CONSTRAINT "execution_reservations_checkerTaskAttemptId_fkey" FOREIGN KEY ("checkerTaskAttemptId") REFERENCES "checker_task_attempts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_outbox" ADD CONSTRAINT "execution_outbox_executionId_fkey" FOREIGN KEY ("executionId") REFERENCES "interactive_executions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_inbox_conflicts" ADD CONSTRAINT "execution_inbox_conflicts_consumer_eventId_fkey" FOREIGN KEY ("consumer", "eventId") REFERENCES "execution_inbox"("consumer", "eventId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "submission_projection_markers" ADD CONSTRAINT "submission_projection_markers_submissionId_fkey" FOREIGN KEY ("submissionId") REFERENCES "submissions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "submission_projection_markers" ADD CONSTRAINT "submission_projection_markers_officialEvaluationId_fkey" FOREIGN KEY ("officialEvaluationId") REFERENCES "official_evaluations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "roadmap_progress_metrics" ADD CONSTRAINT "roadmap_progress_metrics_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "roadmap_progress_metrics" ADD CONSTRAINT "roadmap_progress_metrics_roadmapId_fkey" FOREIGN KEY ("roadmapId") REFERENCES "roadmaps"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "roadmap_progress_metrics" ADD CONSTRAINT "roadmap_progress_metrics_problemId_fkey" FOREIGN KEY ("problemId") REFERENCES "problems"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "scheduler_user_states" ADD CONSTRAINT "scheduler_user_states_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admission_work_quotas" ADD CONSTRAINT "admission_work_quotas_executionId_fkey" FOREIGN KEY ("executionId") REFERENCES "interactive_executions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admission_work_quotas" ADD CONSTRAINT "admission_work_quotas_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "capacity_budgets" ADD CONSTRAINT "capacity_budgets_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_request_receipts" ADD CONSTRAINT "execution_request_receipts_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_progress_scopes" ADD CONSTRAINT "execution_progress_scopes_executionId_fkey" FOREIGN KEY ("executionId") REFERENCES "interactive_executions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_progress_scopes" ADD CONSTRAINT "execution_progress_scopes_roadmapId_fkey" FOREIGN KEY ("roadmapId") REFERENCES "roadmaps"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "derived_metric_effects" ADD CONSTRAINT "derived_metric_effects_submissionId_fkey" FOREIGN KEY ("submissionId") REFERENCES "submissions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "derived_metric_effects" ADD CONSTRAINT "derived_metric_effects_sourceDispositionId_fkey" FOREIGN KEY ("sourceDispositionId") REFERENCES "official_evaluations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "submission_task_view_links" ADD CONSTRAINT "submission_task_view_links_submissionId_fkey" FOREIGN KEY ("submissionId") REFERENCES "submissions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "submission_task_view_links" ADD CONSTRAINT "submission_task_view_links_snapshotId_fkey" FOREIGN KEY ("snapshotId") REFERENCES "execution_testcase_snapshots"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "submission_task_view_links" ADD CONSTRAINT "submission_task_view_links_legacyResultId_fkey" FOREIGN KEY ("legacyResultId") REFERENCES "submission_results"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Custom PostgreSQL guards not expressible in Prisma schema.
ALTER TABLE "execution_inbox_conflicts" ADD CONSTRAINT "execution_inbox_conflicts_digest_length_check" CHECK (octet_length("originalDigest") = 32 AND octet_length("conflictingDigest") = 32);
CREATE INDEX "interactive_executions_active_deadline_idx"
  ON "interactive_executions"("status", "deadlineAt")
  WHERE "status" NOT IN ('COMPLETED', 'CANCELLED', 'EXPIRED', 'INTERRUPTED', 'SYSTEM_ERROR');
CREATE UNIQUE INDEX "build_attempts_one_unsettled_per_job_idx"
  ON "build_attempts"("buildJobId") WHERE "settlementStatus" <> 'SETTLED';
CREATE UNIQUE INDEX "checker_task_attempts_one_unsettled_per_task_idx"
  ON "checker_task_attempts"("taskId") WHERE "settlementStatus" <> 'SETTLED';
CREATE UNIQUE INDEX "interactive_control_leases_one_active_per_session_idx"
  ON "interactive_control_leases"("sessionId") WHERE "revokedAt" IS NULL;
CREATE UNIQUE INDEX "execution_reservations_one_live_build_attempt_idx"
  ON "execution_reservations"("buildAttemptId") WHERE "buildAttemptId" IS NOT NULL AND "status" IN ('RESERVED', 'CLAIMED');
CREATE UNIQUE INDEX "execution_reservations_one_live_interactive_attempt_idx"
  ON "execution_reservations"("interactiveAttemptId") WHERE "interactiveAttemptId" IS NOT NULL AND "status" IN ('RESERVED', 'CLAIMED');
CREATE UNIQUE INDEX "execution_reservations_one_live_checker_attempt_idx"
  ON "execution_reservations"("checkerTaskAttemptId") WHERE "checkerTaskAttemptId" IS NOT NULL AND "status" IN ('RESERVED', 'CLAIMED');
CREATE INDEX "execution_artifact_uses_active_artifact_idx"
  ON "execution_artifact_uses"("artifactId") WHERE "releasedAt" IS NULL;
CREATE INDEX "execution_outbox_dispatch_idx"
  ON "execution_outbox"("availableAt", "createdAt") WHERE "deliveredAt" IS NULL AND "cancelledAt" IS NULL;

ALTER TABLE "execution_artifacts"
  ADD CONSTRAINT "execution_artifacts_sha256_length_check"
  CHECK ("checksumSha256" IS NULL OR octet_length("checksumSha256") = 32);
ALTER TABLE "interactive_executions"
  ADD CONSTRAINT "interactive_executions_digest_length_check"
  CHECK (octet_length("sourceDigest") = 32 AND octet_length("requestDigest") = 32);
ALTER TABLE "interactive_executions"
  ADD CONSTRAINT "interactive_executions_type_contract_check"
  CHECK ("interactiveRequired" AND (("type" = 'PLAYGROUND' AND NOT "checkerRequired") OR ("type" IN ('PROBLEM_TRIAL', 'PROBLEM_SUBMIT') AND "checkerRequired" AND "problemId" IS NOT NULL)));
ALTER TABLE "execution_testcase_snapshots"
  ADD CONSTRAINT "execution_testcase_snapshots_digest_length_check"
  CHECK (octet_length("digest") = 32 AND ("sourceVersion" IS NULL OR "sourceVersion" > 0));
ALTER TABLE "interactive_sessions"
  ADD CONSTRAINT "interactive_sessions_input_limits_check"
  CHECK ("inputNextSequence" > 0 AND "inputBytesAdmitted" >= 0 AND "inputByteLimit" >= 0);
ALTER TABLE "interactive_input_commands"
  ADD CONSTRAINT "interactive_input_commands_size_check"
  CHECK ("byteLength" >= 0 AND ("bytesWritten" IS NULL OR ("bytesWritten" >= 0 AND "bytesWritten" <= "byteLength")));
ALTER TABLE "checker_executions"
  ADD CONSTRAINT "checker_executions_counts_check"
  CHECK ("requiredCount" >= 0 AND "shardCount" > 0);
ALTER TABLE "checker_counter_shards"
  ADD CONSTRAINT "checker_counter_shards_nonnegative_check"
  CHECK ("requiredCount" >= 0 AND "terminalCount" >= 0 AND "acceptedCount" >= 0 AND "wrongAnswerCount" >= 0 AND "runtimeErrorCount" >= 0 AND "timeLimitCount" >= 0 AND "memoryLimitCount" >= 0 AND "outputLimitCount" >= 0 AND "systemErrorCount" >= 0 AND "cancelledCount" >= 0 AND "peakMemoryMaxBytes" >= 0 AND "validWallTimeSumMs" >= 0 AND "validWallTimeMaxMs" >= 0);
ALTER TABLE "checker_counter_shards"
  ADD CONSTRAINT "checker_counter_shards_terminal_sum_check"
  CHECK ("terminalCount" = "acceptedCount" + "wrongAnswerCount" + "runtimeErrorCount" + "timeLimitCount" + "memoryLimitCount" + "outputLimitCount" + "systemErrorCount" + "cancelledCount" AND "terminalCount" <= "requiredCount");
ALTER TABLE "runtime_settlement_evidence"
  ADD CONSTRAINT "runtime_settlement_evidence_one_attempt_check"
  CHECK (num_nonnulls("buildAttemptId", "interactiveAttemptId", "checkerTaskAttemptId") = 1);
ALTER TABLE "execution_reservations"
  ADD CONSTRAINT "execution_reservations_one_attempt_check"
  CHECK (num_nonnulls("buildAttemptId", "interactiveAttemptId", "checkerTaskAttemptId") = 1);
ALTER TABLE "execution_reservations"
  ADD CONSTRAINT "execution_reservations_status_time_check"
  CHECK (("status" IN ('RELEASED', 'REVOKED') AND "releasedAt" IS NOT NULL) OR ("status" IN ('RESERVED', 'CLAIMED') AND "releasedAt" IS NULL));
ALTER TABLE "execution_reservations"
  ADD CONSTRAINT "execution_reservations_generation_check"
  CHECK ("generation" >= 0 AND "drrCost" >= 0);
ALTER TABLE "execution_artifact_uses"
  ADD CONSTRAINT "execution_artifact_uses_typed_consumer_check"
  CHECK (("consumerKind" = 'INTERACTIVE' AND "consumerId" = "interactiveAttemptId" AND "interactiveAttemptId" IS NOT NULL AND "checkerTaskAttemptId" IS NULL) OR ("consumerKind" = 'CHECKER' AND "consumerId" = "checkerTaskAttemptId" AND "checkerTaskAttemptId" IS NOT NULL AND "interactiveAttemptId" IS NULL));
ALTER TABLE "official_evaluations"
  ADD CONSTRAINT "official_evaluations_state_consistency_check"
  CHECK (("state" = 'FINAL' AND "verdict" IS NOT NULL AND "incompleteCause" IS NULL) OR ("state" = 'INCOMPLETE' AND "verdict" IS NULL AND "incompleteCause" IS NOT NULL));
ALTER TABLE "official_evaluations"
  ADD CONSTRAINT "official_evaluations_counts_check"
  CHECK ("requiredCount" >= 0 AND "adjudicatedCount" >= 0 AND "adjudicatedCount" <= "requiredCount" AND "acceptedCount" >= 0 AND "acceptedCount" <= "adjudicatedCount");
ALTER TABLE "roadmap_progress_metrics"
  ADD CONSTRAINT "roadmap_progress_metrics_count_check"
  CHECK ("adjudicatedAttemptCount" >= 0);
ALTER TABLE "admission_work_quotas"
  ADD CONSTRAINT "admission_work_quotas_units_check"
  CHECK ("totalWorkUnits" >= 0 AND "remainingWorkUnits" >= 0 AND "remainingWorkUnits" <= "totalWorkUnits");

CREATE FUNCTION "reject_execution_immutable_row_mutation"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'immutable execution record cannot be changed: %', TG_TABLE_NAME USING ERRCODE = '55000';
END;
$$;
CREATE TRIGGER "execution_testcase_snapshots_immutable"
  BEFORE UPDATE OR DELETE ON "execution_testcase_snapshots"
  FOR EACH ROW EXECUTE FUNCTION "reject_execution_immutable_row_mutation"();
CREATE TRIGGER "official_evaluations_immutable"
  BEFORE UPDATE OR DELETE ON "official_evaluations"
  FOR EACH ROW EXECUTE FUNCTION "reject_execution_immutable_row_mutation"();
CREATE TRIGGER "execution_final_results_immutable"
  BEFORE UPDATE OR DELETE ON "execution_final_results"
  FOR EACH ROW EXECUTE FUNCTION "reject_execution_immutable_row_mutation"();
CREATE TRIGGER "execution_inbox_immutable"
  BEFORE UPDATE OR DELETE ON "execution_inbox"
  FOR EACH ROW EXECUTE FUNCTION "reject_execution_immutable_row_mutation"();
CREATE TRIGGER "execution_request_receipts_immutable"
  BEFORE UPDATE OR DELETE ON "execution_request_receipts"
  FOR EACH ROW EXECUTE FUNCTION "reject_execution_immutable_row_mutation"();
CREATE TRIGGER "derived_metric_effects_immutable"
  BEFORE UPDATE OR DELETE ON "derived_metric_effects"
  FOR EACH ROW EXECUTE FUNCTION "reject_execution_immutable_row_mutation"();

CREATE FUNCTION "guard_interactive_execution_immutable_fields"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW."userId", NEW."problemId", NEW."type", NEW."sourceCode", NEW."sourceDigest", NEW.language,
         NEW.limits, NEW."targetProfile", NEW."policyVersion", NEW."idempotencyScope", NEW."idempotencyKey", NEW."requestDigest",
         NEW."interactiveRequired", NEW."checkerRequired", NEW."snapshotRevision", NEW."snapshotCount", NEW."deadlineAt")
     IS DISTINCT FROM
     ROW(OLD."userId", OLD."problemId", OLD."type", OLD."sourceCode", OLD."sourceDigest", OLD.language,
         OLD.limits, OLD."targetProfile", OLD."policyVersion", OLD."idempotencyScope", OLD."idempotencyKey", OLD."requestDigest",
         OLD."interactiveRequired", OLD."checkerRequired", OLD."snapshotRevision", OLD."snapshotCount", OLD."deadlineAt") THEN
    RAISE EXCEPTION 'accepted execution request fields are immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD."snapshotSealedAt" IS NOT NULL AND NEW."snapshotSealedAt" IS DISTINCT FROM OLD."snapshotSealedAt" THEN
    RAISE EXCEPTION 'acceptance snapshot seal is immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD.status = 'CREATED' AND NEW.status <> 'CREATED' AND OLD."snapshotSealedAt" IS NULL THEN
    IF (SELECT count(*) FROM "execution_testcase_snapshots" WHERE "executionId" = OLD.id) <> OLD."snapshotCount" THEN
      RAISE EXCEPTION 'testcase snapshot count does not match accepted count' USING ERRCODE = '23514';
    END IF;
    NEW."snapshotSealedAt" := clock_timestamp();
  END IF;
  IF OLD."gateClosedAt" IS NOT NULL AND NEW."gateClosedAt" IS DISTINCT FROM OLD."gateClosedAt" THEN
    RAISE EXCEPTION 'closed Parent gate cannot be reopened or rewritten' USING ERRCODE = '55000';
  END IF;
  IF OLD."gateClosedAt" IS NOT NULL AND (NEW."closeCause" IS DISTINCT FROM OLD."closeCause"
      OR NEW."cancellationId" IS DISTINCT FROM OLD."cancellationId"
      OR NEW."cancelGeneration" IS DISTINCT FROM OLD."cancelGeneration") THEN
    RAISE EXCEPTION 'durable cancellation identity is immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "interactive_execution_immutable_request"
  BEFORE UPDATE ON "interactive_executions"
  FOR EACH ROW EXECUTE FUNCTION "guard_interactive_execution_immutable_fields"();

CREATE FUNCTION "guard_ready_artifact_immutable_fields"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW."executionId", NEW."buildAttemptId", NEW.version, NEW."objectKey", NEW."manifestKey", NEW.language, NEW.platform, NEW."abiProfile", NEW."toolchainDigest", NEW."runtimeDigest")
     IS DISTINCT FROM
     ROW(OLD."executionId", OLD."buildAttemptId", OLD.version, OLD."objectKey", OLD."manifestKey", OLD.language, OLD.platform, OLD."abiProfile", OLD."toolchainDigest", OLD."runtimeDigest") THEN
    RAISE EXCEPTION 'reserved artifact identity and object keys are immutable' USING ERRCODE = '55000';
  END IF;
  IF (OLD.lifecycle IN ('READY', 'EXPIRED', 'DELETED') OR OLD."checksumSha256" IS NOT NULL OR OLD."readyAt" IS NOT NULL) AND
     ROW(NEW."sizeBytes", NEW."checksumSha256", NEW."readyAt", NEW.language, NEW.platform, NEW."abiProfile", NEW."toolchainDigest", NEW."runtimeDigest")
     IS DISTINCT FROM
     ROW(OLD."sizeBytes", OLD."checksumSha256", OLD."readyAt", OLD.language, OLD.platform, OLD."abiProfile", OLD."toolchainDigest", OLD."runtimeDigest") THEN
    RAISE EXCEPTION 'verified artifact metadata is immutable after READY' USING ERRCODE = '55000';
  END IF;
  IF NEW.lifecycle IS DISTINCT FROM OLD.lifecycle AND NOT (
       (OLD.lifecycle = 'BUILDING' AND NEW.lifecycle IN ('READY', 'FAILED'))
    OR (OLD.lifecycle = 'READY' AND NEW.lifecycle IN ('FAILED', 'EXPIRED'))
    OR (OLD.lifecycle = 'FAILED' AND NEW.lifecycle = 'EXPIRED')
    OR (OLD.lifecycle = 'EXPIRED' AND NEW.lifecycle = 'DELETED')) THEN
    RAISE EXCEPTION 'invalid artifact lifecycle transition: % -> %', OLD.lifecycle, NEW.lifecycle USING ERRCODE = '55000';
  END IF;
  IF NEW.lifecycle = 'READY' AND (NEW."checksumSha256" IS NULL OR octet_length(NEW."checksumSha256") <> 32
      OR NEW."sizeBytes" IS NULL OR NEW."sizeBytes" <= 0 OR NEW."readyAt" IS NULL) THEN
    RAISE EXCEPTION 'READY artifact requires verified SHA-256, positive size and readyAt' USING ERRCODE = '23514';
  END IF;
  IF OLD.lifecycle = 'READY' AND NEW.lifecycle = 'FAILED' AND NULLIF(NEW."quarantineCause", '') IS NULL THEN
    RAISE EXCEPTION 'READY artifact quarantine requires a cause' USING ERRCODE = '23514';
  END IF;
  IF NEW.lifecycle = 'EXPIRED' AND NEW."expiresAt" IS NULL THEN
    RAISE EXCEPTION 'artifact expiration must persist expiresAt' USING ERRCODE = '23514';
  END IF;
  IF NEW.lifecycle = 'DELETED' AND NEW."deletedAt" IS NULL THEN
    RAISE EXCEPTION 'artifact deletion must persist deletedAt' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "execution_artifact_immutable_metadata"
  BEFORE UPDATE ON "execution_artifacts"
  FOR EACH ROW EXECUTE FUNCTION "guard_ready_artifact_immutable_fields"();

CREATE FUNCTION "guard_terminal_checker_task"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('AC', 'WA', 'RE', 'TLE', 'MLE', 'OUTPUT_LIMIT_EXCEEDED', 'SYSTEM_ERROR', 'CANCELLED') AND
     ROW(NEW.status, NEW.verdict, NEW."failureCode", NEW."terminalEventId", NEW."terminalDigest")
     IS DISTINCT FROM
     ROW(OLD.status, OLD.verdict, OLD."failureCode", OLD."terminalEventId", OLD."terminalDigest") THEN
    RAISE EXCEPTION 'terminal checker task disposition is immutable' USING ERRCODE = '55000';
  END IF;
  IF OLD.status = 'INTERRUPTED' AND NEW.status IS DISTINCT FROM OLD.status
     AND NEW.status NOT IN ('QUEUED', 'AC', 'WA', 'RE', 'TLE', 'MLE', 'OUTPUT_LIMIT_EXCEEDED', 'SYSTEM_ERROR', 'CANCELLED') THEN
    RAISE EXCEPTION 'interrupted checker task may only recover to QUEUED or a terminal disposition' USING ERRCODE = '55000';
  END IF;
  IF OLD.status = 'INTERRUPTED' AND NEW.status = 'QUEUED'
     AND (OLD."retryBudget" <= 0 OR NEW."retryBudget" <> OLD."retryBudget" - 1) THEN
    RAISE EXCEPTION 'CheckerTask retry requires remaining retry budget and atomically consumes one unit' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "checker_task_terminal_disposition_immutable"
  BEFORE UPDATE ON "checker_tasks"
  FOR EACH ROW EXECUTE FUNCTION "guard_terminal_checker_task"();

CREATE OR REPLACE FUNCTION "guard_snapshot_acceptance_seal"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_row "interactive_executions"%ROWTYPE;
BEGIN
  SELECT * INTO parent_row FROM "interactive_executions" WHERE id = NEW."executionId" FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'snapshot Parent missing' USING ERRCODE = '23503'; END IF;
  IF parent_row.status <> 'CREATED' OR parent_row."snapshotSealedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'acceptance testcase snapshot is sealed' USING ERRCODE = '55000';
  END IF;
  IF NEW.ordinal < 0 OR NEW.ordinal >= parent_row."snapshotCount" THEN
    RAISE EXCEPTION 'snapshot ordinal outside accepted snapshot set' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "execution_testcase_snapshots_acceptance_seal"
  BEFORE INSERT ON "execution_testcase_snapshots"
  FOR EACH ROW EXECUTE FUNCTION "guard_snapshot_acceptance_seal"();

CREATE FUNCTION "guard_reservation_transition"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE attempt_settlement "RuntimeSettlementStatus";
BEGIN
  IF OLD.status = 'CLAIMED' AND NEW.status = 'REVOKED' THEN
    RAISE EXCEPTION 'claimed reservation requires settlement before release' USING ERRCODE = '55000';
  END IF;
  IF OLD.status = 'CLAIMED' AND NEW.status IN ('RELEASED', 'REVOKED') THEN
    IF OLD."buildAttemptId" IS NOT NULL THEN
      SELECT "settlementStatus" INTO attempt_settlement FROM "build_attempts" WHERE id = OLD."buildAttemptId";
    ELSIF OLD."interactiveAttemptId" IS NOT NULL THEN
      SELECT "settlementStatus" INTO attempt_settlement FROM "interactive_attempts" WHERE id = OLD."interactiveAttemptId";
    ELSE
      SELECT "settlementStatus" INTO attempt_settlement FROM "checker_task_attempts" WHERE id = OLD."checkerTaskAttemptId";
    END IF;
    IF attempt_settlement IS DISTINCT FROM 'SETTLED' THEN
      RAISE EXCEPTION 'claimed reservation cannot release before attempt is SETTLED' USING ERRCODE = '55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "execution_reservation_settlement_guard"
  BEFORE UPDATE OF status ON "execution_reservations"
  FOR EACH ROW EXECUTE FUNCTION "guard_reservation_transition"();

CREATE FUNCTION "reject_runtime_settlement_evidence_mutation"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'runtime settlement evidence is immutable' USING ERRCODE = '55000';
END;
$$;
CREATE TRIGGER "runtime_settlement_evidence_immutable"
  BEFORE UPDATE OR DELETE ON "runtime_settlement_evidence"
  FOR EACH ROW EXECUTE FUNCTION "reject_runtime_settlement_evidence_mutation"();

-- Enforce state and identity invariants at the persistence boundary, not only in helpers.
CREATE OR REPLACE FUNCTION "execution_runtime_settlement"(execution_id UUID)
RETURNS "RuntimeSettlementStatus" LANGUAGE sql STABLE AS $$
  WITH attempts AS (
    SELECT a."settlementStatus" AS status
      FROM build_attempts a JOIN build_jobs j ON j.id = a."buildJobId"
     WHERE j."executionId" = execution_id
    UNION ALL
    SELECT a."settlementStatus"
      FROM interactive_attempts a JOIN interactive_sessions s ON s.id = a."sessionId"
     WHERE s."executionId" = execution_id
    UNION ALL
    SELECT a."settlementStatus"
      FROM checker_task_attempts a JOIN checker_tasks t ON t.id = a."taskId"
      JOIN checker_executions c ON c.id = t."checkerExecutionId"
     WHERE c."executionId" = execution_id
  )
  SELECT CASE
    WHEN bool_or(status = 'UNRESOLVED') THEN 'UNRESOLVED'::"RuntimeSettlementStatus"
    WHEN bool_or(status = 'PENDING') THEN 'PENDING'::"RuntimeSettlementStatus"
    ELSE 'SETTLED'::"RuntimeSettlementStatus"
  END FROM attempts
$$;

CREATE OR REPLACE FUNCTION "execution_logical_work_closed"(execution_id UUID)
RETURNS BOOLEAN LANGUAGE plpgsql STABLE AS $$
DECLARE parent_row "interactive_executions"%ROWTYPE; build_state "BuildJobStatus"; checker_id UUID; checker_required_count INTEGER; task_count INTEGER;
BEGIN
  SELECT * INTO parent_row FROM interactive_executions WHERE id = execution_id;
  IF NOT FOUND OR parent_row."gateClosedAt" IS NULL THEN RETURN FALSE; END IF;
  SELECT status INTO build_state FROM build_jobs WHERE "executionId" = execution_id;
  IF NOT FOUND OR build_state NOT IN ('SUCCEEDED', 'FAILED', 'CANCELLED') THEN RETURN FALSE; END IF;

  IF parent_row."interactiveRequired" THEN
    IF EXISTS (SELECT 1 FROM interactive_sessions WHERE "executionId" = execution_id) THEN
      IF EXISTS (SELECT 1 FROM interactive_sessions WHERE "executionId" = execution_id
                 AND status NOT IN ('COMPLETED', 'FAILED', 'EXPIRED', 'CANCELLED', 'INTERRUPTED')) THEN RETURN FALSE; END IF;
    ELSIF parent_row."interactiveDisposition" IS NULL OR parent_row."interactiveDisposition" NOT IN ('NOT_STARTED', 'CANCELLED') THEN RETURN FALSE;
    END IF;
  ELSIF EXISTS (SELECT 1 FROM interactive_sessions WHERE "executionId" = execution_id
                AND status NOT IN ('COMPLETED', 'FAILED', 'EXPIRED', 'CANCELLED', 'INTERRUPTED')) THEN RETURN FALSE;
  END IF;

  IF parent_row."checkerRequired" THEN
    IF EXISTS (SELECT 1 FROM checker_executions WHERE "executionId" = execution_id) THEN
      SELECT id, "requiredCount" INTO checker_id, checker_required_count FROM checker_executions WHERE "executionId" = execution_id;
      SELECT count(*) INTO task_count FROM checker_tasks WHERE "checkerExecutionId" = checker_id;
      IF checker_required_count <= 0 OR task_count <> checker_required_count THEN RETURN FALSE; END IF;
      IF EXISTS (SELECT 1 FROM checker_executions c WHERE c."executionId" = execution_id
                 AND c.status NOT IN ('COMPLETED', 'COMPLETED_WITH_SYSTEM_ERRORS', 'FAILED', 'CANCELLED')) THEN RETURN FALSE; END IF;
      IF EXISTS (SELECT 1 FROM checker_tasks t JOIN checker_executions c ON c.id = t."checkerExecutionId"
                 WHERE c."executionId" = execution_id
                   AND (t.status NOT IN ('AC', 'WA', 'RE', 'TLE', 'MLE', 'OUTPUT_LIMIT_EXCEEDED', 'SYSTEM_ERROR', 'CANCELLED')
                     OR t."nextEligibleAt" IS NOT NULL)) THEN RETURN FALSE; END IF;
    ELSIF parent_row."checkerDisposition" IS NULL OR parent_row."checkerDisposition" NOT IN ('NOT_STARTED', 'CANCELLED') THEN RETURN FALSE;
    END IF;
  ELSIF EXISTS (SELECT 1 FROM checker_executions c WHERE c."executionId" = execution_id
                AND c.status NOT IN ('COMPLETED', 'COMPLETED_WITH_SYSTEM_ERRORS', 'FAILED', 'CANCELLED')) THEN RETURN FALSE;
  END IF;
  RETURN TRUE;
END;
$$;

CREATE OR REPLACE FUNCTION "guard_parent_state_transition"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE settlement "RuntimeSettlementStatus";
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'CREATED' AND NEW.status IN ('BUILDING', 'STOPPING'))
    OR (OLD.status = 'BUILDING' AND NEW.status IN ('DISPATCHING', 'FINALIZING', 'STOPPING'))
    OR (OLD.status = 'DISPATCHING' AND NEW.status IN ('RUNNING', 'FINALIZING', 'STOPPING'))
    OR (OLD.status = 'RUNNING' AND NEW.status IN ('FINALIZING', 'STOPPING'))
    OR (OLD.status = 'FINALIZING' AND NEW.status IN ('COMPLETED', 'STOPPING', 'INTERRUPTED', 'SYSTEM_ERROR'))
    OR (OLD.status = 'STOPPING' AND NEW.status IN ('CANCELLED', 'EXPIRED', 'INTERRUPTED', 'SYSTEM_ERROR'))
  ) THEN
    RAISE EXCEPTION 'invalid Parent transition: % -> %', OLD.status, NEW.status USING ERRCODE = '55000';
  END IF;
  IF OLD.status IN ('COMPLETED', 'CANCELLED', 'EXPIRED', 'INTERRUPTED', 'SYSTEM_ERROR')
     AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'terminal Parent status is immutable' USING ERRCODE = '55000';
  END IF;
  IF NEW.status IN ('STOPPING', 'CANCELLED', 'EXPIRED', 'INTERRUPTED', 'SYSTEM_ERROR')
     AND NEW."gateClosedAt" IS NULL THEN
    RAISE EXCEPTION 'Parent cancellation/failure requires a closed gate' USING ERRCODE = '23514';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status IN ('COMPLETED', 'CANCELLED', 'EXPIRED', 'INTERRUPTED', 'SYSTEM_ERROR') THEN
    settlement := "execution_runtime_settlement"(NEW.id);
    IF NOT "execution_logical_work_closed"(NEW.id) THEN
      RAISE EXCEPTION 'Parent terminalization requires closed logical work' USING ERRCODE = '23514';
    END IF;
    IF NEW.status IN ('COMPLETED', 'CANCELLED', 'EXPIRED') AND settlement <> 'SETTLED' THEN
      RAISE EXCEPTION 'Parent terminalization requires SETTLED runtime' USING ERRCODE = '23514';
    ELSIF NEW.status = 'INTERRUPTED' AND settlement <> 'UNRESOLVED' THEN
      RAISE EXCEPTION 'INTERRUPTED Parent requires UNRESOLVED runtime' USING ERRCODE = '23514';
    ELSIF NEW.status = 'SYSTEM_ERROR' AND settlement = 'PENDING' THEN
      RAISE EXCEPTION 'SYSTEM_ERROR cannot hide pending runtime settlement' USING ERRCODE = '23514';
    END IF;
    IF NEW.status = 'COMPLETED' AND NEW."closeCause" IS DISTINCT FROM 'FINALIZATION' THEN
      RAISE EXCEPTION 'COMPLETED requires normal finalization cause' USING ERRCODE = '23514';
    ELSIF NEW.status = 'CANCELLED' AND NEW."closeCause" IS DISTINCT FROM 'USER_STOP' THEN
      RAISE EXCEPTION 'CANCELLED requires USER_STOP cause' USING ERRCODE = '23514';
    ELSIF NEW.status = 'EXPIRED' AND NEW."closeCause" IS DISTINCT FROM 'PARENT_DEADLINE' THEN
      RAISE EXCEPTION 'EXPIRED requires PARENT_DEADLINE cause' USING ERRCODE = '23514';
    ELSIF NEW.status = 'SYSTEM_ERROR' AND NEW."closeCause" IS DISTINCT FROM 'SYSTEM_FAILURE' THEN
      RAISE EXCEPTION 'SYSTEM_ERROR requires severe SYSTEM_FAILURE cause' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "interactive_execution_state_transition"
  BEFORE UPDATE OF status ON "interactive_executions"
  FOR EACH ROW EXECUTE FUNCTION "guard_parent_state_transition"();

CREATE OR REPLACE FUNCTION "guard_runtime_attempt_settlement"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE evidence_count INTEGER;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."settlementStatus" <> 'PENDING' THEN
      RAISE EXCEPTION 'new runtime attempts must begin PENDING' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD."settlementStatus" = 'SETTLED' AND NEW."settlementStatus" IS DISTINCT FROM 'SETTLED' THEN
    RAISE EXCEPTION 'SETTLED attempt cannot be reopened' USING ERRCODE = '55000';
  END IF;
  IF NEW."settlementStatus" = 'SETTLED' AND OLD."settlementStatus" <> 'SETTLED' THEN
    IF TG_TABLE_NAME = 'build_attempts' THEN
      SELECT count(*) INTO evidence_count FROM runtime_settlement_evidence e
      WHERE e."buildAttemptId" = NEW.id AND e."executionId" = (SELECT j."executionId" FROM build_jobs j WHERE j.id = NEW."buildJobId")
        AND e."runtimeIdentity" IS NOT DISTINCT FROM NEW."runtimeIdentity"
        AND e.generation = NEW.generation AND e.settlement = 'SETTLED' AND e."resourceCleanupVerified"
        AND ((e."noLaunchVerified" AND NEW."launchGrantedAt" IS NULL)
          OR (NOT e."noLaunchVerified" AND e."fencingVerified" AND e."terminationVerified" AND NEW."fencedAt" IS NOT NULL));
    ELSIF TG_TABLE_NAME = 'interactive_attempts' THEN
      SELECT count(*) INTO evidence_count FROM runtime_settlement_evidence e
      WHERE e."interactiveAttemptId" = NEW.id AND e."executionId" = (SELECT s."executionId" FROM interactive_sessions s WHERE s.id = NEW."sessionId")
        AND e."runtimeIdentity" IS NOT DISTINCT FROM NEW."runtimeIdentity"
        AND e.generation = NEW.generation AND e.settlement = 'SETTLED' AND e."resourceCleanupVerified"
        AND ((e."noLaunchVerified" AND NEW."launchGrantedAt" IS NULL)
          OR (NOT e."noLaunchVerified" AND e."fencingVerified" AND e."terminationVerified" AND NEW."fencedAt" IS NOT NULL));
    ELSE
      SELECT count(*) INTO evidence_count FROM runtime_settlement_evidence e
      WHERE e."checkerTaskAttemptId" = NEW.id AND e."executionId" = (
          SELECT ce."executionId" FROM checker_tasks t JOIN checker_executions ce ON ce.id = t."checkerExecutionId" WHERE t.id = NEW."taskId")
        AND e."runtimeIdentity" IS NOT DISTINCT FROM NEW."runtimeIdentity"
        AND e.generation = NEW.generation AND e.settlement = 'SETTLED' AND e."resourceCleanupVerified"
        AND ((e."noLaunchVerified" AND NEW."launchGrantedAt" IS NULL)
          OR (NOT e."noLaunchVerified" AND e."fencingVerified" AND e."terminationVerified" AND NEW."fencedAt" IS NOT NULL));
    END IF;
    IF evidence_count <> 1 THEN
      RAISE EXCEPTION 'attempt settlement requires matching verified evidence' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "build_attempt_initial_settlement_guard" BEFORE INSERT ON "build_attempts"
  FOR EACH ROW EXECUTE FUNCTION "guard_runtime_attempt_settlement"();
CREATE TRIGGER "build_attempt_settlement_evidence_guard" BEFORE UPDATE OF "settlementStatus" ON "build_attempts"
  FOR EACH ROW EXECUTE FUNCTION "guard_runtime_attempt_settlement"();
CREATE TRIGGER "interactive_attempt_initial_settlement_guard" BEFORE INSERT ON "interactive_attempts"
  FOR EACH ROW EXECUTE FUNCTION "guard_runtime_attempt_settlement"();
CREATE TRIGGER "interactive_attempt_settlement_evidence_guard" BEFORE UPDATE OF "settlementStatus" ON "interactive_attempts"
  FOR EACH ROW EXECUTE FUNCTION "guard_runtime_attempt_settlement"();
CREATE TRIGGER "checker_attempt_initial_settlement_guard" BEFORE INSERT ON "checker_task_attempts"
  FOR EACH ROW EXECUTE FUNCTION "guard_runtime_attempt_settlement"();
CREATE TRIGGER "checker_attempt_settlement_evidence_guard" BEFORE UPDATE OF "settlementStatus" ON "checker_task_attempts"
  FOR EACH ROW EXECUTE FUNCTION "guard_runtime_attempt_settlement"();

CREATE OR REPLACE FUNCTION "guard_settlement_evidence_identity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE attempt_execution UUID; attempt_generation BIGINT; attempt_runtime TEXT; attempt_launch TIMESTAMPTZ; attempt_fenced TIMESTAMPTZ;
BEGIN
  IF NEW."buildAttemptId" IS NOT NULL THEN
    SELECT j."executionId", a.generation, a."runtimeIdentity", a."launchGrantedAt", a."fencedAt"
      INTO attempt_execution, attempt_generation, attempt_runtime, attempt_launch, attempt_fenced
      FROM build_attempts a JOIN build_jobs j ON j.id = a."buildJobId" WHERE a.id = NEW."buildAttemptId";
  ELSIF NEW."interactiveAttemptId" IS NOT NULL THEN
    SELECT s."executionId", a.generation, a."runtimeIdentity", a."launchGrantedAt", a."fencedAt"
      INTO attempt_execution, attempt_generation, attempt_runtime, attempt_launch, attempt_fenced
      FROM interactive_attempts a JOIN interactive_sessions s ON s.id = a."sessionId" WHERE a.id = NEW."interactiveAttemptId";
  ELSE
    SELECT ce."executionId", a.generation, a."runtimeIdentity", a."launchGrantedAt", a."fencedAt"
      INTO attempt_execution, attempt_generation, attempt_runtime, attempt_launch, attempt_fenced
      FROM checker_task_attempts a JOIN checker_tasks t ON t.id = a."taskId" JOIN checker_executions ce ON ce.id = t."checkerExecutionId"
      WHERE a.id = NEW."checkerTaskAttemptId";
  END IF;
  IF attempt_execution IS DISTINCT FROM NEW."executionId" OR attempt_generation IS DISTINCT FROM NEW.generation
     OR attempt_runtime IS DISTINCT FROM NEW."runtimeIdentity" THEN
    RAISE EXCEPTION 'runtime settlement evidence does not identify exact attempt generation' USING ERRCODE = '23514';
  END IF;
  IF NEW.settlement = 'SETTLED' AND (NOT NEW."resourceCleanupVerified" OR
       NOT ((NEW."noLaunchVerified" AND attempt_launch IS NULL)
         OR (NOT NEW."noLaunchVerified" AND NEW."fencingVerified" AND NEW."terminationVerified" AND attempt_fenced IS NOT NULL))) THEN
    RAISE EXCEPTION 'SETTLED evidence requires no-launch or fence+termination and cleanup proof' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "runtime_settlement_evidence_identity_guard"
  BEFORE INSERT ON "runtime_settlement_evidence" FOR EACH ROW EXECUTE FUNCTION "guard_settlement_evidence_identity"();

CREATE OR REPLACE FUNCTION "guard_official_evaluation_intent"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_row "interactive_executions"%ROWTYPE; submission_row "submissions"%ROWTYPE; checker_row RECORD; compile_error BOOLEAN;
BEGIN
  SELECT * INTO parent_row FROM interactive_executions WHERE id = NEW."executionId" FOR UPDATE;
  SELECT * INTO submission_row FROM submissions WHERE id = NEW."submissionId" FOR UPDATE;
  IF NOT FOUND OR parent_row.type <> 'PROBLEM_SUBMIT' OR submission_row."executionId" <> parent_row.id
     OR submission_row."userId" <> parent_row."userId" OR submission_row."problemId" <> parent_row."problemId" THEN
    RAISE EXCEPTION 'OfficialEvaluation Submission/Parent identity mismatch' USING ERRCODE = '23514';
  END IF;
  IF NEW.state = 'PENDING' THEN RAISE EXCEPTION 'OfficialEvaluation must be FINAL or INCOMPLETE' USING ERRCODE = '23514'; END IF;
  IF NEW.state = 'FINAL' THEN
    IF parent_row."gateClosedAt" IS NOT NULL OR parent_row.status IN ('STOPPING', 'COMPLETED', 'CANCELLED', 'EXPIRED', 'INTERRUPTED', 'SYSTEM_ERROR')
       OR parent_row."deadlineAt" <= clock_timestamp() THEN
      RAISE EXCEPTION 'FINAL OfficialEvaluation acceptance gate is closed' USING ERRCODE = '55000';
    END IF;
    SELECT (j.status = 'FAILED' AND j."failureKind" = 'COMPILE_ERROR') INTO compile_error
      FROM build_jobs j WHERE j."executionId" = parent_row.id;
    IF COALESCE(compile_error, false) THEN
      IF NEW.verdict <> 'COMPILE_ERROR' THEN RAISE EXCEPTION 'build failure verdict mismatch' USING ERRCODE = '23514'; END IF;
    ELSE
      SELECT ce.status, ce.verdict, ce."requiredCount",
             count(t.id) FILTER (WHERE t.status IN ('AC', 'WA', 'RE', 'TLE', 'MLE', 'OUTPUT_LIMIT_EXCEEDED')) AS adjudicated
        INTO checker_row
      FROM checker_executions ce LEFT JOIN checker_tasks t ON t."checkerExecutionId" = ce.id
      WHERE ce."executionId" = parent_row.id GROUP BY ce.id;
      IF checker_row.status <> 'COMPLETED' OR checker_row.verdict IS DISTINCT FROM NEW.verdict
         OR checker_row."requiredCount" = 0 OR checker_row.adjudicated <> checker_row."requiredCount" THEN
        RAISE EXCEPTION 'FINAL OfficialEvaluation requires a complete authoritative checker outcome' USING ERRCODE = '23514';
      END IF;
    END IF;
  ELSIF NEW.state = 'INCOMPLETE' THEN
    IF parent_row."gateClosedAt" IS NULL AND parent_row.status NOT IN ('FINALIZING', 'STOPPING', 'SYSTEM_ERROR') THEN
      RAISE EXCEPTION 'INCOMPLETE OfficialEvaluation requires durable closure' USING ERRCODE = '55000';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "official_evaluation_authoritative_disposition"
  BEFORE INSERT ON "official_evaluations" FOR EACH ROW EXECUTE FUNCTION "guard_official_evaluation_intent"();

CREATE OR REPLACE FUNCTION "require_official_commit_intents"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE evaluation_id UUID; submission_id UUID; execution_id UUID; marker_count INTEGER; notification_count INTEGER;
BEGIN
  evaluation_id := COALESCE(NEW.id, OLD.id);
  SELECT "submissionId", "executionId" INTO submission_id, execution_id FROM official_evaluations WHERE id = evaluation_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT count(DISTINCT "projectionKind") INTO marker_count FROM submission_projection_markers
    WHERE "officialEvaluationId" = evaluation_id AND "submissionId" = submission_id AND "projectionKind" IN ('BUSINESS_EFFECT', 'TASK_VIEW');
  SELECT count(*) INTO notification_count FROM execution_outbox
    WHERE "executionId" = execution_id AND "aggregateId" = submission_id::text AND "eventType" = 'OFFICIAL_EVALUATION_COMMITTED';
  IF marker_count <> 2 OR notification_count < 1 THEN
    RAISE EXCEPTION 'OfficialEvaluation requires both projection intents and notification intent in same transaction' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "official_evaluation_requires_commit_intents"
  AFTER INSERT ON "official_evaluations" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "require_official_commit_intents"();

CREATE OR REPLACE FUNCTION "guard_execution_final_result_axes"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_row "interactive_executions"%ROWTYPE; evaluation_row "official_evaluations"%ROWTYPE;
  build_status "BuildJobStatus"; build_failure "BuildFailureKind"; interactive_status "InteractiveSessionStatus";
  checker_status "CheckerExecutionStatus"; checker_verdict "OfficialVerdict"; expected_submission_status "SubmissionStatus";
  durable_settlement "RuntimeSettlementStatus";
BEGIN
  SELECT * INTO parent_row FROM interactive_executions WHERE id = NEW."executionId";
  IF NOT FOUND OR parent_row.status <> NEW."parentStatus" OR NEW."parentStatus" NOT IN ('COMPLETED', 'CANCELLED', 'EXPIRED', 'INTERRUPTED', 'SYSTEM_ERROR') THEN
    RAISE EXCEPTION 'final result Parent status axis mismatch' USING ERRCODE = '23514';
  END IF;
  SELECT status, "failureKind" INTO build_status, build_failure FROM build_jobs WHERE "executionId" = parent_row.id;
  SELECT status INTO interactive_status FROM interactive_sessions WHERE "executionId" = parent_row.id;
  SELECT status, verdict INTO checker_status, checker_verdict FROM checker_executions WHERE "executionId" = parent_row.id;
  durable_settlement := "execution_runtime_settlement"(parent_row.id);
  IF NEW."runtimeSettlement" <> durable_settlement OR NOT "execution_logical_work_closed"(parent_row.id) THEN
    RAISE EXCEPTION 'final result runtime/logical closure does not match durable state' USING ERRCODE = '23514';
  END IF;
  IF (NEW."parentStatus" IN ('COMPLETED', 'CANCELLED', 'EXPIRED') AND durable_settlement <> 'SETTLED')
     OR (NEW."parentStatus" = 'INTERRUPTED' AND durable_settlement <> 'UNRESOLVED')
     OR (NEW."parentStatus" = 'SYSTEM_ERROR' AND durable_settlement = 'PENDING') THEN
    RAISE EXCEPTION 'final result Parent status is incompatible with runtime settlement' USING ERRCODE = '23514';
  END IF;
  IF NEW."buildStatus" IS DISTINCT FROM build_status OR NEW."buildFailureKind" IS DISTINCT FROM build_failure
     OR NEW."interactiveStatus" IS DISTINCT FROM interactive_status
     OR NEW."checkerStatus" IS DISTINCT FROM checker_status OR NEW."checkerVerdict" IS DISTINCT FROM checker_verdict THEN
    RAISE EXCEPTION 'final result branch axes do not match persisted branch state' USING ERRCODE = '23514';
  END IF;
  IF parent_row."type" = 'PROBLEM_SUBMIT' THEN
    SELECT * INTO evaluation_row FROM official_evaluations WHERE id = NEW."officialEvaluationId" AND "executionId" = parent_row.id;
    IF NOT FOUND OR NEW."officialState" IS DISTINCT FROM evaluation_row.state OR NEW."officialVerdict" IS DISTINCT FROM evaluation_row.verdict THEN
      RAISE EXCEPTION 'final result OfficialEvaluation axes mismatch' USING ERRCODE = '23514';
    END IF;
    IF evaluation_row.state = 'FINAL' THEN
      expected_submission_status := CASE evaluation_row.verdict
        WHEN 'ACCEPTED' THEN 'ACCEPTED'::"SubmissionStatus"
        WHEN 'WRONG_ANSWER' THEN 'WRONG_ANSWER'::"SubmissionStatus"
        WHEN 'RUNTIME_ERROR' THEN 'RUNTIME_ERROR'::"SubmissionStatus"
        WHEN 'TIME_LIMIT_EXCEEDED' THEN 'TIME_LIMIT_EXCEEDED'::"SubmissionStatus"
        WHEN 'MEMORY_LIMIT_EXCEEDED' THEN 'MEMORY_LIMIT_EXCEEDED'::"SubmissionStatus"
        WHEN 'COMPILE_ERROR' THEN 'COMPILE_ERROR'::"SubmissionStatus"
        WHEN 'OUTPUT_LIMIT_EXCEEDED' THEN 'RUNTIME_ERROR'::"SubmissionStatus"
      END;
      IF NEW."submissionStatus" IS DISTINCT FROM expected_submission_status THEN
        RAISE EXCEPTION 'final result Submission status does not map to OfficialVerdict' USING ERRCODE = '23514';
      END IF;
    ELSIF evaluation_row.state = 'INCOMPLETE' AND NEW."submissionStatus" IS DISTINCT FROM 'SYSTEM_ERROR' THEN
      RAISE EXCEPTION 'INCOMPLETE OfficialEvaluation maps to legacy SYSTEM_ERROR' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW."officialEvaluationId" IS NOT NULL OR NEW."officialState" IS NOT NULL OR NEW."officialVerdict" IS NOT NULL OR NEW."submissionStatus" IS NOT NULL THEN
    RAISE EXCEPTION 'non-submission final result contains official axes' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "execution_final_result_axes_consistent"
  BEFORE INSERT ON "execution_final_results" FOR EACH ROW EXECUTE FUNCTION "guard_execution_final_result_axes"();

CREATE OR REPLACE FUNCTION "require_parent_final_snapshot"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IN ('COMPLETED', 'CANCELLED', 'EXPIRED', 'INTERRUPTED', 'SYSTEM_ERROR')
     AND OLD.status IS DISTINCT FROM NEW.status
     AND NOT EXISTS (SELECT 1 FROM execution_final_results r WHERE r."executionId" = NEW.id) THEN
    RAISE EXCEPTION 'terminal Parent requires immutable ExecutionFinalResult in same transaction' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "interactive_execution_requires_final_snapshot"
  AFTER UPDATE OF status ON "interactive_executions" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "require_parent_final_snapshot"();

CREATE OR REPLACE FUNCTION "guard_artifact_use_identity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_row "interactive_executions"%ROWTYPE; artifact_execution UUID; branch_artifact UUID; attempt_generation BIGINT; current_attempt UUID; current_generation BIGINT; attempt_fenced TIMESTAMPTZ; attempt_settlement "RuntimeSettlementStatus";
BEGIN
  SELECT * INTO parent_row FROM interactive_executions WHERE id = NEW."executionId";
  SELECT "executionId" INTO artifact_execution FROM execution_artifacts WHERE id = NEW."artifactId";
  IF NOT FOUND OR artifact_execution <> NEW."executionId" OR parent_row."gateClosedAt" IS NOT NULL
     OR parent_row.status IN ('STOPPING', 'COMPLETED', 'CANCELLED', 'EXPIRED', 'INTERRUPTED', 'SYSTEM_ERROR')
     OR parent_row."deadlineAt" <= clock_timestamp() THEN
    RAISE EXCEPTION 'artifact use Parent/Artifact gate mismatch' USING ERRCODE = '55000';
  END IF;
  IF NEW."consumerKind" = 'INTERACTIVE' THEN
    SELECT s."artifactId", a.generation, s."currentAttemptId", s."currentGeneration", a."fencedAt", a."settlementStatus"
      INTO branch_artifact, attempt_generation, current_attempt, current_generation, attempt_fenced, attempt_settlement
      FROM interactive_attempts a JOIN interactive_sessions s ON s.id = a."sessionId"
      WHERE a.id = NEW."interactiveAttemptId" AND s."executionId" = NEW."executionId" AND s.status IN ('STARTING', 'RUNNING');
  ELSE
    SELECT ce."artifactId", a.generation, t."currentAttemptId", t."currentGeneration", a."fencedAt", a."settlementStatus"
      INTO branch_artifact, attempt_generation, current_attempt, current_generation, attempt_fenced, attempt_settlement
      FROM checker_task_attempts a JOIN checker_tasks t ON t.id = a."taskId" JOIN checker_executions ce ON ce.id = t."checkerExecutionId"
      WHERE a.id = NEW."checkerTaskAttemptId" AND ce."executionId" = NEW."executionId" AND t.status = 'RUNNING' AND ce.status = 'RUNNING';
  END IF;
  IF branch_artifact IS DISTINCT FROM NEW."artifactId" OR current_attempt IS DISTINCT FROM NEW."consumerId"
     OR current_generation IS DISTINCT FROM attempt_generation OR attempt_generation IS NULL OR attempt_fenced IS NOT NULL
     OR attempt_settlement IS DISTINCT FROM 'PENDING' THEN
    RAISE EXCEPTION 'artifact use does not identify current eligible branch attempt' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "execution_artifact_use_identity_guard"
  BEFORE INSERT ON "execution_artifact_uses" FOR EACH ROW EXECUTE FUNCTION "guard_artifact_use_identity"();

CREATE OR REPLACE FUNCTION "guard_reservation_identity"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE attempt_execution UUID; attempt_generation BIGINT; expected_pool "WorkerPool"; owner_id UUID;
BEGIN
  IF NEW."buildAttemptId" IS NOT NULL THEN
    SELECT j."executionId", a.generation, e."userId" INTO attempt_execution, attempt_generation, owner_id FROM build_attempts a JOIN build_jobs j ON j.id=a."buildJobId" JOIN interactive_executions e ON e.id=j."executionId" WHERE a.id=NEW."buildAttemptId";
    expected_pool := 'BUILD';
  ELSIF NEW."interactiveAttemptId" IS NOT NULL THEN
    SELECT s."executionId", a.generation, e."userId" INTO attempt_execution, attempt_generation, owner_id FROM interactive_attempts a JOIN interactive_sessions s ON s.id=a."sessionId" JOIN interactive_executions e ON e.id=s."executionId" WHERE a.id=NEW."interactiveAttemptId";
    expected_pool := 'INTERACTIVE';
  ELSE
    SELECT ce."executionId", a.generation, e."userId" INTO attempt_execution, attempt_generation, owner_id FROM checker_task_attempts a JOIN checker_tasks t ON t.id=a."taskId" JOIN checker_executions ce ON ce.id=t."checkerExecutionId" JOIN interactive_executions e ON e.id=ce."executionId" WHERE a.id=NEW."checkerTaskAttemptId";
    expected_pool := 'CHECKER';
  END IF;
  IF attempt_execution IS DISTINCT FROM NEW."executionId" OR attempt_generation IS DISTINCT FROM NEW.generation
     OR NEW.pool IS DISTINCT FROM expected_pool OR owner_id IS DISTINCT FROM NEW."userId" THEN
    RAISE EXCEPTION 'reservation does not match execution/owner/pool/attempt generation' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "execution_reservation_identity_guard"
  BEFORE INSERT OR UPDATE OF "executionId", "userId", pool, generation, "buildAttemptId", "interactiveAttemptId", "checkerTaskAttemptId"
  ON "execution_reservations" FOR EACH ROW EXECUTE FUNCTION "guard_reservation_identity"();

COMMIT;
