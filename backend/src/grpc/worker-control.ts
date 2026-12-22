import { status } from '@grpc/grpc-js';
import type { ServerDuplexStream } from '@grpc/grpc-js';
import { authenticatedCertificate, WorkerAuthError, type WorkerPoolName } from './worker-auth.js';
import { registerWorker } from './worker-registration.js';
import {
  applyWorkerHeartbeat, markWorkerDraining, markWorkerStreamDisconnected, WorkerRegistryError,
} from './worker-registry.persistence.js';
import type { ConnectionMetadata, WorkerControlFrame } from './worker-types.js';
import type { RegistrationSettings } from './worker-registration.js';

type BackendControlFrame = Record<string, unknown>;
type StreamCall = ServerDuplexStream<WorkerControlFrame, BackendControlFrame>;
type Owner = { call: StreamCall; connection: ConnectionMetadata };

const owners = new Map<string, Owner>();
const activeCalls = new Set<StreamCall>();
const dataListeners = new Map<StreamCall, (frame: WorkerControlFrame) => void>();
const pendingFrames = new Set<Promise<void>>();
const disconnectWrites = new Set<Promise<void>>();
let acceptingRegistrations = true;

const stringInt = (value: unknown, field: string): bigint => {
  try {
    const number = BigInt(value as string | number);
    if (number < 0n || number > 9_223_372_036_854_775_807n) throw new Error();
    return number;
  }
  catch { throw new WorkerAuthError(`${field} is invalid`, status.INVALID_ARGUMENT); }
};

function connectionFrom(value: unknown): ConnectionMetadata {
  if (!value || typeof value !== 'object') throw new WorkerAuthError('Connection metadata is required', status.INVALID_ARGUMENT);
  const row = value as Partial<Record<keyof ConnectionMetadata, unknown>>;
  if (!row.workerId || !row.bootId || !row.backendInstanceId) throw new WorkerAuthError('Connection metadata is incomplete', status.INVALID_ARGUMENT);
  return { workerId: String(row.workerId), bootId: String(row.bootId), connectionEpoch: stringInt(row.connectionEpoch, 'connectionEpoch'), backendInstanceId: String(row.backendInstanceId) };
}

function capacity(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object') throw new WorkerAuthError('Capacity is required', status.INVALID_ARGUMENT);
  const result: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (typeof raw === 'boolean') continue;
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw new WorkerAuthError('Capacity is invalid', status.INVALID_ARGUMENT);
    result[key] = parsed;
  }
  return result;
}

function toWireConnection(connection: ConnectionMetadata) {
  return { ...connection, connectionEpoch: String(connection.connectionEpoch) };
}

function fail(call: StreamCall, error: unknown): void {
  const authError = error instanceof WorkerAuthError ? error : error instanceof WorkerRegistryError
    ? new WorkerAuthError(error.message, error.code === 'NOT_FOUND' ? status.NOT_FOUND : status.PERMISSION_DENIED)
    : new WorkerAuthError('Worker control request failed', status.INTERNAL);
  call.emit('error', Object.assign(new Error(authError.message), { code: authError.grpcStatus }));
  call.destroy();
}

