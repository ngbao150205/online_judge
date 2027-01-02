import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { PrismaClient, RequestType } from '@prisma/client';
import prisma from '../../config/db.js';
import { env } from '../../config/env.js';
import { AppError } from '../../errors/app-error.js';
import { buildLanguages, findActiveBuildProfile, findAdmissibleBuildProfile } from '../build/language-profile-registry.js';
import type { BuildLanguage } from '../build/language-profile-registry.js';
import { acceptRequestReceipt, enqueueExecutionOutbox, findRequestReceipt, withExecutionTransaction } from '../../persistence/execution-persistence.js';

const MAX_EXECUTION_SNAPSHOT_TESTCASES = 1000;

export type AcceptedExecutionInput = {
  type: 'PLAYGROUND' | 'PROBLEM_TRIAL' | 'PROBLEM_SUBMIT';
  ownerId: string;
  idempotencyKey: string;
  problemId?: string | null;
  language: BuildLanguage;
  sourceCode: string;
  customInput?: unknown;
};

export type AcceptanceSettings = {
  canonicalEnabled: boolean;
  maxSnapshotBytes: number;
  userWorkLimit: number;
  globalWorkLimit: number;
  outputLimitBytes: number;
  policyVersion: string;
  submissionTimeoutSeconds: number;
  cppImageDigest?: string;
  pythonImageDigest?: string;
  nodeImageDigest?: string;
  javaImageDigest?: string;
  goImageDigest?: string;
  nodeBuildsEnabled?: boolean;
  javaBuildsEnabled?: boolean;
  goBuildsEnabled?: boolean;
  buildMaxAttempts: number;
  targetPlatform?: 'linux/amd64' | 'linux/arm64';
};

export function resolveCanonicalEnabled(
  type: AcceptedExecutionInput['type'],
  configuration: Pick<typeof env, 'CANONICAL_PLAYGROUND_ENABLED' | 'CANONICAL_TRIAL_ENABLED' | 'CANONICAL_SUBMIT_ENABLED'> = env,
): boolean {
  switch (type) {
    case 'PLAYGROUND':
      return configuration.CANONICAL_PLAYGROUND_ENABLED;

    case 'PROBLEM_TRIAL':
      return configuration.CANONICAL_TRIAL_ENABLED;

    case 'PROBLEM_SUBMIT':
      return configuration.CANONICAL_SUBMIT_ENABLED;
  }
}

const defaultSettings = (
  type: AcceptedExecutionInput['type'],
): AcceptanceSettings => ({
  canonicalEnabled: resolveCanonicalEnabled(type),
  maxSnapshotBytes: env.EXECUTION_ADMISSION_MAX_SNAPSHOT_BYTES,
  userWorkLimit: env.EXECUTION_ADMISSION_USER_WORK_UNITS,
  globalWorkLimit: env.EXECUTION_ADMISSION_GLOBAL_WORK_UNITS,
  outputLimitBytes: env.EXECUTION_OUTPUT_LIMIT_BYTES,
  policyVersion: env.EXECUTION_POLICY_VERSION,
  submissionTimeoutSeconds: env.SUBMISSION_TIMEOUT_SECONDS,
  cppImageDigest: env.EXECUTION_CPP_IMAGE_DIGEST,
  pythonImageDigest: env.EXECUTION_PYTHON_IMAGE_DIGEST,
  nodeImageDigest: env.EXECUTION_NODE_IMAGE_DIGEST,
  javaImageDigest: env.EXECUTION_JAVA_IMAGE_DIGEST,
  goImageDigest: env.EXECUTION_GO_IMAGE_DIGEST,
  nodeBuildsEnabled: env.EXECUTION_NODE_BUILDS_ENABLED,
  javaBuildsEnabled: env.EXECUTION_JAVA_BUILDS_ENABLED,
  goBuildsEnabled: env.EXECUTION_GO_BUILDS_ENABLED,
  buildMaxAttempts: env.EXECUTION_BUILD_MAX_ATTEMPTS,
  targetPlatform: env.EXECUTION_TARGET_PLATFORM,
});

type SafeAcceptedExecution = {
  executionId: string;
  type: AcceptedExecutionInput['type'];
  status: string;
  acceptedAt: Date;
  submissionId?: string;
  replayed: boolean;
};

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest();
const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest();
const requestType = (type: AcceptedExecutionInput['type']): RequestType => type;

