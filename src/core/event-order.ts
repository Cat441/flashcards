export interface DeviceOrderedItem {
  id?: number;
  eventId: string;
  occurredAt?: number;
  deviceId?: string;
  deviceSequence?: number;
}

/** A review event carrying the causal ordering key (FIREBASE_SYNC_DESIGN.md §6.0). */
export interface LamportOrderedItem {
  eventId: string;
  lamport: number;
  deviceId: string;
}

/**
 * Canonical event-log order: (lamport, deviceId, eventId). Total and
 * deterministic across devices without server coordination, and causal: an
 * event created after observing another carries a strictly larger lamport,
 * so it always sorts after it even when wall clocks skew.
 */
export function orderByLamport<T extends LamportOrderedItem>(items: readonly T[]): T[] {
  return [...items].sort(
    (a, b) => a.lamport - b.lamport || a.deviceId.localeCompare(b.deviceId) || a.eventId.localeCompare(b.eventId),
  );
}

function timestamp(item: DeviceOrderedItem): number {
  return item.occurredAt ?? item.id ?? 0;
}

/**
 * Deterministic k-way merge of per-device streams. Still used for revlog
 * rows, which carry no lamport: device sequence is causal within one device
 * and therefore takes priority over wall-clock time within that stream.
 * The review-event log itself orders by Lamport (orderByLamport above).
 */
export function orderByDeviceStream<T extends DeviceOrderedItem>(items: readonly T[]): T[] {
  const streams = new Map<string, T[]>();
  for (const item of items) {
    const key = item.deviceId ?? '';
    const stream = streams.get(key);
    if (stream) stream.push(item);
    else streams.set(key, [item]);
  }

  const heads = [...streams.entries()].map(([deviceId, stream]) => {
    stream.sort((a, b) => {
      if (a.deviceSequence !== undefined && b.deviceSequence !== undefined && a.deviceSequence !== b.deviceSequence) {
        return a.deviceSequence - b.deviceSequence;
      }
      return timestamp(a) - timestamp(b) || a.eventId.localeCompare(b.eventId);
    });
    return { deviceId, stream, index: 0 };
  });

  const ordered: T[] = [];
  while (heads.length) {
    heads.sort((a, b) => {
      const x = a.stream[a.index];
      const y = b.stream[b.index];
      return (
        timestamp(x) - timestamp(y) ||
        a.deviceId.localeCompare(b.deviceId) ||
        (x.deviceSequence ?? 0) - (y.deviceSequence ?? 0) ||
        x.eventId.localeCompare(y.eventId)
      );
    });
    const head = heads[0];
    ordered.push(head.stream[head.index++]);
    if (head.index >= head.stream.length) heads.shift();
  }
  return ordered;
}
