import 'dotenv/config';
import { z } from 'zod';

const optionalText = z.preprocess(value => value === '' ? undefined : value, z.string().optional());
const optionalUrl = z.preprocess(value => value === '' ? undefined : value, z.url().optional());
const environmentSchema = z.object({
  DATABASE_URL: z.url().refine(value => /^postgres(ql)?:/.test(value), 'Phải là PostgreSQL URL'),
  JWT_SECRET: z.string().min(1),
  CORS_ORIGINS: z.string().default('http://localhost:5173,http://localhost:8080'),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  RATE_LIMIT_ENABLED: z.enum(['true', 'false']).default('true').transform(value => value === 'true'),
  SESSION_TTL_SECONDS: z.coerce.number().int().min(300).max(604800).default(604800),
  TERMS_VERSION: z.string().trim().min(1).default('v1'),
  SUBMISSION_TIMEOUT_SECONDS: z.coerce.number().int().min(60).max(86400).default(1800),
  MAINTENANCE_INTERVAL_SECONDS: z.coerce.number().int().min(1).max(300).default(5),
  ADMISSION_QUOTA_AUDIT_INTERVAL_SECONDS: z.coerce.number().int().min(10).max(86400).default(300),
  WORKER_OFFLINE_SECONDS: z.coerce.number().int().min(20).max(300).default(45),
  SQS_AUTO_CREATE: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  AI_API_URL: optionalUrl,
  AI_API_KEY: optionalText,
  AI_MODEL: optionalText,
  AI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(20000),
  PORT: z.coerce.number().int().min(1).max(65535).default(5001),
  WORKER_GRPC_ENABLED: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  WORKER_GRPC_HOST: z.string().trim().min(1).default('0.0.0.0'),
  WORKER_GRPC_PORT: z.coerce.number().int().min(1).max(65535).default(5002),
  WORKER_GRPC_CA_FILE: optionalText,
  WORKER_GRPC_TLS_CERT_FILE: optionalText,
  WORKER_GRPC_TLS_KEY_FILE: optionalText,
  WORKER_GRPC_TRUST_DOMAIN: optionalText,
  WORKER_GRPC_OWNER_LEASE_SECONDS: z.coerce.number().int().min(10).max(3600).default(60),
  WORKER_BUILD_CLAIM_ENABLED: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  WORKER_BUILD_LEASE_HMAC_KEY: optionalText,
  WORKER_BUILD_LEASE_HMAC_KEY_VERSION: z.string().trim().min(1).max(32).default('v1'),
  WORKER_BUILD_LEASE_SECONDS: z.coerce.number().int().min(10).max(3600).default(60),
  WORKER_BUILD_INPUT_MAX_SOURCE_BYTES: z.coerce.number().int().min(1).max(65536).default(65536),
  WORKER_BUILD_TIME_LIMIT_MS: z.coerce.number().int().min(1000).max(300000).default(60000),
  WORKER_BUILD_MEMORY_LIMIT_MIB: z.coerce.number().int().min(64).max(4096).default(512),
  WORKER_BUILD_OUTPUT_LIMIT_BYTES: z.coerce.number().int().min(1024).max(16777216).default(1048576),
  HOST_AGENT_PERMIT_CRYPTO_ENABLED: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  HOST_AGENT_PERMIT_ACTIVE_KEY_ID: optionalText,
  HOST_AGENT_PERMIT_PRIVATE_KEY_FILE: optionalText,
  HOST_AGENT_PERMIT_VERIFICATION_KEYS_FILE: optionalText,
  HOST_AGENT_PERMIT_FORMAT_VERSION: optionalText,
  HOST_AGENT_PERMIT_MAX_TTL_SECONDS: optionalText,
  HOST_AGENT_PERMIT_V2_ACTIVE_KEY_ID: optionalText,
  HOST_AGENT_PERMIT_V2_PRIVATE_KEY_FILE: optionalText,
  HOST_AGENT_PERMIT_V2_VERIFICATION_KEYS_FILE: optionalText,
  HOST_AGENT_PERMIT_V2_MAX_TTL_SECONDS: optionalText,
  HOST_AGENT_API_ENABLED: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  HOST_AGENT_API_HOST: optionalText,
  HOST_AGENT_API_PORT: z.coerce.number().int().min(1).max(65535).default(5443),
  HOST_AGENT_API_CA_FILE: optionalText,
  HOST_AGENT_API_TLS_CERT_FILE: optionalText,
  HOST_AGENT_API_TLS_KEY_FILE: optionalText,
  HOST_AGENT_API_TRUST_DOMAIN: optionalText,
  HOST_AGENT_API_LEASE_SECONDS: z.coerce.number().int().min(10).max(3600).default(60),
  HOST_AGENT_API_AUTHORIZATION_SECONDS: z.coerce.number().int().min(1).max(300).default(30),
  REDIS_URL: z.url().default('redis://localhost:6379'),
  RUN_TTL_SECONDS: z.coerce.number().int().min(60).max(86400).default(3600),
  RESULT_WORKER_ENABLED: z.enum(['true', 'false', '1', '0']).default('true').transform(value => value === 'true' || value === '1'),
  CANONICAL_PLAYGROUND_ENABLED: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  CANONICAL_TRIAL_ENABLED: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  CANONICAL_SUBMIT_ENABLED: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  EXECUTION_BUILD_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(100).default(1),
  EXECUTION_ADMISSION_MAX_SNAPSHOT_BYTES: z.coerce.number().int().min(1024).max(16777216).default(1048576),
  EXECUTION_ADMISSION_USER_WORK_UNITS: z.coerce.number().int().min(1).max(10000000).default(1000),
  EXECUTION_ADMISSION_GLOBAL_WORK_UNITS: z.coerce.number().int().min(1).max(100000000).default(10000),
  EXECUTION_OUTPUT_LIMIT_BYTES: z.coerce.number().int().min(1024).max(67108864).default(1048576),
  EXECUTION_POLICY_VERSION: z.string().trim().min(1).max(64).default('be-2.2-v1'),
  EXECUTION_CPP_IMAGE_DIGEST: optionalText,
  EXECUTION_PYTHON_IMAGE_DIGEST: optionalText,
  EXECUTION_NODE_IMAGE_DIGEST: optionalText,
  EXECUTION_JAVA_IMAGE_DIGEST: optionalText,
  EXECUTION_GO_IMAGE_DIGEST: optionalText,
  EXECUTION_NODE_BUILDS_ENABLED: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  EXECUTION_JAVA_BUILDS_ENABLED: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  EXECUTION_GO_BUILDS_ENABLED: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  EXECUTION_TARGET_PLATFORM: z.enum(['linux/amd64', 'linux/arm64']).default('linux/amd64'),
  SQS_QUEUE_URL: optionalUrl, RESULT_QUEUE_URL: optionalUrl,
  SQS_ENDPOINT_URL: optionalUrl,
  BUILD_DISPATCHER_ENABLED: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  BUILD_OUTBOX_PUBLISHER_ENABLED: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  BUILD_COMMAND_QUEUE_URL: optionalUrl,
  BUILD_OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(50).default(10),
  BUILD_OUTBOX_LEASE_SECONDS: z.coerce.number().int().min(10).max(300).default(30),
  BUILD_OUTBOX_SEND_TIMEOUT_MS: z.coerce.number().int().min(1000).max(30000).default(10000),
  BUILD_OUTBOX_MAX_BACKOFF_SECONDS: z.coerce.number().int().min(5).max(300).default(60),
  CHECKER_ORCHESTRATOR_ENABLED: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  CHECKER_OUTBOX_PUBLISHER_ENABLED: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  CHECKER_COMMAND_QUEUE_URL: optionalUrl,
  CHECKER_SHARD_COUNT: z.coerce.number().int().min(1).max(64).default(4),
  CHECKER_DISPATCH_TTL_SECONDS: z.coerce.number().int().min(10).max(600).default(60),
  CHECKER_OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(50).default(10),
  CHECKER_OUTBOX_LEASE_SECONDS: z.coerce.number().int().min(10).max(300).default(30),
  CHECKER_OUTBOX_SEND_TIMEOUT_MS: z.coerce.number().int().min(1000).max(30000).default(10000),
  CHECKER_OUTBOX_MAX_BACKOFF_SECONDS: z.coerce.number().int().min(5).max(300).default(60),
  AWS_REGION: z.string().min(1).default('ap-southeast-1'),
  AWS_ACCESS_KEY_ID: optionalText, AWS_SECRET_ACCESS_KEY: optionalText, AWS_SESSION_TOKEN: optionalText,
  ARTIFACT_STORAGE_ENABLED: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  ARTIFACT_STORAGE_BUCKET: optionalText,
  ARTIFACT_STORAGE_REGION: z.string().min(1).default('us-east-1'),
  ARTIFACT_STORAGE_ENDPOINT: optionalUrl,
  ARTIFACT_STORAGE_PUBLIC_ENDPOINT: optionalUrl,
  ARTIFACT_STORAGE_FORCE_PATH_STYLE: z.enum(['true', 'false']).default('true').transform(value => value === 'true'),
  ARTIFACT_STORAGE_ACCESS_KEY_ID: optionalText,
  ARTIFACT_STORAGE_SECRET_ACCESS_KEY: optionalText,
  ARTIFACT_STORAGE_SESSION_TOKEN: optionalText,
  ARTIFACT_STORAGE_PRESIGN_TTL_SECONDS: z.coerce.number().int().min(30).max(900).default(300),
  ARTIFACT_STORAGE_MAX_BYTES: z.coerce.number().int().min(1024).max(268435456).default(67108864),
  ARTIFACT_STORAGE_CONDITIONAL_WRITE: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  GOOGLE_CLIENT_ID: optionalText,
  SMTP_HOST: z.string().min(1).default('smtp.gmail.com'),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_USER: optionalText, SMTP_PASS: optionalText,
}).refine(data => Boolean(data.AWS_ACCESS_KEY_ID) === Boolean(data.AWS_SECRET_ACCESS_KEY), {
  message: 'AWS credentials phải có đủ hai trường', path: ['AWS_ACCESS_KEY_ID'],
});

