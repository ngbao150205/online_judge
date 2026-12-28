import { Router } from 'express';
import { stopExecution } from '../../controllers/student/execution.controller.js';
import { authenticate } from '../../middlewares/auth.middleware.js';
import { validateBody, validateParams } from '../../middlewares/validation.middleware.js';
import { executionIdParams, stopExecutionBody } from '../../validation/request.schemas.js';

const router = Router();

router.use(authenticate);

// Canonical cancellation fallback matching BE-1.3.3 contract.
router.post('/:executionId/stop', validateParams(executionIdParams), validateBody(stopExecutionBody), stopExecution);

export default router;
