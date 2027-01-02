import { createHash } from 'node:crypto';
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { findRegisteredBuildProfile } from './language-profile-registry.js';
import type { RegisteredBuildProfile } from './language-profile-registry.js';

export type ArtifactStorageConfig = {
  enabled: boolean;
  bucket: string;
  region: string;
  endpoint?: string;
  publicEndpoint?: string;
  forcePathStyle: boolean;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  presignTtlSeconds: number;
  maxArtifactBytes: number;
  conditionalWrite: boolean;
};

export type ArtifactType = RegisteredBuildProfile['artifactType'];

export type ArtifactManifest = {
  schemaVersion: 1 | 2;
  artifact_type?: ArtifactType;
  executionId: string;
  buildJobId: string;
  buildAttemptId: string;
  fencingGeneration: string;
  artifactId: string;
  artifactVersion: number;
  objectKey: string;
  language: string;
  platform: string;
  abiProfile: string;
  toolchainDigest: string;
  runtimeDigest: string;
  checksumSha256: string;
  sizeBytes: number;
  completionEventId: string;
};

export type ArtifactUploadTargets = {
  bucket: string;
  objectKey: string;
  manifestKey: string;
  objectPutUrl: string;
  manifestPutUrl: string;
  expiresAt: string;
  maxArtifactBytes: number;
  conditionalWrite: boolean;
};

export type ExpectedArtifactDescriptor = {
  executionId: string;
  buildJobId: string;
  buildAttemptId: string;
  fencingGeneration: string;
  artifactId: string;
  artifactVersion: number;
  objectKey: string;
  manifestKey: string;
  language: string;
  platform: string;
  abiProfile: string;
  toolchainDigest: string;
  runtimeDigest: string;
  reportedChecksumHex?: string;
  reportedSizeBytes?: number;
  expectedCompletionEventId?: string;
};

export type ArtifactVerificationFailureCode =
  | 'ARTIFACT_STORAGE_DISABLED'
  | 'ARTIFACT_OBJECT_MISSING'
  | 'ARTIFACT_MANIFEST_MISSING'
  | 'ARTIFACT_MANIFEST_INVALID'
  | 'ARTIFACT_TOO_LARGE'
  | 'ARTIFACT_CHECKSUM_MISMATCH'
  | 'ARTIFACT_SIZE_MISMATCH'
  | 'ARTIFACT_METADATA_MISMATCH';

export type ArtifactVerificationResult =
  | {
      ok: true;
      sizeBytes: number;
      checksumSha256: Buffer;
      checksumHex: string;
      manifest: ArtifactManifest;
    }
  | {
      ok: false;
      code: ArtifactVerificationFailureCode;
      detail: string;
    };

const MAX_MANIFEST_BYTES = 64 * 1024;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/;

function isAsyncIterable(value: unknown): value is AsyncIterable<Uint8Array | Buffer | string> {
  return typeof value === 'object' && value !== null && Symbol.asyncIterator in value;
}

function hasByteArrayMethod(value: unknown): value is { transformToByteArray: () => Promise<Uint8Array> } {
  return typeof value === 'object' && value !== null && typeof (value as { transformToByteArray?: unknown }).transformToByteArray === 'function';
}

function isS3NotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const rec = error as { name?: unknown; Code?: unknown; $metadata?: { httpStatusCode?: unknown } };
  const name = typeof rec.name === 'string' ? rec.name : '';
  const code = typeof rec.Code === 'string' ? rec.Code : '';
  const status = rec.$metadata?.httpStatusCode;
  return (
    status === 404 ||
    name === 'NoSuchKey' ||
    name === 'NotFound' ||
    name === 'NoSuchBucket' ||
    code === 'NoSuchKey' ||
    code === 'NotFound'
  );
}

function buildS3Client(config: ArtifactStorageConfig, endpointOverride?: string): S3Client {
  const endpoint = endpointOverride ?? config.endpoint;
  const hasCreds = Boolean(config.accessKeyId && config.secretAccessKey);
  return new S3Client({
    region: config.region,
    forcePathStyle: config.forcePathStyle,
    ...(endpoint ? { endpoint } : {}),
    ...(hasCreds
      ? {
          credentials: {
            accessKeyId: config.accessKeyId!,
            secretAccessKey: config.secretAccessKey!,
            ...(config.sessionToken ? { sessionToken: config.sessionToken } : {}),
          },
        }
      : {}),
  });
}

