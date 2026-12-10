import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { applyTheme, col, downloadFile, navigate, refreshStorageStatus, toast, useCol, useSession, useStorageStatus } from './state';
import { session } from './session';
import { friendlyAuthError } from '../core/auth';
import { Icon, NavBar, Switch, confirm } from './components';
import type { GestureAction, Settings as S } from '../core/types';
import { DEFAULT_CONFIG_ID } from '../core/collection';
import { formatBytes } from '../core/storage';
import { reloadServerContent, syncClient, useSyncStatus } from './sync';
import { applyUpdate, updateStatusText, useUpdateCheck } from './swUpdate';

// Redesign PR 4 — Settings (spec section 8).
//
// The mockup's look: group labels, 24px groups, 58px rows with 34px icon
// tiles, segmented theme control, stepper, switches, footnote, centred
// version line. Every existing row is kept, including all Advanced-mode
// rows — the mockup shows a subset, the real app keeps the rest, restyled
// to match.
//
// Two deliberate deviations from the mockup, both because the real app
// has no backing feature:
//  - No "Daily reminder" switch: the app has no reminder/notification
//    mechanism, so a switch would be dead UI.
//  - No "Last backup today / 4.2 MB" sub-line: the app does not track a
//    last-backup time or size, so the row states only what is true.

// ---------- row primitives ----------

function SetRow(props: {
  icon?: string;
  tile?: string;
  tint?: string;
  title: ComponentChildren;
  sub?: ComponentChildren;
  /** Static right-side content (a value or a chevron). */
  right?: ComponentChildren;
  /** Interactive right-side control (switch, stepper, segmented, select).
   * The row renders as a plain div then; `onToggle` fires for taps on the
   * row outside the control. */
  control?: ComponentChildren;
  onToggle?: () => void;
  onClick?: () => void;
  href?: string;
  external?: boolean;
  chevron?: boolean;
  danger?: boolean;
}) {
  const inner = (
    <>
      {props.icon && (
        <span class="set-icon" style={{ background: props.tile ?? 'var(--accent)', color: props.tint ?? '#fff' }}>
          <Icon name={props.icon} size={20} />
        </span>
      )}
      <span class="set-text">
        <span class="t" style={props.danger ? { color: 'var(--red)' } : undefined}>
          {props.title}
        </span>
        {props.sub && <span class="d">{props.sub}</span>}
      </span>
      {props.right !== undefined && <span class="set-value">{props.right}</span>}
      {props.chevron && (
        <span class="set-value">
          <Icon name="chevron" size={18} />
        </span>
      )}
      {props.control}
    </>
  );
  const cls = `set-row${props.icon ? '' : ' no-icon'}`;
  if (props.href)
    return (
      <a class={cls} href={props.href} {...(props.external ? { target: '_blank', rel: 'noopener' } : {})}>
        {inner}
      </a>
    );
  if (props.onClick)
    return (
      <button class={cls} onClick={props.onClick}>
        {inner}
      </button>
    );
  return (
    <div
      class={`${cls} static`}
      onClick={
        props.onToggle
          ? (e) => {
              // Taps on the control itself already toggle it; the row only
              // toggles for taps elsewhere.
              if ((e.target as HTMLElement).closest('.switch, .stepper, .segmented, select, input')) return;
              props.onToggle!();
            }
          : undefined
      }
    >
      {inner}
    </div>
  );
}

function SetSwitch(props: {
  icon: string;
  tile: string;
  label: string;
  sub?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <SetRow
      icon={props.icon}
      tile={props.tile}
      title={props.label}
      sub={props.sub}
      control={<Switch checked={props.checked} onChange={props.onChange} label={props.label} />}
      onToggle={() => props.onChange(!props.checked)}
    />
  );
}

function SetStepper(props: {
  icon: string;
  tile: string;
  label: string;
  sub?: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
}) {
  return (
    <SetRow
      icon={props.icon}
      tile={props.tile}
      title={props.label}
      sub={props.sub}
      control={
        <span class="stepper" role="group" aria-label={props.label}>
          <button aria-label={`Fewer ${props.label.toLowerCase()}`} onClick={() => props.onChange(Math.max(props.min, props.value - props.step))}>
            −
          </button>
          <output>{props.value}</output>
          <button aria-label={`More ${props.label.toLowerCase()}`} onClick={() => props.onChange(Math.min(props.max, props.value + props.step))}>
            +
          </button>
        </span>
      }
    />
  );
}

