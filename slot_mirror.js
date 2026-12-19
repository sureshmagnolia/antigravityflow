/**
 * ⚡ SLOT SHARD MIRROR (Firestore cost optimisation)
 * ------------------------------------------------------------------
 * Several flows need "every slots_daily shard as it is in the cloud right now"
 * (merge-before-save, recalculation, invigilation full sync). Reading the whole
 * collection costs one read per day of history, every time.
 *
 * This helper keeps a per-browser mirror of the shards in IndexedDB and, on each
 * call, asks the server only for:
 *   1. shards whose `lastUpdated` is on/after the last one seen (minus a 24 h
 *      look-back to absorb client-clock skew from writers that use `new Date()`),
 *   2. an aggregate COUNT of the collection (1 read per 1000 docs) to detect
 *      deleted shards.
 * If the count does not match, the mirror is older than 7 days, anything throws,
 * or the caller passes { force: true }, it falls back to the original full read.
 * The returned shape is identical in every mode, so callers behave exactly as before.
 */
(function () {
    'use strict';

    const DB_NAME = 'ExamFlowSlotMirror';
    const STORE = 'mirror';
    const MIRROR_VERSION = 1;
    const LOOKBACK_MS = 24 * 60 * 60 * 1000;       // clock-skew safety window
    const FULL_REFRESH_MS = 7 * 24 * 60 * 60 * 1000; // periodic full re-validation

    let dbPromise = null;
    function openMirrorDB() {
        if (dbPromise) return dbPromise;
        dbPromise = new Promise((resolve, reject) => {
            try {
                const req = indexedDB.open(DB_NAME, 1);
                req.onupgradeneeded = () => {
                    if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
                };
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => reject(req.error);
            } catch (e) { reject(e); }
        }).catch(e => { dbPromise = null; throw e; });
        return dbPromise;
    }

    async function loadMirror(cid) {
        try {
            const db = await openMirrorDB();
            return await new Promise(resolve => {
                const r = db.transaction(STORE, 'readonly').objectStore(STORE).get(cid);
                r.onsuccess = () => resolve(r.result || null);
                r.onerror = () => resolve(null);
            });
        } catch (_) { return null; }
    }

    async function saveMirror(cid, mirror) {
        try {
            const db = await openMirrorDB();
            await new Promise(resolve => {
                const tx = db.transaction(STORE, 'readwrite');
                tx.objectStore(STORE).put(mirror, cid);
                tx.oncomplete = resolve;
                tx.onerror = resolve;
                tx.onabort = resolve;
            });
        } catch (_) { /* mirror is an optimisation only */ }
    }

    async function clearMirror(cid) {
        try {
            const db = await openMirrorDB();
            await new Promise(resolve => {
                const tx = db.transaction(STORE, 'readwrite');
                if (cid) tx.objectStore(STORE).delete(cid); else tx.objectStore(STORE).clear();
                tx.oncomplete = resolve;
                tx.onerror = resolve;
            });
        } catch (_) {}
    }

    function tsToMs(v) {
        if (!v) return 0;
        try {
            if (typeof v.toMillis === 'function') return v.toMillis();
            if (v instanceof Date) return v.getTime();
            if (typeof v.seconds === 'number') return v.seconds * 1000 + Math.floor((v.nanoseconds || 0) / 1e6);
        } catch (_) {}
        return 0;
    }

    function rawOf(docData) {
        return (docData && typeof docData.data === 'string') ? docData.data : '{}';
    }

    // Returns an object that mimics the bits of a QuerySnapshot that callers use:
    // .forEach(fn) with docs exposing .id and .data() -> { data: <raw JSON string> }, plus .size
    function asSnapshot(shards) {
        const ids = Object.keys(shards).sort();
        const docs = ids.map(id => ({ id, data: () => ({ data: shards[id] }) }));
        return {
            size: docs.length,
            empty: docs.length === 0,
            docs,
            forEach: (fn) => docs.forEach(fn)
        };
    }

    /**
     * @param {object} fb  { db, collection, getDocs, query, where, getCountFromServer }
     * @param {string} cid college id
     * @param {object} [opts] { force: boolean }
     * @returns {Promise<{ shards: Object<string,string>, snapshot: object, mode: 'full'|'delta', reads: number }>}
     *          shards maps shardId -> raw `data` JSON string, exactly as stored in Firestore.
     */
    async function getShards(fb, cid, opts = {}) {
        const { db, collection, getDocs, query, where, getCountFromServer } = fb || {};
        if (!db || !collection || !getDocs || !cid) throw new Error('SlotMirror: Firebase handles or college id missing');
        const colRef = collection(db, 'colleges', cid, 'slots_daily');

        const fullRead = async () => {
            const snap = await getDocs(colRef);
            const shards = {};
            let watermark = 0;
            snap.forEach(d => {
                const data = d.data() || {};
                shards[d.id] = rawOf(data);
                watermark = Math.max(watermark, tsToMs(data.lastUpdated));
            });
            await saveMirror(cid, { v: MIRROR_VERSION, cid, shards, watermark, fullAt: Date.now() });
            return { shards, snapshot: asSnapshot(shards), mode: 'full', reads: snap.size || 1 };
        };

        const canDelta = typeof getCountFromServer === 'function' && typeof query === 'function' && typeof where === 'function';
        if (opts.force || !canDelta) return fullRead();

        const mirror = await loadMirror(cid);
        if (!mirror || mirror.v !== MIRROR_VERSION || mirror.cid !== cid || !mirror.shards ||
            (Date.now() - (mirror.fullAt || 0)) > FULL_REFRESH_MS) {
            return fullRead();
        }

        try {
            const since = new Date(Math.max(0, (mirror.watermark || 0) - LOOKBACK_MS));
            const [countSnap, deltaSnap] = await Promise.all([
                getCountFromServer(colRef),
                getDocs(query(colRef, where('lastUpdated', '>=', since)))
            ]);
            const shards = Object.assign({}, mirror.shards);
            let watermark = mirror.watermark || 0;
            deltaSnap.forEach(d => {
                const data = d.data() || {};
                shards[d.id] = rawOf(data);
                watermark = Math.max(watermark, tsToMs(data.lastUpdated));
            });
            const cloudCount = countSnap && typeof countSnap.data === 'function' ? countSnap.data().count : -1;
            if (cloudCount !== Object.keys(shards).length) {
                // A shard was deleted (or created without a timestamp): re-validate everything.
                console.log(`⚡ SlotMirror: count mismatch (cloud ${cloudCount} vs mirror ${Object.keys(shards).length}) → full read`);
                return fullRead();
            }
            await saveMirror(cid, { v: MIRROR_VERSION, cid, shards, watermark, fullAt: mirror.fullAt });
            console.log(`⚡ SlotMirror: delta sync (${deltaSnap.size} changed of ${cloudCount} shards)`);
            return { shards, snapshot: asSnapshot(shards), mode: 'delta', reads: (deltaSnap.size || 1) + 1 };
        } catch (e) {
            console.warn('SlotMirror delta failed, falling back to full read:', e);
            return fullRead();
        }
    }

    window.SlotMirror = { getShards, clear: clearMirror };
})();