function validateInput(input: AcceptedExecutionInput) {
  if (!['PLAYGROUND', 'PROBLEM_TRIAL', 'PROBLEM_SUBMIT'].includes(input.type)) {
    throw new AppError(400, 'Loại thực thi không hợp lệ', 'INVALID_EXECUTION_TYPE');
  }
  if (!buildLanguages.includes(input.language)) throw new AppError(400, 'Ngôn ngữ không được hỗ trợ', 'INVALID_LANGUAGE');
  if (!input.sourceCode.trim()) throw new AppError(400, 'Mã nguồn không được để trống', 'INVALID_SOURCE');
  if (Buffer.byteLength(input.sourceCode, 'utf8') > 65536) throw new AppError(413, 'Mã nguồn vượt giới hạn 64 KiB', 'SOURCE_TOO_LARGE');
  if (!input.idempotencyKey || Buffer.byteLength(input.idempotencyKey, 'utf8') > 200 || /[^\x21-\x7e]/.test(input.idempotencyKey)) {
    throw new AppError(400, 'Idempotency-Key không hợp lệ', 'INVALID_IDEMPOTENCY_KEY');
  }
  if (input.customInput !== undefined && input.customInput !== null && input.customInput !== '') {
    throw new AppError(400, 'Hãy gửi dữ liệu stdin sau khi phiên tương tác bắt đầu', 'INPUT_MUST_BE_SENT_AFTER_SESSION_START');
  }
  if (input.type !== 'PLAYGROUND' && !input.problemId) throw new AppError(400, 'Thiếu problemId', 'INVALID_PROBLEM');
}

export function selectedImageDigest(input: Pick<AcceptedExecutionInput, 'language'>, settings: Pick<AcceptanceSettings, 'cppImageDigest' | 'pythonImageDigest' | 'nodeImageDigest' | 'javaImageDigest' | 'goImageDigest' | 'nodeBuildsEnabled' | 'javaBuildsEnabled' | 'goBuildsEnabled' | 'targetPlatform'>) {
  return selectNewBuildPlan(input.language, settings).toolchainDigest;
}

export function selectNewBuildPlan(language: string, settings: Pick<AcceptanceSettings, 'cppImageDigest' | 'pythonImageDigest' | 'nodeImageDigest' | 'javaImageDigest' | 'goImageDigest' | 'nodeBuildsEnabled' | 'javaBuildsEnabled' | 'goBuildsEnabled' | 'targetPlatform'>) {
  const profile = findAdmissibleBuildProfile(language, settings.targetPlatform ?? 'linux/amd64', {
    nodeBuildsEnabled: settings.nodeBuildsEnabled,
    javaBuildsEnabled: settings.javaBuildsEnabled,
    goBuildsEnabled: settings.goBuildsEnabled,
  });
  if (!profile) throw new AppError(400, 'Ngôn ngữ execution chưa được hỗ trợ', 'EXECUTION_LANGUAGE_UNSUPPORTED');
  const value = settings[profile.digestSetting];
  if (!value || !/^sha256:[a-f0-9]{64}$/.test(value)) {
    throw new AppError(503, 'Toolchain của execution chưa được pin bằng image digest', 'EXECUTION_TOOLCHAIN_NOT_CONFIGURED');
  }
  return { targetPlatform: 'linux/amd64' as const, imageProfile: profile.imageProfile, abiProfile: profile.abiProfile, toolchainDigest: value };
}

export function resolveLanguageProfiles(language: string, targetArch: 'amd64' | 'arm64') {
  const profile = findActiveBuildProfile(language, `linux/${targetArch}`);
  if (!profile) throw new AppError(400, 'Ngôn ngữ execution chưa được hỗ trợ', 'EXECUTION_LANGUAGE_UNSUPPORTED');
  return { imageProfile: profile.imageProfile, abiProfile: profile.abiProfile };
}

function parseWorkValue(value: Prisma.JsonValue | null | undefined, key: string): number {
  if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('ADMISSION_BUDGET_INVALID_JSON');
  }
  const candidate = (value as Record<string, Prisma.JsonValue>)[key];
  if (typeof candidate !== 'number' || !Number.isSafeInteger(candidate) || candidate < 0) {
    throw new Error('ADMISSION_BUDGET_INVALID_WORK_UNITS');
  }
  return candidate;
}