function SetSegmented<T extends string>(props: {
  icon: string;
  tile: string;
  label: string;
  value: T;
  options: { label: string; value: T }[];
  onChange: (v: T) => void;
}) {
  return (
    <SetRow
      icon={props.icon}
      tile={props.tile}
      title={props.label}
      control={
        <span class="segmented set-seg" role="group" aria-label={props.label}>
          {props.options.map((o) => (
            <button key={o.value} aria-pressed={o.value === props.value} onClick={() => props.onChange(o.value)}>
              {o.label}
            </button>
          ))}
        </span>
      }
    />
  );
}

function SetSelect<T extends string | number>(props: {
  icon: string;
  tile: string;
  label: string;
  sub?: string;
  value: T;
  options: { label: string; value: T }[];
  onChange: (v: T) => void;
}) {
  return (
    <SetRow
      icon={props.icon}
      tile={props.tile}
      title={props.label}
      sub={props.sub}
      control={
        <span class="set-value">
          <select
            class="set-select"
            aria-label={props.label}
            value={String(props.value)}
            onChange={(e) => {
              const raw = (e.target as HTMLSelectElement).value;
              const opt = props.options.find((o) => String(o.value) === raw);
              if (opt) props.onChange(opt.value);
            }}
          >
            {props.options.map((o) => (
              <option value={String(o.value)}>{o.label}</option>
            ))}
          </select>
          <Icon name="chevron" size={18} />
        </span>
      }
    />
  );
}

function SetNumber(props: {
  icon: string;
  tile: string;
  label: string;
  sub?: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  onChange: (v: number) => void;
}) {
  return (
    <SetRow
      icon={props.icon}
      tile={props.tile}
      title={props.label}
      sub={props.sub}
      control={
        <input
          class="set-number"
          type="number"
          inputMode="decimal"
          aria-label={props.label}
          value={props.value}
          min={props.min}
          max={props.max}
          step={props.step ?? 1}
          onChange={(e) => {
            const v = Number((e.target as HTMLInputElement).value);
            if (Number.isFinite(v)) props.onChange(Math.min(props.max ?? Infinity, Math.max(props.min ?? -Infinity, v)));
          }}
        />
      }
    />
  );
}

function AccountGroup() {
  const snap = useSession();
  const [busy, setBusy] = useState(false);
  if (snap.status === 'loading' || snap.status === 'signed-out') return null;
  if (snap.status === 'signed-in') {
    return (
      <>
        <p class="set-group-label">Account</p>
        <div class="group">
          <SetRow
            icon="check"
            tile="#30d158"
            title={`Signed in as ${snap.user?.email ?? 'your account'}`}
            sub="Your decks on this device belong to this account. Another account on the same device keeps a separate collection."
          />
          <SetRow
            title={busy ? 'Signing out…' : 'Sign out'}
            danger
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
          />
          <SetRow
            title={busy ? 'Deleting…' : 'Delete account'}
            danger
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
          />
        </div>
      </>
    );
  }
  return (
    <>
      <p class="set-group-label">Account</p>
      <div class="group">
        {session.authConfigured ? (
          <>
            <SetRow
              icon="settings"
              tile="#8e8e93"
              title="Not signed in"
              sub="Sign in to keep a separate collection for your account on this device."
            />
            <SetRow
              title="Sign in"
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
            />
          </>
        ) : (
          <SetRow
            icon="settings"
            tile="#8e8e93"
            title="Not signed in"
            sub="Your decks stay only in this browser. Sign-in is not set up for this install yet."
          />
        )}
      </div>
    </>
  );
}

function StorageGroup() {
  const { status } = useStorageStatus();
  useEffect(() => void refreshStorageStatus(), []);
  const used = status?.usage !== undefined ? formatBytes(status.usage) : null;
  const quota = status?.quota !== undefined ? formatBytes(status.quota) : null;
  return (
    <>
      <p class="set-group-label">Storage</p>
      <div class="group">
        {status && (
          <SetRow
            icon="cloud"
            tile="#30d158"
            title={used || quota ? 'Storage used' : 'Storage usage unavailable'}
            sub={
              status.persisted
                ? 'Persistent storage is granted. Automatic eviction is restricted, but you can still clear site data or uninstall the app.'
                : undefined
            }
            right={used && quota ? `${used} of ${quota}` : used ?? undefined}
          />
        )}
        <SetRow
          icon="phone"
          tile="#bf5af2"
          title="iPhone storage guide"
          sub="How to keep your cards safe from Safari's storage cleanup."
          href="https://github.com/stevenfarless/flashcards/blob/main/docs/ios-storage.md"
          external
          chevron
        />
      </div>
    </>
  );
}

