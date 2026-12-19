/*
 * ExamFlow — one-time SCR5/AGF dual-compat data cleanup (console script)
 * ----------------------------------------------------------------------
 * HOW TO USE
 *   1. Open the live ExamFlow main page (index.html), sign in as the college admin, and let the college load.
 *   2. Open the browser console (F12 → Console), paste this whole file, press Enter.
 *      It runs a DRY RUN: it only reads and prints what it would change.
 *   3. If the report looks right, run:   await DualCompatCleanup.run({ apply: true })
 *
 * WHAT IT DOES (only the current college; nothing else is touched)
 *   A. Slots: if the old combined slot copy (system_data/slots.examInvigilationSlots) is present, merges it
 *      into the daily shards WITHOUT dropping anyone already there (assigned, attendance, unavailability,
 *      exchanges, supervision), then removes the old copy. Same merge AGF uses.
 *   B. Student portal seating: deletes AGF seating buckets (<docId>_b0.._b15) that are no longer current
 *      (session republished by scr5, removed from the portal index, or exam date passed). Full seating docs
 *      and the portal index are NOT changed.
 *   C. Staff: removes stale deletion markers (system_data/staff.deletedStaffEmails) for people who are in the
 *      staff list again (re-added in scr5). The staff list itself is NOT changed.
 *   D. Session list: adds every session that has a Cloud record (colleges/{id}/sessions) to the session registry
 *      (system_data/operations.examAllKnownSessions), which live scr5 rewrites from its current students only.
 *      Nothing is removed from the registry, and deleted sessions (tombstones) are not added.
 *
 * Safe to run more than once. Remove this file when AGF is merged to scr5 (see SCR5_COMPAT.md).
 */