async function reserveAdmissionWork(
  tx: Prisma.TransactionClient,
  input: { ownerId: string; executionId: string; units: number; userLimit: number; globalLimit: number },
) {
  const profileKey = 'execution-admission-v1';
  const scopes = [
    { scopeKind: 'GLOBAL' as const, scopeId: 'global', ownerUserId: null, limit: input.globalLimit },
    { scopeKind: 'USER' as const, scopeId: input.ownerId, ownerUserId: input.ownerId, limit: input.userLimit },
  ];
  if (!Number.isSafeInteger(input.units) || input.units < 1) throw new Error('ADMISSION_WORK_UNITS_INVALID');
  if (![input.userLimit, input.globalLimit].every(limit => Number.isSafeInteger(limit) && limit >= 1)) {
    throw new Error('ADMISSION_BUDGET_CONFIGURATION_INVALID');
  }
  for (const scope of scopes) {
    await tx.capacityBudget.createMany({
      data: [{ scopeKind: scope.scopeKind, scopeId: scope.scopeId, profileKey, ownerUserId: scope.ownerUserId,
        configuredLimit: { workUnits: scope.limit }, allocatedVector: { workUnits: 0 } }],
      skipDuplicates: true,
    });
  }
  const rows = await tx.$queryRaw<Array<{ scopeKind: string; scopeId: string; configuredLimit: Prisma.JsonValue; allocatedVector: Prisma.JsonValue }>>(Prisma.sql`
    SELECT "scopeKind"::text AS "scopeKind", "scopeId", "configuredLimit", "allocatedVector"
    FROM capacity_budgets
    WHERE "profileKey" = ${profileKey}
      AND (("scopeKind" = 'GLOBAL' AND "scopeId" = 'global') OR ("scopeKind" = 'USER' AND "scopeId" = ${input.ownerId}))
    ORDER BY "scopeKind", "scopeId" FOR UPDATE`);
  if (rows.length !== 2) throw new Error('ADMISSION_BUDGET_ROWS_MISSING');
  const updates = scopes.map(scope => {
    const row = rows.find(candidate => candidate.scopeKind === scope.scopeKind && candidate.scopeId === scope.scopeId);
    if (!row) throw new Error('ADMISSION_BUDGET_ROW_MISSING');
    const current = parseWorkValue(row.allocatedVector, 'workUnits');
    const limit = parseWorkValue(row.configuredLimit, 'workUnits');
    const next = current + input.units;
    if (!Number.isSafeInteger(next)) throw new Error('ADMISSION_BUDGET_INVALID_WORK_UNITS');
    if (next > limit) throw new AppError(429, 'Hàng đợi thực thi đã đạt giới hạn', 'CHECKER_CAPACITY_LIMIT');
    return { scope, next };
  });
  for (const { scope, next } of updates) {
    await tx.capacityBudget.update({
      where: { scopeKind_scopeId_profileKey: { scopeKind: scope.scopeKind, scopeId: scope.scopeId, profileKey } },
      data: { allocatedVector: { workUnits: next }, version: { increment: 1 } },
    });
  }
  await tx.admissionWorkQuota.create({ data: {
    executionId: input.executionId, ownerId: input.ownerId,
    totalWorkUnits: BigInt(input.units), remainingWorkUnits: BigInt(input.units),
  } });
}

