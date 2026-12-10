# Firestore sync transport (issue #34)

IndexedDB stays the local source of truth with a durable outbox; Firestore
is transport only. There is no `FirestorePersistence` implementation.
Companion spec: `FIREBASE_SYNC_DESIGN.md` rev 2 (§§1-11, §13, §14) and test
plan `SYNC_TEST_PLAN.md` are the design-time documents behind this
transport; they are not committed to this repo. This file summarises the
implemented behaviour, and `tests/firestore-sync.test.ts` is the
executable form of the test plan.

> **Real-Firestore verification is pending: no Firebase project exists for
> this app yet.** The only Firebase project on record is the RSS Reader's
> `rss-reader-8a16d`, which must not be reused. Until the owner creates a
> project for this app, enables Email/Password + Google Auth, and supplies
> `VITE_FIREBASE_*` via GitHub Actions secrets (see `docs/firebase-auth.md`),
> the app runs local-only and no Firestore code path executes in production.
> Everything below marked "verified" was verified against the in-memory fake
> backend in `tests/firestore-sync.test.ts`, not against live Firestore.
> The real SDK backend (`RealFirestoreBackend` in
> `src/sync/firestoreBackend.ts`) is untested against a live project: after
> project creation, run the two-device scenario against real Firestore and
> the rules tests from issue #35 before calling this done.

## Layout

```
users/{uid}/
  events/{eventId}        ReviewEvent / ManualEvent, append-only, never updated
  cards/{cardUid}         Derived card cache (from the event log)
  notes/{noteUid}         Note doc (rev-ordered, per-field merge on pull)
  notetypes/{uid}         Notetype doc
  decks/{deckUid}         Deck doc WITHOUT embedded today counters
  configs/{configUid}     DeckConfig doc
  settings/settings       Settings singleton (whole-doc LWW)
  tombstones/{store}:{uid} 90-day deletion records
  counters/{YYYY-MM-DD}   Derived absolute daily totals (cache, best-effort)
```

Document ids are deterministic: the event id / entity uid. Writes use
`set()`, never `add()`.

## How a sync runs (`FirestoreSyncClient`, `src/sync/firestoreTransport.ts`)

1. **Snapshot guard** (only when the last successful sync is over 90 days
   old): full re-pull of every record collection first, so a stale local
   copy cannot resurrect a delete whose tombstone was compacted. Local
   entities absent from the snapshot and absent from the tombstone set are
   removed locally and never re-pushed.
2. **Push events** in batches of 100, in `deviceSequence` order. Acks are
   per event: only `accepted` or `already-applied` events leave the outbox
   (`markEventsAcked`). A batch failure is treated as unknown-outcome and
   resolved by a `getAll` pre-check: already-written identical payloads are
   acked `already-applied`, missing docs are retried, and a differing
   payload under the same event id quarantines the op (never overwritten,
   never retried, surfaced in the console and in sync state).
3. **Push records** coalesced from the sync journal (latest state only).
   Record writes are upserts of identical bytes, so a retried batch is safe
   without a pre-check. Deletions delete the doc and write a tombstone.
   Deck docs carry no `today` field: counters are derived from the event
   log. Revlog rows are not pushed as records; their events are the
   transport and replay materialises the rows.
4. **Pull** per collection in order (events, cards, notes, decks, configs,
   notetypes, tombstones, settings), 500-row pages ordered by
   `(receivedAt, eventId)` with a 5-minute lookback overlap. The lookback
   applies to the resume page only; later pages resume exactly after the
   previous page's last doc, so a window holding 500+ docs cannot
   re-deliver the same first page forever. Each
   collection's cursor is persisted only after its page is applied *and*
   flushed. Events replay through `applyReviewEvents` (Lamport order,
   deterministic re-derivation); a corrupt event is skipped alone and
   remembered, never wedging the page. Cards apply only when the row is
   missing and no delete event is in the log — the event log is
   authoritative for live cards. Notes merge per field (below). Other
   records order by `(rev, updatedBy)`, never by wall clock.
