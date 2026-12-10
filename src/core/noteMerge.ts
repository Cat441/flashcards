/**
 * Per-field note merge (issue #34, FIREBASE_SYNC_DESIGN.md §11).
 *
 * Notes merge per field, not per record: concurrent edits to different
 * fields (or different cloze fields) both apply; edits to the same field
 * with different values are an explicit conflict, surfaced with both values
 * and never silently overwritten. The merge is computed against a base —
 * the last pushed or pulled snapshot of the note — so "only one side
 * changed" is decidable without a wall clock:
 *
 * - local == remote: take it (no conflict, idempotent).
 * - base == remote: only the local side changed: take local.
 * - base == local: only the remote side changed: take remote.
 * - both changed differently (or no base and they differ): conflict on that
 *   field; keep the local value.
 *
 * Tags are a set, merged the same way per tag (a boolean per tag, so with a
 * base the merge is always decidable: additions union, a removal on one
 * side with no change on the other applies). Without a base, differing tags
 * are conflicts and the local set is kept.
 *
 * `notetypeId` / field-count changes always conflict with any concurrent
 * field edit on the same note: the field indexes no longer mean the same
 * thing, so no field merge is attempted.
 */
import { newUuid, type Note, type SyncConflict } from './types';

export interface NoteMergeBase {
  fields: string[];
  tags: string[];
  rev: number;
}

export interface NoteMergeResult {
  note: Note;
  conflicts: SyncConflict[];
}

function conflictFor(
  note: Note,
  field: string,
  localValue: unknown,
  remoteValue: unknown,
  localDevice: string,
  remoteDevice: string,
  localOccurredAt: number,
  remoteOccurredAt: number,
  now: number,
): SyncConflict {
  return {
    id: newUuid(),
    store: 'notes',
    uid: note.uid,
    field,
    localValue,
    remoteValue,
    localDevice,
    remoteDevice,
    localOccurredAt,
    remoteOccurredAt,
    status: 'open',
    createdAt: now,
  };
}

export function mergeNoteFields(
  local: Note,
  remote: Note,
  base: NoteMergeBase | null,
  opts: { localDevice: string; remoteDevice: string; now: number },
): NoteMergeResult {
  const conflicts: SyncConflict[] = [];
  const { localDevice, remoteDevice, now } = opts;

  // A change of notetype (or field count) redefines every field index: it
  // can never auto-merge with a concurrent field edit.
  if (remote.notetypeId !== local.notetypeId || remote.fields.length !== local.fields.length) {
    const differing = local.fields.some((value, i) => value !== remote.fields[i]);
    if (differing || remote.tags.join('\n') !== local.tags.join('\n')) {
      conflicts.push(
        conflictFor(
          local,
          'notetypeId',
          { notetypeId: local.notetypeId, fieldCount: local.fields.length },
          { notetypeId: remote.notetypeId, fieldCount: remote.fields.length },
          localDevice,
          remoteDevice,
          local.mod,
          remote.mod,
          now,
        ),
      );
    }
    return { note: local, conflicts };
  }

  const fields: string[] = [];
  for (let i = 0; i < local.fields.length; i++) {
    const localValue = local.fields[i];
    const remoteValue = remote.fields[i];
    if (localValue === remoteValue) {
      fields.push(localValue);
      continue;
    }
    const baseValue = base?.fields[i];
    if (base && baseValue === remoteValue) {
      fields.push(localValue);
      continue;
    }
    if (base && baseValue === localValue) {
      fields.push(remoteValue);
      continue;
    }
    conflicts.push(
      conflictFor(local, `fields[${i}]`, localValue, remoteValue, localDevice, remoteDevice, local.mod, remote.mod, now),
    );
    fields.push(localValue);
  }

  let tags: string[];
  if (!base) {
    tags = [...local.tags];
    for (const tag of remote.tags) {
      if (!local.tags.includes(tag)) {
        conflicts.push(
          conflictFor(local, `tags:${tag}`, false, true, localDevice, remoteDevice, local.mod, remote.mod, now),
        );
      }
    }
    for (const tag of local.tags) {
      if (!remote.tags.includes(tag)) {
        conflicts.push(
          conflictFor(local, `tags:${tag}`, true, false, localDevice, remoteDevice, local.mod, remote.mod, now),
        );
      }
    }
  } else {
    const merged = new Set<string>();
    const all = new Set([...base.tags, ...local.tags, ...remote.tags]);
    for (const tag of all) {
      const inBase = base.tags.includes(tag);
      const inLocal = local.tags.includes(tag);
      const inRemote = remote.tags.includes(tag);
      if (inLocal === inRemote) {
        if (inLocal) merged.add(tag);
      } else if (inBase === inRemote) {
        if (inLocal) merged.add(tag);
      } else if (inBase === inLocal) {
        if (inRemote) merged.add(tag);
      }
      // A boolean cannot differ from both sides at once, so every tag
      // resolves above; there is no tag-conflict case with a base.
    }
    tags = [...merged];
    // Keep the originating order where possible: local order first, then
    // remote-only additions in remote order.
    tags.sort((a, b) => {
      const ai = local.tags.includes(a) ? local.tags.indexOf(a) : 1000 + remote.tags.indexOf(a);
      const bi = local.tags.includes(b) ? local.tags.indexOf(b) : 1000 + remote.tags.indexOf(b);
      return ai - bi;
    });
  }

  const merged: Note = { ...local, fields, tags, rev: local.rev, mod: Math.max(local.mod, remote.mod) };
  // A merge that takes any remote value is a new revision; a merge that
  // changes nothing keeps the local revision, so the next pull still sees
  // the remote revision as newer and the conflict is not masked.
  if (JSON.stringify({ fields, tags }) !== JSON.stringify({ fields: local.fields, tags: local.tags })) {
    merged.rev = Math.max(local.rev, remote.rev) + 1;
  }
  return { note: merged, conflicts };
}
