import { SendMessageCommand } from '@aws-sdk/client-sqs';
import { sqsClient } from '../../config/sqs.js';

export const MAX_CHECKER_COMMAND_BYTES = 65_536;

export interface CheckerTaskCommandEnvelope {
  schemaVersion: 1;
  eventId: string;
  eventType: 'CheckerTaskRequested';
  idempotencyKey: string;
  executionId: string;
  checkerExecutionId: string;
  checkerTaskId: string;
  checkerTaskAttemptId: string;
  reservationId: string;
  fencingGeneration: string;
  snapshotId: string;
  ordinal: number;
  shardId: number;
  profile: string;
  artifactId: string;
  artifactVersion: number;
  objectKey: string;
  manifestKey: string;
  language: string;
  platform: string;
  abiProfile: string;
  toolchainDigest: string;
  runtimeDigest: string;
  testcaseDigest: string;
  limits: Record<string, unknown>;
  policyVersion: string;
  deadlineAt: string;
}

export interface CheckerCommandSendOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface CheckerCommandSendResult {
  messageId: string | null;
}

export interface CheckerCommandSender {
  send(envelope: CheckerTaskCommandEnvelope, options?: CheckerCommandSendOptions): Promise<CheckerCommandSendResult>;
}

export class CheckerCommandPermanentError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'CheckerCommandPermanentError';
  }
}

export interface CreateSqsCheckerCommandSenderOptions {
  queueUrl: string;
  defaultTimeoutMs?: number;
  maxBytes?: number;
  sendCommand?: (
    command: SendMessageCommand,
    options: { abortSignal: AbortSignal },
  ) => Promise<{ MessageId?: string }>;
}

export function serializeCheckerCommandEnvelope(
  envelope: CheckerTaskCommandEnvelope,
  maxBytes = MAX_CHECKER_COMMAND_BYTES,
): string {
  const body = JSON.stringify(envelope);
  if (Buffer.byteLength(body, 'utf8') > maxBytes) {
    throw new CheckerCommandPermanentError('CHECKER_OUTBOX_PAYLOAD_TOO_LARGE');
  }
  return body;
}

export function createSqsCheckerCommandSender(
  options: CreateSqsCheckerCommandSenderOptions,
): CheckerCommandSender {
  const queueUrl = options.queueUrl.trim();
  if (!queueUrl) {
    throw new Error('CHECKER_COMMAND_QUEUE_URL chưa được cấu hình');
  }
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 10_000;
  const maxBytes = options.maxBytes ?? MAX_CHECKER_COMMAND_BYTES;
  const sendCommand = options.sendCommand ?? ((command, sendOpts) => sqsClient.send(command, sendOpts));

  return {
    async send(
      envelope: CheckerTaskCommandEnvelope,
      sendOptions: CheckerCommandSendOptions = {},
    ): Promise<CheckerCommandSendResult> {
      const body = serializeCheckerCommandEnvelope(envelope, maxBytes);
      const timeoutMs = sendOptions.timeoutMs ?? defaultTimeoutMs;
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const abortSignal = sendOptions.signal
        ? AbortSignal.any([sendOptions.signal, timeoutSignal])
        : timeoutSignal;

      // Standard SQS queue: intentionally omit FIFO MessageGroupId / MessageDeduplicationId.
      const command = new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: body,
        MessageAttributes: {
          eventType: { DataType: 'String', StringValue: envelope.eventType },
          eventVersion: { DataType: 'Number', StringValue: String(envelope.schemaVersion) },
        },
      });
      const response = await sendCommand(command, { abortSignal });
      return { messageId: response.MessageId ?? null };
    },
  };
}
