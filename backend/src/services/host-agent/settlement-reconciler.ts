import { Prisma } from '@prisma/client';
import type { HostAgentSettings } from './registration.service.js';
import { settleHostAgentCommand } from './command.service.js';

export type ReportedCommandCandidate = {
  commandId: string;
  hostId: string;
  hasEvidenceDigest: boolean;
  hasEvidenceReference: boolean;
};

export type ReconcileSettlementsOptions = {
  limit?: number;
  resolveEvidenceId?: (candidate: ReportedCommandCandidate) => string | undefined;
};

export type ReconcileSettlementFailure = {
  commandId: string;
  hostId: string;
  code: string;
};

export type ReconcileSettlementsResult = {
  scanned: number;
  settled: number;
  replayed: number;
  failed: ReconcileSettlementFailure[];
};

const DEFAULT_RECONCILE_LIMIT = 50;
const MAX_RECONCILE_LIMIT = 500;

function normalizeLimit(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_RECONCILE_LIMIT;
  if (!Number.isInteger(raw) || raw <= 0) {
    throw new Error('RECONCILE_LIMIT_INVALID');
  }
  return Math.min(raw, MAX_RECONCILE_LIMIT);
}

function defaultEvidenceId(candidate: ReportedCommandCandidate): string | undefined {
  if (candidate.hasEvidenceDigest && candidate.hasEvidenceReference) {
    return candidate.commandId;
  }
  return undefined;
}

function extractErrorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const record = error as { code?: unknown; message?: unknown };
    if (typeof record.code === 'string' && record.code.trim() !== '') {
      return record.code;
    }
    if (typeof record.message === 'string' && record.message.trim() !== '') {
      return record.message;
    }
  }
  return 'UNKNOWN_ERROR';
}

export async function reconcileReportedHostAgentSettlements(
  settings: HostAgentSettings,
  options: ReconcileSettlementsOptions = {},
): Promise<ReconcileSettlementsResult> {
  const limit = normalizeLimit(options.limit);
  const resolveEvidenceId = options.resolveEvidenceId ?? defaultEvidenceId;

  const candidates = await settings.db.$queryRaw<ReportedCommandCandidate[]>(Prisma.sql`
    SELECT "commandId"::text AS "commandId",
           "hostId",
           ("evidenceDigest" IS NOT NULL) AS "hasEvidenceDigest",
           ("evidenceReference" IS NOT NULL AND btrim("evidenceReference") <> '') AS "hasEvidenceReference"
    FROM host_agent_commands
    WHERE status = 'SETTLEMENT_REPORTED'
    ORDER BY "settlementReportedAt" ASC NULLS LAST, "commandCursor" ASC
    LIMIT ${limit}
  `);

  let settled = 0;
  let replayed = 0;
  const failed: ReconcileSettlementFailure[] = [];

  for (const candidate of candidates) {
    try {
      const settlementEvidenceId = resolveEvidenceId(candidate);
      const outcome = await settleHostAgentCommand(
        {
          commandId: candidate.commandId,
          hostId: candidate.hostId,
          settlementEvidenceId,
        },
        settings,
      );
      if (outcome.idempotentReplay) {
        replayed += 1;
      } else {
        settled += 1;
      }
    } catch (error) {
      failed.push({
        commandId: candidate.commandId,
        hostId: candidate.hostId,
        code: extractErrorCode(error),
      });
    }
  }

  return {
    scanned: candidates.length,
    settled,
    replayed,
    failed,
  };
}
