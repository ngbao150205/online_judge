import type { BuildLanguage } from '../services/build/language-profile-registry.js';
import type { CheckerType } from '@prisma/client';


//cho noppj bài chính thức và nộp chạy thử
export interface ExecutionInput {
  problemId: string;
  language: BuildLanguage;
  sourceCode: string;
}

// cho chạy playground
export interface CustomRunInput extends Omit<ExecutionInput, 'problemId'> {
  problemId?: string | null;
  customInput?: string | null;
}


//công việc đc chuyển sang cho jugde job (cả 3)
export interface JudgeJob {
  submissionId: string;
  problemId: string | null;
  testcaseId: string;

  submissionType: 'PLAYGROUND' | 'PROBLEM_TRIAL' | 'PROBLEM_SUBMIT';
  checkerType: CheckerType | '';
  language: string;
  code: string;
  input: string;
  expectedOutput: string;
  timeLimit: number;
  memoryLimit: number;
  isCustomInput?: boolean;
}

// Kiến trúc thay đổi mới cho nghiệp vụ mới:


// ============================================================
// 1. COMMON EXECUTION TYPES
// ============================================================

/**
 * Các ngôn ngữ lập trình được hệ thống hỗ trợ.
 
export type ExecutionLanguage = 'python' | 'cpp';

/**
 * Phân loại nghiệp vụ thực thi.
 
export type ExecutionType =
  | 'PLAYGROUND'
  | 'PROBLEM_TRIAL'
  | 'PROBLEM_SUBMIT';

/**
 * Chiến lược cấp dữ liệu đầu vào cho Process.
 *
 * INTERACTIVE_STDIN:
 * Process được khởi chạy trước, stdin được giữ mở
 * để nhận dữ liệu từ người dùng hoặc nguồn khác.
 *
 * AUTOMATED_STDIN:
 * Input được hệ thống cấp tự động khi thực thi.
 
export type InputStrategy =
  | 'INTERACTIVE_STDIN'
  | 'AUTOMATED_STDIN';

/**
 * Nguồn dữ liệu đầu vào.
 
export type InputSource =
  | 'USER'
  | 'PUBLIC_TESTCASE'
  | 'SYSTEM_TESTCASE';

/**
 * Chế độ đánh giá kết quả.
 *
 * NONE:
 * Không thực hiện Checker.
 *
 * CHECKER:
 * So sánh Actual Output với Expected Output.
 
export type EvaluationMode =
  | 'NONE'
  | 'CHECKER';

/**
 * Trạng thái vòng đời Execution.
 
export type ExecutionStatus =
  | 'CREATED'
  | 'QUEUED'
  | 'STARTING'
  | 'RUNNING'
  | 'WAITING_FOR_INPUT'
  | 'COMPLETED'
  | 'COMPILE_ERROR'
  | 'RUNTIME_ERROR'
  | 'TIME_LIMIT_EXCEEDED'
  | 'MEMORY_LIMIT_EXCEEDED'
  | 'OUTPUT_LIMIT_EXCEEDED'
  | 'SYSTEM_ERROR'
  | 'CANCELLED'
  | 'EXPIRED';

/**
 * Giới hạn tài nguyên cho mỗi Execution.
 *
 * Tất cả đơn vị cần được thống nhất với Go Worker:
 * - CPU time: milliseconds
 * - Wall time: milliseconds
 * - Memory: bytes
 * - Output: bytes
 
export interface ExecutionLimits {
  cpuTimeLimitMs: number;
  wallTimeLimitMs: number;
  memoryLimitBytes: number;
  maxOutputBytes: number;
}

// ============================================================
// 2. BASE EXECUTION REQUEST
// ============================================================

/**
 * Các trường chung của một yêu cầu thực thi.
 
export interface BaseExecutionRequest {
  schemaVersion: 1;

  /**
   * Định danh duy nhất của một lần thực thi.
   
  executionId: string;

  language: ExecutionLanguage;

  sourceCode: string;

  limits: ExecutionLimits;
}

// ============================================================
// 3. PLAYGROUND EXECUTION
// ============================================================

/**
 * Yêu cầu khởi chạy Playground.
 *
 * - Không bắt buộc problemId.
 * - Không yêu cầu input trước khi chạy.
 * - Không sử dụng Checker.
 * - Người dùng có thể nhập stdin trong khi Process đang chạy.
 
export interface PlaygroundExecutionRequest
  extends BaseExecutionRequest {

  executionType: 'PLAYGROUND';

  problemId?: string | null;

  inputStrategy: 'INTERACTIVE_STDIN';

  evaluationMode: 'NONE';

  /**
   * Thời gian tồn tại tối đa của Session.
   
  sessionTimeoutMs: number;

  /**
   * Thời gian tối đa Session không hoạt động.
   
  idleTimeoutMs: number;
}

// ============================================================
// 4. PROBLEM TRIAL EXECUTION
// ============================================================

/**
 * Yêu cầu khởi chạy Problem Trial.
 *
 * - Bắt buộc có problemId.
 * - Không yêu cầu nhập input trước khi chạy.
 * - Không sử dụng Checker.
 * - Người dùng có thể nhập thủ công.
 * - Có thể chọn Public Testcase để cấp input.
 
export interface ProblemTrialExecutionRequest
  extends BaseExecutionRequest {

  executionType: 'PROBLEM_TRIAL';

  problemId: string;

  inputStrategy: 'INTERACTIVE_STDIN';

  evaluationMode: 'NONE';

  sessionTimeoutMs: number;

  idleTimeoutMs: number;
}

// ============================================================
// 5. OFFICIAL PROBLEM SUBMISSION
// ============================================================

/**
 * Job thực thi một Testcase trong bài nộp chính thức.
 *
 * Mỗi Testcase tương ứng với một Job độc lập.
 *
 * - Input do hệ thống cung cấp.
 * - Expected Output do hệ thống quản lý.
 * - Có sử dụng Checker.
 * - Không nhận stdin tương tác từ người dùng.
 
export interface SubmitExecutionRequest
  extends BaseExecutionRequest {

  executionType: 'PROBLEM_SUBMIT';

  /**
   * Định danh Outbox Job.
   * Phải giữ nguyên khi Retry cùng một Job.
   
  jobId: string;

  submissionId: string;

  problemId: string;

  testcaseId: string;

  inputStrategy: 'AUTOMATED_STDIN';

  evaluationMode: 'CHECKER';

  checkerType: CheckerType;

  /**
   * Input lấy từ Testcase trong Database.
   
  input: string;

  /**
   * Expected Output lấy từ Testcase trong Database.
   *
   * Chỉ được sử dụng ở tầng Judge đáng tin cậy.
   
  expectedOutput: string;
}

// ============================================================
// 6. UNIFIED EXECUTION REQUEST
// ============================================================

/**
 * Contract thống nhất cho ba nghiệp vụ.
 *
 * TypeScript sử dụng executionType làm Discriminant
 * để xác định chính xác cấu trúc dữ liệu.
 
export type UnifiedExecutionRequest =
  | PlaygroundExecutionRequest
  | ProblemTrialExecutionRequest
  | SubmitExecutionRequest;

// ============================================================
// 7. EXECUTION SESSION
// ============================================================

/**
 * Thông tin quản lý một Interactive Session.
 *
 * Đây là metadata của Session, không chứa Process Object
 * hoặc Docker Container Object.
 
export interface ExecutionSession {
  executionId: string;

  executionType: 'PLAYGROUND' | 'PROBLEM_TRIAL';

  userId: string;

  problemId: string | null;

  workerId: string;

  status: ExecutionStatus;

  createdAt: number;

  startedAt?: number;

  lastActivityAt: number;

  expiresAt: number;
}

// ============================================================
// 8. INTERACTIVE INPUT EVENTS
// ============================================================

/**
 * Người dùng nhập dữ liệu trực tiếp vào stdin.
 
export interface ManualInputEvent {
  type: 'STDIN';

  executionId: string;

  messageId: string;

  source: 'USER';

  data: string;
}

/**
 * Người dùng chọn Public Testcase.
 *
 * Backend phải lấy inputData từ Database.
 * Không tin tưởng inputData hoặc testcaseId
 * do Client tự gửi mà chưa kiểm tra quyền truy cập.
 
export interface PublicTestcaseInputEvent {
  type: 'STDIN';

  executionId: string;

  messageId: string;

  source: 'PUBLIC_TESTCASE';

  testcaseId: string;
}

/**
 * Input do hệ thống cấp.
 *
 * Dùng cho các luồng nội bộ cần gửi dữ liệu
 * vào Interactive Session.
 
export interface SystemInputEvent {
  type: 'STDIN';

  executionId: string;

  messageId: string;

  source: 'SYSTEM_TESTCASE';

  data: string;
}

/**
 * Tập hợp các loại stdin Event.
 
export type StdinEvent =
  | ManualInputEvent
  | PublicTestcaseInputEvent
  | SystemInputEvent;

// ============================================================
// 9. EXECUTION CONTROL EVENTS
// ============================================================

/**
 * Yêu cầu đóng stdin.
 *
 * Process nhận EOF và tiếp tục xử lý.
 
export interface CloseStdinEvent {
  type: 'CLOSE_STDIN';

  executionId: string;

  messageId: string;
}

/**
 * Yêu cầu dừng Process.
 
export interface StopExecutionEvent {
  type: 'STOP';

  executionId: string;

  messageId: string;
}

/**
 * Yêu cầu kết nối lại Interactive Session.
 
export interface ReconnectExecutionEvent {
  type: 'RECONNECT';

  executionId: string;

  lastReceivedSequence: number;
}

/**
 * Tập hợp các sự kiện điều khiển.
 
export type ExecutionControlEvent =
  | CloseStdinEvent
  | StopExecutionEvent
  | ReconnectExecutionEvent;

// ============================================================
// 10. STREAMING OUTPUT EVENTS
// ============================================================

/**
 * Output được gửi trực tiếp từ Process.
 *
 * Mỗi Event có sequence để hỗ trợ:
 * - Sắp xếp dữ liệu.
 * - Phát hiện Event bị thiếu.
 * - Reconnect và Replay.
 
export interface ExecutionOutputEvent {
  type: 'STDOUT' | 'STDERR';

  executionId: string;

  sequence: number;

  data: string;
}

// ============================================================
// 11. EXECUTION LIFECYCLE EVENTS
// ============================================================

/**
 * Process đã được khởi chạy.
 
export interface ExecutionStartedEvent {
  type: 'EXECUTION_STARTED';

  executionId: string;

  workerId: string;

  startedAt: number;
}

/**
 * Process kết thúc.
 
export interface ExecutionCompletedEvent {
  type: 'EXECUTION_COMPLETED';

  executionId: string;

  exitCode: number | null;

  finishedAt: number;

  executionTimeMs: number;

  memoryUsedBytes: number;
}

/**
 * Execution phát sinh lỗi.
 
export interface ExecutionErrorEvent {
  type: 'EXECUTION_ERROR';

  executionId: string;

  status:
    | 'COMPILE_ERROR'
    | 'RUNTIME_ERROR'
    | 'TIME_LIMIT_EXCEEDED'
    | 'MEMORY_LIMIT_EXCEEDED'
    | 'OUTPUT_LIMIT_EXCEEDED'
    | 'SYSTEM_ERROR';

  message: string;

  errorLog?: string;
}

/**
 * Tập hợp các Event vòng đời.
 
export type ExecutionLifecycleEvent =
  | ExecutionStartedEvent
  | ExecutionCompletedEvent
  | ExecutionErrorEvent;

// ============================================================
// 12. UNIFIED EXECUTION RESULT
// ============================================================

/**
 * Kết quả thực thi chung.
 *
 * Phân biệt:
 * - Execution Status: Chương trình thực thi thành công hay lỗi.
 * - Evaluation Status: Bài làm được Checker đánh giá thế nào.
 
export interface ExecutionResult {
  executionId: string;

  executionType: ExecutionType;

  status: ExecutionStatus;

  stdout: string;

  stderr: string;

  compileLog?: string;

  exitCode: number | null;

  executionTimeMs: number;

  memoryUsedBytes: number;

  /**
   * Chỉ có ý nghĩa đối với PROBLEM_SUBMIT.
   
  evaluation?: {
    status: 'ACCEPTED' | 'WRONG_ANSWER' | 'NOT_EVALUATED';

    checkerType?: CheckerType;

    actualOutput?: string;

    expectedOutput?: string;
  };
}

// ============================================================
// 13. UNIFIED WORKER EVENTS
// ============================================================

/**
 * Các Event từ Worker gửi về Backend.
 
export type WorkerExecutionEvent =
  | ExecutionOutputEvent
  | ExecutionStartedEvent
  | ExecutionCompletedEvent
  | ExecutionErrorEvent;

// ============================================================
// 14. LEGACY CONTRACTS - BACKWARD COMPATIBILITY
// ============================================================

/**
 * //@deprecated
 * Dùng UnifiedExecutionRequest thay thế khi API mới ổn định.
 
export interface ExecutionInput {
  problemId: string;

  language: ExecutionLanguage;

  sourceCode: string;
}

/**
 * @deprecated
 * Giữ trong giai đoạn tương thích với Playground API cũ.
 
export interface CustomRunInput
  extends Omit<ExecutionInput, 'problemId'> {

  problemId?: string | null;

  customInput?: string | null;
}

/**
 * @deprecated
 * Contract cũ dùng cho AWS SQS.
 *
 * Chỉ giữ để các Service hiện tại tiếp tục compile.
 * Không sử dụng làm Contract chính cho Unified Execution Engine.
 
export interface JudgeJob {
  submissionId: string;

  problemId: string | null;

  testcaseId: string;

  submissionType: ExecutionType;

  checkerType: CheckerType | '';

  language: string;

  code: string;

  input: string;

  expectedOutput: string;

  timeLimit: number;

  memoryLimit: number;

  isCustomInput?: boolean;
}
*/