async function readStreamToBufferCapped(body: unknown, maxBytes: number): Promise<Buffer | null> {
  if (isAsyncIterable(body)) {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of body) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) return null;
      chunks.push(buf);
    }
    return Buffer.concat(chunks, total);
  }
  if (hasByteArrayMethod(body)) {
    const arr = await body.transformToByteArray();
    if (arr.byteLength > maxBytes) return null;
    return Buffer.from(arr);
  }
  throw new Error('UNSUPPORTED_S3_BODY_STREAM');
}

async function hashStreamCapped(
  body: unknown,
  maxBytes: number,
): Promise<{ sizeBytes: number; sha256: Buffer } | { tooLarge: true }> {
  const hasher = createHash('sha256');
  let sizeBytes = 0;
  if (isAsyncIterable(body)) {
    for await (const chunk of body) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
      sizeBytes += buf.length;
      if (sizeBytes > maxBytes) {
        return { tooLarge: true };
      }
      hasher.update(buf);
    }
    return { sizeBytes, sha256: hasher.digest() };
  }
  if (hasByteArrayMethod(body)) {
    const arr = await body.transformToByteArray();
    if (arr.byteLength > maxBytes) {
      return { tooLarge: true };
    }
    hasher.update(arr);
    return { sizeBytes: arr.byteLength, sha256: hasher.digest() };
  }
  throw new Error('UNSUPPORTED_S3_BODY_STREAM');
}

function parseArtifactManifest(raw: Buffer): ArtifactManifest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const schemaVersion = obj.schemaVersion;
  if (schemaVersion !== 1 && schemaVersion !== 2) return null;
  const rawType = obj.artifact_type;
  const artifactType = rawType === 'elf_binary' || rawType === 'python_bundle' || rawType === 'node_bundle' || rawType === 'jvm_jar' ? rawType : undefined;
  if (schemaVersion === 1 && Object.hasOwn(obj, 'artifact_type')) return null;
  if (schemaVersion === 2 && !artifactType) return null;

  const str = (key: string): string | null => {
    const val = obj[key];
    if (typeof val !== 'string' || val.trim().length === 0) return null;
    if (schemaVersion === 2 && val !== val.trim()) return null;
    return val.trim();
  };
  const int = (key: string, min: number): number | null => {
    const val = obj[key];
    return typeof val === 'number' && Number.isSafeInteger(val) && val >= min ? val : null;
  };

  const executionId = str('executionId');
  const buildJobId = str('buildJobId');
  const buildAttemptId = str('buildAttemptId');
  const fencingGeneration = str('fencingGeneration');
  const artifactId = str('artifactId');
  const artifactVersion = int('artifactVersion', 1);
  const objectKey = str('objectKey');
  const language = str('language');
  const platform = str('platform');
  const abiProfile = str('abiProfile');
  const toolchainDigest = str('toolchainDigest');
  const runtimeDigest = str('runtimeDigest');
  const checksumRaw = str('checksumSha256');
  const sizeBytes = int('sizeBytes', 1);
  const completionEventId = str('completionEventId');

  if (
    !executionId ||
    !buildJobId ||
    !buildAttemptId ||
    !fencingGeneration ||
    !artifactId ||
    artifactVersion === null ||
    !objectKey ||
    !language ||
    !platform ||
    !abiProfile ||
    !toolchainDigest ||
    !runtimeDigest ||
    !checksumRaw ||
    sizeBytes === null ||
    !completionEventId
  ) {
    return null;
  }

  const checksumSha256 = checksumRaw.toLowerCase();
  if (!HEX_SHA256_RE.test(checksumSha256)) return null;
  if (schemaVersion === 2 && (checksumRaw !== checksumSha256 ||
      !/^sha256:[a-f0-9]{64}$/.test(toolchainDigest) || !/^sha256:[a-f0-9]{64}$/.test(runtimeDigest))) return null;

  return {
    schemaVersion,
    ...(artifactType ? { artifact_type: artifactType } : {}),
    executionId,
    buildJobId,
    buildAttemptId,
    fencingGeneration,
    artifactId,
    artifactVersion,
    objectKey,
    language,
    platform,
    abiProfile,
    toolchainDigest,
    runtimeDigest,
    checksumSha256,
    sizeBytes,
    completionEventId,
  };
}

