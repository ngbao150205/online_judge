export type WorkerControlFrame = {
  protocolMajor?: number;
  eventId?: string;
  register?: {
    workerId?: string; bootId?: string; pool?: string | number; stableHostIdentity?: string; profile?: string;
    protocolMajor?: number; minMinor?: number; maxMinor?: number; capabilities?: string[];
    capacity?: { maxSlots?: number; activeSlots?: number; cpuMillis?: string | number; memoryBytes?: string | number; diskBytes?: string | number };
    requestId?: string;
  };
  heartbeat?: {
    connection?: ConnectionMetadata; heartbeatSequence?: string | number; renewalSequence?: string | number;
    capacity?: WorkerControlFrame['register'] extends { capacity?: infer C } ? C : never;
    healthy?: boolean; requestId?: string;
  };
  drain?: { connection?: ConnectionMetadata; drainId?: string; reasonCode?: string };
};

export type ConnectionMetadata = { workerId: string; bootId: string; connectionEpoch: bigint; backendInstanceId: string };
export type WorkerDbRow = {
  workerId: string; stableHostIdentity: string; pool: string; profile: string; certificateIdentity: string;
  certificateKeyRef: string; certificateFingerprint: string | null; bootId: string | null;
  ownerBackendId: string | null; connectionEpoch: bigint; ownerLeaseUntil: Date | null;
  heartbeatSequence: bigint; renewalSequence: bigint; capabilities: unknown; resourceCapacity: unknown;
  observedCapacity: unknown; observedHealthy: boolean | null;
  status: string; draining: boolean;
};
