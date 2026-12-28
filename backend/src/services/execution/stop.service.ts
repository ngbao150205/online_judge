import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
import prisma from '../../config/db.js';
import { AppError } from '../../errors/app-error.js';
import {
  closeParentGate,
  ExecutionPersistenceError,
  lockParentGate,
} from '../../persistence/execution-persistence.js';

export type StopExecutionDbLike = Pick<PrismaClient, '$transaction'>;

export interface StopExecutionInput {
  userId: string;
  executionId: string;
  cancellationId?: string | undefined;
}

export interface StopExecutionResult {
  executionId: string;
  status: string;
  closed: boolean;
  replayed: boolean;
  closeCause: string | null;
  cancellationId: string | null;
  cancelGeneration: string;
  gateClosedAt: string | null;
}

function mapStopError(error: unknown): never {
  if (error instanceof AppError) throw error;
  const code = error instanceof ExecutionPersistenceError
    ? error.code
    : error instanceof Error
      ? error.message
      : '';

  if (code === 'EXECUTION_NOT_FOUND') {
    throw new AppError(404, 'Execution không tồn tại', 'EXECUTION_NOT_FOUND');
  }
  if (code === 'EXECUTION_GATE_ALREADY_CLOSED') {
    throw new AppError(409, 'Execution đã được đóng hoặc hủy trước đó', 'EXECUTION_GATE_ALREADY_CLOSED');
  }
  if (code === 'PARENT_ALREADY_TERMINAL') {
    throw new AppError(409, 'Execution đã ở trạng thái kết thúc', 'PARENT_ALREADY_TERMINAL');
  }
  if (code === 'PARENT_CANNOT_CLOSE_FROM_CURRENT_STATE') {
    throw new AppError(409, 'Không thể dừng execution ở trạng thái hiện tại', 'PARENT_CANNOT_CLOSE_FROM_CURRENT_STATE');
  }
  throw error;
}

export async function stopExecutionService(
  input: StopExecutionInput,
  db: StopExecutionDbLike = prisma,
): Promise<StopExecutionResult> {
  const cancellationId = input.cancellationId?.trim() || `user-stop:${input.executionId}`;
  const eventId = `parent-cancel:${input.executionId}:${cancellationId}`;

  try {
    return await db.$transaction(async (tx) => {
      // Lock Parent first to preserve global lock order and authorize ownership atomically.
      const parent = await lockParentGate(tx, input.executionId, 'UPDATE');
      if (parent.userId !== input.userId) {
        throw new AppError(404, 'Execution không tồn tại', 'EXECUTION_NOT_FOUND');
      }

      const result = await closeParentGate(tx, {
        executionId: input.executionId,
        cancellationId,
        requestedCause: 'USER_STOP',
        eventId,
      });

      return {
        executionId: result.gate.id,
        status: result.gate.status,
        closed: result.closed,
        replayed: !result.closed,
        closeCause: result.gate.closeCause,
        cancellationId: result.gate.cancellationId,
        cancelGeneration: result.gate.cancelGeneration.toString(),
        gateClosedAt: result.gate.gateClosedAt?.toISOString() ?? null,
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  } catch (error) {
    return mapStopError(error);
  }
}