export class ArtifactStorageService {
  private readonly internalClient: S3Client;
  private readonly presignClient: S3Client;
  private readonly config: ArtifactStorageConfig;

  constructor(config: ArtifactStorageConfig) {
    this.config = config;
    this.internalClient = buildS3Client(config, config.endpoint);
    this.presignClient =
      config.publicEndpoint && config.publicEndpoint !== config.endpoint
        ? buildS3Client(config, config.publicEndpoint)
        : this.internalClient;
  }

  isEnabled(): boolean {
    return this.config.enabled;
  }

  async ensureBucketExists(): Promise<void> {
    if (!this.config.enabled) return;
    try {
      await this.internalClient.send(new HeadBucketCommand({ Bucket: this.config.bucket }));
    } catch (error) {
      if (!isS3NotFound(error)) throw error;
      await this.internalClient.send(new CreateBucketCommand({ Bucket: this.config.bucket }));
    }
  }

  async createUploadTargets(params: {
    objectKey: string;
    manifestKey: string;
  }): Promise<ArtifactUploadTargets> {
    if (!this.config.enabled) {
      throw new Error('ARTIFACT_STORAGE_DISABLED');
    }
    const ttl = Math.max(30, Math.min(this.config.presignTtlSeconds, 900));
    const objectCmd = new PutObjectCommand({
      Bucket: this.config.bucket,
      Key: params.objectKey,
      ContentType: 'application/octet-stream',
      ...(this.config.conditionalWrite ? { IfNoneMatch: '*' } : {}),
    });
    const manifestCmd = new PutObjectCommand({
      Bucket: this.config.bucket,
      Key: params.manifestKey,
      ContentType: 'application/json',
      ...(this.config.conditionalWrite ? { IfNoneMatch: '*' } : {}),
    });
    const [objectPutUrl, manifestPutUrl] = await Promise.all([
      getSignedUrl(this.presignClient, objectCmd, { expiresIn: ttl }),
      getSignedUrl(this.presignClient, manifestCmd, { expiresIn: ttl }),
    ]);
    return {
      bucket: this.config.bucket,
      objectKey: params.objectKey,
      manifestKey: params.manifestKey,
      objectPutUrl,
      manifestPutUrl,
      expiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
      maxArtifactBytes: this.config.maxArtifactBytes,
      conditionalWrite: this.config.conditionalWrite,
    };
  }

