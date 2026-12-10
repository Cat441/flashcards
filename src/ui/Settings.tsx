import { useEffect, useState } from 'preact/hooks';
import { col, navigate, refreshStorageStatus, toast, useCol, useSession, useStorageStatus, applyTheme } from './state';
import { session } from './session';
import { friendlyAuthError } from '../core/auth';
import { NavBar, NumberRow, Row, SelectRow, SwitchRow, confirm } from './components';
import type { GestureAction, Settings as S } from '../core/types';
import { DEFAULT_CONFIG_ID } from '../core/collection';
import { formatBytes } from '../core/storage';
import { reloadServerContent, syncClient, useSyncStatus } from './sync';

function AccountGroup() {
  const snap = useSession();
  const [busy, setBusy] = useState(false);
  if (snap.status === 'loading' || snap.status === 'signed-out') return null;
  if (snap.status === 'signed-in') {
    return (
      <>
        <div class="group-title">Account</div>
        <div class="group">
          <Row sub="Your decks on this device belong to this account. Another account on the same device keeps a separate collection.">
            Signed in as {snap.user?.email ?? 'your account'}
          </Row>
          <Row
            onClick={async () => {
              if (busy) return;
              setBusy(true);
              try {
                await session.signOut();
              } catch (e) {
                toast(friendlyAuthError(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            <span style="color:var(--danger)">{busy ? 'Signing out…' : 'Sign out'}</span>
          </Row>
          <Row
            onClick={async () => {
              if (busy) return;
              if (
                !(await confirm(
                  'Delete your account?',
                  'This permanently deletes your account, your synced data on the server, and this device\'s copy of your collection. Export a backup first if you want to keep your cards.',
                  'Delete account',
                  true,
                ))
              )
                return;
              setBusy(true);
              try {
                await session.deleteAccount();
                toast('Account deleted');
              } catch (e) {
                toast(friendlyAuthError(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            <span style="color:var(--danger)">{busy ? 'Deleting…' : 'Delete account'}</span>
          </Row>
        </div>
      </>
    );
  }
  return (
    <>
      <div class="group-title">Account</div>
      <div class="group">
        {session.authConfigured ? (
          <>
            <Row sub="Sign in to keep a separate collection for your account on this device.">
              Not signed in
            </Row>
            <Row
              onClick={async () => {
                if (busy) return;
                setBusy(true);
                try {
                  await session.showAuthScreen();
                } catch (e) {
                  toast(friendlyAuthError(e));
                } finally {
                  setBusy(false);
                }
              }}
            >
              <span style="color:var(--accent)">Sign in</span>
            </Row>
          </>
        ) : (
          <Row sub="Your decks stay only in this browser. Sign-in is not set up for this install yet.">
            Not signed in
          </Row>
        )}
      </div>
    </>
  );
}

function StorageGroup() {
  const { status } = useStorageStatus();
  useEffect(() => void refreshStorageStatus(), []);
  if (!status) return null;
  const used = status.usage !== undefined ? formatBytes(status.usage) : null;
  const quota = status.quota !== undefined ? formatBytes(status.quota) : null;
  return (
    <>
      <div class="group-title">Storage</div>
      <div class="group">
        <Row
          sub={
            status.persisted
              ? 'Persistent storage is granted. Automatic eviction is restricted, but you can still clear site data or uninstall the app.'
              : undefined
          }
          value={used && quota ? `${used} of ${quota}` : used ?? undefined}
        >
          {used || quota ? 'Storage used' : 'Storage usage unavailable'}
        </Row>
      </div>
    </>
  );
}

function SyncGroup() {
  const st = useSyncStatus();
  if (st.state === 'disabled') {
    return (
      <>
        <div class="group-title">Sync</div>
        <div class="group">
          <Row sub="Served without the sync API (static hosting or local dev).">Local only</Row>
        </div>
      </>
    );
  }
  const label: Record<string, string> = {
    idle: 'Up to date',
    syncing: 'Syncing…',
    offline: 'Offline — changes are kept and sent later',
    auth: 'Sign-in required',
    error: 'Sync error',
    quota: 'Sync paused — shared quota used up',
  };
  return (
    <>
      <div class="group-title">Sync</div>
      <div class="group">
        <Row
          sub={[st.email, st.lastSync ? `last sync ${new Date(st.lastSync).toLocaleTimeString()}` : '', st.message].filter(Boolean).join(' · ')}
          value={col.pendingSyncCount() ? `${col.pendingSyncCount()} pending` : undefined}
        >
          {label[st.state]}
        </Row>
        <Row onClick={() => (st.state === 'auth' ? location.reload() : void syncClient.sync())}>
          <span style="color:var(--accent)">{st.state === 'auth' ? 'Sign in again' : 'Sync now'}</span>
        </Row>
        {syncClient.kind === 'worker' && (
          <Row onClick={() => void reloadServerContent()}>
            <span style="color:var(--accent)">Reload deck content from server</span>
          </Row>
        )}
      </div>
      <p class="group-footer">Reviews, scheduling, flags, deck options and settings sync to your account.{syncClient.kind === 'worker' ? ' Card content comes from the server database.' : ' Card content syncs through Firestore.'}</p>
    </>
  );
}

const GESTURES: { label: string; value: GestureAction }[] = [
  { label: 'Nothing', value: 'none' },
  { label: 'Show answer', value: 'showAnswer' },
  { label: 'Again', value: 'again' },
  { label: 'Hard', value: 'hard' },
  { label: 'Good', value: 'good' },
  { label: 'Easy', value: 'easy' },
  { label: 'Undo', value: 'undo' },
  { label: 'Bury card', value: 'bury' },
  { label: 'Suspend card', value: 'suspend' },
  { label: 'Mark note', value: 'mark' },
  { label: 'Flag', value: 'flag' },
  { label: 'Edit note', value: 'edit' },
  { label: 'Card info', value: 'info' },
  { label: 'Replay audio', value: 'replay' },
];

export function SettingsScreen(props: { onShowTutorial: () => void }) {
  useCol();
  const s = col.settings;
  const set = (patch: Partial<S>) => {
    col.saveSettings(patch);
    applyTheme();
  };
  const zone = (which: 'tapQuestion' | 'tapAnswer', side: 'left' | 'center' | 'right', label: string) => (
    <SelectRow label={label} value={s[which][side]} options={GESTURES} onChange={(v) => set({ [which]: { ...s[which], [side]: v } })} />
  );
  const swipe = (dir: 'left' | 'right' | 'up' | 'down', label: string) => (
    <SelectRow label={label} value={s.swipe[dir]} options={GESTURES} onChange={(v) => set({ swipe: { ...s.swipe, [dir]: v } })} />
  );
  const advanced = !s.simpleMode;
  const defConf = col.configs.get(DEFAULT_CONFIG_ID);

  return (
    <div class="screen">
      <NavBar title="Settings" />
      <div class="content">
        <div class="group-title">Mode</div>
        <div class="group">
          <SwitchRow
            label="Advanced"
            sub="Show all settings: scheduler, deck presets, gestures, note types, and more"
            checked={advanced}
            onChange={(v) => set({ simpleMode: !v })}
          />
        </div>

        {s.simpleMode && (
          <>
            <div class="group-title">Study tips</div>
            <div class="group">
              <div class="row static">
                <div class="grow">Study a little every day.</div>
              </div>
              <div class="row static">
                <div class="grow">Do due reviews before new cards.</div>
              </div>
              <div class="row static">
                <div class="grow">Keep each card to one fact.</div>
              </div>
              <div class="row static">
                <div class="grow">Grade honestly: Good is the go-to, Again is for forgotten cards.</div>
              </div>
            </div>
          </>
        )}

        <SyncGroup />
        <AccountGroup />
        <StorageGroup />

        {defConf && (
          <>
            <div class="group-title">Study</div>
            <div class="group">
              <SwitchRow
                label="Play audio automatically"
                sub="Speak each card as it appears."
                checked={s.autoplayAudio ?? false}
                onChange={(autoplayAudio) => set({ autoplayAudio })}
              />
              {s.simpleMode && (
                <NumberRow
                  label="New cards per day"
                  sub={`About ${defConf.newPerDay * 10} reviews a day. Applies to the Default preset.`}
                  value={defConf.newPerDay}
                  min={0}
                  max={100}
                  onChange={(newPerDay) => col.saveConfig({ ...defConf, newPerDay })}
                />
              )}
            </div>
          </>
        )}

        <div class="group-title">Appearance</div>
        <div class="group">
          <SelectRow
            label="Theme"
            value={s.theme}
            options={[
              { label: 'System', value: 'system' },
              { label: 'Light', value: 'light' },
              { label: 'Dark', value: 'dark' },
            ]}
            onChange={(theme) => set({ theme })}
          />
          <SelectRow
            label="Card font size"
            value={s.fontScale}
            options={[0.8, 0.9, 1, 1.1, 1.25, 1.4, 1.6, 1.8].map((v) => ({ label: `${Math.round(v * 100)}%`, value: v }))}
            onChange={(fontScale) => set({ fontScale })}
          />
        </div>

        {advanced && (
          <>
            <div class="group-title">Review</div>
        <div class="group">
          <SelectRow
            label="Scheduler"
            sub={s.scheduler === 'fsrs' ? 'FSRS-6: intervals from a memory model and your desired retention' : 'SM-2: Anki’s legacy ease-factor algorithm'}
            value={s.scheduler}
            options={[
              { label: 'FSRS', value: 'fsrs' },
              { label: 'SM-2 (legacy)', value: 'sm2' },
            ]}
            onChange={(scheduler) => set({ scheduler })}
          />
          <SwitchRow label="Show next interval on buttons" checked={s.showIntervals} onChange={(showIntervals) => set({ showIntervals })} />
          <SwitchRow label="Show remaining card count" checked={s.showRemaining} onChange={(showRemaining) => set({ showRemaining })} />
          <SwitchRow
            label="Interval fuzz"
            sub="Randomize review intervals slightly so cards added together spread out"
            checked={s.fuzz}
            onChange={(fuzz) => set({ fuzz })}
          />
          <NumberRow label="Next day starts at (hour)" value={s.rolloverHour} min={0} max={23} onChange={(rolloverHour) => set({ rolloverHour })} />
          <NumberRow label="Learn ahead limit (minutes)" value={s.learnAheadMins} min={0} max={120} onChange={(learnAheadMins) => set({ learnAheadMins })} />
          <SwitchRow
            label="New cards ignore review limit"
            checked={s.newIgnoresReviewLimit}
            onChange={(newIgnoresReviewLimit) => set({ newIgnoresReviewLimit })}
          />
        </div>
        <p class="group-footer">Daily limits, learning steps and desired retention live in each deck's options preset.</p>

        <div class="group-title">Tap zones — question side</div>
        <div class="group">
          {zone('tapQuestion', 'left', 'Left')}
          {zone('tapQuestion', 'center', 'Center')}
          {zone('tapQuestion', 'right', 'Right')}
        </div>
        <div class="group-title">Tap zones — answer side</div>
        <div class="group">
          {zone('tapAnswer', 'left', 'Left')}
          {zone('tapAnswer', 'center', 'Center')}
          {zone('tapAnswer', 'right', 'Right')}
        </div>
        <div class="group-title">Swipe gestures</div>
        <div class="group">
          {swipe('left', 'Swipe left')}
          {swipe('right', 'Swipe right')}
          {swipe('up', 'Swipe up')}
          {swipe('down', 'Swipe down')}
        </div>
        <p class="group-footer">Swiping before the answer is shown reveals it. Vertical swipes only work when the card doesn't scroll.</p>
          </>
        )}

        <div class="group-title">Collection</div>
        <div class="group">
          {advanced && <Row href="#/presets" chevron>Deck option presets</Row>}
          <Row href="#/tags" chevron>Tags</Row>
          {advanced && <Row href="#/notetypes" chevron>Note types</Row>}
          <Row href="#/import" chevron>Import / export / backup</Row>
          {advanced && <Row href="#/help/shortcuts" chevron>Keyboard shortcuts</Row>}
          <Row onClick={() => props.onShowTutorial()} sub="Walk through the basics again">
            Show tutorial
          </Row>
        </div>

        <div class="group">
          <button
            class="row"
            style="color:var(--danger)"
            onClick={async () => {
              const synced = syncClient.status.state !== 'disabled';
              const msg = synced
                ? 'Local data in this browser will be erased. Synced data stays on the server and is downloaded again on next sync.'
                : 'All decks, cards, review history and media in this browser will be erased. Export a backup first if you want to keep them.';
              if (!(await confirm('Erase local data?', msg, 'Erase', true))) return;
              await col.wipe();
              applyTheme();
              toast('Collection erased');
              navigate('', true);
              if (synced) location.reload();
            }}
          >
            Erase local data
          </button>
        </div>
        <div class="group-title">Legal</div>
        <div class="group">
          <div class="row static">
            <div class="grow">
              <div>Copyright © 2026 Steven Farless</div>
              <div class="muted" style="font-size:12px">This application is provided without warranty. You may copy, modify, and convey GPL-licensed portions under the GNU GPL v3.0 terms. The license is linked below.</div>
              <div class="muted" style="font-size:12px">Anki is a trademark of Ankitects Pty Ltd. This independent project is not affiliated with or endorsed by Ankitects.</div>
            </div>
          </div>
          <Row href="https://github.com/stevenfarless/flashcards/blob/main/LICENSE" chevron>GNU GPL v3.0 license</Row>
          <Row href="https://github.com/stevenfarless/flashcards/blob/main/THIRD_PARTY_NOTICES.md" chevron>Third-party notices and licenses</Row>
        </div>
        <p class="center muted" style="font-size:13px">
          {col.cards.size} cards · {col.notes.size} notes · {col.revlog.size} reviews
          <br />
          Open source ·{' '}
          <a href="https://github.com/stevenfarless/flashcards" target="_blank" rel="noopener">
            GitHub
          </a>
        </p>
      </div>
    </div>
  );
}

export function ShortcutsHelp() {
  const rows: [string, string][] = [
    ['Space / Enter', 'Show answer'],
    ['1 2 3 4', 'Again / Hard / Good / Easy'],
    ['u, z, Ctrl+Z', 'Undo'],
    ['e', 'Edit note'],
    ['i', 'Card info'],
    ['-', 'Bury card'],
    ['=', 'Bury note'],
    ['@', 'Suspend card'],
    ['!', 'Suspend note'],
    ['*', 'Mark note'],
    ['Ctrl+1 … Ctrl+7', 'Toggle flag colour (Ctrl+0 removes)'],
    ['r', 'Replay audio'],
    ['Esc', 'Leave study'],
    ['Ctrl+Enter', 'Add / save in the editor'],
    ['Ctrl+Shift+C', 'Cloze deletion in the editor'],
  ];
  return (
    <div class="screen">
      <NavBar title="Keyboard Shortcuts" backTo="settings" />
      <div class="content">
        <div class="group">
          {rows.map(([k, v]) => (
            <div class="row static">
              <div class="grow">{v}</div>
              <span class="kbd">{k}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
