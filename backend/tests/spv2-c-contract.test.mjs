import assert from 'node:assert/strict';
import test from 'node:test';
import { runBody, problemExecutionBody, explainBody } from '../dist/src/validation/request.schemas.js';
import { runCustomInputService, runProblemService } from '../dist/src/services/execution/run.service.js';
import { submitCodeService } from '../dist/src/services/submission/submit.service.js';
import prisma from '../dist/src/config/db.js';
import { redisClient } from '../dist/src/config/redis.js';
import { sqsClient } from '../dist/src/config/sqs.js';

// This contract test must not keep infrastructure connections alive.
redisClient.disconnect();
await prisma.$disconnect();
sqsClient.destroy();

test('SPV2 schemas accept exact language identifiers and fail closed on legacy paths', async () => {
  const body = { sourceCode: 'fixture', problemId: '11111111-1111-4111-8111-111111111111' };
  for (const language of ['c', 'cpp', 'python', 'javascript', 'typescript', 'java', 'go']) {
    assert.equal(runBody.safeParse({ ...body, language }).success, true);
    assert.equal(problemExecutionBody.safeParse({ ...body, language }).success, true);
  }
  for (const language of ['C', 'c17', 'js', 'ts', 'Java', 'golang', 'rust']) {
    assert.equal(runBody.safeParse({ ...body, language }).success, false);
  }
  for (const language of ['c', 'javascript', 'typescript', 'java', 'go']) {
    const request = { ...body, language };
    assert.equal(explainBody.safeParse(request).success, false);
    for (const fn of [runCustomInputService, runProblemService, submitCodeService]) {
      await assert.rejects(fn('unused-owner', request), err => err.code === 'CANONICAL_EXECUTION_REQUIRED');
    }
  }
});