  async verifyUploadedArtifact(expected: ExpectedArtifactDescriptor): Promise<ArtifactVerificationResult> {
    if (!this.config.enabled) {
      return { ok: false, code: 'ARTIFACT_STORAGE_DISABLED', detail: 'Artifact storage is disabled' };
    }

    // 1. Read and validate manifest commit marker
    let manifestBuf: Buffer | null;
    try {
      const manifestResp = await this.internalClient.send(
        new GetObjectCommand({ Bucket: this.config.bucket, Key: expected.manifestKey }),
      );
      manifestBuf = await readStreamToBufferCapped(manifestResp.Body, MAX_MANIFEST_BYTES);
    } catch (error) {
      if (isS3NotFound(error)) {
        return { ok: false, code: 'ARTIFACT_MANIFEST_MISSING', detail: 'Manifest object not found' };
      }
      throw error;
    }

    if (!manifestBuf) {
      return { ok: false, code: 'ARTIFACT_MANIFEST_INVALID', detail: 'Manifest exceeds maximum allowed bytes' };
    }
    const manifest = parseArtifactManifest(manifestBuf);
    if (!manifest) {
      return { ok: false, code: 'ARTIFACT_MANIFEST_INVALID', detail: 'Manifest JSON schema validation failed' };
    }

    if (
      manifest.executionId !== expected.executionId ||
      manifest.buildJobId !== expected.buildJobId ||
      manifest.buildAttemptId !== expected.buildAttemptId ||
      manifest.fencingGeneration !== expected.fencingGeneration ||
      manifest.artifactId !== expected.artifactId ||
      manifest.artifactVersion !== expected.artifactVersion ||
      manifest.objectKey !== expected.objectKey ||
      manifest.language !== expected.language ||
      manifest.platform !== expected.platform ||
      manifest.abiProfile !== expected.abiProfile ||
      manifest.toolchainDigest !== expected.toolchainDigest ||
      manifest.runtimeDigest !== expected.runtimeDigest
    ) {
      return {
        ok: false,
        code: 'ARTIFACT_METADATA_MISMATCH',
        detail: 'Manifest identity or toolchain metadata does not match Backend record',
      };
    }

    // Resolve the expected type from Backend-owned identity, never from the upload.
    // v1 is a compatibility path only for already-supported non-Node languages.
    const profile = findRegisteredBuildProfile(expected.language, expected.platform);
    if (!profile || (manifest.schemaVersion === 1 && (profile.artifactType === 'node_bundle' || profile.artifactType === 'jvm_jar' || profile.language === 'go' || !profile.enabled)) ||
        (manifest.schemaVersion === 2 && (manifest.artifact_type !== profile.artifactType || expected.abiProfile !== profile.abiProfile))) {
      return { ok: false, code: 'ARTIFACT_METADATA_MISMATCH', detail: 'Artifact manifest type or version does not match trusted language profile' };
    }

    if (expected.expectedCompletionEventId && manifest.completionEventId !== expected.expectedCompletionEventId) {
      return {
        ok: false,
        code: 'ARTIFACT_METADATA_MISMATCH',
        detail: 'Manifest completionEventId does not match reported completion event',
      };
    }

    // 2. Check object head size before streaming
    try {
      const head = await this.internalClient.send(
        new HeadObjectCommand({ Bucket: this.config.bucket, Key: expected.objectKey }),
      );
      const contentLength = head.ContentLength ?? 0;
      if (contentLength <= 0 || contentLength > this.config.maxArtifactBytes) {
        return {
          ok: false,
          code: 'ARTIFACT_TOO_LARGE',
          detail: `Artifact content length ${contentLength} is out of bounds`,
        };
      }
    } catch (error) {
      if (isS3NotFound(error)) {
        return { ok: false, code: 'ARTIFACT_OBJECT_MISSING', detail: 'Payload object not found' };
      }
      throw error;
    }

    // 3. Stream actual payload bytes and independently verify SHA-256 and byte length
    let hashed: { sizeBytes: number; sha256: Buffer } | { tooLarge: true };
    try {
      const objResp = await this.internalClient.send(
        new GetObjectCommand({ Bucket: this.config.bucket, Key: expected.objectKey }),
      );
      hashed = await hashStreamCapped(objResp.Body, this.config.maxArtifactBytes);
    } catch (error) {
      if (isS3NotFound(error)) {
        return { ok: false, code: 'ARTIFACT_OBJECT_MISSING', detail: 'Payload object disappeared during verification' };
      }
      throw error;
    }

    if ('tooLarge' in hashed) {
      return { ok: false, code: 'ARTIFACT_TOO_LARGE', detail: 'Payload stream exceeded maxArtifactBytes' };
    }
    if (hashed.sizeBytes <= 0 || hashed.sizeBytes !== manifest.sizeBytes) {
      return {
        ok: false,
        code: 'ARTIFACT_SIZE_MISMATCH',
        detail: `Actual bytes ${hashed.sizeBytes} != manifest bytes ${manifest.sizeBytes}`,
      };
    }
    if (expected.reportedSizeBytes !== undefined && hashed.sizeBytes !== expected.reportedSizeBytes) {
      return {
        ok: false,
        code: 'ARTIFACT_SIZE_MISMATCH',
        detail: `Actual bytes ${hashed.sizeBytes} != reported bytes ${expected.reportedSizeBytes}`,
      };
    }

    const actualHex = hashed.sha256.toString('hex');
    if (actualHex !== manifest.checksumSha256) {
      return {
        ok: false,
        code: 'ARTIFACT_CHECKSUM_MISMATCH',
        detail: 'Actual object SHA-256 does not match manifest checksum',
      };
    }
    if (expected.reportedChecksumHex && actualHex !== expected.reportedChecksumHex.trim().toLowerCase()) {
      return {
        ok: false,
        code: 'ARTIFACT_CHECKSUM_MISMATCH',
        detail: 'Actual object SHA-256 does not match reported checksum',
      };
    }

    return {
      ok: true,
      sizeBytes: hashed.sizeBytes,
      checksumSha256: hashed.sha256,
      checksumHex: actualHex,
      manifest,
    };
  }