export function readEnvironment(input: NodeJS.ProcessEnv = process.env) {
  const parsed = environmentSchema.safeParse(input);
  if (!parsed.success) {
    // Never echo secret values or URLs in configuration errors.
    throw new Error(`Cấu hình môi trường không hợp lệ: ${[...new Set(parsed.error.issues.map(issue => issue.path.join('.')))].join(', ')}`);
  }
  if (parsed.data.CORS_ORIGINS.split(',').some(origin => {
    try { const url = new URL(origin.trim()); return !['http:', 'https:'].includes(url.protocol) || url.origin !== origin.trim(); }
    catch { return true; }
  })) throw new Error('Cấu hình môi trường không hợp lệ: CORS_ORIGINS');
  if (input.NODE_ENV === 'production' && !parsed.data.RATE_LIMIT_ENABLED) {
    throw new Error('Cấu hình môi trường không hợp lệ: RATE_LIMIT_ENABLED');
  }
  if (parsed.data.WORKER_GRPC_ENABLED && (!parsed.data.WORKER_GRPC_CA_FILE || !parsed.data.WORKER_GRPC_TLS_CERT_FILE
    || !parsed.data.WORKER_GRPC_TLS_KEY_FILE || !parsed.data.WORKER_GRPC_TRUST_DOMAIN)) {
    throw new Error('Cấu hình môi trường không hợp lệ: WORKER_GRPC_CA_FILE, WORKER_GRPC_TLS_CERT_FILE, WORKER_GRPC_TLS_KEY_FILE, WORKER_GRPC_TRUST_DOMAIN');
  }
  if (parsed.data.WORKER_GRPC_ENABLED && !/^[a-z0-9.-]+(?::[0-9]+)?$/.test(parsed.data.WORKER_GRPC_TRUST_DOMAIN!)) {
    throw new Error('Cấu hình môi trường không hợp lệ: WORKER_GRPC_TRUST_DOMAIN');
  }
  if (parsed.data.WORKER_BUILD_CLAIM_ENABLED && !parsed.data.WORKER_GRPC_ENABLED) {
    throw new Error('Cấu hình môi trường không hợp lệ: WORKER_BUILD_CLAIM_ENABLED yêu cầu WORKER_GRPC_ENABLED');
  }
  if (parsed.data.WORKER_BUILD_CLAIM_ENABLED && (!parsed.data.WORKER_BUILD_LEASE_HMAC_KEY
    || Buffer.byteLength(parsed.data.WORKER_BUILD_LEASE_HMAC_KEY, 'utf8') < 32)) {
    throw new Error('Cấu hình môi trường không hợp lệ: WORKER_BUILD_LEASE_HMAC_KEY phải có ít nhất 32 byte khi Build claim được bật');
  }
  if (parsed.data.HOST_AGENT_API_ENABLED) {
    const required = ['HOST_AGENT_API_HOST', 'HOST_AGENT_API_CA_FILE', 'HOST_AGENT_API_TLS_CERT_FILE', 'HOST_AGENT_API_TLS_KEY_FILE', 'HOST_AGENT_API_TRUST_DOMAIN'] as const;
    const missing = required.filter(key => !parsed.data[key]);
    if (missing.length) throw new Error(`Cấu hình môi trường không hợp lệ: ${missing.join(', ')}`);
    if (!/^[a-z0-9.-]+(?::[0-9]+)?$/.test(parsed.data.HOST_AGENT_API_TRUST_DOMAIN!)) {
      throw new Error('Cấu hình môi trường không hợp lệ: HOST_AGENT_API_TRUST_DOMAIN');
    }
    if (!parsed.data.WORKER_GRPC_ENABLED || !parsed.data.WORKER_BUILD_CLAIM_ENABLED || !parsed.data.WORKER_BUILD_LEASE_HMAC_KEY) {
      throw new Error('Cấu hình môi trường không hợp lệ: HOST_AGENT_API_ENABLED yêu cầu WORKER_GRPC_ENABLED, WORKER_BUILD_CLAIM_ENABLED và WORKER_BUILD_LEASE_HMAC_KEY');
    }
  }
  if (parsed.data.HOST_AGENT_PERMIT_CRYPTO_ENABLED) {
    const required = [
      'HOST_AGENT_PERMIT_ACTIVE_KEY_ID', 'HOST_AGENT_PERMIT_PRIVATE_KEY_FILE',
      'HOST_AGENT_PERMIT_VERIFICATION_KEYS_FILE', 'HOST_AGENT_PERMIT_FORMAT_VERSION',
      'HOST_AGENT_PERMIT_MAX_TTL_SECONDS', 'HOST_AGENT_PERMIT_V2_ACTIVE_KEY_ID',
      'HOST_AGENT_PERMIT_V2_PRIVATE_KEY_FILE', 'HOST_AGENT_PERMIT_V2_VERIFICATION_KEYS_FILE',
      'HOST_AGENT_PERMIT_V2_MAX_TTL_SECONDS',
    ] as const;
    const missing = required.filter(key => !parsed.data[key]);
    if (missing.length) throw new Error(`Cấu hình môi trường không hợp lệ: ${missing.join(', ')}`);
    if (parsed.data.HOST_AGENT_PERMIT_FORMAT_VERSION !== '1') {
      throw new Error('Cấu hình môi trường không hợp lệ: HOST_AGENT_PERMIT_FORMAT_VERSION');
    }
    const ttl = parsed.data.HOST_AGENT_PERMIT_MAX_TTL_SECONDS!;
    if (!/^[1-9][0-9]*$/.test(ttl) || BigInt(ttl) > 18446744073709551615n) {
      throw new Error('Cấu hình môi trường không hợp lệ: HOST_AGENT_PERMIT_MAX_TTL_SECONDS');
    }
    const v2Ttl = parsed.data.HOST_AGENT_PERMIT_V2_MAX_TTL_SECONDS!;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(parsed.data.HOST_AGENT_PERMIT_V2_ACTIVE_KEY_ID!)
      || parsed.data.HOST_AGENT_PERMIT_V2_ACTIVE_KEY_ID === parsed.data.HOST_AGENT_PERMIT_ACTIVE_KEY_ID
      || !/^[1-9][0-9]*$/.test(v2Ttl) || BigInt(v2Ttl) > 18446744073709551615n) {
      throw new Error('Cấu hình môi trường không hợp lệ: HOST_AGENT_PERMIT_V2_ACTIVE_KEY_ID, HOST_AGENT_PERMIT_V2_MAX_TTL_SECONDS');
    }
  }
  for (const key of ['EXECUTION_CPP_IMAGE_DIGEST', 'EXECUTION_PYTHON_IMAGE_DIGEST', 'EXECUTION_NODE_IMAGE_DIGEST', 'EXECUTION_JAVA_IMAGE_DIGEST', 'EXECUTION_GO_IMAGE_DIGEST'] as const) {
    const digest = parsed.data[key];
    if (digest !== undefined && !/^sha256:[a-f0-9]{64}$/.test(digest)) {
      throw new Error(`Cấu hình môi trường không hợp lệ: ${key}`);
    }
  }
  if (parsed.data.EXECUTION_NODE_BUILDS_ENABLED && !parsed.data.EXECUTION_NODE_IMAGE_DIGEST) {
    throw new Error('Cấu hình môi trường không hợp lệ: EXECUTION_NODE_IMAGE_DIGEST');
  }
  if (parsed.data.EXECUTION_JAVA_BUILDS_ENABLED && !parsed.data.EXECUTION_JAVA_IMAGE_DIGEST) {
    throw new Error('Cấu hình môi trường không hợp lệ: EXECUTION_JAVA_IMAGE_DIGEST');
  }
  if (parsed.data.EXECUTION_GO_BUILDS_ENABLED && !parsed.data.EXECUTION_GO_IMAGE_DIGEST) {
    throw new Error('Cấu hình môi trường không hợp lệ: EXECUTION_GO_IMAGE_DIGEST');
  }
  if (Boolean(parsed.data.ARTIFACT_STORAGE_ACCESS_KEY_ID) !== Boolean(parsed.data.ARTIFACT_STORAGE_SECRET_ACCESS_KEY)) {
    throw new Error('Cấu hình môi trường không hợp lệ: ARTIFACT_STORAGE_ACCESS_KEY_ID');
  }
  if (parsed.data.ARTIFACT_STORAGE_ENABLED && !parsed.data.ARTIFACT_STORAGE_BUCKET) {
    throw new Error('Cấu hình môi trường không hợp lệ: ARTIFACT_STORAGE_BUCKET');
  }
  if (parsed.data.BUILD_OUTBOX_LEASE_SECONDS * 1000 <= parsed.data.BUILD_OUTBOX_SEND_TIMEOUT_MS) {
    throw new Error('Cấu hình môi trường không hợp lệ: BUILD_OUTBOX_LEASE_SECONDS phải lớn hơn BUILD_OUTBOX_SEND_TIMEOUT_MS');
  }
  // Fail-closed: reportBuildResult currently transitions FAILED without decrementing retryBudget
  // or creating a follow-up BuildAttempt, which would retain admission quota indefinitely when > 1.
  if (parsed.data.EXECUTION_BUILD_MAX_ATTEMPTS !== 1) {
    throw new Error('Cấu hình môi trường không hợp lệ: EXECUTION_BUILD_MAX_ATTEMPTS chỉ hỗ trợ giá trị 1 cho tới khi hoàn thiện auto-retry BuildAttempt');
  }
  if (parsed.data.BUILD_OUTBOX_PUBLISHER_ENABLED) {
    if (!parsed.data.BUILD_COMMAND_QUEUE_URL) {
      throw new Error('Cấu hình môi trường không hợp lệ: BUILD_COMMAND_QUEUE_URL');
    }
    const normalizeQueueUrl = (value: string) => value.trim().replace(/\/+$/, '');
    const buildQueueUrl = normalizeQueueUrl(parsed.data.BUILD_COMMAND_QUEUE_URL);
    if (
      (parsed.data.SQS_QUEUE_URL && buildQueueUrl === normalizeQueueUrl(parsed.data.SQS_QUEUE_URL))
      || (parsed.data.RESULT_QUEUE_URL && buildQueueUrl === normalizeQueueUrl(parsed.data.RESULT_QUEUE_URL))
    ) {
      throw new Error('Cấu hình môi trường không hợp lệ: BUILD_COMMAND_QUEUE_URL phải tách biệt khỏi SQS_QUEUE_URL và RESULT_QUEUE_URL');
    }
  }
  if (parsed.data.CHECKER_OUTBOX_LEASE_SECONDS * 1000 <= parsed.data.CHECKER_OUTBOX_SEND_TIMEOUT_MS) {
    throw new Error('Cấu hình môi trường không hợp lệ: CHECKER_OUTBOX_LEASE_SECONDS phải lớn hơn CHECKER_OUTBOX_SEND_TIMEOUT_MS');
  }
  if (parsed.data.CHECKER_OUTBOX_PUBLISHER_ENABLED) {
    if (!parsed.data.CHECKER_COMMAND_QUEUE_URL) {
      throw new Error('Cấu hình môi trường không hợp lệ: CHECKER_COMMAND_QUEUE_URL');
    }
    const normalizeQueueUrl = (value: string) => value.trim().replace(/\/+$/, '');
    const checkerQueueUrl = normalizeQueueUrl(parsed.data.CHECKER_COMMAND_QUEUE_URL);
    if (
      (parsed.data.SQS_QUEUE_URL && checkerQueueUrl === normalizeQueueUrl(parsed.data.SQS_QUEUE_URL))
      || (parsed.data.RESULT_QUEUE_URL && checkerQueueUrl === normalizeQueueUrl(parsed.data.RESULT_QUEUE_URL))
      || (parsed.data.BUILD_COMMAND_QUEUE_URL && checkerQueueUrl === normalizeQueueUrl(parsed.data.BUILD_COMMAND_QUEUE_URL))
    ) {
      throw new Error('Cấu hình môi trường không hợp lệ: CHECKER_COMMAND_QUEUE_URL phải tách biệt khỏi SQS_QUEUE_URL, RESULT_QUEUE_URL và BUILD_COMMAND_QUEUE_URL');
    }
  }
  return parsed.data;
}

export const env = readEnvironment();