(function () {
    const SEAT_BUCKETS = 16;
    const BATCH_LIMIT = 450;
    const norm = e => String(e || '').trim().toLowerCase();

    function shardIdOf(sessionKey) {
        try {
            const parts = sessionKey.split(' | ')[0].trim().replace(/[-/]/g, '.').split('.');
            if (parts.length < 3) return 'unknown';
            return `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
        } catch (_) { return 'unknown'; }
    }
    function sessionDateOf(sessionKey) {
        const parts = sessionKey.split(' | ')[0].trim().replace(/[-/]/g, '.').split('.');
        const d = new Date(Number(parts[2]), Number(parts[1]) - 1, Number(parts[0]));
        return isNaN(d) ? null : d;
    }

    // Same people-preserving merge as AGF's invigMergePeopleIntoSlot (legacy copy = target, shard = cloud).
    function mergeSlot(targetSlot, cloudSlot) {
        const out = { ...(targetSlot || {}) };
        if (!cloudSlot || typeof cloudSlot !== 'object') return out;
        out.assigned = [...new Set([...(out.assigned || []), ...(cloudSlot.assigned || [])])];
        if (cloudSlot.assignmentMeta || out.assignmentMeta) {
            out.assignmentMeta = { ...(cloudSlot.assignmentMeta || {}), ...(out.assignmentMeta || {}) };
        }
        const lUnav = Array.isArray(out.unavailable) ? out.unavailable : [];
        const cUnav = Array.isArray(cloudSlot.unavailable) ? cloudSlot.unavailable : [];
        const emails = [...new Set([
            ...lUnav.map(u => typeof u === 'string' ? u : u?.email),
            ...cUnav.map(u => typeof u === 'string' ? u : u?.email)
        ].filter(Boolean))];
        out.unavailable = emails.map(email => {
            const cObj = cUnav.find(u => (typeof u === 'string' ? u : u?.email) === email);
            const lObj = lUnav.find(u => (typeof u === 'string' ? u : u?.email) === email);
            return (typeof cObj === 'object' && cObj) || (typeof lObj === 'object' && lObj) || cObj || lObj || email;
        });
        if ((out.attendance && out.attendance.length) || (cloudSlot.attendance && cloudSlot.attendance.length)) {
            out.attendance = [...new Set([...(out.attendance || []), ...(cloudSlot.attendance || [])])];
        }
        out.exchangeRequests = [...new Set([...(out.exchangeRequests || []), ...(cloudSlot.exchangeRequests || [])])];
        if (Array.isArray(out.replaced) || Array.isArray(cloudSlot.replaced)) {
            const seen = new Set();
            out.replaced = [...(cloudSlot.replaced || []), ...(out.replaced || [])].filter(item => {
                const sig = JSON.stringify(item);
                if (seen.has(sig)) return false;
                seen.add(sig);
                return true;
            });
        }
        // Legacy 'volunteers' list (older data, still read by the Invigilation Portal): union, never drop.
        if (Array.isArray(out.volunteers) || Array.isArray(cloudSlot.volunteers)) {
            out.volunteers = [...new Set([...(out.volunteers || []), ...(cloudSlot.volunteers || [])])];
        }
        if (cloudSlot.supervision || out.supervision) {
            out.supervision = { ...(cloudSlot.supervision || {}), ...(out.supervision || {}) };
        }
        if (cloudSlot.allocationLog && !out.allocationLog) out.allocationLog = cloudSlot.allocationLog;
        if (cloudSlot.isAdminLocked && out.isAdminLocked === undefined) out.isAdminLocked = true;
        return out;
    }

    async function commitOps(fb, ops) {
        for (let i = 0; i < ops.length; i += BATCH_LIMIT) {
            const batch = fb.writeBatch(fb.db);
            ops.slice(i, i + BATCH_LIMIT).forEach(fn => fn(batch));
            await batch.commit();
        }
    }

    async function planSlots(fb, cid) {
        const { db, doc, getDoc, deleteField, serverTimestamp } = fb;
        const slotsRef = doc(db, 'colleges', cid, 'system_data', 'slots');
        const snap = await getDoc(slotsRef);
        const raw = snap.exists() ? snap.data().examInvigilationSlots : null;
        if (!raw || raw === '{}') return { summary: 'No old combined slot copy found. Nothing to merge.', ops: [] };
        const legacy = JSON.parse(raw);
        const byShard = {};
        Object.keys(legacy).forEach(k => { (byShard[shardIdOf(k)] = byShard[shardIdOf(k)] || {})[k] = legacy[k]; });
        const sids = Object.keys(byShard);
        const snaps = await Promise.all(sids.map(sid => getDoc(doc(db, 'colleges', cid, 'slots_daily', sid))));
        const ops = [];
        let mergedSessions = 0, newSessions = 0, keptCloudOnly = 0;
        snaps.forEach((s, i) => {
            const sid = sids[i];
            let cloud = {};
            if (s.exists()) { try { cloud = JSON.parse(s.data().data || '{}'); } catch (_) { cloud = {}; } }
            const merged = { ...cloud };
            Object.keys(byShard[sid]).forEach(k => {
                if (cloud[k]) { merged[k] = mergeSlot(byShard[sid][k], cloud[k]); mergedSessions++; }
                else { merged[k] = byShard[sid][k]; newSessions++; }
            });
            keptCloudOnly += Object.keys(cloud).filter(k => !byShard[sid][k]).length;
            const ref = doc(db, 'colleges', cid, 'slots_daily', sid);
            ops.push(b => b.set(ref, { data: JSON.stringify(merged), lastUpdated: serverTimestamp() }));
        });
        // The legacy copy is removed AFTER the shard batches, in a transaction, only if unchanged.
        // (Never in the same batch as shard writes: firestore.rules rejects that.)
        const after = async () => {
            const runTransaction = fb.runTransaction ||
                (await import('https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js')).runTransaction;
            const cleared = await runTransaction(db, async tx => {
                const cur = await tx.get(slotsRef);
                if (!cur.exists() || cur.data().examInvigilationSlots !== raw) return false;
                tx.update(slotsRef, { examInvigilationSlots: deleteField() });
                return true;
            });
            console.log(cleared ? '   Old combined copy removed.' : '   Old combined copy changed meanwhile: kept; run again to merge it.');
        };
        return {
            after,
            summary: `Old combined slot copy found (${Object.keys(legacy).length} sessions over ${sids.length} days). ` +
                `Will merge ${mergedSessions} into existing sessions, add ${newSessions} new, keep ${keptCloudOnly} shard-only sessions, then remove the old copy.`,
            ops
        };
    }

    async function planSeating(fb, cid) {
        const { db, doc, getDoc, getDocs, collection, query, where } = fb;
        const indexSnap = await getDoc(doc(db, 'public_seating', cid));
        const sessions = (indexSnap.exists() && indexSnap.data().sessions) || {};
        const today = new Date(); today.setHours(0, 0, 0, 0);
        const currentPub = {}; // docId -> pubId for live, non-expired AGF publications
        Object.entries(sessions).forEach(([sk, meta]) => {
            const d = sessionDateOf(sk);
            if (meta && meta.docId && meta.pubId && d && d >= today) currentPub[meta.docId] = meta.pubId;
        });
        const all = await getDocs(query(collection(db, 'public_seating'), where('collegeId', '==', cid)));
        const stale = [];
        let kept = 0;
        all.forEach(d => {
            const m = d.id.match(/^(.*)_b(\d+)$/);
            const pubId = d.data().pubId;
            // A bucket has the _bN suffix AND a publish id; full seating docs and the index never have pubId.
            if (!m || Number(m[2]) >= SEAT_BUCKETS || !d.id.startsWith(cid + '_') || !pubId) return;
            if (currentPub[m[1]] && currentPub[m[1]] === pubId) kept++;
            else stale.push(d.ref);
        });
        return {
            summary: `${kept} current kept, ${stale.length} stale to delete (checked ${all.size} seating docs).`,
            ops: stale.map(ref => b => b.delete(ref))
        };
    }

    async function planStaff(fb, cid) {
        const { db, doc, getDoc } = fb;
        const ref = doc(db, 'colleges', cid, 'system_data', 'staff');
        const snap = await getDoc(ref);
        if (!snap.exists()) return { summary: 'No staff directory found.', ops: [] };
        const data = snap.data();
        const markers = Array.isArray(data.deletedStaffEmails) ? data.deletedStaffEmails : [];
        let listed = [];
        try { listed = JSON.parse(data.examStaffData || '[]'); } catch (_) { listed = []; }
        const listedSet = new Set(listed.map(s => norm(s && s.email)).filter(Boolean));
        const stale = markers.filter(e => listedSet.has(norm(e)));
        if (!stale.length) return { summary: `${markers.length} deletion marker(s), none stale.`, ops: [] };
        const keep = markers.filter(e => !listedSet.has(norm(e)));
        return {
            summary: `${stale.length} stale marker(s) (people back in the list: ${stale.join(', ')}) will be removed; ${keep.length} kept.`,
            ops: [b => b.update(ref, { deletedStaffEmails: keep })]
        };
    }

    async function planRegistry(fb, cid) {
        const { db, doc, getDoc, getDocs, collection } = fb;
        const ref = doc(db, 'colleges', cid, 'system_data', 'operations');
        const snap = await getDoc(ref);
        const raw = snap.exists() ? snap.data().examAllKnownSessions : undefined;
        let known = [];
        try { known = typeof raw === 'string' ? JSON.parse(raw) : (Array.isArray(raw) ? raw : []); } catch (_) { known = []; }
        if (!Array.isArray(known)) known = [];
        const tombSnap = await getDoc(doc(db, 'colleges', cid, 'system_data', 'tombstones'));
        const tomb = (tombSnap.exists() && tombSnap.data().tombstones) || {};
        const sessions = await getDocs(collection(db, 'colleges', cid, 'sessions'));
        const have = new Set(known);
        const missing = [];
        sessions.forEach(d => {
            const s = d.data();
            if (!s || !s.date || !s.time) return;
            const key = `${s.date} | ${s.time}`;
            if (!have.has(key) && !tomb[key]) { have.add(key); missing.push(key); }
        });
        if (!missing.length) return { summary: `${known.length} session(s) listed, ${sessions.size} Cloud session record(s): none missing.`, ops: [] };
        const next = [...known, ...missing];
        return {
            summary: `${missing.length} session(s) with a Cloud record missing from the list will be added: ${missing.join(', ')}.`,
            ops: [b => b.set(ref, { examAllKnownSessions: typeof raw === 'string' || raw === undefined ? JSON.stringify(next) : next }, { merge: true })]
        };
    }

    async function run({ apply = false } = {}) {
        const fb = window.firebase;
        const cid = window.currentCollegeId;
        if (!fb || !fb.db || !cid) {
            console.error('❌ Open the ExamFlow main page, sign in as admin and wait for the college to load, then run again.');
            return;
        }
        console.log(`%c${apply ? 'APPLYING' : 'DRY RUN (no changes)'} — college ${cid}`, 'font-weight:bold');
        const steps = [['A. Slots', planSlots], ['B. Seating buckets', planSeating], ['C. Staff markers', planStaff], ['D. Session list', planRegistry]];
        const report = {};
        for (const [label, plan] of steps) {
            try {
                const p = await plan(fb, cid);
                console.log(`${label}: ${p.summary}`);
                if (apply && p.ops.length) {
                    await commitOps(fb, p.ops);
                    if (p.after) await p.after();
                    console.log(`   ✅ ${label}: ${p.ops.length} write(s) done.`);
                }
                report[label] = { summary: p.summary, writes: p.ops.length, done: apply };
            } catch (e) {
                console.error(`   ❌ ${label} failed (nothing else in this step was changed after the error):`, e);
                report[label] = { error: String(e && e.message || e) };
            }
        }
        if (!apply) console.log('To apply:  await DualCompatCleanup.run({ apply: true })');
        return report;
    }

    window.DualCompatCleanup = { run, _mergeSlot: mergeSlot, _shardIdOf: shardIdOf };
    run().catch(e => console.error(e));
})();