export function controlHandler(settings: RegistrationSettings) {
  return (call: StreamCall): void => {
    activeCalls.add(call);
    let connection: ConnectionMetadata | undefined;
    let chain = Promise.resolve();
    let registered = false;
    const onFrame = (frame: WorkerControlFrame) => {
      const processing = chain.then(async () => {
        if (!frame || frame.protocolMajor !== 1) throw new WorkerAuthError('Unsupported protocol major', status.FAILED_PRECONDITION);
        if (!frame.eventId || frame.eventId.length > 128) throw new WorkerAuthError('Control event identity is invalid', status.INVALID_ARGUMENT);
        if (!registered) {
          if (!acceptingRegistrations || !frame.register) throw new WorkerAuthError('First control frame must register', status.FAILED_PRECONDITION);
          if (frame.register.requestId !== frame.eventId) throw new WorkerAuthError('Register request ID must match event ID', status.INVALID_ARGUMENT);
          const cert = authenticatedCertificate(call);
          const ack = await registerWorker(frame.register as Record<string, unknown>, cert, settings, settings.db);
          const registeredConnection: ConnectionMetadata = { workerId: ack.workerId, bootId: ack.bootId, connectionEpoch: BigInt(ack.connectionEpoch), backendInstanceId: ack.backendInstanceId };
          // A registration transaction may finish after the transport or backend
          // has started draining. Persist it as disconnected instead of publishing
          // an in-memory owner for a stream that can no longer receive frames.
          if (call.destroyed || !acceptingRegistrations) {
            await markWorkerStreamDisconnected(registeredConnection, settings.backendInstanceId, settings.db);
            throw new WorkerAuthError('Worker control server is draining', status.UNAVAILABLE);
          }
          connection = registeredConnection;
          const localOwnerKey = `${settings.backendInstanceId}:${ack.workerId}`;
          const previous = owners.get(localOwnerKey);
          owners.set(localOwnerKey, { call, connection: registeredConnection });
          registered = true;
          if (previous && previous.call !== call) previous.call.end();
          call.write({ protocolMajor: 1, commandId: frame.register.requestId ?? '', registered: {
            connection: toWireConnection(registeredConnection), negotiatedMajor: 1,
            negotiatedMinor: 0,
            heartbeatIntervalSeconds: ack.heartbeatIntervalSeconds,
          } });
          return;
        }
        const currentConnection = connection;
        if (!currentConnection) throw new WorkerAuthError('Worker connection is not registered');
        const owner = owners.get(`${currentConnection.backendInstanceId}:${currentConnection.workerId}`);
        if (owner?.call !== call) throw new WorkerAuthError('Worker stream has been fenced', status.PERMISSION_DENIED);
        if (frame.heartbeat) {
          if (frame.heartbeat.requestId !== frame.eventId) throw new WorkerAuthError('Heartbeat request ID must match event ID', status.INVALID_ARGUMENT);
          const requestedConnection = connectionFrom(frame.heartbeat.connection);
          if (!sameConnection(currentConnection, requestedConnection) || requestedConnection.backendInstanceId !== settings.backendInstanceId) throw new WorkerAuthError('Stale worker connection metadata');
          const heartbeatSequence = stringInt(frame.heartbeat.heartbeatSequence, 'heartbeatSequence');
          const renewalSequence = stringInt(frame.heartbeat.renewalSequence, 'renewalSequence');
          const saved = await applyWorkerHeartbeat({ connection: currentConnection, heartbeatSequence, renewalSequence,
            capacity: capacity(frame.heartbeat.capacity), healthy: frame.heartbeat.healthy === true }, settings.backendInstanceId, settings.leaseSeconds, settings.db);
          call.write({ protocolMajor: 1, commandId: frame.heartbeat.requestId ?? '', heartbeatAck: {
            disposition: 'ACCEPTED', connectionEpoch: String(currentConnection.connectionEpoch),
            acceptedHeartbeatSequence: saved.heartbeatSequence, acceptedRenewalSequence: saved.renewalSequence,
            ownerLeaseUntilUnixMs: String(saved.ownerLeaseUntilUnixMs),
          } });
          return;
        }
        if (frame.drain) {
          if (frame.drain.drainId !== frame.eventId) throw new WorkerAuthError('Drain ID must match event ID', status.INVALID_ARGUMENT);
          const requestedConnection = connectionFrom(frame.drain.connection);
          if (!sameConnection(currentConnection, requestedConnection) || !frame.drain.drainId) throw new WorkerAuthError('Drain identity is invalid', status.INVALID_ARGUMENT);
          const saved = await markWorkerDraining(currentConnection, settings.backendInstanceId, settings.db);
          call.write({ protocolMajor: 1, commandId: frame.drain.drainId, drainAck: {
            disposition: 'ACCEPTED', status: 'DRAINING', ownerLeaseUntilUnixMs: String(saved.ownerLeaseUntilUnixMs),
          } });
          return;
        }
        throw new WorkerAuthError('Unsupported control frame', status.INVALID_ARGUMENT);
      });
      chain = processing.catch(error => fail(call, error));
      const tracked = chain;
      pendingFrames.add(tracked);
      void tracked.finally(() => pendingFrames.delete(tracked));
    };
    dataListeners.set(call, onFrame);
    call.on('data', onFrame);
    call.on('error', () => undefined);
    call.on('close', () => {
      activeCalls.delete(call);
      dataListeners.delete(call);
      const closedConnection = connection;
      if (!closedConnection) return;
      const ownerKey = `${closedConnection.backendInstanceId}:${closedConnection.workerId}`;
      const active = owners.get(ownerKey);
      if (active?.call === call) owners.delete(ownerKey);
      const write = markWorkerStreamDisconnected(closedConnection, settings.backendInstanceId, settings.db).catch(() => undefined);
      disconnectWrites.add(write);
      void write.finally(() => disconnectWrites.delete(write));
    });
  };
}

function sameConnection(left: ConnectionMetadata, right: ConnectionMetadata): boolean {
  return left.workerId === right.workerId && left.bootId === right.bootId
    && left.connectionEpoch === right.connectionEpoch && left.backendInstanceId === right.backendInstanceId;
}

export function stopAcceptingWorkerRegistrations(): void { acceptingRegistrations = false; }
export function resetWorkerControlForTests(): void {
  acceptingRegistrations = true;
  owners.clear(); activeCalls.clear(); dataListeners.clear(); pendingFrames.clear(); disconnectWrites.clear();
}
export async function closeWorkerControlStreams(): Promise<void> {
  stopAcceptingWorkerRegistrations();
  const calls = [...activeCalls];
  const closed = calls.map(call => new Promise<void>(resolve => {
    // A destroyed stream can still be waiting to emit its close event, whose
    // handler persists the disconnect in PostgreSQL. Wait for that event too.
    call.once('close', resolve);
    const onFrame = dataListeners.get(call);
    if (onFrame) call.off('data', onFrame);
    call.end();
  }));
  owners.clear();
  await Promise.all(closed);
  await Promise.all([...pendingFrames]);
  await Promise.all([...disconnectWrites]);
}