  async deleteObjectBestEffort(key: string): Promise<void> {
    if (!this.config.enabled) return;
    try {
      await this.internalClient.send(new DeleteObjectCommand({ Bucket: this.config.bucket, Key: key }));
    } catch (error) {
      if (!isS3NotFound(error)) throw error;
    }
  }

  destroy(): void {
    this.internalClient.destroy();
    if (this.presignClient !== this.internalClient) {
      this.presignClient.destroy();
    }
  }
}

export function artifactStorageConfigFromEnv(source: {
  ARTIFACT_STORAGE_ENABLED: boolean;
  ARTIFACT_STORAGE_BUCKET?: string;
  ARTIFACT_STORAGE_REGION: string;
  ARTIFACT_STORAGE_ENDPOINT?: string;
  ARTIFACT_STORAGE_PUBLIC_ENDPOINT?: string;
  ARTIFACT_STORAGE_FORCE_PATH_STYLE: boolean;
  ARTIFACT_STORAGE_ACCESS_KEY_ID?: string;
  ARTIFACT_STORAGE_SECRET_ACCESS_KEY?: string;
  ARTIFACT_STORAGE_SESSION_TOKEN?: string;
  ARTIFACT_STORAGE_PRESIGN_TTL_SECONDS: number;
  ARTIFACT_STORAGE_MAX_BYTES: number;
  ARTIFACT_STORAGE_CONDITIONAL_WRITE: boolean;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  AWS_SESSION_TOKEN?: string;
}): ArtifactStorageConfig {
  const accessKeyId = source.ARTIFACT_STORAGE_ACCESS_KEY_ID ?? source.AWS_ACCESS_KEY_ID;
  const secretAccessKey = source.ARTIFACT_STORAGE_SECRET_ACCESS_KEY ?? source.AWS_SECRET_ACCESS_KEY;
  const sessionToken = source.ARTIFACT_STORAGE_ACCESS_KEY_ID
    ? source.ARTIFACT_STORAGE_SESSION_TOKEN
    : source.AWS_SESSION_TOKEN;
  return {
    enabled: source.ARTIFACT_STORAGE_ENABLED,
    bucket: source.ARTIFACT_STORAGE_BUCKET ?? 'judge-artifacts',
    region: source.ARTIFACT_STORAGE_REGION,
    ...(source.ARTIFACT_STORAGE_ENDPOINT ? { endpoint: source.ARTIFACT_STORAGE_ENDPOINT } : {}),
    ...(source.ARTIFACT_STORAGE_PUBLIC_ENDPOINT ? { publicEndpoint: source.ARTIFACT_STORAGE_PUBLIC_ENDPOINT } : {}),
    forcePathStyle: source.ARTIFACT_STORAGE_FORCE_PATH_STYLE,
    ...(accessKeyId ? { accessKeyId } : {}),
    ...(secretAccessKey ? { secretAccessKey } : {}),
    ...(sessionToken ? { sessionToken } : {}),
    presignTtlSeconds: source.ARTIFACT_STORAGE_PRESIGN_TTL_SECONDS,
    maxArtifactBytes: source.ARTIFACT_STORAGE_MAX_BYTES,
    conditionalWrite: source.ARTIFACT_STORAGE_CONDITIONAL_WRITE,
  };
}
