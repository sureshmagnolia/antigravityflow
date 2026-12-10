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
| 2 | `invigilation.js`: `migrateOldSlotsData` | Live `scr5`'s main app still saves the whole slot map into the legacy `system_data/slots.examInvigilationSlots` field. Converting that field used to **overwrite** the daily shards, losing attendance or volunteering recorded after `scr5` took its copy. | Merges people (assigned, attendance, unavailability, exchanges, supervision) into the existing shards and never drops cloud-only sessions. Commits in batches of 450 or fewer, and clears the legacy field in the last batch. |
| 3 | `app.js`: `rememberSeatBuckets` / `sweepExpiredSeatBuckets` | Live `scr5` removes expired seating (full doc + index entry) but does not know about AGF's small seating buckets (`<docId>_b0..15`), so they would be left behind. | Each AGF device remembers the buckets it published and deletes them once the exam date has passed. Zero reads. |

| 4 | `app.js`: staff section of `syncDataToCloud` | Live `scr5` deletes staff without adding a deletion marker, so an AGF device holding an older copy would upload the deleted person again. | The main app never adds staff itself, so a person found only in this device's copy (and not in a non-empty Cloud list) is not uploaded again. Skipped during a backup restore (`pendingDriveRestoreSync`) and while the Invigilation Portal on this device has unsynced staff changes. |
| 5 | `invigilation.js`: `migrateOldSlotsData` wrapper | Overlapping listener events could start two merges; the first one clears the legacy field. | One merge at a time; a newer legacy copy that arrives mid-merge is queued and merged straight after. |

Live `scr5` itself is **not** changed. Remaining risk: if only live `scr5`'s Invigilation Portal is open (no AGF admin
portal) when live `scr5`'s main app saves slots, `scr5` still converts the legacy copy its own way (overwrite). That
risk already exists with `scr5` alone.

## One-time data cleanup (console script)

`tools/scr5_dual_compat_cleanup.js` tidies data that live `scr5` already left behind. Open the live main page,
sign in as the college admin, paste the file into the browser console: it prints a **dry run** (reads only). Then
`await DualCompatCleanup.run({ apply: true })` to apply. It only touches the open college:

- merges any legacy slot copy into the daily shards (people preserved), then removes the legacy copy;
- deletes AGF seating buckets that are no longer current (full seating docs and the portal index are untouched);
- removes deletion markers of staff who are back in the staff list (the staff list is untouched).

It is safe to run again later (for example before merging AGF), and does nothing when there is nothing to fix.

## Already compatible, nothing to remove

- Session headers (`sessions`) and student records (`session_students`, inline or chunked): same format in both versions.
- Session deletion markers (`system_data/tombstones`): live `scr5` already reads them.
- Student Portal: AGF still writes the full seating doc, and `student.html` falls back to it whenever a bucket is not provably current (for example after `scr5` republishes).
- Slot mirror (`slot_mirror.js`): every live `scr5` shard writer stamps `lastUpdated`. The one using the device clock is covered by the 24-hour look-back.
- Master student file: still uploaded as the single `examBaseData.json` that live `scr5` reads.

## Removing the layer after AGF is merged to scr5

Do this only once **every** device runs the merged version (a release or two after deploy).

1. In `app.js` and `invigilation.js`, set `window.SCR5_COMPAT = false;`, deploy, and confirm nothing regresses.
2. Delete the code inside each `SCR5-COMPAT` block (search for `SCR5-COMPAT`):
   - `app.js`: the `if (window.SCR5_COMPAT) { cloudStaff.forEach(... deletedSet.delete ...) }` block in the staff sync.
   - `invigilation.js`: the `if (window.SCR5_COMPAT) { ... }` branch at the top of the shard-writing part of `migrateOldSlotsData`.
     **Keep** that branch's people-preserving merge if you want to keep the safer behaviour: delete the old overwrite path below it instead.
   - `app.js`: `SEAT_BUCKET_REGISTRY_KEY`, `rememberSeatBuckets`, `sweepExpiredSeatBuckets` and their two call sites in `publishSeatingToPublic`. Merged code deletes buckets wherever it deletes seating docs, so these are no longer needed.
   - `app.js`: the `if (window.SCR5_COMPAT && cloudStaff.length > 0 ...)` block in the staff sync (stale local copies).
   - `invigilation.js`: the `invigSlotMigrationInFlight` wrapper may stay (harmless) or be folded back into `migrateOldSlotsData`.
   - `tools/scr5_dual_compat_cleanup.js` (run it once more first).
3. Remove both `window.SCR5_COMPAT = ...` lines, and this file.
4. Optional cleanup in browsers: `localStorage.removeItem('examSeatBucketRegistry')`.
