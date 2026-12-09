# Export round-trip verification

How to verify that the app's `.apkg` deck export and `.colpkg`
full-collection export actually import into real Anki Desktop — and
what is already proven automatically, so the manual pass only has to
cover what automation cannot.

## What the automated checks prove

`tests/export-round-trip.test.ts` opens each exported package directly
(raw SQLite + zip, never through the app's own importer) and asserts
Anki's format rules, verified against ankitects/anki @ c0067b0c:

- `PRAGMA integrity_check` returns `ok` on the exported
  `collection.anki2`.
- Referential integrity: every card's `nid` exists in notes, every
  note's `mid` exists in models, every revlog `cid` exists in cards,
  every card `did`/`odid` is in the decks JSON, every non-filtered
  deck's `conf` is in `dconf`, note field counts match their model,
  note guids are unique, card ordinals are inside their templates.
- Media manifest ↔ zip entries are bijective, and the manifest lists
  exactly the media the exported note fields reference — nothing
  missing, nothing unlisted, nothing unreferenced.
- Value ranges from Anki's own rules: card queue only in
  {-3,-2,-1,0,1,2,3} and consistent with the card type; `due`
  non-negative (timestamps for Learn-queue cards, day numbers for
  DayLearn-queue cards); card `ivl` non-negative; card factor 0 for
  new/learning cards and >= 1300 (Anki's `MINIMUM_EASE_FACTOR`) for
  review/relearning cards; revlog factor 100-1100 for FSRS rows
  (shifted difficulty x1000), ease x1000 for SM-2 review/relearning
  rows, 0 for SM-2 learning rows.
- The `.apkg` and `.colpkg` writers agree: exporting the same
  collection both ways produces identical notes, cards, revlog rows,
  deck/config/model entries, media manifest, and media bytes for the
  deck they share.

What the automated checks do NOT prove (and why the manual pass
exists): that Anki Desktop itself accepts the package, renders the
cards, and schedules them the way the raw values say it should. A
hand-built package can satisfy every rule above and still be rejected
or misread by the real importer, so the Desktop pass is required
before the export is treated as verified end to end.

Already covered by the #30/#31 tests and not repeated here: basic
round-trip counts and dues through the app's importer, exact raw
due/queue/left values, note checksums, FSRS weight slots, media bytes,
and the 1,000-card scale export.

## Results

| Check | Automated (CI) | Anki Desktop |
| --- | --- | --- |
| `integrity_check` ok, both formats | Pass ([CI run 48427157154](https://github.com/stevenfarless/anki-flashcards-web/actions/runs/48427157154)) | PENDING |
| Referential integrity, both formats | Pass ([CI run 48427157154](https://github.com/stevenfarless/anki-flashcards-web/actions/runs/48427157154)) | PENDING |
| Media manifest ↔ zip bijective, both formats | Pass ([CI run 48427157154](https://github.com/stevenfarless/anki-flashcards-web/actions/runs/48427157154)) | PENDING |
| Value ranges (queue, due, ivl, factor), both formats | Pass ([CI run 48427157154](https://github.com/stevenfarless/anki-flashcards-web/actions/runs/48427157154)) | PENDING |
| `.apkg` vs `.colpkg` agreement on the shared deck | Pass ([CI run 48427157154](https://github.com/stevenfarless/anki-flashcards-web/actions/runs/48427157154)) | PENDING |
| `.apkg` imports into a fresh profile | — | PENDING |
| `.colpkg` imports into a fresh profile | — | PENDING |
| Counts, intervals, ease, and review history match in Anki Desktop | — | PENDING |
| `Tools > Check Database` reports no problems, both profiles | — | PENDING |

Automated checks pass on PR #67 ([CI run 48427157154](https://github.com/stevenfarless/anki-flashcards-web/actions/runs/48427157154):
15 test files, 215 tests, including the 3 new tests in
`tests/export-round-trip.test.ts`, plus `tsc --noEmit` and the
production build). Desktop columns stay PENDING until a real Anki
Desktop pass fills them in — nothing in this document claims that
pass has happened.

## Manual procedure

Do both passes in a fresh Anki Desktop profile each, so nothing from
another collection can mask a problem. Create one with
File > Switch Profile > Add, and name it `Export check`.

Before each pass, export from the app and write down the export
summary the app shows (notes, cards, revlog, media counts, and the
deck name for the `.apkg`). Those numbers are the expected values in
the tables below. Use a collection that has at least one card in each
state if you can: a new card, a learning card, a review card with
history, and a card with an image or sound.

### Pass 1: `.apkg` deck export

1. In the fresh profile, choose File > Import and select the `.apkg`
   file. Note the import summary Anki shows (notes added, cards
   added) and compare it with the app's export summary.
2. In Browse (the Browse button or Ctrl/Cmd+B), check the deck is
   present with the expected name, including any subdecks, and that
   the sidebar card counts match the export summary.
3. Pick a review card, right-click it, and choose Info. Compare Due,
   Interval, and Ease with the card's values in the app. Open the
   review history at the bottom of the Info dialog and check the
   entries (date, rating, interval, ease) match the card's history in
   the app.
4. Pick a new card and a learning card and check their Info dialogs
   the same way (a new card shows its position as Due; a learning
   card shows a due time, not a day).
5. Open a card that has an image or sound and confirm the media
   renders or plays. A missing image or silent sound button means the
   media did not come across, even if the counts matched.
6. Run Tools > Check Database. It must report no problems.

| Figure | Expected (app export summary) | Where to check in Anki Desktop | Observed | Match? |
| --- | --- | --- | --- | --- |
| Notes added | | Import summary, then Browse note count | | |
| Cards added | | Import summary, then Browse sidebar counts | | |
| Deck (and subdecks) present | | Browse sidebar | | |
| Review card Due / Interval / Ease | | Card Info dialog | | |
| Review card history entries | | Card Info dialog, history table | | |
| New card position | | Card Info dialog | | |
| Learning card due time | | Card Info dialog | | |
| Image / sound renders | | Card preview or review | | |
| Check Database | No problems | Tools > Check Database | | |

### Pass 2: `.colpkg` full-collection export

1. In a second fresh profile, choose File > Import and select the
   `.colpkg` file. Anki warns that importing a collection package
   replaces the current collection; confirm it — the profile is
   fresh, so there is nothing to lose. Note the import summary.
2. In Browse, check that every deck is present, including empty decks
   and any filtered decks, and that the sidebar counts match the
   export summary. A missing empty deck is a real failure: the
   `.colpkg` is a backup, and a backup that drops empty decks is
   incomplete.
3. Repeat steps 3-6 of Pass 1 on a sample of cards from different
   decks (a review card, a learning card, a card in a filtered deck,
   a card with media).
4. Run Tools > Check Database. It must report no problems.

| Figure | Expected (app export summary) | Where to check in Anki Desktop | Observed | Match? |
| --- | --- | --- | --- | --- |
| Notes added | | Import summary, then Browse note count | | |
| Cards added | | Import summary, then Browse sidebar counts | | |
| All decks present, incl. empty and filtered | | Browse sidebar | | |
| Review card Due / Interval / Ease | | Card Info dialog | | |
| Review card history entries | | Card Info dialog, history table | | |
| Filtered-deck card placement | | Browse: card is in the filtered deck | | |
| Image / sound renders | | Card preview or review | | |
| Check Database | No problems | Tools > Check Database | | |

Notes on the total revlog count: Anki Desktop shows review history
per card (Card Info), not as one total, so the manual pass checks
history on a sample of cards while the automated checks prove the
total. If a sampled card's history is short or wrong, that is a
failure even if the counts matched.

## Known deviations to expect (not defects)

- The export's `crt` (collection creation stamp) is derived from the
  earliest due day in the export, because the app stores no creation
  time. The collection's Created date in Anki therefore reflects the
  export, not the original collection. Due dates and intervals are
  unaffected.
- New-card positions are stored 0-based in Anki and 1-based in the
  app; the order is preserved, the numbers differ by one.
- FSRS weights are written in the slot matching the vector length
  (17 weights in `fsrsWeights`, 19 in `fsrsParams5`, 21 in
  `fsrsParams6`).
- App settings are not in either package; the JSON backup covers
  those.
- Importing a package whose media file has the same name as one
  already in the profile overwrites it; check media on a card you
  have not seen before if the profile was not fresh.