function SyncGroup() {
  const st = useSyncStatus();
  if (st.state === 'disabled') {
    return (
      <>
        <p class="set-group-label">Sync</p>
        <div class="group">
          <SetRow icon="cloud" tile="#8e8e93" title="Local only" sub="Served without the sync API (static hosting or local dev)." />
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
      <p class="set-group-label">Sync</p>
      <div class="group">
        <SetRow
          icon="cloud"
          tile="#30d158"
          title={label[st.state]}
          sub={[st.email, st.lastSync ? `last sync ${new Date(st.lastSync).toLocaleTimeString()}` : '', st.message].filter(Boolean).join(' · ')}
          right={col.pendingSyncCount() ? `${col.pendingSyncCount()} pending` : undefined}
        />
        <SetRow
          icon="refresh"
          tile="#0a84ff"
          title={st.state === 'auth' ? 'Sign in again' : 'Sync now'}
          onClick={() => (st.state === 'auth' ? location.reload() : void syncClient.sync())}
        />
        {syncClient.kind === 'worker' && (
          <SetRow icon="refresh" tile="#0a84ff" title="Reload deck content from server" onClick={() => void reloadServerContent()} />
        )}
      </div>
      <p class="group-footer">Reviews, scheduling, flags, deck options and settings sync to your account.{syncClient.kind === 'worker' ? ' Card content comes from the server database.' : ' Card content syncs through Firestore.'}</p>
    </>
  );
}

function UpdateCheckRow() {
  const [state, run] = useUpdateCheck();
  const checking = state.phase === 'checking';
  const ready = state.phase === 'done' && state.status === 'ready';
  const sub = checking
    ? 'Checking…'
    : ready
      ? 'Update ready — tap to restart with the new version.'
      : state.phase === 'done'
        ? updateStatusText(state.status)
        : 'Check for a new version now.';
  return (
    <SetRow
      icon="refresh"
      tile="#0a84ff"
      title="Check for updates"
      sub={sub}
      onClick={() => {
        if (checking) return;
        if (ready) applyUpdate();
        else void run();
      }}
    />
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
    <SetSelect
      icon="edit"
      tile="#8e8e93"
      label={label}
      value={s[which][side]}
      options={GESTURES}
      onChange={(v) => set({ [which]: { ...s[which], [side]: v } })}
    />
  );
  const swipe = (dir: 'left' | 'right' | 'up' | 'down', label: string) => (
    <SetSelect
      icon="refresh"
      tile="#8e8e93"
      label={label}
      value={s.swipe[dir]}
      options={GESTURES}
      onChange={(v) => set({ swipe: { ...s.swipe, [dir]: v } })}
    />
  );
  const advanced = !s.simpleMode;
  const defConf = col.configs.get(DEFAULT_CONFIG_ID);

  // Learn ahead is a switch in the Study group: on means "show learning
  // cards early", off means 0 minutes. Turning it back on restores the
  // last non-zero value instead of silently resetting to 20.
  const learnAheadOn = s.learnAheadMins > 0;
  const setLearnAhead = (on: boolean) => {
    if (on) {
      const prev = Number(localStorage.getItem('learnAhead.prev') ?? 20);
      set({ learnAheadMins: prev > 0 ? prev : 20 });
    } else {
      if (s.learnAheadMins > 0) localStorage.setItem('learnAhead.prev', String(s.learnAheadMins));
      set({ learnAheadMins: 0 });
    }
  };

  const doBackup = async () => {
    const { makeBackup } = await import('../importers/backup');
    const b = await makeBackup(col);
    downloadFile(`flashcards-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(b), 'application/json');
    toast('Backup downloaded', undefined, { icon: 'check' });
  };
  const doExportAll = async () => {
    const { makeBackup } = await import('../importers/backup');
    const ids = new Set([...col.decks.values()].map((d) => d.id));
    const b = await makeBackup(col, { deckIds: ids });
    downloadFile(`flashcards-decks-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(b), 'application/json');
    toast('All decks exported', undefined, { icon: 'check' });
  };

  return (
    <div class="screen">
      <NavBar title="Settings" />
      <div class="content settings">
        <div class="large-head">
          <h2>Settings</h2>
        </div>
        <div class="settings-wrap">
          <p class="set-group-label">Mode</p>
          <div class="group">
            <SetSwitch
              icon="settings"
              tile="#8e8e93"
              label="Advanced"
              sub="Show all settings: scheduler, deck presets, gestures, note types, and more"
              checked={advanced}
              onChange={(v) => set({ simpleMode: !v })}
            />
          </div>

          {s.simpleMode && (
            <>
              <p class="set-group-label">Study tips</p>
              <div class="group">
                <SetRow title="Study a little every day." />
                <SetRow title="Do due reviews before new cards." />
                <SetRow title="Keep each card to one fact." />
                <SetRow title="Grade honestly: Good is the go-to, Again is for forgotten cards." />
              </div>
            </>
          )}

          <SyncGroup />
          <AccountGroup />
          <StorageGroup />

          <p class="set-group-label">Appearance</p>
          <div class="group">
            <SetSegmented
              icon="moon"
              tile="#5856d6"
              label="Theme"
              value={s.theme}
              options={[
                { label: 'System', value: 'system' },
                { label: 'Light', value: 'light' },
                { label: 'Dark', value: 'dark' },
              ]}
              onChange={(theme) => set({ theme })}
            />
            <SetSelect
              icon="list"
              tile="#8e8e93"
              label="Card font size"
              value={s.fontScale}
              options={[0.8, 0.9, 1, 1.1, 1.25, 1.4, 1.6, 1.8].map((v) => ({ label: `${Math.round(v * 100)}%`, value: v }))}
              onChange={(fontScale) => set({ fontScale })}
            />
          </div>

          {defConf && (
            <>
              <p class="set-group-label">Study</p>
              <div class="group">
                {s.simpleMode && (
                  <SetStepper
                    icon="add"
                    tile="#0a84ff"
                    label="New cards per day"
                    sub={`About ${defConf.newPerDay * 10} reviews a day. Applies to the Default preset.`}
                    value={defConf.newPerDay}
                    min={0}
                    max={60}
                    step={5}
                    onChange={(newPerDay) => col.saveConfig({ ...defConf, newPerDay })}
                  />
                )}
                <SetSwitch
                  icon="clock"
                  tile="#ff9f0a"
                  label="Learn ahead"
                  sub="Show learning cards early when nothing else is due."
                  checked={learnAheadOn}
                  onChange={setLearnAhead}
                />
                <SetSwitch
                  icon="speaker"
                  tile="#30b0c7"
                  label="Play audio automatically"
                  sub="Speak each card as it appears."
                  checked={s.autoplayAudio ?? false}
                  onChange={(autoplayAudio) => set({ autoplayAudio })}
                />
              </div>
              <p class="set-foot">
                With Learn ahead off, finishing your due cards shows a clear &lsquo;done for now&rsquo; with the time of your next review. A card you
                just graded never silently comes straight back.
              </p>
            </>
          )}

          <p class="set-group-label">Your data</p>
          <div class="group">
            <SetRow
              icon="cloud"
              tile="#30d158"
              title="Back up now"
              sub="Everything incl. review history and media, as JSON. Restore by importing it."
              onClick={() => void doBackup()}
              chevron
            />
            <SetRow
              icon="share"
              tile="#64d2ff"
              title="Export all decks"
              sub="Every deck as JSON, in the deck-export format."
              onClick={() => void doExportAll()}
              chevron
            />
          </div>

          <p class="set-group-label">About</p>
          <div class="group">
            <SetRow
              icon="book"
              tile="#8e8e93"
              title="Scheduling"
              sub={s.scheduler === 'fsrs' ? 'FSRS, the same algorithm Anki uses.' : 'SM-2, Anki’s legacy ease-factor algorithm.'}
            />
            <UpdateCheckRow />
          </div>

          {advanced && (
            <>
              <p class="set-group-label">Review</p>
              <div class="group">
                <SetSelect
                  icon="book"
                  tile="#8e8e93"
                  label="Scheduler"
                  sub={s.scheduler === 'fsrs' ? 'FSRS-6: intervals from a memory model and your desired retention' : 'SM-2: Anki’s legacy ease-factor algorithm'}
                  value={s.scheduler}
                  options={[
                    { label: 'FSRS', value: 'fsrs' },
                    { label: 'SM-2 (legacy)', value: 'sm2' },
                  ]}
                  onChange={(scheduler) => set({ scheduler })}
                />
                <SetSwitch
                  icon="info"
                  tile="#8e8e93"
                  label="Show next interval on buttons"
                  checked={s.showIntervals}
                  onChange={(showIntervals) => set({ showIntervals })}
                />
                <SetSwitch
                  icon="list"
                  tile="#8e8e93"
                  label="Show remaining card count"
                  checked={s.showRemaining}
                  onChange={(showRemaining) => set({ showRemaining })}
                />
                <SetSwitch
                  icon="refresh"
                  tile="#8e8e93"
                  label="Interval fuzz"
                  sub="Randomize review intervals slightly so cards added together spread out"
                  checked={s.fuzz}
                  onChange={(fuzz) => set({ fuzz })}
                />
                <SetNumber icon="clock" tile="#8e8e93" label="Next day starts at (hour)" value={s.rolloverHour} min={0} max={23} onChange={(rolloverHour) => set({ rolloverHour })} />
                <SetNumber
                  icon="clock"
                  tile="#8e8e93"
                  label="Learn ahead limit (minutes)"
                  value={s.learnAheadMins}
                  min={0}
                  max={120}
                  onChange={(learnAheadMins) => set({ learnAheadMins })}
                />
                <SetSwitch
                  icon="add"
                  tile="#8e8e93"
                  label="New cards ignore review limit"
                  checked={s.newIgnoresReviewLimit}
                  onChange={(newIgnoresReviewLimit) => set({ newIgnoresReviewLimit })}
                />
              </div>
              <p class="group-footer">Daily limits, learning steps and desired retention live in each deck's options preset.</p>

              <p class="set-group-label">Tap zones — question side</p>
              <div class="group">
                {zone('tapQuestion', 'left', 'Left')}
                {zone('tapQuestion', 'center', 'Center')}
                {zone('tapQuestion', 'right', 'Right')}
              </div>
              <p class="set-group-label">Tap zones — answer side</p>
              <div class="group">
                {zone('tapAnswer', 'left', 'Left')}
                {zone('tapAnswer', 'center', 'Center')}
                {zone('tapAnswer', 'right', 'Right')}
              </div>
              <p class="set-group-label">Swipe gestures</p>
              <div class="group">
                {swipe('left', 'Swipe left')}
                {swipe('right', 'Swipe right')}
                {swipe('up', 'Swipe up')}
                {swipe('down', 'Swipe down')}
              </div>
              <p class="group-footer">Swiping before the answer is shown reveals it. Vertical swipes only work when the card doesn't scroll.</p>
            </>
          )}

          <p class="set-group-label">Collection</p>
          <div class="group">
            {advanced && <SetRow icon="settings" tile="#8e8e93" title="Deck option presets" href="#/presets" chevron />}
            <SetRow icon="tag" tile="#8e8e93" title="Tags" href="#/tags" chevron />
            {advanced && <SetRow icon="list" tile="#8e8e93" title="Note types" href="#/notetypes" chevron />}
            <SetRow icon="import" tile="#8e8e93" title="Import / export / backup" href="#/import" chevron />
            {advanced && <SetRow icon="info" tile="#8e8e93" title="Keyboard shortcuts" href="#/help/shortcuts" chevron />}
            <SetRow icon="play" tile="#8e8e93" title="Show tutorial" sub="Walk through the basics again" onClick={() => props.onShowTutorial()} />
          </div>

          <div class="group">
            <SetRow
              icon="trash"
              tile="var(--red-tint)"
              tint="var(--red)"
              title="Erase local data"
              danger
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
            />
          </div>
          <p class="set-group-label">Legal</p>
          <div class="group">
            <SetRow
              title="Copyright © 2026 Steven Farless"
              sub="This application is provided without warranty. You may copy, modify, and convey GPL-licensed portions under the GNU GPL v3.0 terms. The license is linked below. Anki is a trademark of Ankitects Pty Ltd. This independent project is not affiliated with or endorsed by Ankitects."
            />
            <SetRow
              title="GNU GPL v3.0 license"
              href="https://github.com/stevenfarless/flashcards/blob/main/LICENSE"
              external
              chevron
            />
            <SetRow
              title="Third-party notices and licenses"
              href="https://github.com/stevenfarless/flashcards/blob/main/THIRD_PARTY_NOTICES.md"
              external
              chevron
            />
          </div>
          <p class="version-line">
            {col.cards.size} cards · {col.notes.size} notes · {col.revlog.size} reviews
            <br />
            Open source ·{' '}
            <a href="https://github.com/stevenfarless/flashcards" target="_blank" rel="noopener">
              GitHub
            </a>
          </p>
        </div>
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
      <NavBar title="Keyboard Shortcuts" backTo="settings" add={false} />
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
