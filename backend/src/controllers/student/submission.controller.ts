import type { Response } from 'express';
import { sendSuccess, currentUserId } from '../controller.utils.js';
import type { ControllerRequest } from '../controller.utils.js';
import { submitCodeService } from '../../services/submission/submit.service.js';
import { acceptExecutionRequest } from '../../services/execution/acceptance.service.js';
import { env } from '../../config/env.js';
import { getSubmissionHistoryService } from '../../services/submission/history.service.js';
import { getSubmissionDetailService } from '../../services/submission/detail.service.js';
import type { ExecutionInput } from '../../types/execution.js';

export async function submitCode(req: ControllerRequest<ExecutionInput>, res: Response): Promise<void> {
  const idempotencyKey = req.get('Idempotency-Key');
  if (idempotencyKey !== undefined) {
    const result = await acceptExecutionRequest({ type: 'PROBLEM_SUBMIT', ownerId: currentUserId(req), idempotencyKey,
      problemId: req.body.problemId, language: req.body.language, sourceCode: req.body.sourceCode,
      customInput: (req.body as ExecutionInput & { customInput?: string | null }).customInput },
    { canonicalEnabled: env.CANONICAL_SUBMIT_ENABLED });
    sendSuccess(res, { message: 'Đã tiếp nhận execution', ...result }, 202);
    return;
  }
  const result = await submitCodeService(currentUserId(req), req.body);
  sendSuccess(res, { message: 'Đã gửi bài để chấm toàn bộ testcase', ...result }, 201);
}

export async function getMySubmissions(req: ControllerRequest, res: Response): Promise<void> {
  const result = await getSubmissionHistoryService(
    currentUserId(req),
    Number(req.query.page ?? 1),
    Number(req.query.limit ?? 10),
  );
  sendSuccess(res, result);
}

export async function getSubmissionDetail(req: ControllerRequest, res: Response): Promise<void> {
  const data = await getSubmissionDetailService(currentUserId(req), req.params.id);
  sendSuccess(res, { data });
}
