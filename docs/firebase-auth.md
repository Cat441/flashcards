# Firebase Auth

Sign-in for the app (issue #33, Phase 4 step 2). Firebase Auth gives each
account its own collection on the device; Firestore sync is a separate step
(issue #34) and is not part of this document.

## Status

The app is configured with the Firebase project for this app
(`flashcards-ab977`, Spark / no-cost plan, no billing): Auth is verified
live (issue #33) and the deployed app offers sign-in. The config is supplied
as `VITE_FIREBASE_*` build-time environment variables via GitHub Actions
secrets (below). Do not commit config values to the repo.

## Creating the Firebase project (done 2026-12-11; kept as a record for forks)

1. In the [Firebase console](https://console.firebase.google.com/), create a
   new project (Spark / no-cost plan; do **not** enable billing — Blaze is
   out of scope and Storage stays unused).
2. Enable Auth providers: **Email/Password** and **Google**.
3. Register a Web app in the project and copy its config values.
4. Supply them as build-time environment variables (see below). Do not
   commit them to the repo.

Do not reuse another app's Firebase project (for example the RSS Reader's):
its Auth users and Firestore rules belong to that app.

## Configuration

The app reads these Vite variables at build time:

| Variable | Required | Value |
|---|---|---|
| `VITE_FIREBASE_API_KEY` | yes | Web app `apiKey` |
| `VITE_FIREBASE_AUTH_DOMAIN` | yes | Web app `authDomain` |
| `VITE_FIREBASE_PROJECT_ID` | yes | Web app `projectId` |
| `VITE_FIREBASE_APP_ID` | yes | Web app `appId` |
| `VITE_FIREBASE_STORAGE_BUCKET` | no | Web app `storageBucket` |
| `VITE_FIREBASE_MESSAGING_SENDER_ID` | no | Web app `messagingSenderId` |

For local development, put them in a gitignored `.env` file at the repo
root. For the GitHub Pages deploy, set them as GitHub Actions secrets and
pass them as environment variables to the build step. When any required
variable is missing the app reports itself unconfigured and runs local-only;
no Firebase code is loaded in that mode.

These values are public client identifiers, not secrets. The project's
security rests on Auth and (from issue #35) Firestore rules, not on hiding
the config.

## How accounts work

- **Sign-in methods:** email/password (sign-in and account creation) and
  Google. Google uses the redirect flow, not a popup, because popups are
  unreliable in an installed iOS PWA.
- **Per-account storage:** each account gets its own IndexedDB database,
  `anki-web-{sha256(uid)[:16]}`. The raw UID never appears in storage
  metadata. Two accounts on one device keep fully separate collections.
- **Sign-out:** stops any in-flight sync, flushes pending writes, drops the
  in-memory collection, and closes the account database before showing the
  sign-in screen. The signed-out account's data stays in its database and
  is re-opened on the next sign-in. If the flush fails, sign-out aborts
  rather than discarding unflushed changes.
- **Local-only mode:** "Continue without an account" uses the legacy
  `anki-web` database, exactly as before Auth existed.
- **Known accounts:** the device remembers which accounts have signed in
  (email + UID, in the device-level `anki-web-meta` database) so the
  sign-in screen can offer them for quick re-entry.

## What happens to the pre-auth local collection

On the **first** sign-in on a device, the rows in the legacy `anki-web`
database are copied into the new account's database, once. The legacy
database is left untouched as a backup and is never deleted by sign-in or
sign-out.

After that first sign-in, local-only mode is a separate collection: decks
added while signed out stay in the legacy database and do not move into
any account. The first account to sign in claims the pre-auth collection,
even if it was empty at the time. Export a backup before signing in if the
local collection matters to you.

## Deleting your account

Settings → Account → Delete account permanently deletes the account:
the Firestore subtree (all nine collections), the Firebase Auth user,
and this device's copy of the collection, in that order. Details and
the abort behaviour are in `docs/firebase-sync.md` ("Account
deletion"). Two things to know before tapping it:

- Firebase requires a recent sign-in to delete a user. If the session
  is old, deletion stops with a prompt to sign in again first; nothing
  is deleted until then, except that the Firestore subtree is already
  gone by that point — the retry after re-signing-in finds an empty
  subtree and proceeds.
- Export a backup first if the cards matter: deletion is final, and
  the local-only database is not a copy of the account's collection.

Erasing local data in Settings is different: it clears only the
signed-in account's local database on this device and leaves the
account and its synced data alone.

## Pausing new registrations

The Spark quota is shared across all users, so the owner can pause
new registrations when usage nears the daily cap — admission control
only, not full protection (see `docs/firebase-sync.md`,
"Registration pause"). The mechanism is console-side: in
Authentication → Sign-in method, turn off the Email/Password provider
(and Google, if needed). Firebase has no sign-up-only switch, so
turning a provider off blocks sign-ins with that method too; say so
to users rather than pretending otherwise. Re-enable the provider
once usage has reset.

## What Auth does not do yet

- No sync between devices (issue #34, Firestore transport).
- Firestore security rules exist (`firestore.rules`, issue #35) and are
  tested against the emulator, but they are not deployed anywhere yet:
  deploying them is a console-side step after project creation (see
  `docs/firebase-sync.md`, "Security rules"). Auth alone does not
  protect any server data until the rules are live.
- The device identifier used for review-event ordering lives in each
  account's database rather than the device-level store, so two accounts on
  one device have distinct device identities. That is harmless for event
  ordering (events never cross accounts) and is recorded here rather than
  silently assumed.

## Testing

`tests/auth-accounts.test.ts` covers the account lifecycle with a fake
provider (two accounts keep separate collections, sign-out teardown,
legacy migration, per-account wipe, failed-flush abort, local-only mode)
and the mid-sync sign-out discard in `SyncClient`. `tests/device-meta.test.ts`
covers the device-level store, and `tests/auth-screen.test.ts` covers the
sign-in form's validation. `tests/account-deletion.test.ts` covers the
deletion flow end to end with a fake auth provider and a fake Firestore
backend (subtree deletion, Auth user deletion, local database deletion,
known-account removal, and the abort paths). Live Firebase sign-in cannot
be tested until the project above exists; verify it in the browser once configured.
