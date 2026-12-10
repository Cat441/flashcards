export interface DeviceOrderedItem {
  id?: number;
  eventId: string;
  occurredAt?: number;
  deviceId?: string;
  deviceSequence?: number;
}

function timestamp(item: DeviceOrderedItem): number {
  return item.occurredAt ?? item.id ?? 0;
}

/**
 * Deterministic k-way merge of per-device streams.
 *
 * Device sequence is causal within one device and therefore takes priority
 * over wall-clock time within that stream. The available stream heads are
 * merged by timestamp, device ID, sequence, and event ID.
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
