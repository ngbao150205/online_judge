import type { Response } from 'express';
import { sendSuccess, currentUserId } from '../controller.utils.js';
import type { ControllerRequest } from '../controller.utils.js';
import { runCustomInputService, runProblemService } from '../../services/execution/run.service.js';
import { acceptExecutionRequest } from '../../services/execution/acceptance.service.js';
import { env } from '../../config/env.js';
import { getRunStatusService } from '../../services/execution/status.service.js';
import { stopExecutionService } from '../../services/execution/stop.service.js';
import type { CustomRunInput, ExecutionInput } from '../../types/execution.js';

export async function runCustomInput(req: ControllerRequest<CustomRunInput>, res: Response): Promise<void> {
  const idempotencyKey = req.get('Idempotency-Key');
  if (idempotencyKey !== undefined) {
    const result = await acceptExecutionRequest({ type: 'PLAYGROUND', ownerId: currentUserId(req), idempotencyKey,
      problemId: req.body.problemId, language: req.body.language, sourceCode: req.body.sourceCode, customInput: req.body.customInput },
    { canonicalEnabled: env.CANONICAL_PLAYGROUND_ENABLED });
    sendSuccess(res, { message: 'Đã tiếp nhận execution', ...result }, 202);
    return;
  }
  const result = await runCustomInputService(currentUserId(req), req.body);
  sendSuccess(res, { message: 'Đã gửi yêu cầu chạy thử, đang xử lý', ...result });
}

export async function runProblem(req: ControllerRequest<ExecutionInput>, res: Response): Promise<void> {
  const idempotencyKey = req.get('Idempotency-Key');
  if (idempotencyKey !== undefined) {
    const result = await acceptExecutionRequest({ type: 'PROBLEM_TRIAL', ownerId: currentUserId(req), idempotencyKey,
      problemId: req.body.problemId, language: req.body.language, sourceCode: req.body.sourceCode,
      customInput: (req.body as ExecutionInput & { customInput?: string | null }).customInput },
    { canonicalEnabled: env.CANONICAL_TRIAL_ENABLED });
    sendSuccess(res, { message: 'Đã tiếp nhận execution', ...result }, 202);
    return;
  }
  const result = await runProblemService(currentUserId(req), req.body);
  sendSuccess(res, { message: 'Đã gửi code để chạy thử', ...result });
}

export async function getRunStatus(req: ControllerRequest, res: Response): Promise<void> {
  const result = await getRunStatusService(currentUserId(req), req.params.runId);
  sendSuccess(res, result);
}

export async function stopExecution(req: ControllerRequest<{ cancellationId?: string } | undefined>, res: Response): Promise<void> {
  const bodyCancellationId = typeof req.body?.cancellationId === 'string' ? req.body.cancellationId : undefined;
  const headerKey = req.get('Idempotency-Key');
  const cancellationId = bodyCancellationId ?? (headerKey && /^[a-zA-Z0-9._:-]{1,128}$/.test(headerKey.trim()) ? headerKey.trim() : undefined);
  const result = await stopExecutionService({
    userId: currentUserId(req),
    executionId: req.params.executionId,
    cancellationId,
  });
  sendSuccess(res, {
    message: result.replayed ? 'Execution đã được yêu cầu dừng trước đó' : 'Đã tiếp nhận yêu cầu dừng execution',
    ...result,
  }, 202);
}