5. **Daily counter** (best-effort, outside event batches): absolute
   `newDone`/`revDone` derived from today's review events, with a
   counted-through marker. A retry sends the same values for the same log
   prefix; a counter from a shorter prefix is never written; a failed
   write is skipped (the log is authoritative). Once a day the stored
   counter is read back and repaired if it disagrees with the log.
6. **Gap sweep**: the per-device completeness vector records missing
   `deviceSequence` values; the sweep fetches them by device with the
   `(deviceId, deviceSequence)` composite index (`firestore.indexes.json`
   at the repo root — deploy it with
   `firebase deploy --only firestore:indexes` before the gap fill works
   on a real project; without the index the query fails with
   `failed-precondition` instead of silently returning a partial
   sample), paging the device's log 500 docs at a time in sequence order
   until every wanted sequence is found. A gap older
   than 7 days is declared lost and replay proceeds without it. Cards
   whose derived state may be affected are flagged `syncPending` until
   the gap fills or is declared lost.
7. **Daily full sweep**: re-pulls the last 24 h of every collection so
   late events from unseen devices are caught.

## Backoff and quota

Sync-loop backoff (§5): base 1s, x2, cap 60s, full jitter, reset on any
successful sync, in-memory only. Retried: `unavailable`,
`deadline-exceeded`, `aborted`, network errors, 429/503. Never retried:
`permission-denied`, `unauthenticated`, `invalid-argument`,
`failed-precondition`. `resource-exhausted` (quota) stops the loop, shows
the quota status, and probes hourly: on Spark the quota is shared across
all users, so a quota-exhausted day is a service outage for everyone and
local data simply waits.

## Conflicts

Note edits merge per field against the last pushed/pulled base
(`src/core/noteMerge.ts`). Disjoint field edits both apply; a tag added
on one side and untouched on the other applies; the same field edited
differently on both sides is recorded as a `SyncConflict` (both values,
kept local) in the account's IndexedDB meta. There is no resolution UI
yet: conflicts are listed via `FirestoreSyncClient.getConflicts()` and
must be resolved by a follow-up before they accumulate silently. A
notetype / field-count change concurrent with any field edit always
conflicts. Non-note records order deterministically by `(rev, updatedBy)`;
the §11 `headHash` transaction protocol is future work, not silent
wall-clock LWW.

## Session wiring

`AccountSession.replace()` creates a `FirestoreSyncClient` for a signed-in
account when Firebase is configured, and the Worker `SyncClient`
otherwise. `startServerSync()` (`src/ui/sync.ts`) registers the same
timers/listeners for both; for Firestore it skips the Worker content load.
A generation counter closes the stop-start-stop race: a start whose
identity check is still in flight is superseded by a stop or a second
start and registers nothing.

## What is verified (fake transport) and what is not

Verified in `tests/firestore-sync.test.ts` (in-memory fake backend with
controllable faults): two-devices-offline convergence to identical state
and identical revlog (both delivery orders), clock-skew Lamport ordering,
duplicate-delivery idempotence, lost-response retry via pre-check
(`already-applied`, no duplicates, `receivedAt` unchanged), never-sent
retry (no pre-check), validation-failure batch (nothing acked),
backoff delay shape and cap, quota status + hourly probe, cursor resume
after a mid-pull kill, 5-minute lookback late delivery, gap detection +
fill + 7-day loss, delete-vs-concurrent-review convergence with
tombstone and no resurrection, per-field note merge and same-field
conflict recording, counter retry (no double count) and corrupted-counter
repair, snapshot guard after 91 days offline, and the
start/stop/start race in `startServerSync`.

Not verified: anything against live Firestore (no project), security
rules (issue #35), the Firestore SDK's `serverTimestamp` dispersion
against the 5-minute lookback assumption, and real-device behaviour
(iOS eviction, quota handling on a real phone). The two-device test
against real Firestore is the acceptance gate for closing #34.
