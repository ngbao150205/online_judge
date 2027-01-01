import type { BuildLanguage } from './language-profile-registry.js';
import { SendMessageCommand } from '@aws-sdk/client-sqs';
import { sqsClient } from '../../config/sqs.js';

export const MAX_BUILD_COMMAND_BYTES = 65_536;

export interface BuildCommandEnvelope {
  schemaVersion: 1;
  eventId: string;
  eventType: 'BuildRequested';
  idempotencyKey: string;
  executionId: string;
  buildJobId: string;
  buildAttemptId: string;
  fencingGeneration: string;
  sourceRef: string;
  sourceDigest: string;
  language: BuildLanguage;
  targetPlatform: 'linux/amd64' | 'linux/arm64';
  toolchainProfile: string;
  limits: Record<string, unknown>;
  deadlineAt: string;
  artifactId: string;
  artifactVersion: number;
  objectKey: string;
  manifestKey: string;
  artifactKey: string;
}

export interface BuildCommandSendOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface BuildCommandSendResult {
  messageId: string | null;
}

export interface BuildCommandSender {
  send(envelope: BuildCommandEnvelope, options?: BuildCommandSendOptions): Promise<BuildCommandSendResult>;
}

export class BuildCommandPermanentError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'BuildCommandPermanentError';
  }
}

export interface CreateSqsBuildCommandSenderOptions {
  queueUrl: string;
  defaultTimeoutMs?: number;
  maxBytes?: number;
  sendCommand?: (
    command: SendMessageCommand,
    options: { abortSignal: AbortSignal },
  ) => Promise<{ MessageId?: string }>;
}

export function serializeBuildCommandEnvelope(
  envelope: BuildCommandEnvelope,
  maxBytes = MAX_BUILD_COMMAND_BYTES,
): string {
  const body = JSON.stringify(envelope);
  if (Buffer.byteLength(body, 'utf8') > maxBytes) {
    throw new BuildCommandPermanentError('OUTBOX_PAYLOAD_TOO_LARGE');
  }
  return body;
}

export function createSqsBuildCommandSender(
  options: CreateSqsBuildCommandSenderOptions,
): BuildCommandSender {
  const queueUrl = options.queueUrl.trim();
  if (!queueUrl) {
    throw new Error('BUILD_COMMAND_QUEUE_URL chưa được cấu hình');
  }
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 10_000;
  const maxBytes = options.maxBytes ?? MAX_BUILD_COMMAND_BYTES;
  const sendCommand = options.sendCommand ?? ((command, sendOpts) => sqsClient.send(command, sendOpts));

  return {
    async send(
      envelope: BuildCommandEnvelope,
      sendOptions: BuildCommandSendOptions = {},
    ): Promise<BuildCommandSendResult> {
      const body = serializeBuildCommandEnvelope(envelope, maxBytes);
      const timeoutMs = sendOptions.timeoutMs ?? defaultTimeoutMs;
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const abortSignal = sendOptions.signal
        ? AbortSignal.any([sendOptions.signal, timeoutSignal])
        : timeoutSignal;

      // Standard SQS Build Command queue: intentionally omit FIFO MessageGroupId / MessageDeduplicationId.
      const command = new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: body,
        MessageAttributes: {
          eventType: { DataType: 'String', StringValue: envelope.eventType },
          eventVersion: { DataType: 'Number', StringValue: String(envelope.schemaVersion) },
          eventId: { DataType: 'String', StringValue: envelope.eventId },
        },
      });

      const response = await sendCommand(command, { abortSignal });
      return { messageId: response.MessageId ?? null };
    },
  };
}
