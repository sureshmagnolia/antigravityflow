# SCR5-COMPAT: running AGF alongside live scr5

AGF and the live `scr5` branch (v12.8.92) use the **same Firebase project** (`examflow-india`).
While both are in use, AGF must not change shared data in a way that live `scr5` mishandles.
Every compatibility measure is tagged `SCR5-COMPAT` in the code and controlled by one flag:

```js
window.SCR5_COMPAT = true;   // app.js and invigilation.js
```

## What the compatibility layer does

| # | Where | Why it exists | What AGF does while `SCR5_COMPAT` is on |
|---|-------|---------------|------------------------------------------|
| 1 | `app.js`: staff section of `syncDataToCloud` | Live `scr5` does not know `deletedStaffEmails` and treats the Cloud staff list as truth. Without this, a person re-added in `scr5` would be removed again by AGF's main-app staff save. | Anyone present in the Cloud staff list is kept and their deletion marker cleared, as AGF's Invigilation Portal already does. Deletion markers still stop this device's stale local copies from bringing deleted staff back. |
| 2 | `slot_mirror.js` `LegacySlotMerge`, used by `invigilation.js` `migrateOldSlotsData`, the main app's slot save and its startup check | Live `scr5`'s main app still saves the whole slot map into the legacy `system_data/slots.examInvigilationSlots` field. Converting that field used to **overwrite** the daily shards, losing attendance or volunteering recorded after `scr5` took its copy. | Merges people (assigned, attendance, unavailability, exchanges, supervision) into the existing shards and never drops shard-only sessions. Writes the shards first; then removes the legacy copy in a transaction **only if it is unchanged** (a newer copy stays and is merged next time). The main app checks for a pending copy 15 s after load (1 read). |
| 3 | `app.js`: `rememberSeatBuckets` / `sweepExpiredSeatBuckets` | Live `scr5` removes expired seating (full doc + index entry) but does not know about AGF's small seating buckets (`<docId>_b0..15`), so they would be left behind. | Each AGF device remembers the buckets it published and deletes them once the exam date has passed. Zero reads. |
| 4 | `app.js`: staff section of `syncDataToCloud` | Live `scr5` deletes staff without adding a deletion marker, so an AGF device holding an older copy would upload the deleted person again. | The main app never adds staff itself, so a person found only in this device's copy (and not in a non-empty Cloud list) is not uploaded again. Skipped during a backup restore (`pendingDriveRestoreSync`) and while the Invigilation Portal on this device has unsynced staff changes. |
| 5 | `invigilation.js`: `migrateOldSlotsData` wrapper | Overlapping listener events could start two merges; the first one clears the legacy field. | One merge at a time; a newer legacy copy that arrives mid-merge is queued and merged straight after. |
| 6 | `app.js`: master-file check at the start of `fetchHeavyData` (in `syncDataFromCloud`), plus `keepRegistry` in `downloadMasterBaseDataFromCloud` | Live `scr5` often saves student changes (uploads, edits, deletions) **only** to the master file `examBaseData.json` (fingerprint `colleges/{id}.baseDataHash`); the per-session records follow only when that session is saved. AGF used to download the master file only when it had no sessions at all, so it missed those changes. | Downloads the master file whenever its fingerprint changed (as `scr5` does), keeping past sessions already listed on this device. The per-session record then replaces a session's students **only if it was saved after the master file** (`meta.lastUpdated` later than `lastUploadEvent`). Skipped while this device has unsynced student changes or a restore in progress. |
| 7 | `app.js`: `loadAllSessions` in `fetchHeavyData` | Live `scr5` rewrites the session list (`operations.examAllKnownSessions`) from its current students only, so past sessions, and sessions created in `scr5`, can be missing from it. AGF reads only sessions from the last 7 days onward plus that list. | Reads every session record, as `scr5` does (same read cost as `scr5`). |
| 8 | `app.js`: master-file check in the `baseData` section of `syncDataToCloud` | Live `scr5` reads students **only** from the master file. If another device changed it since this device last synced, an upload from here would silently drop that device's students for every `scr5` user. | Before uploading, compares fingerprints; if they differ, downloads the Cloud master and adds back the sessions this device does not hold (deleted sessions excluded; this device's own sessions win). If that check fails, nothing is uploaded and the save is retried later. |
| 9 | `app.js`: `clearStaleTombstones`, called in `fetchHeavyData` (before the session loop) and after the master-file upload | A session deleted and later uploaded again for the same date and time kept its old deletion marker (no version removed it). On every load, both versions then delete that live session's record (room allotment, QP codes). Live `scr5` devices also re-upload their whole local marker list on their next delete, so cleared markers can come back. | A marker is stale when the session has students in a master file uploaded after the marker was set. AGF clears such markers on the device and in the Cloud (a Cloud marker only if it is no newer than that upload), on every load and after each master upload. Markers of sessions with no students are kept. |

Live `scr5`'s code is **not** changed.

## Data cleanup done on 11.12.2026 (Govt. Victoria College)

