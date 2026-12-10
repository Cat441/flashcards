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
> the rules tests from issue #35 before calling this done. The security
> rules themselves (`firestore.rules`, issue #35) are tested against the
> Firestore emulator in `tests/firestore-rules.test.ts` — that proves the
> rules as written, not that they are deployed: deploying them is a
> console-side step after project creation (see "Security rules" below),
> and account deletion against real Firestore is likewise unverified
> until then.

## Layout

```
users/{uid}/
  events/{eventId}        ReviewEvent / ManualEvent, append-only in sync (never updated; the owner may delete their own docs as part of account deletion)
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

What the user sees on quota exhaustion (issue #35): an in-flow note below
the deck list ("Sync is paused: the shared free quota is used up for
today. Your reviews are saved on this device and will sync tomorrow."),
plus the Sync row in Settings ("Sync paused — shared quota used up").
The note follows the storage-note pattern: in flow, said once, never an
overlay banner (#107). Reviews made during the outage are kept in the
local outbox and sync after the hourly probe succeeds — delayed sync,
never data loss (`tests/firestore-sync.test.ts`: reviews made during a
quota outage land exactly once after the probe).

## Security rules (issue #35)

`firestore.rules` at the repo root is the access boundary for synced
data. Client-side checks in the transport (create-only via the §3
pre-check, no overwrites) are not a boundary — any client can be
bypassed — so the rules are what keep one user's documents away from
every other user:

- Everything lives under `users/{uid}/`, and every rule requires
  `request.auth.uid == uid`. Unauthenticated access is denied outright.
- Events are append-only in sync: create with a valid wire shape
  (`v` 1–3, `kind` review/manual, `eventId` equal to the doc id,
  `deviceId`, `deviceSequence` ≥ 1, `lamport` ≥ 1, `baseHash`,
  `eventHash`); no update. The owner may delete their own event docs,
  only as part of account deletion (see below): that weakens
  append-only for the owner alone — an owner can delete their own
  history — while per-user isolation still holds, since the rule
  requires `request.auth.uid == uid` and no other user gains anything.
  Sync itself never deletes an event.
- Record docs (cards, notes, notetypes, decks, configs) are upserts
  whose `uid` must equal the doc id and whose `v` is a schema version;
  the owner may delete them (tombstoning deletes the doc).
- `settings/settings` is the only settings doc. Sync never deletes it,
  but the owner may delete it as part of account deletion.
- Tombstones allow create and compaction deletes; an update is allowed
  only when the sole differing field is `receivedAt`, which the
  transport stamps with `serverTimestamp()` on every write — a retried
  tombstone write is therefore an identical rewrite, and any other
  rewrite is denied.
- Counters accept absolute values (`day` equal to the doc id,
  non-negative counts). Sync never deletes a counter, but the owner may
  delete one as part of account deletion.
- Nothing else is readable or writable: there is no rule for
  `meta/sync`, `devices`, `conflicts`, or `mediaMeta`, because the
  transport writes none of them, and the catch-all denies them.

Tests: `tests/firestore-rules.test.ts` runs the rules against the
Firestore emulator (`npm run test:rules`; CI `rules` job, Node 24 —
the rules library needs it). Deploy after project creation, from the
repo root: `firebase deploy --only firestore:rules` (indexes ship
alongside: `firebase deploy --only firestore:indexes`). Until the
rules are deployed, the transport relies on client-side checks only —
do not treat that as an access boundary.

## Account deletion (issue #35)

Settings → Account → Delete account removes the account in three
stages (`AccountSession.deleteAccount()`):

1. Stop sync, then delete the user's Firestore subtree — all nine
   collections, paged and deleted in batches
   (`FirestoreSyncClient.deleteAccountData()`), repeating the sweep
   until a pass finds nothing so a sync run already in flight cannot
   leave resurrected docs behind. The rules allow the owner to delete
   a doc in every one of the nine collections, so this stage can
   complete against real Firestore; without that, the first non-empty
   events/settings/counters batch would fail with permission-denied
   and the account could never be deleted.
2. Delete the Firebase Auth user. Firebase requires a recent sign-in
   for this; an old session fails with a plain-language prompt to sign
   in again first.
3. Close and delete the account's local IndexedDB database
   (`anki-web-{uid-hash}`), drop the account from the device's
   known-accounts list, and show the sign-in screen.

A failure in stage 1 or 2 aborts with the account signed in and its
local data intact, and sync restarts so the user can retry. The one
asymmetry: a stage-2 failure happens after the subtree is already
gone, so the retry after re-signing-in finds an empty subtree and
proceeds. A failure in stage 3 still ends signed-out (the account is
gone remotely); the local database is orphaned but unreachable, keyed
as it is by the deleted account's UID, and the error is reported.
Deleting an account never touches the legacy local-only database or
any other account's data. Deletion is a rare, user-initiated op: a
5,000-card account costs on the order of 15,000 reads and 15,000
deletes — nearly a day's delete quota.

## Registration pause (issue #35)

Admission control only, and the honest version of it: pausing new
registrations caps the user count, but it is **not** full protection.
If the existing users' combined usage exceeds the shared Spark quota,
Firestore still shuts off for the rest of the day for everyone —
including existing users. Nothing in the app can prevent that; there
is no per-user quota in Firestore and no server to enforce one.

Runbook for the owner (console-side; the app has no admin role):

- Watch usage in the Firebase console (Firestore usage tab) daily
  once the app is live. At roughly 80% of the daily write quota,
  pause new registrations: in Authentication → Sign-in method, turn
  off the Email/Password provider. That blocks new email sign-ups —
  and email sign-ins too, since Firebase has no sign-up-only switch;
  say so to users rather than pretending otherwise. Google sign-in
  cannot be paused separately from Google sign-up either; disabling
  the Google provider blocks both.
- Re-enable the provider the next day once usage has reset, or sooner
  if the spike was a one-off (e.g. several new-device initial syncs).
- If the quota is exhausted despite the pause, there is nothing to do
  but wait for the daily reset: the app degrades to local-only with
  the hourly probe (see "Backoff and quota" above). The only lasting
  remedies are fewer users, less syncing, or Blaze — and Blaze is
  ruled out.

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

Also verified: `tests/firestore-rules.test.ts` (Firestore emulator, CI
`rules` job) proves user A cannot read or write user B's documents in
any collection, events are append-only in sync (owner delete allowed
only for account deletion, and proved for all nine collections by a
dedicated test), tombstone rewrites are identical-only, and unused
collections are denied;
`tests/account-deletion.test.ts` proves subtree deletion (count and
completeness), the staged `deleteAccount()` flow and its abort paths
against a fake backend; `tests/firestore-sync.test.ts` proves reviews
made during a quota outage are kept locally and land exactly once
after the hourly probe; `tests/quota-banner.test.ts` proves the deck
list shows the quota note only while sync is paused for quota.

Not verified: anything against live Firestore (no project) — including
deploying `firestore.rules`, deleting an account against real
Firestore, and the two-device test against real Firestore, which is
the acceptance gate for closing #34. Also not verified: the Firestore
SDK's `serverTimestamp` dispersion against the 5-minute lookback
assumption, and real-device behaviour (iOS eviction, quota handling
on a real phone).