async function loadAcceptedProblem(
  tx: Prisma.TransactionClient,
  problemId: string,
  type: AcceptedExecutionInput['type'],
  maxSnapshotBytes: number,
) {
  // Admin problem edits take FOR UPDATE on this same row before changing limits or
  // replacing testcase versions. This shared lock spans every testcase query below.
  const locked = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT id FROM problems WHERE id = ${problemId}::uuid FOR SHARE`);
  if (!locked.length) throw new AppError(404, 'Không tìm thấy bài tập', 'PROBLEM_NOT_FOUND');
  const problem = await tx.problem.findUnique({
    where: { id: problemId },
    select: { id: true, deletedAt: true, isActive: true, timeLimit: true, memoryLimit: true,
      testcaseVersion: true, checkerType: true },
  });
  if (!problem || problem.deletedAt) throw new AppError(404, 'Không tìm thấy bài tập', 'PROBLEM_NOT_FOUND');
  if (!problem.isActive) throw new AppError(400, 'Bài tập hiện không hoạt động', 'PROBLEM_INACTIVE');
  if (type === 'PLAYGROUND') return { problem, testcases: [] };
  if (!Number.isSafeInteger(maxSnapshotBytes) || maxSnapshotBytes < 1) {
    throw new Error('INVALID_SNAPSHOT_SIZE_CONFIGURATION');
  }
  const testcaseFilter = type === 'PROBLEM_TRIAL'
    ? Prisma.sql`AND "isHidden" = false`
    : Prisma.empty;
  const [aggregate] = await tx.$queryRaw<Array<{ testcaseCount: bigint; payloadBytes: bigint }>>(Prisma.sql`
    SELECT COUNT(*) AS "testcaseCount",
      COALESCE(SUM(octet_length("inputData") + octet_length("expectedOutput")), 0) AS "payloadBytes"
    FROM testcases
    WHERE "problemId" = ${problemId}::uuid AND "deletedAt" IS NULL ${testcaseFilter}`);
  if (aggregate.testcaseCount > BigInt(MAX_EXECUTION_SNAPSHOT_TESTCASES)) {
    throw new AppError(413, 'Số lượng testcase vượt giới hạn 1.000', 'TOO_MANY_TESTCASES');
  }
  if (aggregate.payloadBytes > BigInt(maxSnapshotBytes)) {
    throw new AppError(413, 'Snapshot testcase vượt giới hạn dung lượng', 'SNAPSHOT_TOO_LARGE');
  }
  const testcases = await tx.testcase.findMany({
    where: { problemId, deletedAt: null, ...(type === 'PROBLEM_TRIAL' ? { isHidden: false } : {}) },
    orderBy: [{ orderIndex: 'asc' }, { id: 'asc' }],
    select: { id: true, version: true, isHidden: true, inputData: true, expectedOutput: true, orderIndex: true },
  });
  if (type === 'PROBLEM_SUBMIT' && Number(aggregate.testcaseCount) === 0) {
    throw new AppError(400, 'Bài tập chưa có testcase để chấm', 'NO_TESTCASES');
  }
  return { problem, testcases };
}

async function captureRoadmapScopes(tx: Prisma.TransactionClient, executionId: string, problemId: string) {
  // Roadmap edits update the Roadmap row in the same transaction, so this lock
  // defines whether the membership belongs to the accepted submission.
  const memberships = await tx.$queryRaw<Array<{ roadmapId: string; roadmapProblemId: string; orderIndex: number; updatedAt: Date }>>(Prisma.sql`
    SELECT r.id AS "roadmapId", rp.id AS "roadmapProblemId", rp."orderIndex", r."updatedAt"
    FROM roadmaps r JOIN roadmap_problems rp ON rp."roadmapId" = r.id
    WHERE rp."problemId" = ${problemId}::uuid AND r."isActive" = true AND r."deletedAt" IS NULL
    ORDER BY r.id FOR SHARE OF r`);
  if (!memberships.length) return;
  await tx.executionProgressScope.createMany({ data: memberships.map(scope => ({
    executionId,
    roadmapId: scope.roadmapId,
    membershipEvidence: {
      problemId,
      roadmapProblemId: scope.roadmapProblemId,
      orderIndex: scope.orderIndex,
      roadmapUpdatedAt: scope.updatedAt.toISOString(),
    },
  })) });
}

async function acceptedIdentity(tx: Prisma.TransactionClient, executionId: string, ownerId: string, replayed: boolean): Promise<SafeAcceptedExecution> {
  const execution = await tx.interactiveExecution.findUnique({
    where: { id: executionId }, select: { id: true, userId: true, type: true, status: true, createdAt: true,
      submission: { select: { id: true } } },
  });
  if (!execution || execution.userId !== ownerId) throw new AppError(409, 'Receipt không còn execution tương ứng', 'EXECUTION_RECEIPT_ORPHANED');
  return { executionId, type: execution.type, status: execution.status, acceptedAt: execution.createdAt,
    ...(execution.submission ? { submissionId: execution.submission.id } : {}), replayed };
}

/** One transaction is the acceptance boundary; external queues, Redis and object storage are not touched here. */
export async function acceptExecutionRequest(
  input: AcceptedExecutionInput,
  options: { client?: PrismaClient; settings?: AcceptanceSettings; canonicalEnabled?: boolean } = {},
): Promise<SafeAcceptedExecution> {
  validateInput(input);
  const client = options.client ?? prisma;
  const defaults = defaultSettings(input.type);

  const settings: AcceptanceSettings = {
    ...defaults,
    ...options.settings,
    canonicalEnabled:
      options.canonicalEnabled ??
      options.settings?.canonicalEnabled ??
      defaults.canonicalEnabled,
    targetPlatform:
      options.settings?.targetPlatform ??
      defaults.targetPlatform,
  };
  const requestDigest = digest({ type: input.type, problemId: input.problemId ?? null, language: input.language,
    sourceCode: input.sourceCode, customInput: input.type === 'PLAYGROUND' ? '' : null });

  // A retry must resolve its originally selected protocol before a current rollout flag.
  const prior = await withExecutionTransaction(client, tx => findRequestReceipt(tx, {
    ownerId: input.ownerId, requestType: requestType(input.type), idempotencyKey: input.idempotencyKey, requestDigest,
  }));
  if (prior.kind === 'CONFLICT') throw new AppError(409, 'Idempotency-Key đã được dùng với nội dung khác', 'IDEMPOTENCY_CONFLICT');
  if (prior.kind === 'REPLAY') {
    if (prior.protocol !== 'CANONICAL') throw new AppError(409, 'Request đã được tiếp nhận theo giao thức legacy', 'LEGACY_REQUEST_REPLAY');
    return withExecutionTransaction(client, tx => acceptedIdentity(tx, prior.acceptedResourceId!, input.ownerId, true));
  }
  if (!settings.canonicalEnabled) throw new AppError(503, 'Execution canonical chưa được bật cho loại request này', 'CANONICAL_EXECUTION_DISABLED');

  const { toolchainDigest, targetPlatform, imageProfile, abiProfile } = selectNewBuildPlan(input.language, settings);
  if (settings.buildMaxAttempts !== 1) throw new Error('INVALID_BUILD_RETRY_POLICY');
  return withExecutionTransaction(client, async tx => {
    const executionId = randomUUID();
    const receipt = await acceptRequestReceipt(tx, {
      ownerId: input.ownerId, requestType: requestType(input.type), idempotencyKey: input.idempotencyKey,
      requestDigest, protocol: 'CANONICAL', acceptedResourceId: executionId,
    });
    if (receipt.kind === 'CONFLICT') throw new AppError(409, 'Idempotency-Key đã được dùng với nội dung khác', 'IDEMPOTENCY_CONFLICT');
    if (receipt.kind === 'REPLAY') {
      if (receipt.protocol !== 'CANONICAL') throw new AppError(409, 'Request đã được tiếp nhận theo giao thức legacy', 'LEGACY_REQUEST_REPLAY');
      return acceptedIdentity(tx, receipt.acceptedResourceId!, input.ownerId, true);
    }

    const problemId = input.problemId ?? null;
    const problemContext = problemId ? await loadAcceptedProblem(tx, problemId, input.type, settings.maxSnapshotBytes) : null;
    const { problem, testcases } = problemContext ?? { problem: null, testcases: [] };
    const snapshots = input.type === 'PLAYGROUND' ? [] : testcases.map((testcase, ordinal) => ({
      id: randomUUID(), executionId, ordinal, sourceTestcaseId: testcase.id, sourceVersion: testcase.version,
      visibility: testcase.isHidden ? 'HIDDEN' as const : 'PUBLIC' as const,
      inputData: testcase.inputData, expectedOutput: testcase.expectedOutput,
      checkerConfig: { type: problem!.checkerType },
      digest: digest({ ordinal, sourceTestcaseId: testcase.id, sourceVersion: testcase.version,
        visibility: testcase.isHidden ? 'HIDDEN' : 'PUBLIC', inputData: testcase.inputData,
        expectedOutput: testcase.expectedOutput, checkerConfig: { type: problem!.checkerType } }),
    }));
    const snapshotBytes = Buffer.byteLength(JSON.stringify(snapshots.map(snapshot => ({
      sourceTestcaseId: snapshot.sourceTestcaseId, sourceVersion: snapshot.sourceVersion, ordinal: snapshot.ordinal,
      visibility: snapshot.visibility, inputData: snapshot.inputData, expectedOutput: snapshot.expectedOutput,
      checkerConfig: snapshot.checkerConfig, digest: Buffer.from(snapshot.digest).toString('hex'),
    }))), 'utf8');
    if (snapshotBytes > settings.maxSnapshotBytes) throw new AppError(413, 'Snapshot testcase vượt giới hạn dung lượng', 'SNAPSHOT_TOO_LARGE');

    const timeLimitMs = problem?.timeLimit ?? 2000;
    const memoryLimitMiB = problem?.memoryLimit ?? 256;
    const acceptedAt = new Date();
    const deadlineMs = input.type === 'PROBLEM_SUBMIT'
      ? Math.max(settings.submissionTimeoutSeconds * 1000, snapshots.length * (timeLimitMs + 15000) + 300000)
      : settings.submissionTimeoutSeconds * 1000;
    const deadlineAt = new Date(acceptedAt.getTime() + deadlineMs);
    const limits: Prisma.InputJsonObject = { timeLimitMs, memoryLimitMiB, outputLimitBytes: settings.outputLimitBytes };
    const parent = await tx.interactiveExecution.create({ data: {
      id: executionId, userId: input.ownerId, problemId, type: input.type, status: 'CREATED',
      sourceCode: input.sourceCode, sourceDigest: sha256(input.sourceCode), language: input.language,
      limits, targetProfile: imageProfile, policyVersion: settings.policyVersion,
      idempotencyScope: input.type, idempotencyKey: input.idempotencyKey, requestDigest,
      interactiveRequired: true, checkerRequired: input.type !== 'PLAYGROUND',
      snapshotRevision: problem?.testcaseVersion ?? 0, snapshotCount: snapshots.length, deadlineAt,
    } });
    if (snapshots.length) await tx.executionTestcaseSnapshot.createMany({ data: snapshots });

    // Admission work represents queued Checker work only. Playground and a Trial
    // with no public snapshots must not consume a phantom work unit.
    if (input.type !== 'PLAYGROUND' && snapshots.length > 0) {
      await reserveAdmissionWork(tx, { ownerId: input.ownerId, executionId, units: snapshots.length,
        userLimit: settings.userWorkLimit, globalLimit: settings.globalWorkLimit });
    }

    let submissionId: string | undefined;
    if (input.type === 'PROBLEM_SUBMIT') {
      submissionId = randomUUID();
      await tx.submission.create({ data: {
        id: submissionId, userId: input.ownerId, problemId: problem!.id, executionId,
        language: input.language, sourceCode: input.sourceCode, status: 'PENDING',
        totalTestcases: snapshots.length, testcaseVersion: problem!.testcaseVersion, deadlineAt,
      } });
      await captureRoadmapScopes(tx, executionId, problem!.id);
    }

    const buildJobId = randomUUID();
    const buildAttemptId = randomUUID();
    const artifactId = randomUUID();
    const objectKey = `artifacts/${executionId}/build-attempts/${buildAttemptId}/artifact.bin`;
    const manifestKey = `artifacts/${executionId}/build-attempts/${buildAttemptId}/manifest.json`;
    const maxAttempts = settings.buildMaxAttempts;
    const retryBudget = 0;
    await tx.buildJob.create({ data: {
      // The BuildRequested outbox intent is committed in this same transaction;
      // the approved state machine therefore starts the durable job in QUEUED.
      id: buildJobId, executionId, status: 'QUEUED', profile: imageProfile,
      retryBudget, retryPolicy: { maxAttempts, policyVersion: settings.policyVersion }, deadlineAt,
    } });
    await tx.buildAttempt.create({ data: { id: buildAttemptId, buildJobId, generation: 1n, settlementStatus: 'PENDING' } });
    await tx.executionArtifact.create({ data: {
      id: artifactId, executionId, buildAttemptId, version: 1, objectKey, manifestKey,
      language: input.language, platform: targetPlatform, abiProfile,
      toolchainDigest, runtimeDigest: toolchainDigest, lifecycle: 'BUILDING',
    } });
    await tx.buildJob.update({ where: { id: buildJobId }, data: { currentAttemptId: buildAttemptId, currentGeneration: 1n } });
    await enqueueExecutionOutbox(tx, {
      eventId: `build-request:${buildAttemptId}:1`, eventType: 'BuildRequested', eventVersion: 1,
      executionId, aggregateId: buildJobId,
      payload: { schemaVersion: 1, eventId: `build-request:${buildAttemptId}:1`, eventType: 'BuildRequested',
        executionId, buildJobId, buildAttemptId, fencingGeneration: '1',
        sourceRef: `interactive-execution:${executionId}`, sourceDigest: Buffer.from(parent.sourceDigest).toString('hex'),
        language: input.language, targetPlatform, toolchainProfile: imageProfile,
        limits, deadlineAt: deadlineAt.toISOString(), artifactId, artifactVersion: 1, objectKey, manifestKey },
    });
    await tx.interactiveExecution.update({ where: { id: executionId }, data: { status: 'BUILDING' } });
    const sealed = await tx.interactiveExecution.findUnique({ where: { id: executionId }, select: { snapshotSealedAt: true } });
    if (!sealed?.snapshotSealedAt) throw new Error('ACCEPTANCE_SNAPSHOT_NOT_SEALED');
    return { executionId, type: parent.type, status: 'BUILDING', acceptedAt: parent.createdAt,
      ...(submissionId ? { submissionId } : {}), replayed: false };
  });
}
