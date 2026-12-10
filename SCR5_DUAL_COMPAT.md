# DUAL-COMPAT: live scr5 speaking AGF's data conventions

While AGF is being tested against the same Firebase project (`examflow-india`), live scr5 carries a
small patch so that nothing it writes undoes or confuses AGF's newer data. Every change is tagged
`DUAL-COMPAT` in the code. AGF carries the matching `SCR5-COMPAT` layer (see `SCR5_COMPAT.md` on AGF).

| # | File | What scr5 now also does |
|---|------|-------------------------|
| 1 | `app.js` `dualCompatDeleteSeatBuckets` | Whenever scr5 deletes a seating doc (expiry, cloud purge, session delete) it also deletes AGF's seating buckets `<docId>_b0.._b15`. When it republishes a session AGF had published, or flushes the whole index, it removes that session's buckets too. Deletes only, no extra reads except one index read in the bulk flush. |
| 2 | `app.js` + `invigilation.js` `dualCompatStaffTombstones` | Keeps AGF's `system_data/staff.deletedStaffEmails` list correct: a person scr5 deletes is added to it, a person scr5 (re)adds or restores is removed from it. The main app also drops a stale local copy of someone the Cloud marks as deleted (the main app never adds staff itself). Archive is not treated as a deletion. |
| 3 | `invigilation.js` `migrateOldSlotsData` | Converting the legacy `examInvigilationSlots` field now **merges** people (assigned, attendance, unavailability, exchanges, supervision) into the existing daily shards instead of overwriting them, never drops shard-only sessions, writes in batches of 450 or fewer, clears the legacy field last, and postpones if the shards cannot be read. |
| 4 | `app.js` backup restore | Slot shards restored from a backup are stamped with the server clock (`serverTimestamp`), which AGF's slot mirror uses to spot changes. |

Nothing else in scr5's data format changes: AGF already reads everything scr5 writes.

## Removing it after AGF is merged to scr5

AGF's merged code supersedes all of this. When AGF is merged into scr5, drop these changes
(search `DUAL-COMPAT`); item 3's merge may be kept since AGF has the same merge. Then follow
`SCR5_COMPAT.md` to retire AGF's side once every device runs the merged version.
