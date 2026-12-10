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