// 🔁 [SCR5-COMPAT] LegacySlotMerge: folds the legacy combined slot copy (system_data/slots.examInvigilationSlots,
// still written by live scr5's main app) into the daily shards WITHOUT losing anyone, in two steps:
//   1. write merged shards (people from both sides kept; shard-only sessions kept), legacy field untouched;
//   2. remove the legacy field in a transaction, ONLY if it still holds exactly the copy that was merged.
// Shard writes never share a batch with the legacy-field removal: firestore.rules rejects that combination,
// which is how live scr5's overwrite-style conversion is blocked server-side.
(function () {
    'use strict';
    function mergePeople(targetSlot, cloudSlot) {
        const out = { ...(targetSlot || {}) };
        if (!cloudSlot || typeof cloudSlot !== 'object') return out;
        out.assigned = [...new Set([...(out.assigned || []), ...(cloudSlot.assigned || [])])];
        if (cloudSlot.assignmentMeta || out.assignmentMeta) {
            out.assignmentMeta = { ...(cloudSlot.assignmentMeta || {}), ...(out.assignmentMeta || {}) };
        }
        const lUnav = Array.isArray(out.unavailable) ? out.unavailable : [];
        const cUnav = Array.isArray(cloudSlot.unavailable) ? cloudSlot.unavailable : [];
        const uniqueUnavEmails = [...new Set([
            ...lUnav.map(u => typeof u === 'string' ? u : u?.email),
            ...cUnav.map(u => typeof u === 'string' ? u : u?.email)
        ].filter(Boolean))];
        out.unavailable = uniqueUnavEmails.map(email => {
            const cObj = cUnav.find(u => (typeof u === 'string' ? u : u?.email) === email);
            const lObj = lUnav.find(u => (typeof u === 'string' ? u : u?.email) === email);
            return (typeof cObj === 'object' && cObj) || (typeof lObj === 'object' && lObj) || cObj || lObj || email;
        });
        if ((out.attendance && out.attendance.length > 0) || (cloudSlot.attendance && cloudSlot.attendance.length > 0)) {
            out.attendance = [...new Set([...(out.attendance || []), ...(cloudSlot.attendance || [])])];
        }
        out.exchangeRequests = [...new Set([...(out.exchangeRequests || []), ...(cloudSlot.exchangeRequests || [])])];
        if (Array.isArray(out.replaced) || Array.isArray(cloudSlot.replaced)) {
            const seenRep = new Set();
            out.replaced = [...(cloudSlot.replaced || []), ...(out.replaced || [])].filter(item => {
                const sig = JSON.stringify(item);
                if (seenRep.has(sig)) return false;
                seenRep.add(sig);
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

    function shardIdOf(key) {
        try {
            const parts = String(key).split(' | ')[0].trim().replace(/[-/]/g, '.').split('.');
            if (parts.length < 3) return 'unknown';
            return `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
        } catch (_) { return 'unknown'; }
    }

    // fb: { db, doc, getDoc, writeBatch, serverTimestamp, deleteField, runTransaction }
    async function run(fb, cid, oldData, { dryRun = false, clearLegacyField = true } = {}) {
        if (!oldData || oldData === '{}') return { merged: 0, added: 0, keptShardOnly: 0, days: 0, cleared: false };
        const { db, doc, getDoc, writeBatch, serverTimestamp, deleteField, runTransaction } = fb;
        const legacy = JSON.parse(oldData);
        const byShard = {};
        Object.keys(legacy).forEach(k => { const sid = shardIdOf(k); (byShard[sid] = byShard[sid] || {})[k] = legacy[k]; });
        const sids = Object.keys(byShard);
        const snaps = await Promise.all(sids.map(sid => getDoc(doc(db, 'colleges', cid, 'slots_daily', sid))));
        const writes = [];
        let merged = 0, added = 0, keptShardOnly = 0;
        snaps.forEach((snap, idx) => {
            const sid = sids[idx];
            let cloud = {};
            if (snap.exists()) {
                const raw = (snap.data() || {}).data;
                try { cloud = JSON.parse(raw || '{}'); } catch (e) { throw new Error(`Shard ${sid} is unreadable; not touching it`); }
            }
            const out = { ...cloud };
            Object.keys(byShard[sid]).forEach(k => {
                if (cloud[k]) { out[k] = mergePeople(byShard[sid][k], cloud[k]); merged++; }
                else { out[k] = byShard[sid][k]; added++; }
            });
            keptShardOnly += Object.keys(cloud).filter(k => !byShard[sid][k]).length;
            writes.push([doc(db, 'colleges', cid, 'slots_daily', sid), out]);
        });
        const result = { merged, added, keptShardOnly, days: sids.length, cleared: false };
        if (dryRun) return result;
        for (let i = 0; i < writes.length; i += 450) {
            const batch = writeBatch(db);
            writes.slice(i, i + 450).forEach(([ref, out]) => batch.set(ref, { data: JSON.stringify(out), lastUpdated: serverTimestamp() }));
            await batch.commit();
        }
        if (!clearLegacyField) return result;
        const slotsRef = doc(db, 'colleges', cid, 'system_data', 'slots');
        result.cleared = await runTransaction(db, async tx => {
            const cur = await tx.get(slotsRef);
            if (!cur.exists() || cur.data().examInvigilationSlots !== oldData) return false; // newer copy: merged next time
            tx.update(slotsRef, { examInvigilationSlots: deleteField() });
            return true;
        });
        return result;
    }

    window.LegacySlotMerge = { run, mergePeople, shardIdOf };
})();