Four sessions had been deleted and uploaded again: 07.12.2026 10:00 AM, 14.12.2026 10:00 AM, 16.12.2026 10:00 AM and
17.12.2026 02:00 PM. Their deletion markers were removed from `system_data/tombstones`. The 29 sessions that stay
deleted (23.10–19.11.2026) were removed from `operations.examAllKnownSessions`, `settings.examAllKnownSessions` and
`staff.examInvigilatorMapping`; their markers and their invigilation slot records (attendance, duty counts) were kept.
A copy of the four records as they were before is in `D:\ExamFlowBackups\firebase_before_marker_cleanup_2026-12-11.json`
on the admin's computer. Browsers that held the old markers before the cleanup can upload them again on their next
session delete; AGF clears them again on its next load (item 9).

## Invigilation data guard (`firestore.rules`)

Live `scr5`'s Invigilation Portal converts the legacy copy by overwriting the daily records **in the same batch** that
removes the legacy copy. `firestore.rules` now rejects any daily-record write batched with that removal
(`removesLegacySlotCopyInSameBatch`), so the whole conversion fails and **nothing changes**: no invigilation data can be
lost that way, whichever version or device tries it. AGF never writes that pattern, so it is unaffected.

Effect on live `scr5` while the rule is on: slot changes saved by `scr5`'s main app reach the daily records when AGF
merges them (AGF main app after load or on its own slot save, AGF Invigilation Portal as admin, or the console script),
not by `scr5`'s own Invigilation Portal. Its conversion attempts simply fail and are logged in the browser console.

Rules are **not** deployed by the hosting workflow. Publish them from the Firebase console (Firestore → Rules: paste
`firestore.rules`, Publish) or with `firebase deploy --only firestore:rules`. Tested on the Firestore emulator with
live `scr5`'s own conversion code (rejected, data unchanged) and AGF's merge (allowed, nothing lost).

## One-time data cleanup (console script)

`tools/scr5_dual_compat_cleanup.js` tidies data that live `scr5` already left behind. Open the live main page,
sign in as the college admin, paste the file into the browser console: it prints a **dry run** (reads only). Then
`await DualCompatCleanup.run({ apply: true })` to apply. It only touches the open college:

- merges any legacy slot copy into the daily shards (people preserved), then removes the legacy copy if unchanged;
- deletes AGF seating buckets that are no longer current (full seating docs and the portal index are untouched);
- removes deletion markers of staff who are back in the staff list (the staff list is untouched).
- adds every session that has a Cloud record to the session list (nothing removed; deleted sessions skipped).

It is safe to run again later (for example before merging AGF), and does nothing when there is nothing to fix.

## Already compatible, nothing to remove

- Session headers (`sessions`) and student records (`session_students`, inline or chunked): same format in both versions.
- Session deletion markers (`system_data/tombstones`): live `scr5` already reads them.
- Student Portal: AGF still writes the full seating doc, and `student.html` falls back to it whenever a bucket is not provably current (for example after `scr5` republishes).
- Slot mirror (`slot_mirror.js`): every live `scr5` shard writer stamps `lastUpdated`. The one using the device clock is covered by the 24-hour look-back.
- Master student file: still uploaded as the single `examBaseData.json` that live `scr5` reads (item 8 keeps it complete).
- All other shared records (settings, operations, allocation, staff, deletion markers, daily slot records, logs, presence, Storage archives): same paths and field formats in both versions. AGF's only new fields (`deletedStaffEmails`, `expireAt` on logs, `pubId` on seating) are ignored by `scr5`.

## Removing the layer after AGF is merged to scr5

Do this only once **every** device runs the merged version (a release or two after deploy).

1. In `app.js` and `invigilation.js`, set `window.SCR5_COMPAT = false;`, deploy, and confirm nothing regresses.
2. Delete the code inside each `SCR5-COMPAT` block (search for `SCR5-COMPAT`):
   - `app.js`: the `if (window.SCR5_COMPAT) { cloudStaff.forEach(... deletedSet.delete ...) }` block in the staff sync.
   - `app.js`: the startup legacy-slot check in `syncDataFromCloud`. Keep `LegacySlotMerge` and the merge in `migrateOldSlotsData` and the slot save: they are strictly safer.
   - `app.js`: `SEAT_BUCKET_REGISTRY_KEY`, `rememberSeatBuckets`, `sweepExpiredSeatBuckets` and their two call sites in `publishSeatingToPublic`. Merged code deletes buckets wherever it deletes seating docs, so these are no longer needed.
   - `app.js`: the `if (window.SCR5_COMPAT && cloudStaff.length > 0 ...)` block in the staff sync (stale local copies).
   - `invigilation.js`: the `invigSlotMigrationInFlight` wrapper may stay (harmless) or be folded back into `migrateOldSlotsData`.
   - `app.js`: the master-file check at the start of `fetchHeavyData` and the `masterFreshFromCloud` lines (item 6). `keepRegistry` may stay.
   - `app.js`: `loadAllSessions` (item 7) → back to `options.fullHistory`. **Run the console script first** (step D puts every Cloud session into the session list, which the 7-day window relies on).
   - `app.js`: the master-file check in the `baseData` upload (item 8).
   - `app.js`: keep `clearStaleTombstones` and its two calls (item 9): merged code still has no other way to clear a re-uploaded session's marker.
   - `tools/scr5_dual_compat_cleanup.js` (run it once more first).
3. The `firestore.rules` guard can stay as a permanent safety net (it adds one document read to each daily-record write) or be removed.
4. Remove both `window.SCR5_COMPAT = ...` lines, and this file.
5. Optional cleanup in browsers: `localStorage.removeItem('examSeatBucketRegistry')`.
