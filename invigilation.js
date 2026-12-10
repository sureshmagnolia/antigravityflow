import { getAuth, signInWithPopup, signInWithRedirect, getRedirectResult, GoogleAuthProvider, signOut, onAuthStateChanged  }
    from "https://www.gstatic.com/firebasejs/10.7.1/firebase-auth.js";
import { getFirestore, doc, getDoc, setDoc, updateDoc, arrayUnion, arrayRemove, deleteField, collection, query, where, getDocs, orderBy, documentId, onSnapshot, serverTimestamp, limit, startAfter, endBefore, limitToLast, writeBatch, getCountFromServer }
    from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";
// 🔁 [SCR5-COMPAT]: AGF keeps scr5-compatible behaviour while live scr5 shares the same Firebase data.
// REMOVE AFTER AGF IS MERGED TO scr5 (see SCR5_COMPAT.md). Mirrors the flag in app.js.
window.SCR5_COMPAT = true;
// --- NEW IMPORTS FOR RECAPTCHA (Add this) ---
import { initializeAppCheck, ReCaptchaV3Provider } 
    from "https://www.gstatic.com/firebasejs/10.7.1/firebase-app-check.js";
import { getApp } 
    from "https://www.gstatic.com/firebasejs/10.7.1/firebase-app.js";

// --- INITIALIZE APP CHECK ---
const app = getApp(); 

// 1. DYNAMIC DEBUG MODE
// This automatically detects if you are running locally or on the live web.
const hostname = window.location.hostname;

if (hostname === "localhost" || hostname === "127.0.0.1" || hostname.includes("192.168.")) {
    // DEVELOPMENT MODE: Use Debug Token
    self.FIREBASE_APPCHECK_DEBUG_TOKEN = true;
    console.log(`🛡️ App Check: Debug Mode Enabled for ${hostname}`);
} else {
    // PRODUCTION MODE: Use Real reCAPTCHA
    console.log("🛡️ App Check: Production Mode (Live Site)");
}

// 2. START APP CHECK
const appCheck = initializeAppCheck(app, {
    // Your public Site Key
        provider: new ReCaptchaV3Provider('6LdD78MsAAAAABesH03GhDS38SaGyS4zOecvYPve'),

    // Automatically refresh the token in the background
    isTokenAutoRefreshEnabled: true 
});
const auth = window.firebase.auth;
const db = window.firebase.db;
const provider = window.firebase.provider;
// ⚡ FIX: Gracefully handle mobile browser partition and redirect errors
getRedirectResult(auth).catch((error) => {
    if (error.code === 'auth/missing-initial-state') {
        console.warn("Caught partitioned storage redirect error.");
        UiModal.alert("⚠️ Login Blocked by Browser Privacy Settings.\n\nTo fix this: Open this page directly in a standard browser (like Chrome or Safari). If you opened this link inside an app like WhatsApp or Telegram, the login system is blocked.");
    } else {
        console.error("Auth Error:", error);
    }
});


// --- CONFIG ---
const SUPER_ADMIN_EMAIL = "sureshmagnolia@gmail.com";
const DEFAULT_DESIGNATIONS = { "Assistant Professor": 2, "Associate Professor": 1, "Guest Lecturer": 4, "Professor": 0 };

// CANONICAL ROLE NAMES (The "Official" System Names)
const ROLE_CS = "Chief Superintendent";
const ROLE_SAS = "Senior Asst. Superintendent";
const ROLE_PRINCIPAL = "Principal";

// Protected Roles (Cannot be deleted)
const SYSTEM_ROLES = [ROLE_CS, ROLE_SAS, ROLE_PRINCIPAL];

// Default Config (Uses the constants)
const DEFAULT_ROLES = {
    "Vice Principal": 0,
    "HOD": 1,
    "Warden": 0,
    "Exam Chief": 0,
    [ROLE_CS]: 0,
    [ROLE_SAS]: 0,
    [ROLE_PRINCIPAL]: 0
};

// Add with other defaults
const DEFAULT_DEPARTMENTS = [
    { name: "English", email: "" },
    { name: "Malayalam", email: "" },
    { name: "Commerce", email: "" },
    { name: "Mathematics", email: "" },
    { name: "Physics", email: "" },
    { name: "Computer Science", email: "" },
    { name: "Botany", email: "" },
    { name: "Zoology", email: "" },
    { name: "History", email: "" },
    { name: "Economics", email: "" }
];

// Add with other state variables
let departmentsConfig = [];

// --- STATE ---
let currentUser = null;
let currentCollegeId = null;
let collegeData = null;
let staffData = [];
let invigilationSlots = {};
window._debugSlots = () => invigilationSlots;
window._debugRefresh = () => refreshSlotsUI();
window._debugSyncSlots = () => syncSlotsToCloud("FORCE_OVERWRITE");
window.setInvigilationSlotsForRestore = (slots) => { invigilationSlots = slots; };
let collegeName = 'Loading College...';
let collegeSettings = {};
let designationsConfig = {};
let rolesConfig = {};


let currentCalDate = new Date();
let isAdmin = false;
let cloudUnsubscribe = null;
let slotsUnsubscribe = null;
let staffUnsubscribe = null;
let allocUnsubscribe = null; // For invigilation mapping
let sessionsUnsubscribe = null; // <--- ADD THIS LINE
let visibilityPauseTimer = null;
let listenersPausedByVisibility = false;
const VISIBILITY_PAUSE_GRACE_MS = 2 * 60 * 1000; // 2-minute grace cooldown before pausing listeners
let advanceUnavailability = {}; // Stores { "DD.MM.YYYY": { FN: [], AN: [] } }
let globalDutyTarget = 2; // Default
let guestGlobalTarget = 2; // Default (Guest Lecturer Base)
let vacationDutyTarget = 0; // Default (Vacation Target)
let googleScriptUrl = "";
let isEmailConfigLocked = true; // <--- NEW
let isRoleLocked = true;
let isDeptLocked = true;
let isStaffListLocked = true; // Default to Locked
let currentSubstituteCandidate = null; // Stores selected staff for substitution
let isGlobalTargetLocked = true; // <--- NEW
let currentAdminDate = new Date(); // Tracks the currently viewed month in Admin
let tempAttendanceBatch = {}; // Stores parsed CSV data grouped by session key
let isBulkSendingCancelled = false; // <--- NEW FLAG

// =========================================================================
// ☁️ INVIGILATION CLOUD SYNC GUARD & PERSISTENT RETRY QUEUE
//   • Preserves Faculty Attendance, Volunteering, Unavailability, & Staff
//   • Queues offline / interrupted writes in localStorage and auto-retries online
// =========================================================================
const invigCloudSyncState = {
    failedOnce: false,
    isRetrying: false,
    retryTimer: null,
    successTimer: null,
    slotKeys: new Set(),
    fullSlotsMode: null, // null | 'FORCE_OVERWRITE' | 'SYSTEM_WIPE'
    staff: false,
    deletedStaffEmails: new Set(),
    advanceUnav: false,
    advanceUnavDates: new Set(),
    addAccess: new Set(),
    removeAccess: new Set(),
    lastError: ''
};

function getInvigPendingStorageKey(cid = currentCollegeId) {
    return cid ? `invigPendingCloudSyncs_${cid}` : null;
}

function invigHasPendingType(type) {
    if (type === 'slots') return Boolean(invigCloudSyncState.fullSlotsMode) || invigCloudSyncState.slotKeys.size > 0;
    if (type === 'staff') return invigCloudSyncState.staff || invigCloudSyncState.deletedStaffEmails.size > 0;
    if (type === 'advanceUnav') return invigCloudSyncState.advanceUnav || invigCloudSyncState.advanceUnavDates.size > 0;
    return false;
}

function invigHasAnyPendingSync() {
    return (
        invigHasPendingType('slots') ||
        invigHasPendingType('staff') ||
        invigHasPendingType('advanceUnav') ||
        invigCloudSyncState.addAccess.size > 0 ||
        invigCloudSyncState.removeAccess.size > 0
    );
}

function persistInvigPendingSyncState() {
    try {
        const storageKey = getInvigPendingStorageKey();
        if (!storageKey) return;
        if (!invigHasAnyPendingSync()) {
            localStorage.removeItem(storageKey);
            return;
        }
        localStorage.setItem(storageKey, JSON.stringify({
            lastError: invigCloudSyncState.lastError || '',
            slotKeys: Array.from(invigCloudSyncState.slotKeys),
            fullSlotsMode: invigCloudSyncState.fullSlotsMode,
            staff: Boolean(invigCloudSyncState.staff),
            deletedStaffEmails: Array.from(invigCloudSyncState.deletedStaffEmails),
            advanceUnav: Boolean(invigCloudSyncState.advanceUnav),
            advanceUnavDates: Array.from(invigCloudSyncState.advanceUnavDates),
            addAccess: Array.from(invigCloudSyncState.addAccess),
            removeAccess: Array.from(invigCloudSyncState.removeAccess)
        }));
    } catch (e) {
        console.warn('Could not persist invig pending sync state:', e);
    }
}

function hydrateInvigPendingSyncState(cid) {
    invigCloudSyncState.slotKeys.clear();
    invigCloudSyncState.fullSlotsMode = null;
    invigCloudSyncState.staff = false;
    invigCloudSyncState.deletedStaffEmails.clear();
    invigCloudSyncState.advanceUnav = false;
    invigCloudSyncState.advanceUnavDates.clear();
    invigCloudSyncState.addAccess.clear();
    invigCloudSyncState.removeAccess.clear();
    invigCloudSyncState.failedOnce = false;
    invigCloudSyncState.lastError = '';

    const storageKey = getInvigPendingStorageKey(cid);
    if (!storageKey) {
        renderInvigSyncBanner('hidden');
        return;
    }
    try {
        const raw = localStorage.getItem(storageKey);
        if (raw) {
            const p = JSON.parse(raw);
            (p.slotKeys || []).forEach(k => { if (k) invigCloudSyncState.slotKeys.add(k); });
            invigCloudSyncState.fullSlotsMode = p.fullSlotsMode || null;
            invigCloudSyncState.staff = Boolean(p.staff);
            (p.deletedStaffEmails || []).forEach(e => { if (e) invigCloudSyncState.deletedStaffEmails.add(e); });
            invigCloudSyncState.advanceUnav = Boolean(p.advanceUnav);
            (p.advanceUnavDates || []).forEach(d => { if (d) invigCloudSyncState.advanceUnavDates.add(d); });
            (p.addAccess || []).forEach(e => { if (e) invigCloudSyncState.addAccess.add(e); });
            (p.removeAccess || []).forEach(e => { if (e) invigCloudSyncState.removeAccess.add(e); });
            invigCloudSyncState.lastError = p.lastError || 'Previous sync did not finish.';

            // Restore local snapshots from localStorage into memory so pending changes are preserved on reload
            if (invigHasPendingType('slots')) {
                const sRaw = localStorage.getItem('examInvigilationSlots');
                if (sRaw) {
                    const parsedSlots = JSON.parse(sRaw);
                    if (parsedSlots && Object.keys(parsedSlots).length > 0) invigilationSlots = parsedSlots;
                }
            }
            if (invigHasPendingType('advanceUnav')) {
                const uRaw = localStorage.getItem('invigAdvanceUnavailability');
                if (uRaw) advanceUnavailability = JSON.parse(uRaw) || {};
            }
            if (invigHasPendingType('staff')) {
                const stRaw = localStorage.getItem('examStaffData');
                if (stRaw) {
                    staffData = JSON.parse(stRaw) || [];
                    if (typeof refreshStaffMap === 'function') refreshStaffMap();
                }
            }
            if (invigHasAnyPendingSync()) {
                invigCloudSyncState.failedOnce = true;
            }
        }
    } catch (e) {
        console.warn('Could not hydrate invig pending sync state:', e);
    }

    if (invigCloudSyncState.failedOnce && invigHasAnyPendingSync()) {
        renderInvigSyncBanner('failed');
        if (navigator.onLine && typeof window.retryPendingInvigSyncs === 'function') {
            setTimeout(() => window.retryPendingInvigSyncs({ manual: false }), 1000);
        }
    } else {
        renderInvigSyncBanner('hidden');
    }
}

function renderInvigSyncBanner(forcedMode = null, customText = null) {
    const banner = document.getElementById('invig-sync-banner');
    if (!banner) return;
    if (invigCloudSyncState.successTimer && forcedMode !== 'success') {
        clearTimeout(invigCloudSyncState.successTimer);
        invigCloudSyncState.successTimer = null;
    }

    let mode = forcedMode;
    if (!mode) mode = (invigCloudSyncState.failedOnce || invigHasAnyPendingSync()) ? 'failed' : 'hidden';
    if (mode === 'hidden') {
        banner.classList.add('hidden');
        return;
    }

    const animEl = document.getElementById('invig-sync-bar-anim');
    const iconEl = document.getElementById('invig-sync-icon');
    const titleEl = document.getElementById('invig-sync-title');
    const countEl = document.getElementById('invig-sync-count');
    const detailEl = document.getElementById('invig-sync-detail');
    const retryBtn = document.getElementById('invig-sync-retry-btn');

    const parts = [];
    if (invigCloudSyncState.fullSlotsMode) parts.push('All Slots');
    else invigCloudSyncState.slotKeys.forEach(k => parts.push(`Slot (${k})`));
    if (invigHasPendingType('staff')) parts.push('Staff Directory');
    if (invigHasPendingType('advanceUnav')) parts.push('Advance Leave');
    if (invigCloudSyncState.addAccess.size > 0 || invigCloudSyncState.removeAccess.size > 0) parts.push('Portal Access');

    if (mode === 'syncing') {
        banner.className = 'shrink-0 w-full z-40 relative bg-indigo-50 border-b border-indigo-300 text-indigo-950 shadow-sm';
        if (animEl) animEl.classList.remove('hidden');
        if (iconEl) { iconEl.className = 'w-6 h-6 rounded-full bg-indigo-100 text-indigo-600 flex items-center justify-center shrink-0 text-xs font-bold animate-spin'; iconEl.textContent = '↻'; }
        if (titleEl) titleEl.textContent = 'Re-syncing Invigilation Changes to Cloud...';
        if (countEl) { countEl.textContent = `${Math.max(1, parts.length)} syncing`; countEl.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-indigo-600 text-white animate-pulse'; }
        if (detailEl) detailEl.textContent = customText || `Uploading: ${parts.join(', ')}`;
        if (retryBtn) { retryBtn.disabled = true; retryBtn.textContent = 'Syncing...'; }
        banner.classList.remove('hidden');
        return;
    }

    if (mode === 'success') {
        banner.className = 'shrink-0 w-full z-40 relative bg-emerald-50 border-b border-emerald-300 text-emerald-950 shadow-sm';
        if (animEl) animEl.classList.add('hidden');
        if (iconEl) { iconEl.className = 'w-6 h-6 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center shrink-0 text-xs font-bold'; iconEl.textContent = '✓'; }
        if (titleEl) titleEl.textContent = 'Invigilation Data Synced to Cloud!';
        if (countEl) { countEl.textContent = 'Synced'; countEl.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-600 text-white'; }
        if (detailEl) detailEl.textContent = customText || 'All attendance, volunteering, leave & staff updates are saved.';
        if (retryBtn) retryBtn.classList.add('hidden');
        banner.classList.remove('hidden');
        invigCloudSyncState.successTimer = setTimeout(() => {
            invigCloudSyncState.successTimer = null;
            if (!invigHasAnyPendingSync()) {
                banner.classList.add('hidden');
                if (retryBtn) retryBtn.classList.remove('hidden');
            }
        }, 2400);
        return;
    }

    banner.className = 'shrink-0 w-full z-40 relative bg-amber-50 border-b border-amber-300 text-amber-950 shadow-sm';
    if (animEl) animEl.classList.add('hidden');
    if (iconEl) { iconEl.className = 'w-6 h-6 rounded-full bg-red-100 text-red-600 flex items-center justify-center shrink-0 text-xs font-bold animate-pulse'; iconEl.textContent = '!'; }
    if (titleEl) titleEl.textContent = navigator.onLine ? 'Cloud Sync Incomplete — Saved Locally Only' : 'No Internet — Saved Locally (Will Auto-Sync)';
    if (countEl) { countEl.textContent = `${Math.max(1, parts.length)} pending`; countEl.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-red-600 text-white'; }
    if (detailEl) detailEl.textContent = `Pending: ${parts.join(', ') || 'Updates'} (${invigCloudSyncState.lastError || 'Offline'}).`;
    if (retryBtn) { retryBtn.classList.remove('hidden'); retryBtn.disabled = false; retryBtn.textContent = 'Retry Sync'; }
    banner.classList.remove('hidden');
}

async function invigCloudOp(opOrPromise, stepLabel = 'Cloud update', timeoutMs = 20000) {
    if (!navigator.onLine) {
        const err = new Error(`No internet connection during ${stepLabel}.`);
        err.code = 'CLOUD_OFFLINE';
        throw err;
    }
    let onOffline = null;
    let timerId = null;
    const offlinePromise = new Promise((_, reject) => {
        onOffline = () => reject(Object.assign(new Error(`Connection lost halfway during ${stepLabel}.`), { code: 'CLOUD_CONNECTION_LOST' }));
        window.addEventListener('offline', onOffline, { once: true });
    });
    const timeoutPromise = new Promise((_, reject) => {
        timerId = setTimeout(() => reject(Object.assign(new Error(`Timed out while ${stepLabel}.`), { code: 'CLOUD_TIMEOUT' })), timeoutMs);
    });
    const opPromise = (typeof opOrPromise === 'function') ? Promise.resolve().then(() => opOrPromise()) : Promise.resolve(opOrPromise);
    try {
        const res = await Promise.race([opPromise, offlinePromise, timeoutPromise]);
        if (!navigator.onLine) throw Object.assign(new Error(`Connection lost during ${stepLabel}.`), { code: 'CLOUD_CONNECTION_LOST' });
        return res;
    } finally {
        if (timerId) clearTimeout(timerId);
        if (onOffline) window.removeEventListener('offline', onOffline);
    }
}

function getDeletedStaffSet() {
    try {
        const raw = JSON.parse(localStorage.getItem('examDeletedStaff') || '[]');
        return new Set((Array.isArray(raw) ? raw : []).map(e => String(e || '').trim().toLowerCase()).filter(Boolean));
    } catch (_) {
        return new Set();
    }
}

function recordDeletedStaffEmail(email) {
    const clean = String(email || '').trim().toLowerCase();
    if (!clean) return;
    const s = getDeletedStaffSet();
    s.add(clean);
    try { localStorage.setItem('examDeletedStaff', JSON.stringify(Array.from(s))); } catch (_) {}
}

function clearDeletedStaffEmail(email) {
    const clean = String(email || '').trim().toLowerCase();
    if (!clean) return;
    const s = getDeletedStaffSet();
    if (s.delete(clean)) {
        try { localStorage.setItem('examDeletedStaff', JSON.stringify(Array.from(s))); } catch (_) {}
    }
}

function invigSlotHasPeople(slot) {
    if (!slot || typeof slot !== 'object') return false;
    return (
        (Array.isArray(slot.assigned) && slot.assigned.length > 0) ||
        (Array.isArray(slot.unavailable) && slot.unavailable.length > 0) ||
        (Array.isArray(slot.attendance) && slot.attendance.length > 0) ||
        (Array.isArray(slot.exchangeRequests) && slot.exchangeRequests.length > 0) ||
        (Array.isArray(slot.replaced) && slot.replaced.length > 0) ||
        Boolean(slot.supervision && (slot.supervision.cs || slot.supervision.sas))
    );
}

function invigMergePeopleIntoSlot(targetSlot, cloudSlot) {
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
    if (cloudSlot.supervision || out.supervision) {
        out.supervision = { ...(cloudSlot.supervision || {}), ...(out.supervision || {}) };
    }
    if (cloudSlot.allocationLog && !out.allocationLog) out.allocationLog = cloudSlot.allocationLog;
    if (cloudSlot.isAdminLocked && out.isAdminLocked === undefined) out.isAdminLocked = true;
    return out;
}

window.retryPendingInvigSyncs = async function({ manual = false } = {}) {
    if (!currentCollegeId || !navigator.onLine) {
        if (manual) await UiModal.alert('⚠️ No internet connection. Invigilation changes remain safely saved locally and will sync automatically when online.');
        return false;
    }
    if (invigCloudSyncState.isRetrying || !invigHasAnyPendingSync()) return true;
    invigCloudSyncState.isRetrying = true;
    renderInvigSyncBanner('syncing');
    try {
        const addList = Array.from(invigCloudSyncState.addAccess);
        for (const em of addList) {
            await addStaffAccess(em, { fromRetry: true });
            invigCloudSyncState.addAccess.delete(em);
            persistInvigPendingSyncState();
        }
        const remList = Array.from(invigCloudSyncState.removeAccess);
        for (const em of remList) {
            await removeStaffAccess(em, { fromRetry: true });
            invigCloudSyncState.removeAccess.delete(em);
            persistInvigPendingSyncState();
        }
        if (invigHasPendingType('staff')) {
            const delEmails = Array.from(invigCloudSyncState.deletedStaffEmails);
            const ok = await syncStaffToCloud(delEmails.length === 1 ? delEmails[0] : null, { fromRetry: true });
            if (!ok) throw new Error(invigCloudSyncState.lastError || 'Staff sync retry failed.');
            invigCloudSyncState.staff = false;
            invigCloudSyncState.deletedStaffEmails.clear();
            persistInvigPendingSyncState();
        }
        if (invigHasPendingType('advanceUnav')) {
            const dates = Array.from(invigCloudSyncState.advanceUnavDates);
            const ok = await saveAdvanceUnavailability(dates.length === 1 ? dates[0] : null, { fromRetry: true });
            if (!ok) throw new Error(invigCloudSyncState.lastError || 'Advance leave sync retry failed.');
            invigCloudSyncState.advanceUnav = false;
            invigCloudSyncState.advanceUnavDates.clear();
            persistInvigPendingSyncState();
        }
        if (invigCloudSyncState.fullSlotsMode) {
            const mode = invigCloudSyncState.fullSlotsMode;
            const ok = await syncSlotsToCloud(mode, { fromRetry: true });
            if (!ok) throw new Error(invigCloudSyncState.lastError || 'Slot batch sync retry failed.');
            invigCloudSyncState.fullSlotsMode = null;
            invigCloudSyncState.slotKeys.clear();
            persistInvigPendingSyncState();
        } else if (invigCloudSyncState.slotKeys.size > 0) {
            const keys = Array.from(invigCloudSyncState.slotKeys);
            for (const k of keys) {
                const ok = await syncSlotsToCloud(k, { fromRetry: true });
                if (!ok) throw new Error(invigCloudSyncState.lastError || `Slot (${k}) retry failed.`);
                invigCloudSyncState.slotKeys.delete(k);
                persistInvigPendingSyncState();
            }
        }
        invigCloudSyncState.failedOnce = false;
        invigCloudSyncState.lastError = '';
        persistInvigPendingSyncState();
        renderInvigSyncBanner('success');
        return true;
    } catch (e) {
        console.error('Invigilation retry sync error:', e);
        invigCloudSyncState.failedOnce = true;
        invigCloudSyncState.lastError = e.message || String(e);
        persistInvigPendingSyncState();
        renderInvigSyncBanner('failed');
        if (manual) await UiModal.alert(`⚠️ Retry Failed: ${invigCloudSyncState.lastError}`);
        return false;
    } finally {
        invigCloudSyncState.isRetrying = false;
    }
};
let lastManualRanking = []; // Stores the scoring snapshot for the open modal
let currentEmailQueue = []; // Stores the list for bulk sending
let vacationStart = "";
let vacationEnd = "";
let vacationExtraHolidays = new Set();
let currentStaffPage = 1;
const STAFF_PER_PAGE = 20;
let currentRankPage = 1;
const RANK_PER_PAGE = 20;
// --- DOM ELEMENTS ---
const views = { login: document.getElementById('view-login'), admin: document.getElementById('view-admin'), staff: document.getElementById('view-staff') };
const ui = {
    headerName: document.getElementById('header-college-name'), authSection: document.getElementById('auth-section'),
    userName: document.getElementById('user-name'), userRole: document.getElementById('user-role'),
    staffTableBody: document.getElementById('staff-table-body'),
    adminSlotsGrid: document.getElementById('admin-slots-grid'),
    staffSlotsGrid: document.getElementById('staff-slots-grid'),
    calGrid: document.getElementById('calendar-grid'),
    calTitle: document.getElementById('cal-month-title'),
    staffRankList: document.getElementById('staff-rank-list'),
    attSessionSelect: document.getElementById('attendance-session-select'),
    attArea: document.getElementById('attendance-area'),
    attList: document.getElementById('attendance-list'),
    attPlaceholder: document.getElementById('attendance-placeholder'),
    attSubSelect: document.getElementById('att-substitute-select')
};

// --- AUTHENTICATION ---
onAuthStateChanged(auth, async (user) => {
    if (user) {
        currentUser = user;

        // 🛡️ Idle Lock Check: Prevent costly listeners if locked due to inactivity
        if (sessionStorage.getItem('invig_idle_lock') === 'true') {
            console.warn("Session paused due to inactivity. Awaiting manual resume.");
            showView('login');
            document.getElementById('auth-section').classList.add('hidden');
            const loginBtn = document.getElementById('login-btn');
            loginBtn.innerText = "Session Paused - Click to Resume";
            return;
        }

        // Fix: Verify function exists before calling
        if (typeof handleLogin === 'function') {
            await handleLogin(user);
        } else {
            console.error("Critical Error: handleLogin function is missing!");
            await UiModal.alert("System Error: Login function not found. Please refresh.");
        }
    } else {
        // Logout Cleanup
        currentUser = null;
        isAdmin = false;
        if (cloudUnsubscribe) cloudUnsubscribe();
        if (slotsUnsubscribe) slotsUnsubscribe();
        if (staffUnsubscribe) staffUnsubscribe();

        showView('login');
        document.getElementById('auth-section').classList.add('hidden');
    }
});

document.getElementById('login-btn').addEventListener('click', () => {
    // 🛡️ Idle Lock Resume
    if (sessionStorage.getItem('invig_idle_lock') === 'true') {
        sessionStorage.removeItem('invig_idle_lock');
        document.getElementById('login-btn').innerText = "Resuming...";
        window.location.reload();
        return;
    }

    signInWithPopup(auth, provider).catch(err => {
        console.warn("Popup blocked or failed, attempting redirect...", err);
        if (err.code === 'auth/popup-blocked') signInWithRedirect(auth, provider);
    });
});

document.getElementById('logout-btn').addEventListener('click', () => {
    sessionStorage.removeItem('invig_idle_lock'); // Clear lock on manual logout
    try {
        if (typeof currentCollegeId !== 'undefined' && currentCollegeId) {
            localStorage.removeItem(`invigStaffCache_${currentCollegeId}`);
            localStorage.removeItem(`invigPastSlotsCache_${currentCollegeId}`);
        }
    } catch (_) {}
    signOut(auth).then(() => window.location.reload());
});

// --- INACTIVITY IDLE LOCK (Cost Saving without Global Logout) ---
let inactivityTimer;
const INACTIVITY_LIMIT = 10 * 60 * 1000; // 10 minutes

function resetInactivityTimer() {
    clearTimeout(inactivityTimer);
    // Only set timer if user is logged in and not already paused
    if (typeof currentUser !== 'undefined' && currentUser && !document.getElementById('session-paused-overlay')) {
        inactivityTimer = setTimeout(() => {
            console.warn("Auto-pausing session due to 10 minutes of inactivity to save Firebase costs.");
            pauseInvigilationSession();
        }, INACTIVITY_LIMIT);
    }
}

function stopAllInvigilationListeners() {
    console.log("🛑 Stopping all active Firestore listeners...");
    if (visibilityPauseTimer) {
        clearTimeout(visibilityPauseTimer);
        visibilityPauseTimer = null;
    }
    if (cloudUnsubscribe) cloudUnsubscribe();
    if (slotsUnsubscribe) slotsUnsubscribe();
    if (staffUnsubscribe) staffUnsubscribe();
    if (sessionsUnsubscribe) sessionsUnsubscribe();
    if (typeof presenceUnsubscribe === 'function') presenceUnsubscribe();

    cloudUnsubscribe = null;
    slotsUnsubscribe = null;
    staffUnsubscribe = null;
    sessionsUnsubscribe = null;
    presenceUnsubscribe = null;
}

function pauseInvigilationSession() {
    listenersPausedByVisibility = false;
    stopAllInvigilationListeners();

    // Create Pause Overlay
    const overlay = document.createElement('div');
    overlay.id = 'session-paused-overlay';
    overlay.className = "fixed inset-0 bg-black bg-opacity-80 backdrop-blur-md z-[1000] flex flex-col items-center justify-center text-white p-6 text-center animate-fadeIn";
    overlay.innerHTML = `
        <div class="max-w-md bg-gray-900 border border-gray-800 p-8 rounded-2xl shadow-2xl">
            <div class="text-5xl mb-4">⏳</div>
            <h2 class="text-2xl font-bold mb-2">Session Paused</h2>
            <p class="text-gray-400 text-sm mb-6 leading-relaxed">
                Your Invigilation session was paused after 10 minutes of inactivity.
                Your login remains active.
            </p>
        <button onclick="window.location.reload()"
                    class="w-full bg-blue-600 hover:bg-blue-700 text-white font-bold py-3 px-6 rounded-xl transition-all active:scale-95 shadow-lg"> 
                Resume Session
            </button>
            <button onclick="window.firebase.signOut(window.firebase.auth).then(() => window.location.reload())"
                    class="mt-4 text-gray-500 hover:text-red-400 text-xs font-medium transition-colors">
                Logout Completely
            </button>
        </div>
    `;
    document.body.appendChild(overlay);
}

// Track user interaction to reset the timer (using passive listeners for performance)
['mousemove', 'keydown', 'scroll', 'click', 'touchstart'].forEach(event => {
    window.addEventListener(event, resetInactivityTimer, { passive: true });
});
// --- CORE FUNCTIONS ---

async function handleLogin(user) {
    document.getElementById('login-btn').innerText = "Verifying...";
    console.log("👤 Handling login for:", user.email);

    // 1. URL ID Check (Highest Priority)
    const urlParams = new URLSearchParams(window.location.search);
    const urlId = urlParams.get('id');
    if (urlId) {
        await verifyAndLaunch(urlId, user);
        return;
    }

    // 2. Cache Check (Optimization - Zero Reads)
    const cachedId = localStorage.getItem('my_college_id');
    if (cachedId) {
        console.log("⚡ Fast Login via Cache:", cachedId);
        const success = await verifyAndLaunch(cachedId, user, true);
        if (success) return; // If cache is bad, silently fall through to Database Search
    }


    // 3. Database Search (Fallback - Costs Reads)
    try {
        // 👑 SUPER ADMIN BYPASS: If no college in URL or cache, load College Picker instead of blocking
        if (user && user.email === SUPER_ADMIN_EMAIL) {
            console.log("👑 Super Admin detected. Opening College Selector...");
            document.getElementById('login-btn').innerText = "Select College";
            if (typeof window.openSuperAdminCollegeModal === 'function') {
                await window.openSuperAdminCollegeModal();
            }
            return;
        }

        const collegesRef = collection(db, "colleges");
        const [adminSnap, staffSnap] = await Promise.all([
            getDocs(query(collegesRef, where("allowedUsers", "array-contains", user.email))),
            getDocs(query(collegesRef, where("staffAccessList", "array-contains", user.email)))
        ]);

        if (!adminSnap.empty) {
            await verifyAndLaunch(adminSnap.docs[0].id, user);
            return;
        }
        if (!staffSnap.empty) {
            await verifyAndLaunch(staffSnap.docs[0].id, user);
            return;
        }

        await UiModal.alert("⛔ Access Denied. Your email is not found in any college.");
        signOut(auth);
        document.getElementById('login-btn').innerText = "Login with Google";

    } catch (e) {
        console.error("Login Error:", e);
        await UiModal.alert("Login Error: " + e.message);
    }
}

// Helper: Verify permission and launch dashboard
async function verifyAndLaunch(collegeId, user, isSilentCacheCheck = false) {
    try {
        const docRef = doc(db, "colleges", collegeId);
        const snap = await getDoc(docRef);

        if (snap.exists()) {
            const data = snap.data();
            window._preloadedCollegeDoc = { id: collegeId, data, fetchedAt: Date.now() };
            
            // Check Role (👑 Super Admin automatically gains Admin privileges without faculty listing)
            const isSuper = (user && user.email === SUPER_ADMIN_EMAIL);
            const isAdmin = isSuper || data.allowedUsers?.includes(user.email);
            const isStaff = data.staffAccessList?.includes(user.email);
            const sList = JSON.parse(data.examStaffData || '[]');
            const isStaffData = sList.some(s => s.email && s.email.toLowerCase() === user.email.toLowerCase());

            if (isAdmin || isStaff || isStaffData) {
                // Success: Cache ID and Start
                localStorage.setItem('my_college_id', collegeId);
                const role = isSuper ? "SUPER ADMIN" : (isAdmin ? "Admin" : "Staff");
                // 🛡️ Save Admin status for Drive Reactive Sync
                localStorage.setItem('isAdminUser', isAdmin ? 'true' : 'false');
                initializeSession(collegeId, isAdmin, role);
                return true;
            } else {
                throw new Error("Permission Denied.");
            }
        } else {
            throw new Error("College not found.");
        }
    } catch (e) {
        console.error("Launch Error:", e);
        localStorage.removeItem('my_college_id'); // Clear invalid cache
        if (isSilentCacheCheck) return false; // Silently fail and let the main login function search the DB
        
        await UiModal.alert("⛔ Login Failed: " + e.message);
        //signOut(auth);
        document.getElementById('login-btn').innerText = "Login with Google";
        return false;
    }
}
function initializeSession(id, adminStatus, roleName) {
    console.log(`✅ Initializing Session: ${id} as ${roleName}`);
    currentCollegeId = id;
    isAdmin = adminStatus;
    hydrateInvigPendingSyncState(id);

    // Show Super Admin Switch College button if logged in as Super Admin
    if (currentUser && currentUser.email === SUPER_ADMIN_EMAIL) {
        const switchBtn = document.getElementById('btn-super-admin-switch');
        if (switchBtn) switchBtn.classList.remove('hidden');
    }

    if (typeof window.initLivePresence === 'function') {
        window.initLivePresence(currentUser.email, currentUser.displayName || roleName, isAdmin);
    }

    // Start Data Sync (This loads the dashboard)
    setupLiveSync(currentCollegeId, isAdmin ? 'admin' : 'staff');
}

function getSlotShardIdLocal(key) {
    try {
        const [dRaw] = String(key || '').split(' | ');
        const parts = (dRaw || '').trim().replace(/[-/]/g, '.').split('.');
        if (parts.length < 3) return "unknown";
        if (parts[0].length === 4) {
            return `${parts[0]}-${parts[1].padStart(2, '0')}-${parts[2].padStart(2, '0')}`;
        }
        return `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
    } catch (_) {
        return "unknown";
    }
}

function getIsoDaysAgoLocal(days = 7) {
    const dt = new Date();
    dt.setHours(0, 0, 0, 0);
    dt.setDate(dt.getDate() - days);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

function getCurrentAYStartIsoLocal() {
    const ay = getCurrentAcademicYear();
    const s = ay.start;
    return `${s.getFullYear()}-${String(s.getMonth() + 1).padStart(2, '0')}-${String(s.getDate()).padStart(2, '0')}`;
}

function parseShardMapFromDocs(querySnap) {
    const out = {};
    let shardCount = 0;
    querySnap.forEach(shardDoc => {
        shardCount++;
        try {
            const shardMap = JSON.parse(shardDoc.data().data || '{}');
            Object.keys(shardMap).forEach(key => {
                const slot = shardMap[key];
                if (slot && slot.unavailable && Array.isArray(slot.unavailable)) {
                    const seen = new Set();
                    slot.unavailable = slot.unavailable.filter(u => {
                        const email = (typeof u === 'string') ? u : u.email;
                        if (!email || seen.has(email)) return false;
                        seen.add(email);
                        return true;
                    });
                }
            });
            Object.assign(out, shardMap);
        } catch (e) { console.error("Error parsing shard:", shardDoc.id, e); }
    });
    return { slots: out, shardCount };
}

window._invigLoadedFromIso = null;
window._invigLoadedAllHistoricalSlots = false;
window._invigHotCutoffIso = null;

window.ensureHistoricalSlotsRange = async function(fromIso, toIsoExclusive = null) {
    if (!currentCollegeId || !navigator.onLine) return 0;
    if (window._invigLoadedAllHistoricalSlots) return 0;
    try {
        const shardsRef = collection(db, "colleges", currentCollegeId, "slots_daily");
        const constraints = [];
        if (typeof documentId === 'function') {
            if (fromIso) constraints.push(where(documentId(), '>=', fromIso));
            if (toIsoExclusive) constraints.push(where(documentId(), '<', toIsoExclusive));
        }
        const q = constraints.length > 0 ? query(shardsRef, ...constraints) : shardsRef;
        const snap = await getDocs(q);
        const { slots } = parseShardMapFromDocs(snap);
        let added = 0;
        Object.keys(slots).forEach(k => {
            if (invigHasPendingType('slots') && invigCloudSyncState.slotKeys.has(k)) return;
            invigilationSlots[k] = slots[k];
            added++;
        });
        if (!window._invigLoadedFromIso || (fromIso && fromIso < window._invigLoadedFromIso)) {
            window._invigLoadedFromIso = fromIso || '0000-01-01';
        }
        try { localStorage.setItem('examInvigilationSlots', JSON.stringify(invigilationSlots)); } catch (_) {}
        return added;
    } catch (e) {
        console.warn('ensureHistoricalSlotsRange warning:', e);
        return 0;
    }
};

window.ensureHistoricalSlotsBefore = async function(targetDateObj) {
    if (!targetDateObj || window._invigLoadedAllHistoricalSlots || !currentCollegeId || !navigator.onLine) return;
    const y = targetDateObj.getFullYear();
    const m = String(targetDateObj.getMonth() + 1).padStart(2, '0');
    const targetMonthStartIso = `${y}-${m}-01`;
    const curStart = window._invigLoadedFromIso || getCurrentAYStartIsoLocal();
    if (targetMonthStartIso >= curStart) return;
    updateSyncStatus("Loading Past Slots...", "neutral");
    const added = await window.ensureHistoricalSlotsRange(targetMonthStartIso, curStart);
    updateSyncStatus("Synced", "success");
    if (added > 0) {
        if (typeof isAdmin !== 'undefined' && isAdmin && typeof renderSlotsGridAdmin === 'function') {
            renderSlotsGridAdmin();
        } else if (typeof currentUser !== 'undefined' && currentUser && typeof renderStaffCalendar === 'function') {
            renderStaffCalendar(currentUser.email);
        }
    }
};

window.ensureAllHistoricalSlotsLoaded = async function() {
    if (window._invigLoadedAllHistoricalSlots || !currentCollegeId || !navigator.onLine) return true;
    try {
        const shardsRef = collection(db, "colleges", currentCollegeId, "slots_daily");
        const q = (typeof documentId === 'function' && window._invigLoadedFromIso && window._invigLoadedFromIso > '0000-01-01')
            ? query(shardsRef, where(documentId(), '<', window._invigLoadedFromIso))
            : shardsRef;
        const snap = await getDocs(q);
        const { slots } = parseShardMapFromDocs(snap);
        Object.keys(slots).forEach(k => {
            if (invigHasPendingType('slots') && invigCloudSyncState.slotKeys.has(k)) return;
            invigilationSlots[k] = slots[k];
        });
        window._invigLoadedAllHistoricalSlots = true;
        window._invigLoadedFromIso = '0000-01-01';
        try { localStorage.setItem('examInvigilationSlots', JSON.stringify(invigilationSlots)); } catch (_) {}
        return true;
    } catch (e) {
        console.warn('ensureAllHistoricalSlotsLoaded error:', e);
        return false;
    }
};

// ⚡ [COST]: All slots_daily shards via the delta-synced mirror; same snapshot shape as getDocs().
async function invigReadAllSlotShards(opts = {}) {
    const cid = currentCollegeId;
    if (window.SlotMirror && typeof window.SlotMirror.getShards === 'function') {
        try {
            const res = await window.SlotMirror.getShards({ db, collection, getDocs, query, where, getCountFromServer }, cid, opts);
            return res.snapshot;
        } catch (e) {
            console.warn('invigReadAllSlotShards: mirror unavailable, using full read:', e);
        }
    }
    return await getDocs(collection(db, "colleges", cid, "slots_daily"));
}

function setupLiveSync(collegeId, mode) {
    console.log(`📡 Setting up Economic Live Sync in ${mode} mode for ${collegeId}`);
    
    // Clear any existing listeners to prevent leaks
    if (cloudUnsubscribe) cloudUnsubscribe();
    if (slotsUnsubscribe) slotsUnsubscribe();
    if (staffUnsubscribe) staffUnsubscribe(); 
    if (sessionsUnsubscribe) sessionsUnsubscribe();

    // --- 1. COLLEGE CONFIG (Live for Admin; 1-time cached/fetch for Staff phones) ---
    const docRef = doc(db, "colleges", collegeId);
    const applyConfigPayload = (data) => {
        if (!data) return;
        updateSyncStatus("Synced", "success");
        collegeName = data.examCollegeName || "College";
        if (data.invigSettings) collegeSettings = JSON.parse(data.invigSettings || '{}');
        applyCollegeConfig(data, mode, true);
    };

    if (mode === 'admin') {
        cloudUnsubscribe = onSnapshot(docRef, (docSnap) => {
            if (docSnap.exists()) applyConfigPayload(docSnap.data());
        });
    } else {
        const preloaded = window._preloadedCollegeDoc;
        if (preloaded && preloaded.id === collegeId && (Date.now() - preloaded.fetchedAt < 60000)) {
            window._preloadedCollegeDoc = null;
            applyConfigPayload(preloaded.data);
        } else {
            getDoc(docRef).then((docSnap) => {
                if (docSnap.exists()) {
                    applyConfigPayload(docSnap.data());
                    if (currentUser && staffData.length > 0) {
                        const me = staffData.find(s => s.email.toLowerCase() === currentUser.email.toLowerCase());
                        if (me) initStaffDashboard(me);
                    }
                }
            }).catch(e => console.warn('Staff config fetch warning:', e));
        }
    }

    // --- 2. SLOTS (Hot 7-Day+Future Live Window + Cached Current AY Past Shards; Prior AYs On-Demand) ---
    const slotsRef = doc(db, "colleges", collegeId, "system_data", "slots");
    const shardsRef = collection(db, "colleges", collegeId, "slots_daily");
    const ayObj = getCurrentAcademicYear();
    const ayStartIso = getCurrentAYStartIsoLocal();
    const hotCutoffIso = getIsoDaysAgoLocal(7);
    window._invigHotCutoffIso = hotCutoffIso;
    if (!window._invigLoadedFromIso || ayStartIso < window._invigLoadedFromIso) {
        window._invigLoadedFromIso = ayStartIso;
    }

    // Helper to refresh UI
    function refreshSlotsUI() {
        const adminView = document.getElementById('view-admin');
        const staffView = document.getElementById('view-staff');
        if (adminView && !adminView.classList.contains('hidden')) {
            renderSlotsGridAdmin();
            renderAdminTodayStats();
            populateAttendanceSessions();
        } else if (staffView && !staffView.classList.contains('hidden')) {
            let meObj = null;
            let emailToRender = currentUser ? currentUser.email : null;
            if (staffData.length > 0 && currentUser) {
                 meObj = staffData.find(s => s.email.toLowerCase() === currentUser.email.toLowerCase()) || null;
                 if (meObj) emailToRender = meObj.email;
            }
            if (meObj) {
                const target = calculateStaffTarget(meObj);
                const done = getDutiesDoneCount(meObj.email);
                const pendingEl = document.getElementById('staff-view-pending');
                const completedEl = document.getElementById('staff-view-completed');
                if (pendingEl) pendingEl.textContent = Math.max(0, target - done);
                if (completedEl) completedEl.textContent = done;
                if (typeof renderStaffRankList === "function") renderStaffRankList(meObj.email);
            }
            if (emailToRender) {
                renderStaffCalendar(emailToRender);
                if (typeof renderExchangeMarket === "function") renderExchangeMarket(emailToRender);
                if (typeof renderStaffUpcomingSummary === "function") renderStaffUpcomingSummary(emailToRender);
            }
        }
    }

    // 2A. Load Completed Current-AY Shards [ayStartIso .. hotCutoffIso) once (TTL cached in localStorage)
    const pastCacheKey = `invigPastSlotsCache_${collegeId}`;
    const pastTtlMs = (mode === 'admin') ? (15 * 60 * 1000) : (12 * 3600 * 1000);
    let needPastFetch = true;
    try {
        const localSlotsRaw = localStorage.getItem('examInvigilationSlots');
        if (localSlotsRaw) {
            const parsedLocal = JSON.parse(localSlotsRaw);
            if (parsedLocal && typeof parsedLocal === 'object' && Object.keys(invigilationSlots).length === 0) {
                invigilationSlots = parsedLocal;
            }
        }
        const metaCache = JSON.parse(localStorage.getItem(pastCacheKey) || 'null');
        if (metaCache && metaCache.ayLabel === ayObj.label && localSlotsRaw && (Date.now() - metaCache.fetchedAt < pastTtlMs)) {
            needPastFetch = false;
            console.log(`⚡ [Economic Sync]: Loaded Current AY completed slots from cache (${ayObj.label}).`);
        }
    } catch (_) {}

    if (needPastFetch && hotCutoffIso > ayStartIso) {
        const pastQuery = (typeof documentId === 'function')
            ? query(shardsRef, where(documentId(), '>=', ayStartIso), where(documentId(), '<', hotCutoffIso))
            : shardsRef;
        getDocs(pastQuery).then((pastSnap) => {
            if (invigHasPendingType('slots')) return;
            const { slots: pastSlots } = parseShardMapFromDocs(pastSnap);
            Object.keys(pastSlots).forEach(k => { invigilationSlots[k] = pastSlots[k]; });
            try {
                localStorage.setItem('examInvigilationSlots', JSON.stringify(invigilationSlots));
                localStorage.setItem(pastCacheKey, JSON.stringify({ ayLabel: ayObj.label, fetchedAt: Date.now(), cachedBeforeIso: hotCutoffIso }));
            } catch (_) {}
            refreshSlotsUI();
        }).catch(e => console.warn('Completed AY slots fetch warning:', e));
    }

      // 2B. Listen Live ONLY to Hot Active Window Shards [hotCutoffIso .. future]
      const hotShardsQuery = (typeof documentId === 'function')
          ? query(shardsRef, where(documentId(), '>=', hotCutoffIso))
          : shardsRef;

      slotsUnsubscribe = onSnapshot(hotShardsQuery, (querySnap) => {
          const { slots: hotSlots, shardCount } = parseShardMapFromDocs(querySnap);

          // 🛡️ [PENDING UPLOAD GUARD]: Do not clobber local slots still waiting for failed Cloud sync retry
          if (invigHasPendingType('slots')) {
              console.warn("🛡️ Listener Guard: Pending local slot sync active; preserving local slot edits.");
              return;
          }

          const newHotKeys = Object.keys(hotSlots);
          const prevHotKeyCount = Object.keys(invigilationSlots).filter(k => getSlotShardIdLocal(k) >= hotCutoffIso).length;

          // 🛡️ [LISTENER SHIELD]: Protect hot window against sudden partial stream truncation
          if (prevHotKeyCount > 10 && newHotKeys.length < (prevHotKeyCount * 0.3)) {
              console.warn(`🛡️ Listener Shield: Blocked incoming partial hot slot update. (Local Hot: ${prevHotKeyCount}, Incoming Hot: ${newHotKeys.length})`);
              return;
          }

          if (shardCount === 0 && prevHotKeyCount > 0) {
              console.warn("🛡️ Listener Shield: Received 0 hot shards. Preserving local state to prevent accidental wipe.");
              return;
          }

          const merged = {};
          Object.keys(invigilationSlots).forEach(k => {
              const sid = getSlotShardIdLocal(k);
              if (sid < hotCutoffIso) merged[k] = invigilationSlots[k];
          });
          Object.assign(merged, hotSlots);

          invigilationSlots = merged;
          try { localStorage.setItem('examInvigilationSlots', JSON.stringify(invigilationSlots)); } catch (_) {}
          refreshSlotsUI();
      });

    // B. Listen to Metadata (Unavailability & Migration)
    const metaUnsubscribe = onSnapshot(slotsRef, (docSnap) => {
        if (docSnap.exists()) {
            const data = docSnap.data();
            const rawUnavail = JSON.parse(data.invigAdvanceUnavailability || '{}');

            // 🛡️ DATA CLEANUP: Prune duplicates in advanceUnavailability
            Object.keys(rawUnavail).forEach(date => {
                ['FN', 'AN'].forEach(sess => {
                    if (rawUnavail[date][sess] && Array.isArray(rawUnavail[date][sess])) {
                        const seen = new Set();
                        rawUnavail[date][sess] = rawUnavail[date][sess].filter(u => {
                            const email = (typeof u === 'string') ? u : u.email;
                            if (!email || seen.has(email)) return false;
                            seen.add(email);
                            return true;
                        });
                    }
                });
            });
            if (!invigHasPendingType('advanceUnav')) {
                advanceUnavailability = rawUnavail;
            } else {
                console.warn("🛡️ Listener Guard: Preserving pending local advance unavailability until retry finishes.");
            }

            // 🚀 AUTO-MIGRATION CHECK
            if (mode === 'admin') {                // 1. Check Legacy Root Field
                if (data.examInvigilationSlots && data.examInvigilationSlots !== '{}') {
                    migrateOldSlotsData(collegeId, data.examInvigilationSlots);
                }
                // 2. Check failed monthly shards (slots_data)
                const legacyShardsRef = collection(db, "colleges", collegeId, "slots_data");
                getDocs(legacyShardsRef).then(snap => {
                    if (!snap.empty) {
                        console.log("♻️ Found monthly shards. Re-migrating to daily shards...");
                        let combined = {};
                        snap.forEach(s => Object.assign(combined, JSON.parse(s.data().data || '{}')));
                        migrateOldSlotsData(collegeId, JSON.stringify(combined), true);
                    }
                });
            } else {
                // Staff mode: just load legacy if shards are empty
                if (Object.keys(invigilationSlots).length === 0 && data.examInvigilationSlots && data.examInvigilationSlots !== '{}') {
                    invigilationSlots = JSON.parse(data.examInvigilationSlots);
                    localStorage.setItem('examInvigilationSlots', JSON.stringify(invigilationSlots));
                    refreshSlotsUI();
                }
            }
        }
    });

    // Add metaUnsubscribe to the cleanup list if needed, or wrap it
    const originalSlotsUnsub = slotsUnsubscribe;
    slotsUnsubscribe = () => {
        originalSlotsUnsub();
        metaUnsubscribe();
    };

    // Mobile fallback: views might not be ready
    setTimeout(refreshSlotsUI, 1200);

    // --- 3. STAFF DATA (Optimized: Live for Admin, Once for Staff) ---
    const staffRef = doc(db, "colleges", collegeId, "system_data", "staff");

    if (mode === 'admin') {
        // ADMIN: Needs live updates for adding/removing staff
        console.log("👥 Staff List: Using Live Listener (Admin Mode)");
        staffUnsubscribe = onSnapshot(staffRef, (docSnap) => {
            if (docSnap.exists()) {
                if (invigHasPendingType('staff')) {
                    console.warn("🛡️ Listener Guard: Preserving pending local staff edits until retry finishes.");
                    return;
                }
                const data = docSnap.data();
                if (Array.isArray(data.deletedStaffEmails)) {
                    try {
                        const mergedDeleted = new Set([...getDeletedStaffSet(), ...data.deletedStaffEmails.map(e => String(e || '').trim().toLowerCase()).filter(Boolean)]);
                        localStorage.setItem('examDeletedStaff', JSON.stringify(Array.from(mergedDeleted)));
                    } catch (_) {}
                }
                staffData = JSON.parse(data.examStaffData || '[]');
                refreshStaffMap();
                localStorage.setItem('examStaffData', data.examStaffData || '[]');
                
                // Update Admin UI immediately
                renderStaffTable();
                updateAdminUI();
            }
        });
    } else {
        // STAFF: Cached 6h locally or Fetch ONCE (saves full directory downloads across faculty phones)
        const staffCacheKey = `invigStaffCache_${collegeId}`;
        const STAFF_TTL_MS = 6 * 3600 * 1000;
        let usedStaffCache = false;
        if (!invigHasPendingType('staff')) {
            try {
                const cached = JSON.parse(localStorage.getItem(staffCacheKey) || 'null');
                if (cached && cached.examStaffData && (Date.now() - cached.fetchedAt < STAFF_TTL_MS)) {
                    staffData = JSON.parse(cached.examStaffData || '[]');
                    refreshStaffMap();
                    localStorage.setItem('examStaffData', cached.examStaffData);
                    if (Array.isArray(cached.deletedStaffEmails)) {
                        localStorage.setItem('examDeletedStaff', JSON.stringify(cached.deletedStaffEmails));
                    }
                    usedStaffCache = true;
                    console.log(`⚡ [Economic Sync]: Loaded staff directory from local cache (${staffData.length} staff).`);
                    if (currentUser && collegeData) {
                        const me = staffData.find(s => s.email.toLowerCase() === currentUser.email.toLowerCase());
                        if (me) initStaffDashboard(me);
                    }
                }
            } catch (_) {}
        }

        if (!usedStaffCache) {
            console.log("👥 Staff List: Using Fetch Once (Staff Mode)");
            getDoc(staffRef).then((docSnap) => {
                if (docSnap.exists()) {
                    if (invigHasPendingType('staff')) return;
                    const data = docSnap.data();
                    if (Array.isArray(data.deletedStaffEmails)) {
                        try {
                            const mergedDeleted = new Set([...getDeletedStaffSet(), ...data.deletedStaffEmails.map(e => String(e || '').trim().toLowerCase()).filter(Boolean)]);
                            localStorage.setItem('examDeletedStaff', JSON.stringify(Array.from(mergedDeleted)));
                        } catch (_) {}
                    }
                    staffData = JSON.parse(data.examStaffData || '[]');
                    refreshStaffMap();
                    localStorage.setItem('examStaffData', data.examStaffData || '[]');
                    try {
                        localStorage.setItem(staffCacheKey, JSON.stringify({
                            examStaffData: data.examStaffData || '[]',
                            deletedStaffEmails: Array.isArray(data.deletedStaffEmails) ? data.deletedStaffEmails : [],
                            fetchedAt: Date.now()
                        }));
                    } catch (_) {}

                    if (currentUser) {
                        const me = staffData.find(s => s.email.toLowerCase() === currentUser.email.toLowerCase());
                        if (me) initStaffDashboard(me);
                    }
                }
            });
        }
    }
       // --- 4. SESSION INVIGILATOR MAPPINGS (Admin Only, 7d+Future One-Time Fetch; Zero Downloads on Staff Phones) ---
    if (sessionsUnsubscribe) { sessionsUnsubscribe(); sessionsUnsubscribe = null; }
    if (mode === 'admin') {
        const sessionsRef = collection(db, "colleges", collegeId, "sessions");
        const cutoffDate = new Date();
        cutoffDate.setDate(cutoffDate.getDate() - 7);
        const q = query(sessionsRef, where("meta.examTimestamp", ">=", cutoffDate.getTime()));

        getDocs(q).then((snap) => {
            if (!snap.empty) {
                console.log(`📡 Admin Portal: Loaded invigilator mappings for ${snap.size} active session(s).`);
                let pendingSessionSet = new Set();
                try {
                    const pendRaw = JSON.parse(localStorage.getItem('examPendingCloudSyncs') || '{}');
                    (pendRaw.sessions || []).forEach(p => { if (p?.sessionKey) pendingSessionSet.add(p.sessionKey); });
                } catch (_) {}

                const allInvig = JSON.parse(localStorage.getItem('examInvigilatorMapping') || '{}');
                let invigUpdated = false;
                snap.docs.forEach(docSnap => {
                    const data = docSnap.data();
                    const sKey = `${data.date} | ${data.time}`;
                    if (!pendingSessionSet.has(sKey) && data.invigilatorMapping) {
                        allInvig[sKey] = data.invigilatorMapping;
                        invigUpdated = true;
                    }
                });
                if (invigUpdated) {
                    try { localStorage.setItem('examInvigilatorMapping', JSON.stringify(allInvig)); } catch (_) {}
                }
                if (isAdmin) {
                    renderAdminTodayStats();
                    populateAttendanceSessions();
                    renderSlotsGridAdmin();
                }
            }
        }).catch(e => console.warn('Admin active sessions fetch warning:', e));
    }

}

// 🧠 SMART PAUSE: Page Visibility API with 2-minute grace cooldown
// Only pauses listeners after tab stays hidden >2 minutes so brief tab switches don't trigger full re-syncs.
document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
        if (visibilityPauseTimer || listenersPausedByVisibility) return;
        if (!currentCollegeId || !currentUser || document.getElementById('session-paused-overlay')) return;
        visibilityPauseTimer = setTimeout(() => {
            visibilityPauseTimer = null;
            if (document.visibilityState === "hidden" && currentCollegeId && currentUser && !document.getElementById('session-paused-overlay')) {
                console.log("🙈 Tab hidden >2m. Pausing live Invigilation sync...");
                listenersPausedByVisibility = true;
                stopAllInvigilationListeners();
            }
        }, VISIBILITY_PAUSE_GRACE_MS);
    } else {
        if (visibilityPauseTimer) {
            clearTimeout(visibilityPauseTimer);
            visibilityPauseTimer = null;
        }
        if (typeof currentCollegeId !== 'undefined' && currentCollegeId && typeof currentUser !== 'undefined' && currentUser) {
            if (navigator.onLine && invigHasAnyPendingSync() && !invigCloudSyncState.isRetrying) {
                window.retryPendingInvigSyncs({ manual: false });
            }
        }
        if (listenersPausedByVisibility) {
            listenersPausedByVisibility = false;
            if (!document.getElementById('session-paused-overlay') && typeof currentCollegeId !== 'undefined' && currentCollegeId && typeof currentUser !== 'undefined' && currentUser) {
                console.log("👀 Tab active after pause. Resuming live Invigilation sync...");
                setupLiveSync(currentCollegeId, typeof isAdmin !== 'undefined' && isAdmin ? 'admin' : 'staff');
                if (typeof window.resumeLivePresenceListener === 'function') {
                    window.resumeLivePresenceListener();
                }
            }
        }
    }
});

// Helper to apply config (Shared by Cache & Live)
function applyCollegeConfig(data, mode, triggerRender) {
    collegeData = data;
    designationsConfig = JSON.parse(collegeData.invigDesignations || JSON.stringify(DEFAULT_DESIGNATIONS));
    const savedRoles = JSON.parse(collegeData.invigRoles || '{}');
    rolesConfig = { ...DEFAULT_ROLES, ...savedRoles };
    googleScriptUrl = collegeData.invigGoogleScriptUrl || "";
    window.googleScriptUrl = googleScriptUrl;
    if (googleScriptUrl) {
        try { localStorage.setItem('invigGoogleScriptUrl', googleScriptUrl); } catch (e) {}
    }
    departmentsConfig = JSON.parse(collegeData.invigDepartments || JSON.stringify(DEFAULT_DEPARTMENTS));
    
    const vacConfig = JSON.parse(collegeData.invigVacationConfig || '{}');
    vacationStart = vacConfig.start || "";
    vacationEnd = vacConfig.end || "";
    vacationExtraHolidays = new Set(vacConfig.holidays || []);
    
    if (collegeData.invigGlobalTarget !== undefined) globalDutyTarget = parseInt(collegeData.invigGlobalTarget);
    if (collegeData.invigGuestTarget !== undefined) guestGlobalTarget = parseInt(collegeData.invigGuestTarget);
    if (collegeData.invigVacationTarget !== undefined) vacationDutyTarget = parseInt(collegeData.invigVacationTarget);
    window.vacationDutyDates = (collegeData.invigVacationDutyDates || "").split(',').map(d => d.trim()).filter(d => Boolean(d));



    if (triggerRender && mode === 'admin') {
        if (document.getElementById('view-admin').classList.contains('hidden') &&
            document.getElementById('view-staff').classList.contains('hidden')) {
            initAdminDashboard();
        }
        updateAdminUI();
    }
}

function initAdminDashboard() {
    ui.headerName.textContent = collegeData.examCollegeName;
    ui.userName.textContent = currentUser.displayName;
    if (ui.userName && ui.userName.parentElement) ui.userName.parentElement.title = "Logged in as: " + (currentUser.displayName || currentUser.email);
    ui.userRole.textContent = (currentUser && currentUser.email === SUPER_ADMIN_EMAIL) ? "SUPER ADMIN" : "ADMIN";
    document.getElementById('auth-section').classList.remove('hidden');
    updateHeaderButtons('admin');
    updateAdminUI();
    renderSlotsGridAdmin();
    populateAttendanceSessions();

    // Show Principal Monitor button for Admin & Super Admin
    const btnPrincipal = document.getElementById('btn-principal-monitor');
    if (btnPrincipal) btnPrincipal.classList.remove('hidden');

    // NEW CALL
    renderAdminTodayStats();

    // --- NEW: Handle Manual Drive Restore Sync ---
    if (localStorage.getItem('pendingInvigilationRestoreSync') === 'true') {
        const restoredSlotsStr = localStorage.getItem('examInvigilationSlots');
        const restoredAdvStr = localStorage.getItem('invigAdvanceUnavailability'); // Fetch advanced unavailability

        if (restoredSlotsStr && restoredSlotsStr !== '[object Object]') {
            console.log("🚀 [Manual Restore Detected]: Synchronizing slots to cloud...");
            try {
                invigilationSlots = JSON.parse(restoredSlotsStr);

                if (restoredAdvStr && restoredAdvStr !== '[object Object]') {
                    advanceUnavailability = JSON.parse(restoredAdvStr);
                } else {
                    advanceUnavailability = {};
                }

                if (typeof syncSlotsToCloud === 'function') {
                    // Sync slots
                    syncSlotsToCloud("SYSTEM_WIPE").then(() => {
                        // Sync advance unavailability
                        saveAdvanceUnavailability("FORCE_OVERWRITE").then(() => {
                            localStorage.removeItem('pendingInvigilationRestoreSync');
                            refreshSlotsUI();
                            console.log("✅ Restored slots and unavailability synced to Firebase.");
                        });
                    });
                }
            } catch (e) {
                console.error("Failed to parse restored slots:", e);
                localStorage.removeItem('pendingInvigilationRestoreSync');
            }
        } else {
             localStorage.removeItem('pendingInvigilationRestoreSync');
        }
    }

    showView('admin');
}


function isDateInVacation(dateObj) {
    // 1. Check Specific Extra Holidays List First
    const yyyy = dateObj.getFullYear();
    const mm = String(dateObj.getMonth() + 1).padStart(2, '0');
    const dd = String(dateObj.getDate()).padStart(2, '0');
    const dateString = `${yyyy}-${mm}-${dd}`;
    if (vacationExtraHolidays && vacationExtraHolidays.has(dateString)) return true;

    // 2. Check General Vacation Range
    if (!vacationStart || !vacationEnd) return false;
    const start = new Date(vacationStart);
    const end = new Date(vacationEnd);
    // Normalize to midnight for fair comparison
    const d = new Date(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate());
    const s = new Date(start.getFullYear(), start.getMonth(), start.getDate());
    const e = new Date(end.getFullYear(), end.getMonth(), end.getDate());
    return d >= s && d <= e;
}





// Updated: Calculate Duties Done based on actual attendance (Filtered by Current AY)
function getDutiesDoneCount(email, referenceDate = null) {
    let count = 0;
    // Use referenceDate (e.g. from the slot being edited) to determine the relevant AY
    const acYear = getAcademicYearForDate(referenceDate || new Date());

    // Iterate through all slots to find confirmed attendance
    Object.keys(invigilationSlots).forEach(key => {
        const slot = invigilationSlots[key];
        const dateObj = parseDate(key);

        // 🛡️ [PERPETUAL RESET]: Ignore duties before the start of the current Academic Year (June 1st)
        if (dateObj < acYear.start) return;

        // Filter by Academic Year (Ignore old duties)
        if (dateObj < acYear.start || dateObj > acYear.end) return;
        if (slot.attendance && slot.attendance.includes(email)) {
            count++;
        }
    });
    return count;
}
// NEW: Get duty count broken down per ROLE PERIOD
// Returns an object: { "Chief Superintendent": 3, "Senior Asst. Superintendent": 5, "Regular": 7 }
function getDutiesDoneByRole(email, referenceDate = null) {
    const acYear = getAcademicYearForDate(referenceDate || new Date());
    const staff = staffData.find(s => s.email === email);
    const breakdown = {};

    Object.keys(invigilationSlots).forEach(key => {
        const slot = invigilationSlots[key];
        const dateObj = parseDate(key);

        if (dateObj < acYear.start || dateObj > acYear.end) return;
        if (!slot.attendance || !slot.attendance.includes(email)) return;

        // Find which role this person held on THIS specific slot date
        let roleName = "Regular";
        if (staff && staff.roleHistory && staff.roleHistory.length > 0) {
            const activeRole = staff.roleHistory.find(r => {
                const rStart = new Date(r.start); rStart.setHours(0, 0, 0, 0);
                const rEnd = r.end ? new Date(r.end) : new Date("9999-12-31"); rEnd.setHours(23, 59, 59, 999);
                return dateObj >= rStart && dateObj <= rEnd;
            });
            if (activeRole) roleName = activeRole.role;
        }

        breakdown[roleName] = (breakdown[roleName] || 0) + 1;
    });

    return breakdown;
}
function getVacationDutiesDoneCount(email, referenceDate = null) {
    let count = 0;
    const acYear = getAcademicYearForDate(referenceDate || new Date());

    Object.keys(invigilationSlots).forEach(key => {
        const slot = invigilationSlots[key];
        const dateObj = parseDate(key);

        // Ensure we only count duties within the same Academic Year as the referenceDate
        if (dateObj < acYear.start || dateObj > acYear.end) return;

        // Clean format conversion to catch manually added extra dates
        const isoDate = `${dateObj.getFullYear()}-${String(dateObj.getMonth() + 1).padStart(2, '0')}-${String(dateObj.getDate()).padStart(2, '0')}`;
        const isExtraDutyDate = window.vacationDutyDates && window.vacationDutyDates.includes(isoDate);

        if (isDateInVacation(dateObj) || isExtraDutyDate) {

            // Check if attended (or assigned if no attendance data yet)
            if (slot.attendance && slot.attendance.length > 0) {
                if (slot.attendance.includes(email)) count++;
            } else if (slot.assigned.includes(email)) {
                count++;
            }
        }
    });
    return count;
}


// Centralized way to get the pending count based on the specific session date
function getPendingCountForSession(staffEmail, sessionKey) {
    const s = staffData.find(st => st.email === staffEmail);
    if (!s) return 0;

    const dateObj = sessionKey ? parseDate(sessionKey) : new Date();

    if (isDateInVacation(dateObj)) {
        return Math.max(0, vacationDutyTarget - getVacationDutiesDoneCount(staffEmail, dateObj));
    } else {
        return Math.max(0, calculateStaffTarget(s, dateObj) - getDutiesDoneCount(staffEmail, dateObj));
    }
}



function calculateStaffTarget(staff, referenceDate = null) {
    // 1. Determine the reference point (Passed session date OR today)
    const ref = referenceDate || new Date();
    
    // 2. Get Academic Year Boundaries for that point
    const acYear = getAcademicYearForDate(ref);
    
    // 🛡️ [CONTEXT FIX]: Determine the calculation boundary.
    const today = new Date();
    const currentAY = getCurrentAcademicYear();
    let boundaryDate;

    if (!referenceDate) {
        // Dashboard View: Always show cumulative debt up to today.
        boundaryDate = today;
    } else if (ref > today || acYear.label !== currentAY.label) {
        // Future Session OR Different Academic Year: Show only that month's target.
        boundaryDate = ref;
    } else {
        // Current Academic Year Session: Show cumulative debt up to today.
        boundaryDate = today;
    }

    let calcEnd = (boundaryDate < acYear.end) ? boundaryDate : acYear.end;
    const joinDate = new Date(staff.joiningDate);
    
    // 🛡️ [PERPETUAL RESET]: Start calculation from the LATEST of: Join Date or Academic Year Start (June 1st)
    let calcStart = (joinDate > acYear.start) ? joinDate : acYear.start;

      // 🛡️ [STRICT BOUNDARY]: If we are looking at the very start of the year (June 1st/2nd), 
      // ensure we calculate for the full first month.
      if (calcEnd.getMonth() === acYear.start.getMonth() && calcEnd.getFullYear() === acYear.start.getFullYear()) {
          calcEnd = new Date(acYear.start.getFullYear(), acYear.start.getMonth(), 28);
      }

      if (calcStart > calcEnd) return 0;

      let totalTarget = 0;
      // Normalize cursor to the 1st of the month to prevent day-offset skips
      let cursor = new Date(calcStart.getFullYear(), calcStart.getMonth(), 1);
      
      // Use a Month-based marker to ensure the loop stops precisely
      const endMonthMarker = new Date(calcEnd.getFullYear(), calcEnd.getMonth(), 1);

      // 3. Iterate Month by Month
      while (cursor <= endMonthMarker) {
        const currentMonthStart = new Date(cursor.getFullYear(), cursor.getMonth(), 1);
        const currentMonthEnd = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0);

        // --- STEP A: SET BASELINE ---
        let monthlyRate = globalDutyTarget;

        // *** NEW: Guest Lecturer Proportional Logic ***
        if (staff.designation === "Guest Lecturer") {
            // Default to 6 days if data missing, otherwise count checked days
            let availableDays = staff.preferredDays || [];
            if (availableDays.length === 0) availableDays = [1, 2, 3, 4, 5, 6]; // Fallback to FULL availability

            const dayCount = availableDays.length;

            // Formula: (Available Days / 5 Standard Days) * Guest Global Target
            monthlyRate = (dayCount / 5) * guestGlobalTarget;
        }
        // ***********************************************

          // --- STEP B: CHECK FOR ROLE OVERRIDE ---
          if (staff.roleHistory && staff.roleHistory.length > 0) {
              const activeRoles = staff.roleHistory.filter(r => {
                  const rStart = new Date(r.start);
                  
                  // Initialize rEnd (Default to Infinity if no end date exists)
                  let rEnd = r.end ? new Date(r.end) : new Date("9999-12-31");

                  // 🛡️ [PERPETUAL ROLE]: Carry forward roles that end on the last day of ANY academic year
                  const roleEndObj = r.end ? new Date(r.end) : null;
                  const isEndOfYear = roleEndObj && roleEndObj.getMonth() === 4 && roleEndObj.getDate() === 31;
                  
                  if (isEndOfYear) {
                      const hasNewerRole = staff.roleHistory.some(nr => new Date(nr.start) > new Date(r.start));
                      if (!hasNewerRole) rEnd = new Date("9999-12-31");
                  }
                  return rStart <= currentMonthEnd && rEnd >= currentMonthStart;
              });

            if (activeRoles.length > 0) {
                let bestRoleTarget = monthlyRate;
                let hasApplicableRole = false;

                activeRoles.forEach(r => {
                    if (rolesConfig[r.role] !== undefined) {
                        const t = rolesConfig[r.role];
                        if (t < bestRoleTarget) {
                            bestRoleTarget = t;
                        }
                        hasApplicableRole = true;
                    }
                });

                if (hasApplicableRole) {
                    monthlyRate = bestRoleTarget;
                }
            }
        }

        // Add to total
        totalTarget += monthlyRate;

        // Move to next month
        cursor.setDate(1);
        cursor.setMonth(cursor.getMonth() + 1);

        if (cursor.getFullYear() > calcEnd.getFullYear() + 1) break;
    }

    // *** UPDATED: Round UP to nearest whole number ***
    return Math.ceil(totalTarget);
}


function initStaffDashboard(me) {
    ui.headerName.textContent = collegeData.examCollegeName;
    ui.userName.textContent = me.name;
    if (ui.userName && ui.userName.parentElement) ui.userName.parentElement.title = "Logged in as: " + me.name;
    ui.userRole.textContent = isAdmin ? "ADMIN (View as Staff)" : "INVIGILATOR";
    document.getElementById('auth-section').classList.remove('hidden');

    document.getElementById('staff-view-name').textContent = me.name;

    // --- CALCULATE STATS ---
    const target = calculateStaffTarget(me);
    const done = getDutiesDoneCount(me.email);
    const pending = Math.max(0, target - done); // FIX: No negative values

    // Update UI
    document.getElementById('staff-view-pending').textContent = pending;

    const completedEl = document.getElementById('staff-view-completed');
    if (completedEl) completedEl.textContent = done;

    const completedCard = document.getElementById('staff-completed-card');
    if (completedCard) {
        completedCard.onclick = () => window.openCompletedDutiesModal(me.email);
    }

    updateHeaderButtons('staff');
    renderStaffCalendar(me.email);
    renderStaffRankList(me.email);

    if (typeof renderExchangeMarket === "function") {
        renderExchangeMarket(me.email);
    }

    // --- CHECK FOR HoD ROLE & SHOW MONITOR BUTTON ---
    const btnMonitor = document.getElementById('btn-hod-monitor');
    if (btnMonitor) {
        // 1. Get "Today" at 00:00:00 to match the Role Start Date format
        const today = new Date();
        today.setHours(0, 0, 0, 0);

        const isHoD = me.roleHistory && me.roleHistory.some(r => {
            // 2. Parse Role Dates
            const start = new Date(r.start);
            start.setHours(0, 0, 0, 0); // Normalize Start to Midnight

            const end = r.end ? new Date(r.end) : new Date("9999-12-31");

            end.setHours(23, 59, 59, 999); // Fix: Set End Date to the VERY END of the day

            // 3. Check Role Name (Case Insensitive)
            const roleName = r.role.toUpperCase().trim();
            const isHeadRole = roleName === 'HOD' || roleName.includes('HEAD');

            // 4. Validate Date Range
            return isHeadRole && (today >= start && today <= end);
        });

        if (isHoD) {
            btnMonitor.classList.remove('hidden');
        } else {
            btnMonitor.classList.add('hidden');
        }
    }

    // --- CHECK FOR PRINCIPAL / ADMIN ROLE & SHOW PRINCIPAL MONITOR BUTTON ---
    const btnPrincMonitor = document.getElementById('btn-principal-monitor');
    if (btnPrincMonitor) {
        if (isPrincipalUser(me)) {
            btnPrincMonitor.classList.remove('hidden');
        } else {
            btnPrincMonitor.classList.add('hidden');
        }
    }


    renderStaffUpcomingSummary(me.email);
    showView('staff');

    document.getElementById('cal-prev').onclick = () => {
        currentCalDate.setDate(1);
        currentCalDate.setMonth(currentCalDate.getMonth() - 1);
        if (typeof window.ensureHistoricalSlotsBefore === 'function') window.ensureHistoricalSlotsBefore(currentCalDate);
        renderStaffCalendar(me.email);
        if (typeof renderExchangeMarket === "function") renderExchangeMarket(me.email);
    };
    document.getElementById('cal-next').onclick = () => {
        currentCalDate.setDate(1);
        currentCalDate.setMonth(currentCalDate.getMonth() + 1);
        renderStaffCalendar(me.email);
        if (typeof renderExchangeMarket === "function") renderExchangeMarket(me.email);
    };
}


// --- HELPERS ---
function isUserUnavailable(slot, email, key) {
    // 1. Check Global Weekly Preference (Applies to Guest Lecturers ONLY)
    if (key) {
        const date = parseDate(key);
        const dayOfWeek = date.getDay(); // 0=Sun, 1=Mon ... 6=Sat
        const staff = staffData.find(s => s.email === email);

        if (staff) {
            // *** LOGIC FIX: Only check days if Guest Lecturer ***
            // Regular staff are assumed available Mon-Sat (1-6) regardless of saved preference
            if (staff.designation === "Guest Lecturer") {
                // 🛡️ VACATION EXCLUSION: Guest Faculty are excluded during vacation periods
                if (isDateInVacation(date)) {
                    return true; 
                }

                const allowedDays = staff.preferredDays || [1, 2, 3, 4, 5, 6];
                if (!allowedDays.includes(dayOfWeek)) {
                    return true; // Unavailable on this day
                }
            }
        }
    }

    // 2. Check Slot Specific Unavailability (Manual Calendar Blocks)
    // Handles mixed data types (string vs object)
    if (slot && slot.unavailable && slot.unavailable.some(u => (typeof u === 'string' ? u === email : u.email === email))) return true;

    // 3. Check Advance Unavailability (OD/DL/Leave)
    if (key) {
        const [dateStr, timeStr] = key.split(' | ');
        if (advanceUnavailability[dateStr]) {
            let session = "FN";
            const t = timeStr ? timeStr.toUpperCase() : "";
            if (t.includes("PM") || t.startsWith("12:") || t.startsWith("12.")) session = "AN";

            const list = advanceUnavailability[dateStr][session];
                        if (list) {
                return list.some(u => (typeof u === 'string' ? u === email : u.email === email));
            }
        }
    }

    // 4. FIX: Block Administrative Roles (CS, SAS, Principal, etc.) from being available everywhere
    if (key) {
        const dateObj = parseDate(key);
        const slotTargetDateStr = `${dateObj.getFullYear()}-${String(dateObj.getMonth() + 1).padStart(2, '0')}-${String(dateObj.getDate()).padStart(2, '0')}`;
        const staff = staffData.find(s => s.email === email);
        if (staff && staff.roleHistory && Array.isArray(staff.roleHistory)) {
             const exemptRoles = ['EXCL', 'Principal', 'Chief Superintendent', 'Chief Supt', 'CS', 'Senior Asst. Superintendent', 'Senior Assistant Superintendent', 'Senior Assistant Supt', 'SAS', 'Exam Chief'];
            const targetStamp = new Date(slotTargetDateStr).getTime();
             if (staff.roleHistory.some(r => {
                 const startStamp = new Date(r.start).getTime();
                    let endStamp = r.end ? new Date(r.end).setHours(23, 59, 59, 999) : Infinity;

                    // 🛡️ [PERPETUAL ROLE]: Carry forward roles that end on the last day of ANY academic year
                    const roleEnd = r.end ? new Date(r.end) : null;
                    const isEndOfYear = roleEnd && roleEnd.getMonth() === 4 && roleEnd.getDate() === 31;
                    if (isEndOfYear && targetStamp > endStamp) {
                        const hasNewerRole = staff.roleHistory.some(nr => new Date(nr.start) > new Date(r.start));
                        if (!hasNewerRole) endStamp = Infinity;
                    }

                    return exemptRoles.includes(r.role) && targetStamp >= startStamp && targetStamp <= endStamp;
             })) {

                 return true;
             }
        }
    }

    return false;
}




// --- DATE HELPERS ---
function parseDate(key) {
    try {
        const [dRaw, tStr] = key.split(' | ');
        const dStr = dRaw.replace(/-/g, '.'); // Convert hyphens to dots automatically
        const [d, m, y] = dStr.split('.');
        let [time, mod] = tStr.split(' ');
        let [h, min] = time.split(':');
        h = parseInt(h);
        if (mod === 'PM' && h !== 12) h += 12;
        if (mod === 'AM' && h === 12) h = 0;
        return new Date(y, m - 1, d, h, parseInt(min));
    } catch (e) { return new Date(0); }
}

function getWeekOfMonth(date) {
    const firstDay = new Date(date.getFullYear(), date.getMonth(), 1);
    const dayOfWeek = firstDay.getDay(); // 0 (Sun) to 6 (Sat)
    const startOffset = dayOfWeek;
    const dayOfMonth = date.getDate();
    return Math.ceil((dayOfMonth + startOffset) / 7);
}
function updateAdminUI() {
    document.getElementById('stat-total-staff').textContent = staffData.length;
    const acYear = getCurrentAcademicYear();
    document.getElementById('lbl-academic-year').textContent = `AY: ${acYear.label}`;

    // Populate Designation Dropdown (Existing)
    const desigSelect = document.getElementById('stf-designation');
    if (desigSelect) desigSelect.innerHTML = Object.keys(designationsConfig).map(r => `<option value="${r}">${r}</option>`).join('');

    // NEW: Populate Department Dropdown
    populateDepartmentSelect();

    renderStaffTable();
    if (typeof window.updateCompletionSessionDropdown === 'function') {
        window.updateCompletionSessionDropdown();
    }

}
// --- HELPER: Get First Name ---
function getFirstName(fullName) {
    if (!fullName) return "";
    return fullName.split(' ')[0]; // "Abdul Raheem" -> "Abdul"
}

// --- AUTOMATIC EMAIL SYSTEM (Google Apps Script) ---
window.sendSingleEmail = function (btn, email, name, subject, message) {
    if (!email) return UiModal.alert("No email address for this faculty.");
    // Use the global variable from your settings
    if (!googleScriptUrl) return UiModal.alert("⚠️ Email Service Not Configured.\n\nPlease go to 'Settings & Roles' and paste your Google Apps Script Web App URL.");

    const originalText = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = `<svg class="animate-spin h-3 w-3 text-white" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path></svg> Sending`;
    btn.classList.remove('bg-gray-700', 'hover:bg-gray-800');
    btn.classList.add('bg-gray-400', 'cursor-wait');

    // Convert newlines to <br> for HTML email if the script expects HTML
    // Or send as is if it handles text. Based on your "beautiful" request, HTML is better.
    const htmlBody = message.replace(/\n/g, '<br>');

    // Send via Proxy (Google Script)
    fetch(googleScriptUrl, {
        method: "POST",
        mode: "no-cors",
        headers: { "Content-Type": "application/json" }, // Changed to json for body
        body: JSON.stringify({
            to: email,
            subject: subject,
            body: htmlBody 
        })
    })
      .then(() => {
        try {
            const keys = JSON.parse(btn ? (btn.dataset.dutyKeys || '[]') : '[]');
            if (keys.length > 0) window.markUserAlerted(email, keys, 'email');
        } catch(e) {}
        
        btn.innerHTML = `

            <svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"></path></svg>
            Sent
        `;
        btn.classList.remove('bg-gray-400', 'cursor-wait');
        btn.classList.add('bg-green-600', 'hover:bg-green-700', 'cursor-default');

        // Log Activity
        if (typeof logActivity === 'function') logActivity("Email Sent", `Auto-email sent to ${name} (${email}).`);
    })
    .catch(error => {
        console.error('FAILED...', error);
        UiModal.alert("Network Error: Could not reach Google Script.\nCheck your internet or the Script URL.");
        btn.disabled = false;
        btn.innerHTML = originalText;
        btn.classList.add('bg-red-600');
    });
}

// --- NEW: ADMIN POSTING LOCK FUNCTIONS ---

window.toggleAdminLock = async function (key) {
    if (!invigilationSlots[key]) return;
    
    // Toggle state
    invigilationSlots[key].isAdminLocked = !invigilationSlots[key].isAdminLocked;
    
    // Force Standard Lock on if Admin Locked
    if (invigilationSlots[key].isAdminLocked) {
        invigilationSlots[key].isLocked = true;
    }
    
    // 1. Render immediately (Optimistic UI update)
    renderSlotsGridAdmin();
    
    const status = invigilationSlots[key].isAdminLocked ? "LOCKED" : "UNLOCKED";
    logActivity("Admin Posting Lock", `Admin ${status} slot ${key} for posting.`);
    
    // 2. Sync to Cloud
    await syncSlotsToCloud(key);
}

window.toggleWeekAdminLock = async function (monthStr, weekNum, lockState) {
    if (!await UiModal.confirm(`${lockState ? '🔒 LOCK' : '🔓 UNLOCK'} Admin Posting for ${monthStr} Week ${weekNum}?\n\nThis will prevent staff from adding unavailability.`)) return;

    let changed = false;
    Object.keys(invigilationSlots).forEach(key => {
        const date = parseDate(key);
        const mStr = date.toLocaleString('default', { month: 'long', year: 'numeric' });
        const wNum = getWeekOfMonth(date);

        if (mStr === monthStr && wNum === weekNum) {
            // Apply Admin Lock State
            if (!!invigilationSlots[key].isAdminLocked !== lockState) {
                invigilationSlots[key].isAdminLocked = lockState;
                
                // LOGIC CHANGE: If Locking Admin, also enforce Standard Lock
                if (lockState === true) {
                    invigilationSlots[key].isLocked = true;
                }
                
                changed = true;
            }
        }
    });

    if (changed) {
        logActivity("Weekly Admin Lock", `Admin ${lockState ? 'LOCKED' : 'UNLOCKED'} posting for ${monthStr} Week ${weekNum}.`);
        await syncSlotsToCloud("FORCE_OVERWRITE"); // FIX: Authoritative batch lock
        renderSlotsGridAdmin();
    } else {
        await UiModal.alert("No changes needed.");
    }
}





function renderSlotsGridAdmin() {
    if (!ui.adminSlotsGrid) return;

    const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const currentMonthStr = monthNames[currentAdminDate.getMonth()];
    const currentYear = currentAdminDate.getFullYear();

    // 1. Navigation Bar
    let html = `
        <div class="col-span-full flex justify-between items-center glass-panel p-2 md:p-3 rounded-lg border-0 shadow-sm mb-2 sticky top-0 z-30 mx-1 mt-1">
            <button onclick="changeAdminMonth(-1)" class="px-2 py-1.5 md:px-3 text-xs font-bold text-gray-700 hover:bg-white/50 rounded border border-gray-200/50 flex items-center gap-1 transition">
                <span class="hidden md:inline">Prev</span> ⬅️
            </button>
            <h3 class="text-sm md:text-lg font-black text-indigo-800 uppercase tracking-wide flex items-center gap-1 md:gap-2 whitespace-nowrap">
                <span>📅</span> ${currentMonthStr} <span class="text-gray-500 text-xs md:text-lg">'${String(currentYear).slice(-2)}</span>
            </h3>
            <button onclick="changeAdminMonth(1)" class="px-2 py-1.5 md:px-3 text-xs font-bold text-gray-700 hover:bg-white/50 rounded border border-gray-200/50 flex items-center gap-1 transition">
                ➡️ <span class="hidden md:inline">Next</span>
            </button>
        </div>`;

    const slotItems = [];

    // 2A. COLLECT REAL SLOTS
    Object.keys(invigilationSlots).forEach(key => {
        if (invigilationSlots[key].isHidden) return; // Skip deleted

        const date = parseDate(key);
        if (date.getMonth() === currentAdminDate.getMonth() && date.getFullYear() === currentAdminDate.getFullYear()) {
            slotItems.push({ key, date: date, slot: invigilationSlots[key], type: 'REAL' });  
        }
    });

    // 2B. COLLECT GHOST SLOTS (Unavailability without Exam)
    if (typeof advanceUnavailability !== 'undefined') {
        Object.keys(advanceUnavailability).forEach(dateStr => {
            const [d, m, y] = dateStr.split('.').map(Number);
            if (m - 1 !== currentAdminDate.getMonth() || y !== currentAdminDate.getFullYear()) return;

            const dateObj = new Date(y, m - 1, d);
            const leaves = advanceUnavailability[dateStr];

            const hasRealSlot = (sessionType) => {
                return slotItems.some(item => {
                    if (item.type !== 'REAL') return false;
                    const [kDate, kTime] = item.key.split(' | ');
                    if (kDate !== dateStr) return false;

                    let [h] = kTime.trim().split(':')[0].split(' ');
                    let t = kTime.trim().toUpperCase();
                    if (t.includes('PM') && !t.startsWith('12')) h = parseInt(h) + 12;        
                    if (t.includes('AM') && parseInt(h) === 12) h = 0;

                    const slotPeriod = h < 13 ? 'FN' : 'AN';
                    return slotPeriod === sessionType;
                });
            };

            if (leaves.FN && leaves.FN.length > 0 && !hasRealSlot('FN')) {
                slotItems.push({ key: `${dateStr} | FN`, date: dateObj, type: 'GHOST', session: 'FN', count: leaves.FN.length, list: leaves.FN });
            }
            if (leaves.AN && leaves.AN.length > 0 && !hasRealSlot('AN')) {
                slotItems.push({ key: `${dateStr} | AN`, date: dateObj, type: 'GHOST', session: 'AN', count: leaves.AN.length, list: leaves.AN });
            }
        });
    }

    if (slotItems.length === 0) {
        html += `<div class="col-span-full text-center py-16 text-gray-400">No sessions this month. <button onclick="openAddSlotModal()" class="text-indigo-600 font-bold hover:underline">Add Slot</button></div>`;
        ui.adminSlotsGrid.innerHTML = html;
        return;
    }

    // 3. Group by Week
    const groupedSlots = {};
    slotItems.forEach(item => {
        const mStr = item.date.toLocaleString('default', { month: 'long', year: 'numeric' }); 
        const weekNum = getWeekOfMonth(item.date);
        const groupKey = `${mStr}-W${weekNum}`;
        if (!groupedSlots[groupKey]) groupedSlots[groupKey] = { month: mStr, week: weekNum, items: [] };
        groupedSlots[groupKey].items.push(item);
    });

    const sortedGroupKeys = Object.keys(groupedSlots).sort((a, b) => groupedSlots[a].items[0].date - groupedSlots[b].items[0].date);

    // 4. Render Groups
    sortedGroupKeys.forEach(gKey => {
        const group = groupedSlots[gKey];

        html += `
            <div class="glass-card col-span-full mt-3 mb-1 flex flex-wrap justify-between items-center bg-indigo-50/50 px-3 py-2 rounded border border-indigo-100/50 shadow-sm mx-1">       
                <span class="text-indigo-900 text-[10px] font-bold uppercase tracking-wider bg-white/60 px-2 py-0.5 rounded border border-indigo-100/30">
                    Week ${group.week}
                </span>
                <div class="flex gap-2">
                    <div class="flex rounded shadow-sm">
                        <button onclick="toggleWeekLock('${group.month}', ${group.week}, true)" class="text-[10px] bg-white border border-gray-300 text-gray-500 px-2 py-1 rounded-l hover:bg-gray-50 font-bold border-r-0" title="Lock Standard Booking">🔒 Std</button>
                        <button onclick="toggleWeekLock('${group.month}', ${group.week}, false)" class="text-[10px] bg-white border border-gray-300 text-gray-500 px-2 py-1 rounded-r hover:bg-gray-50 font-bold" title="Unlock Standard Booking">🔓</button>
                    </div>
                    <div class="flex rounded shadow-sm">
                        <button onclick="toggleWeekAdminLock('${group.month}', ${group.week}, true)" class="text-[10px] bg-amber-100 border border-amber-300 text-amber-700 px-2 py-1 rounded-l hover:bg-amber-200 font-bold border-r-0" title="Lock Admin Posting">🛡️ Admin</button> 
                        <button onclick="toggleWeekAdminLock('${group.month}', ${group.week}, false)" class="text-[10px] bg-amber-100 border border-amber-300 text-amber-700 px-2 py-1 rounded-r hover:bg-amber-200 font-bold" title="Unlock Admin Posting">🔓</button>
                    </div>
                    <button onclick="runWeeklyAutoAssign('${group.month}', ${group.week})" class="text-[10px] bg-indigo-600 text-white border border-indigo-700 px-2 py-1 rounded hover:bg-indigo-700 font-bold shadow-sm">⚡ Auto</button>

                    <!-- NEW LOGS BUTTON -->
                    <button onclick="viewAutoAssignLogs()" class="text-[10px] bg-gray-600 text-white border border-gray-700 px-2 py-1 rounded hover:bg-gray-700 font-bold shadow-sm" title="View Logs">📜</button>

                    <button onclick="openWeeklyNotificationModal('${group.month}', ${group.week})" class="text-[10px] bg-green-600 text-white border border-green-700 px-2 py-1 rounded hover:bg-green-700 font-bold shadow-sm flex items-center gap-1">📢 Notify</button>
                </div>
            </div>`;


        group.items.sort((a, b) => {
            if (a.date - b.date !== 0) return a.date - b.date;
            const aS = a.key.includes('FN') || (a.key.includes('AM') && !a.key.includes('12:')) ? 0 : 1;
            const bS = b.key.includes('FN') || (b.key.includes('AM') && !b.key.includes('12:')) ? 0 : 1;
            return aS - bS;
        });

        group.items.forEach((item) => {
            if (item.type === 'GHOST') {
                const encodedList = encodeURIComponent(JSON.stringify(item.list));
                html += `
                    <div class="relative border-l-[6px] border-gray-300 bg-gray-50 p-3 rounded-xl shadow-sm hover:shadow-md transition w-full mb-3 opacity-90 border border-gray-200 border-l-gray-400">
                        <div class="flex justify-between items-start mb-2">
                            <h4 class="font-bold text-gray-500 text-xs flex items-center gap-1">
                                <span class="text-sm">🗓️</span>
                                <span>${item.key}</span>
                            </h4>
                            <span class="text-[9px] uppercase font-bold text-gray-400 bg-gray-200 px-1.5 py-0.5 rounded">No Exam</span>
                        </div>
                        <div class="text-[10px] text-gray-500 mb-3 italic">No exam scheduled, but staff have reported unavailability.</div>
                        <button onclick="openGhostUnavailabilityModal('${item.key}', '${encodedList}')" class="w-full bg-white text-red-600 border border-red-200 px-2 py-1.5 rounded-lg text-[10px] font-bold hover:bg-red-50 flex items-center justify-center gap-1 shadow-sm">⛔ View ${item.count} Unavailability</button>
                    </div>`;
                return;
            }

            const { key, slot } = item;
            const filled = slot.assigned.length;
            const isAdminLocked = slot.isAdminLocked || false;

            // --- 🟢 NEW: Calculate TOTAL Issues (Session + Advance) ---
            const [dateStr, timeStr] = key.split(' | ');
            let session = "FN";
            const t = timeStr ? timeStr.toUpperCase() : "";
            if (t.includes("PM") || t.startsWith("12:") || t.startsWith("12.")) session = "AN";

            const uniqueIssues = new Set();

            // 1. Add Session Specific
            if (slot.unavailable) {
                slot.unavailable.forEach(u => {
                    const email = (typeof u === 'string') ? u : u.email;
                    if (email) uniqueIssues.add(email.toLowerCase());
                });
            }

            // 2. Add Advance Leave
            if (typeof advanceUnavailability !== 'undefined' && advanceUnavailability[dateStr] && advanceUnavailability[dateStr][session]) {
                advanceUnavailability[dateStr][session].forEach(u => {
                    const email = (typeof u === 'string') ? u : u.email;
                    if (email) uniqueIssues.add(email.toLowerCase());
                });
            }

            const totalIssues = uniqueIssues.size;
            // -----------------------------------------------------------

            let themeClasses = "border-orange-400 bg-gradient-to-br from-white via-orange-50 to-orange-100";
            let statusIcon = "🔓";

            if (isAdminLocked) {
                themeClasses = "border-amber-500 bg-gradient-to-br from-white via-amber-50 to-amber-100 shadow-amber-100";
                statusIcon = "🛡️";
            } else if (slot.isLocked) {
                themeClasses = "border-red-500 bg-gradient-to-br from-white via-red-50 to-red-100 shadow-red-100";
                statusIcon = "🔒";
            } else if (filled >= slot.required) {
                themeClasses = "border-green-500 bg-gradient-to-br from-white via-green-50 to-green-100 shadow-green-100";
                statusIcon = "✅";
            }

            const adminBtnStyle = isAdminLocked
                ? "bg-amber-600 text-white border-amber-700 hover:bg-amber-700"
                : "bg-white text-amber-600 border-amber-200 hover:bg-amber-50";

            html += `
                <div class="relative border-l-[6px] ${themeClasses} p-3 rounded-xl shadow-md hover:shadow-xl hover:-translate-y-1 transition-all duration-300 w-full mb-3 group">
                    <div class="flex justify-between items-start mb-2">
                        <h4 class="font-black text-gray-800 text-xs w-2/3 flex items-center gap-1">
                            <span class="text-sm shadow-sm bg-white/50 rounded-full w-6 h-6 flex items-center justify-center border border-white/50">${statusIcon}</span>
                            <span>${key}</span>
                        </h4>
                        <div class="flex items-center bg-white/90 border border-gray-200 rounded-lg text-[10px] overflow-hidden">
                            <button onclick="changeSlotReq('${key}', -1)" class="px-2 py-1 hover:bg-gray-100 border-r border-gray-200 font-bold">-</button>
                            <span class="px-2 font-bold text-gray-800">${filled}/${slot.required}</span>
                            <button onclick="changeSlotReq('${key}', 1)" class="px-2 py-1 hover:bg-gray-100 border-l border-gray-200 font-bold">+</button>
                        </div>
                    </div>

                    <div class="text-[10px] text-gray-600 mb-2 bg-white/40 p-1.5 rounded-lg border border-white/50 shadow-sm min-h-[1.5rem]">
                        <strong>Staff:</strong> ${slot.assigned.map(email => getNameFromEmail(email)).join(', ') || "None"}
                    </div>

                    ${isAdminLocked ? '<div class="text-[9px] font-bold text-amber-700 bg-amber-100 px-2 py-1 rounded border border-amber-200 mb-2 text-center">🛡️ Posting Restricted (Admin)</div>' : ''}

                    ${totalIssues > 0 ? `<button onclick="openInconvenienceModal('${key}')" class="mt-2 w-full bg-white/80 text-red-700 border border-red-200 px-2 py-1.5 rounded-lg text-[10px] font-bold hover:bg-red-50 mb-2 shadow-sm transition">⛔ ${totalIssues} Issue(s) Reported</button>` : ''}

                    <div class="flex gap-1.5 mt-2">
                        <button onclick="toggleLock('${key}')" class="flex-1 text-[10px] border border-gray-200 rounded-lg py-1.5 hover:bg-gray-50 text-gray-700 font-bold bg-white shadow-sm">
                            ${slot.isLocked ? '🔓 Open Std' : '🔒 Lock Std'}
                        </button>
                        <button onclick="toggleAdminLock('${key}')" class="flex-1 text-[10px] border rounded-lg py-1.5 font-bold shadow-sm ${adminBtnStyle}">
                            ${isAdminLocked ? '🔓 Open Admin' : '🛡️ Lock Admin'}        
                        </button>
                    </div>

                    <div class="grid grid-cols-6 gap-1 mt-2">
                        <button onclick="directAddStaff('${key}')" class="bg-indigo-50 text-indigo-700 border border-indigo-200 rounded py-1 hover:bg-indigo-100 text-[10px] font-bold transition shadow-sm" title="Direct Add Staff">+ Add</button>
                        <button onclick="directUnavailStaff('${key}')" class="bg-red-50 text-red-700 border border-red-200 rounded py-1 hover:bg-red-100 text-[10px] font-bold transition shadow-sm" title="Mark Staff Unavailable">⛔ Excuse</button>
                        <button onclick="openDashboardInvigModal('${key}')" class="bg-white text-blue-600 border border-blue-200 rounded py-1 hover:bg-blue-50 text-[10px] font-bold" title="View Dashboard / God Mode">👁️</button>
                         <button onclick="openSlotReminderModal('${key}')" class="bg-white text-green-700 border border-green-200 rounded py-1 hover:bg-green-50 text-[10px]">🔔</button> 
                         <button onclick="printSessionReport('${key}')" class="bg-white text-gray-700 border border-gray-300 rounded py-1 hover:bg-gray-50 text-[10px]">🖨️</button>     
                         <button onclick="openManualAllocationModal('${key}')" class="bg-white text-indigo-700 border border-indigo-200 rounded py-1 hover:bg-indigo-50 text-[10px]">Edit</button>
                         <button onclick="deleteSlot('${key}')" class="bg-white text-red-600 border border-red-200 rounded py-1 hover:bg-red-50 text-[10px]">🗑️</button>
                    </div>
                </div>`;
        });
    });
    html += `<div class="col-span-full h-32 w-full"></div>`;
    ui.adminSlotsGrid.innerHTML = html;
}








// REPLACE your existing renderStaffTable function with this SAFE version
function renderStaffTable() {
    if (!ui.staffTableBody) return;
    ui.staffTableBody.innerHTML = '';

    const filterInput = document.getElementById('staff-search');
    const filter = filterInput ? filterInput.value.toLowerCase() : "";
    const today = new Date();

    // 1. Filter & Map Data (SAFE MODE)
const filteredItems = staffData
        .map((staff, i) => ({ ...staff, originalIndex: i }))
        .filter(item => {
            const showInactive = document.getElementById('show-inactive-staff')?.checked;
            if (item.status === 'archived' && !showInactive) return false;

            // --- THE FIX: Handle missing data safely ---
            if (filter) {
                const name = (item.name || "").toLowerCase();
                const dept = (item.dept || "").toLowerCase();
                const desig = (item.designation || "").toLowerCase();
                const email = (item.email || "").toLowerCase(); // Also search email

                if (!name.includes(filter) && 
                    !dept.includes(filter) && 
                    !desig.includes(filter) && 
                    !email.includes(filter)) {
                    return false;
                }
            }
            return true;
        })
        .sort((a, b) => {
            // 1. Live Status Priority (Online > Idle > Offline)
            const getStatusRank = (email) => {
                // FIX: Access the local 'globalLiveUsers' variable directly (removed 'window.')
                // Also handle case-insensitivity to be safe
                if (!globalLiveUsers) return 0;
                
                const key = email; 
                // Try exact match, then lowercase match if needed
                const user = globalLiveUsers[key] || globalLiveUsers[key.toLowerCase()];
                
                if (!user) return 0; // Offline (Gray)

                const s = user.status;
                if (s === 'online') return 2; // Highest Priority (Green)
                if (s === 'idle') return 1;   // Medium Priority (Yellow)
                return 0;                     // Lowest Priority (Gray)
            };

            const rankA = getStatusRank(a.email);
            const rankB = getStatusRank(b.email);

            // If ranks are different, put higher rank first
            if (rankA !== rankB) return rankB - rankA;

            // 2. Secondary Sort: Department (A-Z)
            const deptA = (a.dept || "").toLowerCase();
            const deptB = (b.dept || "").toLowerCase();
            if (deptA < deptB) return -1;
            if (deptA > deptB) return 1;

            // 3. Tertiary Sort: Name (A-Z)
            return (a.name || "").localeCompare(b.name || "");
        });

    // 2. Pagination Logic
    const totalPages = Math.ceil(filteredItems.length / STAFF_PER_PAGE) || 1;
    if (currentStaffPage > totalPages) currentStaffPage = totalPages;
    if (currentStaffPage < 1) currentStaffPage = 1;

    const start = (currentStaffPage - 1) * STAFF_PER_PAGE;
    const end = start + STAFF_PER_PAGE;
    const pageItems = filteredItems.slice(start, end);

    // Update Controls
    const pageInfo = document.getElementById('staff-page-info');
    if (pageInfo) pageInfo.textContent = `Page ${currentStaffPage} of ${totalPages} (${filteredItems.length} Staff)`;
    
    // 3. Render Rows
    pageItems.forEach((staff) => {
        const index = staff.originalIndex;
        // Fallback for missing names
        const safeName = staff.name || staff.email.split('@')[0];
        const safeDept = staff.dept || "General";

        const target = calculateStaffTarget(staff);
        const done = getDutiesDoneCount(staff.email);
        const pending = Math.max(0, target - done);
        const liveIcon = window.getLiveStatusIcon ? window.getLiveStatusIcon(staff.email) : '';
        const statusColor = pending > 3 ? 'text-red-600 font-bold' : (pending > 0 ? 'text-orange-600' : 'text-green-600');

        let activeRoleLabel = "";
        if (staff.roleHistory && staff.roleHistory.length > 0) {
            const activeRole = staff.roleHistory.find(r => {
                const start = new Date(r.start);
                // 🛡️ [ROLE PERSISTENCE FIX]: Treat roles as active until explicitly changed.
                // If the end date is May 31st or later, we keep them active for the June cycle.
                const end = r.end ? new Date(r.end) : new Date("9999-12-31");
                const currentMonth = today.getMonth(); // 0-11
                
                // If we are in the June transition (Month 5), extend roles that ended in May
                const safetyBuffer = (currentMonth === 5) ? 32 : 0; 
                const adjustedEnd = new Date(end.getTime() + (safetyBuffer * 24 * 60 * 60 * 1000));
                
                return start <= today && adjustedEnd >= today;
            });

            if (activeRole) activeRoleLabel = `<span class="bg-purple-100 text-purple-800 text-[10px] px-2 py-0.5 rounded ml-1 border border-purple-200 font-bold">${activeRole.role}</span>`;
        }

        let actionButtons = "";
        if (isStaffListLocked) {
            actionButtons = `<div class="w-full text-center md:text-right pt-2 md:pt-0 border-t border-gray-100 md:border-0 mt-2 md:mt-0"><span class="text-gray-400 text-xs italic mr-2">Locked</span></div>`;
        } else if (staff.status === 'archived') {
            actionButtons = `
                <div class="flex gap-2 w-full md:w-auto justify-end pt-2 md:pt-0 border-t border-gray-100 md:border-0 mt-2 md:mt-0">
                    <span class="text-xs text-red-500 font-bold self-center mr-2">INACTIVE</span>
                    <button onclick="reactivateStaff(${index})" class="flex-1 md:flex-none text-green-700 hover:text-white bg-green-100 hover:bg-green-600 px-4 py-1.5 rounded border border-green-300 transition text-xs font-bold text-center shadow-sm">↺ Reactivate</button>
                </div>`;
        } else {
            actionButtons = `
                <div class="flex gap-2 w-full md:w-auto justify-end pt-2 md:pt-0 border-t border-gray-100 md:border-0 mt-2 md:mt-0">
                    <button onclick="window.sendWelcomeMessage('${staff.email}')" class="flex-1 md:flex-none text-green-600 hover:text-green-800 bg-green-50 px-2 py-1.5 rounded border border-green-100 transition text-xs font-bold text-center" title="Send Welcome WhatsApp">👋</button>
                    <button onclick="editStaff(${index})" class="flex-1 md:flex-none text-blue-600 hover:text-blue-900 bg-blue-50 px-3 py-1.5 rounded border border-blue-100 transition text-xs font-bold text-center">Edit</button>
                    <button onclick="openRoleAssignmentModal(${index})" class="flex-1 md:flex-none text-indigo-600 hover:text-indigo-900 bg-indigo-50 px-3 py-1.5 rounded border border-indigo-100 transition text-xs font-bold text-center">Role</button>
                    <button onclick="deleteStaff(${index})" class="flex-1 md:flex-none text-red-500 hover:text-red-700 font-bold px-3 py-1.5 rounded hover:bg-red-50 transition bg-white border border-red-100 text-center">&times;</button>
                </div>`;
        }

        const row = document.createElement('tr');
        row.className = "block md:table-row bg-white/80 backdrop-blur md:hover:bg-gray-50 border border-white/40 md:border-0 md:border-b md:border-gray-100 rounded-xl md:rounded-none shadow-sm md:shadow-none mb-4 md:mb-0 p-4 md:p-0";

        row.innerHTML = `
            <td class="block md:table-cell px-0 md:px-6 py-0 md:py-3 border-b-0 md:border-b border-gray-100 w-full md:w-auto">
                <div class="hidden md:flex items-center">
                    <div class="mr-2">${liveIcon}</div> 
                    <div class="h-8 w-8 rounded-full bg-gray-200 text-gray-600 flex items-center justify-center font-bold text-xs mr-3 shrink-0">${safeName.charAt(0)}</div>
                    <div>
                        <div class="text-sm font-bold text-gray-800">${safeName}</div>
                        <div class="text-xs text-gray-500 mt-0.5"><span class="font-semibold text-gray-600">${safeDept}</span> | ${staff.designation || ""} ${activeRoleLabel}</div>
                    </div>
                </div>

<div class="md:hidden">
                    <div class="flex justify-between items-start mb-3">
                        <div class="flex items-center gap-3">
                             <div class="mr-1">${liveIcon}</div> 
                             <div class="h-10 w-10 rounded-full bg-indigo-100 text-indigo-600 flex items-center justify-center font-bold text-sm shadow-sm">${safeName.charAt(0)}</div>
                            <div>
                                <div class="text-sm font-bold text-gray-900">${safeName}</div>
                                <div class="text-xs text-gray-500 font-medium">${safeDept} ${activeRoleLabel}</div>
                            </div>
                        </div>
                    </div>
                    
                    <div class="flex items-center justify-between bg-gray-50 p-2 rounded-lg border border-gray-100 text-xs mb-3">
                        <div class="text-center w-1/3">
                            <div class="text-[9px] text-gray-400 uppercase font-bold tracking-wider">Target</div>
                            <div class="font-mono text-gray-600 font-bold text-sm">${target}</div>
                        </div>
                        <div class="text-center w-1/3 border-l border-gray-200">
                            <div class="text-[9px] text-gray-400 uppercase font-bold tracking-wider">Done</div>
                            <div>
                                <button onclick="openCompletedDutiesModal('${staff.email}')" 
                                        class="font-mono text-blue-600 font-bold text-sm hover:underline decoration-blue-300">
                                    ${done}
                                </button>
                            </div>
                        </div>
                        <div class="text-center w-1/3 border-l border-gray-200">
                            <div class="text-[9px] text-gray-400 uppercase font-bold tracking-wider">Pending</div>
                            <div class="font-mono font-bold text-sm ${statusColor}">${pending}</div>
                        </div>
                    </div>
                </div>





                
            </td>


            <td class="hidden md:table-cell px-6 py-3 text-center font-mono text-sm text-gray-600" title="Target Duty Load">${target}</td>
            
            <td class="hidden md:table-cell px-6 py-3 text-center font-mono text-sm font-bold">
                <button onclick="openCompletedDutiesModal('${staff.email}')" 
                        class="text-blue-600 hover:text-blue-800 hover:underline decoration-blue-300 underline-offset-4 transition px-2 py-1 rounded hover:bg-blue-50" 
                        title="Click to view duty history">
                    ${done}
                </button>
            </td>
            
            <td class="hidden md:table-cell px-6 py-3 text-center font-mono text-sm ${statusColor}" title="Pending Duties">${pending}</td>






            <td class="block md:table-cell px-0 md:px-6 py-0 md:py-3 md:text-right md:whitespace-nowrap">${actionButtons}</td>
        `;
        ui.staffTableBody.appendChild(row);
    });
}

function renderStaffRankList(myEmail, targetDate = new Date()) {

    // 1. Calculate and Sort
    const exemptRoles = ['EXCL', 'Principal', 'Chief Superintendent', 'Chief Supt', 'CS', 'Senior Asst. Superintendent', 'Senior Assistant Superintendent', 'Senior Assistant Supt', 'SAS', 'Exam Chief'];
        // Ensure targetDate is a valid Date object
    if (!(targetDate instanceof Date) || isNaN(targetDate)) targetDate = new Date();

    const slotTargetDateStr = `${targetDate.getFullYear()}-${String(targetDate.getMonth() + 1).padStart(2, '0')}-${String(targetDate.getDate()).padStart(2, '0')}`;

    const targetStamp = new Date(slotTargetDateStr).getTime();

    const rankedStaff = staffData
        .filter(s => {
            if (s.status === 'archived') return false;
            
            // Check if user has an Exempt Role active on this date
            if (s.roleHistory && Array.isArray(s.roleHistory)) {
                const isExempt = s.roleHistory.some(r => {
                    const startStamp = new Date(r.start).getTime();
                    let endStamp = r.end ? new Date(r.end).setHours(23, 59, 59, 999) : Infinity;

                    // 🛡️ [PERPETUAL ROLE]: Carry forward roles that end on the last day of ANY academic year
                    const roleEnd = r.end ? new Date(r.end) : null;
                    const isEndOfYear = roleEnd && roleEnd.getMonth() === 4 && roleEnd.getDate() === 31;
                    if (isEndOfYear && targetStamp > endStamp) {
                        const hasNewerRole = s.roleHistory.some(nr => new Date(nr.start) > new Date(r.start));
                        if (!hasNewerRole) endStamp = Infinity;
                    }

                    return exemptRoles.includes(r.role) && targetStamp >= startStamp && targetStamp <= endStamp;
                });
                if (isExempt) return false; // Hide them completely from selection
            }
            return true;
        })
        .map(s => {
            // 🛡️ [REMISSION FIX]: Pass targetDate to ensure main list counts are scoped
            const target = calculateStaffTarget(s, targetDate);
            const done = getDutiesDoneCount(s.email, targetDate);
            const pending = target - done;
            return { ...s, done, pending };
        })
        .sort((a, b) => {
            if (b.pending !== a.pending) return b.pending - a.pending;
            if (a.done !== b.done) return a.done - b.done; // Least duties done on top
            return a.name.localeCompare(b.name);
        });

    // 2. Pagination Logic
    const totalPages = Math.ceil(rankedStaff.length / RANK_PER_PAGE) || 1;
    if (currentRankPage > totalPages) currentRankPage = totalPages;
    if (currentRankPage < 1) currentRankPage = 1;

    const start = (currentRankPage - 1) * RANK_PER_PAGE;
    const end = start + RANK_PER_PAGE;
    const pageItems = rankedStaff.slice(start, end);

    // 3. Generate List HTML
    const listHtml = pageItems.map((s, i) => {
        const absoluteIndex = start + i;
        const isMe = s.email === myEmail;
        const bgClass = isMe ? "bg-indigo-50 border-indigo-200" : "bg-gray-50 border-transparent hover:bg-gray-100";
        const textClass = isMe ? "text-indigo-700 font-bold" : "text-gray-700";
        const rankBadge = absoluteIndex < 3 ? `text-orange-500 font-black` : `text-gray-400 font-medium`;
        const displayPending = Math.max(0, s.pending);

        let roleBadge = "";
        if (s.roleHistory) {
            const today = new Date();
            const activeRole = s.roleHistory.find(r => {
                const sDate = r.start ? new Date(r.start) : new Date(0);
                const eDate = (r.end && String(r.end).trim()) ? new Date(r.end) : new Date("9999-12-31");
                if (!isNaN(sDate.getTime())) sDate.setHours(0, 0, 0, 0);
                if (!isNaN(eDate.getTime())) eDate.setHours(23, 59, 59, 999);
                return sDate <= today && eDate >= today;
            });
            if (activeRole) roleBadge = `<span class="ml-1 text-[8px] uppercase font-bold bg-purple-100 text-purple-700 px-1 py-0.5 rounded border border-purple-200">${activeRole.role}</span>`;
        }

        return `
            <div class="flex items-center justify-between p-2 rounded border ${bgClass} text-xs transition mb-1">
                <div class="flex items-center gap-2 overflow-hidden">
                    <span class="${rankBadge} w-6 text-center shrink-0 text-[10px]">${absoluteIndex + 1}</span>
                    <div class="flex flex-col min-w-0">
                        <div class="flex items-center gap-1">
                            <span class="truncate ${textClass}">${s.name}</span>
                            ${roleBadge}
                        </div>
                        <span class="text-[9px] text-gray-400 truncate">${s.dept}</span>
                    </div>
                </div>
                
                <div class="text-right flex items-center gap-1 bg-white px-2 py-1 rounded border border-gray-100 shadow-sm shrink-0">
                     <span class="font-mono font-bold text-green-600" title="Completed Duties">${s.done}</span>
                     <span class="text-gray-300 text-[10px]">/</span>
                     <span class="font-mono font-bold ${displayPending > 0 ? 'text-red-600' : 'text-gray-400'}" title="Pending Duties">${displayPending}</span>
                </div>
            </div>`;
    }).join('');

    // 4. Generate Pagination HTML (Updated with extra padding)
    const prevDisabled = (currentRankPage === 1) ? "disabled opacity-50 cursor-not-allowed" : "hover:bg-gray-50 cursor-pointer";
    const nextDisabled = (currentRankPage === totalPages) ? "disabled opacity-50 cursor-not-allowed" : "hover:bg-gray-50 cursor-pointer";

    const paginationHtml = `
        <div class="flex justify-between items-center w-full bg-white py-2">
            <button onclick="changeRankPage(-1)" ${prevDisabled} class="px-3 py-1.5 rounded border border-gray-200 text-gray-600 text-[10px] font-bold transition flex items-center gap-1 bg-white shadow-sm">
                <svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 19l-7-7 7-7" /></svg>
                Prev
            </button>
            
            <span class="text-[10px] font-bold text-gray-500 uppercase tracking-wider bg-gray-50 px-2 py-1 rounded border border-gray-100">
                ${currentRankPage} <span class="text-gray-300">/</span> ${totalPages}
            </span>
            
            <button onclick="changeRankPage(1)" ${nextDisabled} class="px-3 py-1.5 rounded border border-gray-200 text-gray-600 text-[10px] font-bold transition flex items-center gap-1 bg-white shadow-sm">
                Next
                <svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7" /></svg>
            </button>
        </div>
    `;

    // 5. Inject Content into respective containers

    // Desktop
    const deskList = document.getElementById('staff-rank-list');
    const deskPag = document.getElementById('staff-rank-pagination');
    if (deskList) { deskList.innerHTML = listHtml; deskList.scrollTop = 0; }
    if (deskPag) deskPag.innerHTML = paginationHtml;

    // Mobile
    const mobList = document.getElementById('staff-rank-list-mobile');
    const mobPag = document.getElementById('staff-rank-mobile-pagination');
    if (mobList) { mobList.innerHTML = listHtml; mobList.scrollTop = 0; }
    if (mobPag) mobPag.innerHTML = paginationHtml;
}


// --- ADD THIS NEW FUNCTION AT THE END OR WITH OTHER EXPORTS ---

window.changeRankPage = function (delta) {
    currentRankPage += delta;
    // Refresh list using current user email for highlighting
    const myEmail = currentUser ? currentUser.email : "";
    renderStaffRankList(myEmail);
}

function renderStaffCalendar(myEmail) {
    const year = currentCalDate.getFullYear();
    const month = currentCalDate.getMonth();
    const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

    if (ui.calTitle) ui.calTitle.innerHTML = `<span class="text-gray-400 font-light">Calendar</span> <span class="text-indigo-800 font-black tracking-tight">${monthNames[month]} ${year}</span>`;

    const firstDayIndex = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const now = new Date();

    // Group Slots
    const slotsByDate = {};
    Object.keys(invigilationSlots).forEach(key => {
        if (invigilationSlots[key].isHidden) return;

        const [dStr, tStr] = key.split(' | ');
        const [dd, mm, yyyy] = dStr.split('.');
        if (parseInt(mm) === month + 1 && parseInt(yyyy) === year) {
            const dayNum = parseInt(dd);
            if (!slotsByDate[dayNum]) slotsByDate[dayNum] = [];
            let sessionType = "FN";
            const t = tStr.toUpperCase();
            if (t.includes("PM") || t.startsWith("12:") || t.startsWith("12.")) sessionType = "AN";
            slotsByDate[dayNum].push({ key, sessionType, ...invigilationSlots[key] });
        }
    });

    let html = "";
    // Empty cells for previous month
    for (let i = 0; i < firstDayIndex; i++) {
        html += `<div class="bg-gray-50/30 border border-gray-100/50 min-h-[4.5rem] md:min-h-[8rem] rounded-md md:rounded-xl m-0.5 backdrop-blur-sm"></div>`;
    }

    for (let day = 1; day <= daysInMonth; day++) {
        const dateStr = `${String(day).padStart(2, '0')}.${String(month + 1).padStart(2, '0')}.${year}`;
        const slots = slotsByDate[day] || [];
        const today = new Date();
        const isToday = (day === today.getDate() && month === today.getMonth() && year === today.getFullYear());

        let cellClass = "relative bg-white/80 hover:bg-white border border-white/60 hover:border-indigo-200 hover:shadow-xl hover:-translate-y-1 transition-all duration-300 min-h-[4.5rem] md:min-h-[8rem] rounded-md md:rounded-xl m-px md:m-0.5 overflow-hidden group flex flex-col shadow-sm backdrop-blur-md";
        let dateClass = isToday
            ? "absolute top-1 md:top-2 left-1/2 -translate-x-1/2 w-5 h-5 md:w-7 md:h-7 flex items-center justify-center rounded-full bg-red-700 text-[10px] md:text-xs font-bold text-white transition-colors duration-300 shadow-lg border border-red-800 z-20"
            : "absolute top-1 md:top-2 left-1/2 -translate-x-1/2 w-5 h-5 md:w-7 md:h-7 flex items-center justify-center rounded-full bg-white/90 text-[10px] md:text-xs font-bold text-gray-800 group-hover:bg-indigo-600 group-hover:text-white transition-colors duration-300 shadow-md border border-gray-200 group-hover:border-indigo-400 z-20";

        let contentHtml = "";

        if (slots.length > 0) {
            contentHtml += `<div class="flex flex-col gap-0.5 md:gap-1.5 p-0.5 md:p-2 mt-7 md:mt-8 w-full">`;
            slots.sort((a, b) => a.sessionType === "FN" ? -1 : 1);

            slots.forEach(slot => {
                const filled = slot.assigned.length;
                const needed = slot.required;
                const available = Math.max(0, needed - filled);

                const slotDateObj = parseDate(slot.key);
                const sessionEndTime = new Date(slotDateObj);
                sessionEndTime.setHours(sessionEndTime.getHours() + 3);
                const isPast = sessionEndTime < now;

                const isUnavailable = isUserUnavailable(slot, myEmail, slot.key);
                const isAssigned = slot.assigned.includes(myEmail);
                const isPostedByMe = !isPast && slot.exchangeRequests && slot.exchangeRequests.includes(myEmail);
                const isMarketAvailable = !isPast && slot.exchangeRequests && slot.exchangeRequests.length > 0 && !isAssigned;
                const isAdminLocked = slot.isAdminLocked || false;
                const isCompleted = (slot.attendance && slot.attendance.includes(myEmail)) || (isAssigned && isPast);

                let badgeClass = "bg-gradient-to-br from-green-50 to-green-100 text-green-800 border-green-200";
                let icon = "🟢";
                let desktopText = `${available} Left`;
                let mobileText = `${available}`;
                let glowClass = "";

                if (isCompleted) {
                    badgeClass = "bg-green-800 text-white border-green-900 md:bg-gradient-to-br md:from-green-700 md:to-green-800 md:border-green-600";
                    icon = "✅"; desktopText = ""; mobileText = ""; glowClass = "md:shadow-lg md:shadow-green-900";
                } else if (isPostedByMe) {
                    if (isAdminLocked) { 
                        badgeClass = "bg-gradient-to-br from-amber-100 to-orange-100 text-amber-700 border-amber-300"; 
                        icon = "🛡️"; 
                        desktopText = "Frozen"; 
                        mobileText = "Froz"; 
                    } else { 
                        badgeClass = "bg-gradient-to-br from-orange-400 to-orange-500 text-white border-orange-300"; 
                        icon = "⏳"; 
                        desktopText = "Posted"; 
                        mobileText = "Post"; 
                    }
                } else if (isAssigned) {
                     if (isAdminLocked) { 
                         badgeClass = "bg-gradient-to-br from-blue-100 to-blue-200 text-blue-800 border-blue-300 font-bold ring-1 ring-amber-300"; 
                         icon = "🛡️"; 
                         desktopText = "Duty"; 
                         mobileText = "Duty"; 
                     } else if (slot.isLocked) { 
                         badgeClass = "bg-gradient-to-br from-blue-100 to-blue-200 text-blue-800 border-blue-300 font-bold"; 
                         icon = "🔒"; 
                         desktopText = "Duty"; 
                         mobileText = "Duty"; 
                         glowClass = "shadow-sm shadow-blue-100"; 
                     } else { 
                         badgeClass = "bg-gradient-to-br from-blue-500 to-indigo-600 text-white border-blue-400 font-bold"; 
                         icon = "👮"; 
                         desktopText = "Duty"; 
                         mobileText = "Duty"; 
                         glowClass = "shadow-lg shadow-blue-200 ring-1 ring-blue-300"; 
                     }
                } else if (isMarketAvailable) {
                    badgeClass = "bg-gradient-to-br from-purple-500 to-purple-600 text-white border-purple-400 animate-pulse"; 
                    icon = "♻️"; 
                    desktopText = "Exchange"; 
                    mobileText = "Exch";
                } else if (isUnavailable) {
                    // ✅ CHECK IF MARKED BY ADMIN
                    const uEntry = slot.unavailable ? slot.unavailable.find(u => (typeof u === 'string' ? u : u.email) === myEmail) : null;
                    const isAdminMarked = uEntry && uEntry.markedBy === 'Admin';
                    
                    badgeClass = "bg-gradient-to-br from-red-50 to-red-100 text-red-600 border-red-200 opacity-60 grayscale-[50%]";
                    icon = isAdminMarked ? "🛡️" : "⛔";
                    desktopText = isAdminMarked ? "Admin" : "Unavail";
                    mobileText = isAdminMarked ? "Admin" : "Unav";
                } else if (isAdminLocked) {
                    if (isPast) {
                        // 🟢 FIX: Show Past Admin Locks as Standard Grey/Locked
                        badgeClass = "bg-gray-100 text-gray-400 border-gray-200"; 
                        icon = "🔒"; 
                        desktopText = "Locked";
                        mobileText = "Lock";
                    } else {
                        badgeClass = "bg-gradient-to-br from-amber-50 to-amber-100 text-amber-400 border-amber-200"; 
                        icon = "🛡️"; 
                        desktopText = "Paused"; 
                        mobileText = "Paus"; 
                    }
                } else if (slot.isLocked) {
                    badgeClass = "bg-gray-100 text-gray-400 border-gray-200"; 
                    icon = "🔒"; 
                    desktopText = "Locked";
                    mobileText = "Lock";
                } else if (isPast) {
                    badgeClass = "bg-gray-50 text-gray-400 border-gray-100 opacity-75"; 
                    icon = "⏹️"; 
                    desktopText = "Done";
                    mobileText = "Done";
                } else if (filled >= needed) {
                    badgeClass = "bg-gradient-to-br from-gray-50 to-gray-100 text-gray-400 border-gray-200"; 
                    icon = "✔️"; 
                    desktopText = "Full";
                    mobileText = "Full";
                }

                const paddingClass = isCompleted ? "px-0.5 py-[2px] md:p-1.5" : "px-0.5 py-0.5 md:p-1.5";

                contentHtml += `
                    <div class="relative overflow-hidden rounded md:rounded-lg border ${badgeClass} ${paddingClass} shadow-sm transition-transform active:scale-95 md:hover:scale-105 ${glowClass} flex items-center justify-between gap-0.5 md:gap-1 group/badge cursor-pointer min-h-[18px] md:min-h-0" onclick="openDayDetail('${dateStr}', '${myEmail}')">
                        <div class="absolute inset-0 bg-gradient-to-b from-white/20 to-transparent pointer-events-none hidden md:block"></div>
                        <div class="flex items-center gap-0.5 z-10 shrink-0">
                            <span class="text-[7.5px] sm:text-[8px] md:text-[10px] uppercase font-black tracking-tight opacity-90">${slot.sessionType}</span>
                        </div>
                        <div class="flex items-center gap-0.5 md:gap-1 z-10 shrink-0">
                            ${desktopText ? `<span class="hidden md:inline text-[9px] font-bold opacity-90 whitespace-nowrap leading-tight">${desktopText}</span>` : ''}
                            ${mobileText ? `<span class="md:hidden text-[7px] font-bold opacity-90 whitespace-nowrap leading-none tracking-tighter">${mobileText}</span>` : ''}
                            <span class="text-[8px] md:text-[10px] filter drop-shadow-sm flex-shrink-0">${icon}</span>
                        </div>
                    </div>`;
            });
            contentHtml += `</div>`;
        } else {
            // Check Advance Unavailability
            const adv = advanceUnavailability[dateStr];
            if (adv) {
                let hasUnavail = false;
                let unavailHtml = `<div class="flex flex-col gap-0.5 p-0.5 md:p-2 mt-7 md:mt-8 w-full">`;

                // Helper to find entry
                const findEntry = (list) => list ? list.find(u => (typeof u === 'string' ? u === myEmail : u.email === myEmail)) : null;

                const fnEntry = findEntry(adv.FN);
                if (fnEntry) {
                    hasUnavail = true;
                    const isAdm = fnEntry.markedBy === 'Admin';
                    const icon = isAdm ? "🛡️" : "⛔";
                    const mTxt = isAdm ? "Admin" : "Unav";
                    unavailHtml += `<div onclick="openDayDetail('${dateStr}', '${myEmail}')" class="bg-red-50/80 border border-red-100 text-red-500 rounded md:rounded-lg px-0.5 py-0.5 md:p-1 text-[8px] md:text-[9px] font-bold flex items-center justify-between shadow-sm cursor-pointer hover:bg-red-100 transition truncate"><span class="text-[7.5px] sm:text-[8px] md:text-[10px] uppercase font-black tracking-tight opacity-90">FN</span><div class="flex items-center gap-0.5"><span class="md:hidden text-[7px] font-bold tracking-tighter">${mTxt}</span><span class="hidden md:inline">${isAdm ? 'Admin' : 'Unavail'}</span><span>${icon}</span></div></div>`;
                }
                
                const anEntry = findEntry(adv.AN);
                if (anEntry) {
                    hasUnavail = true;
                    const isAdm = anEntry.markedBy === 'Admin';
                    const icon = isAdm ? "🛡️" : "⛔";
                    const mTxt = isAdm ? "Admin" : "Unav";
                    unavailHtml += `<div onclick="openDayDetail('${dateStr}', '${myEmail}')" class="bg-red-50/80 border border-red-100 text-red-500 rounded md:rounded-lg px-0.5 py-0.5 md:p-1 text-[8px] md:text-[9px] font-bold flex items-center justify-between shadow-sm cursor-pointer hover:bg-red-100 transition truncate"><span class="text-[7.5px] sm:text-[8px] md:text-[10px] uppercase font-black tracking-tight opacity-90">AN</span><div class="flex items-center gap-0.5"><span class="md:hidden text-[7px] font-bold tracking-tighter">${mTxt}</span><span class="hidden md:inline">${isAdm ? 'Admin' : 'Unavail'}</span><span>${icon}</span></div></div>`;
                }
                
                unavailHtml += `</div>`;
                if (hasUnavail) contentHtml += unavailHtml;
            }
        }

        let clickAttr = `onclick="openDayDetail('${dateStr}', '${myEmail}')"`;
        html += `
            <div class="${cellClass}" ${clickAttr}>
                <div class="${dateClass}">${day}</div>
                ${contentHtml}
            </div>
        `;
    }
    if (ui.calGrid) ui.calGrid.innerHTML = html;
}



function renderExchangeMarket(myEmail) {
    const list = document.getElementById('staff-market-list');
    const badge = document.getElementById('market-count-badge');
    if (!list) return;

    // Get Search Query
    const searchInput = document.getElementById('exchange-search-input');
    const filterText = searchInput ? searchInput.value.toLowerCase() : "";

    list.innerHTML = '';

    // 1. Find all slots with active exchange requests
    let marketSlots = [];
    Object.keys(invigilationSlots).forEach(key => {
        const slot = invigilationSlots[key];
        if (slot.isAdminLocked) return;
        // 🛡️ [MARKET FIX]: Ignore past sessions and verify assignments
        const dateObj = parseDate(key);
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        if (dateObj < today) return; 

        if (slot.exchangeRequests && slot.exchangeRequests.length > 0) {
            // 🛡️ [MARKET FIX]: Only show requests for people who are STILL assigned to this slot
            const validRequests = slot.exchangeRequests.filter(email => (slot.assigned || []).includes(email));
            
            validRequests.forEach(sellerEmail => {
                marketSlots.push({
                    key: key,
                    seller: sellerEmail,
                    slotData: slot
                });
            });
        }
    });

    // 2. Sort by Date
    marketSlots.sort((a, b) => {
        const dateA = a.key.split('|')[0].split('.').reverse().join('-');
        const dateB = b.key.split('|')[0].split('.').reverse().join('-');
        return dateA.localeCompare(dateB);
    });

    // Filter List based on Search
    if (filterText) {
        marketSlots = marketSlots.filter(item => {
            const sellerName = getNameFromEmail(item.seller).toLowerCase();
            return sellerName.includes(filterText);
        });
    }

    // 3. Update Badge
    if (badge) {
        badge.textContent = marketSlots.length;
    }

    // 4. Render
    if (marketSlots.length === 0) {
        list.innerHTML = `<p class="text-xs text-gray-400 italic text-center py-2">No duties available for exchange.</p>`;
        return;
    }

    marketSlots.forEach(item => {
        const isMe = (item.seller === myEmail);
        const sellerName = isMe ? "You (Your Post)" : getNameFromEmail(item.seller);
        const [date, time] = item.key.split(' | ');

        const sameDaySessions = Object.keys(invigilationSlots).filter(k => k.startsWith(date) && k !== item.key);
        const hasConflict = sameDaySessions.some(k => invigilationSlots[k].assigned.includes(myEmail));
        const amAlreadyAssigned = item.slotData.assigned.includes(myEmail);

        let actionBtn = "";
        let bgClass = "bg-white border-indigo-100"; // Default style
        let sellerColor = "bg-indigo-100 text-indigo-600";

        if (isMe) {
            // *** MY POST: Show Withdraw Button ***
            bgClass = "bg-orange-50 border-orange-200"; // Highlight my posts
            sellerColor = "bg-orange-100 text-orange-700";

            actionBtn = `
                <button onclick="withdrawExchange('${item.key}', '${myEmail}')" 
                    class="bg-white text-red-600 border border-red-200 text-[10px] px-3 py-1.5 rounded font-bold hover:bg-red-50 shadow-sm transition flex items-center gap-1" title="Take back this duty">
                    Withdraw
                </button>`;
        } else if (amAlreadyAssigned) {
            actionBtn = `<span class="text-[10px] text-gray-400 font-medium">You are on this duty</span>`;
        } else if (hasConflict) {
            actionBtn = `<span class="text-[10px] text-red-400 font-medium">Time Conflict</span>`;
        } else {
            // Others' Post: Show Accept
            actionBtn = `
                <button onclick="acceptExchange('${item.key}', '${myEmail}', '${item.seller}')" 
                    class="bg-indigo-600 text-white text-[10px] px-3 py-1.5 rounded font-bold hover:bg-indigo-700 shadow-sm transition flex items-center gap-1">
                    Accept
                </button>`;
        }

        list.innerHTML += `
            <div class="${bgClass} p-2.5 rounded border shadow-sm hover:shadow-md transition mb-2">
                <div class="flex justify-between items-start mb-1">
                    <div class="font-bold text-gray-800 text-xs">${date}</div>
                    <div class="text-[10px] text-gray-500 bg-gray-100 px-1.5 rounded">${time}</div>
                </div>
                <div class="flex justify-between items-center mt-2">
                    <div class="flex items-center gap-1.5">
                        <div class="w-5 h-5 rounded-full ${sellerColor} flex items-center justify-center text-[10px] font-bold">
                            ${sellerName.charAt(0)}
                        </div>
                        <div class="flex flex-col">
                            <span class="text-[10px] text-gray-500 leading-none">Request by</span>
                            <span class="text-xs font-bold text-gray-700 leading-none truncate max-w-[100px]">${sellerName}</span>
                        </div>
                    </div>
                    ${actionBtn}
                </div>
            </div>
        `;
    });
}

const TEAM_DEPT_TONES = [
    { pill: 'bg-slate-100/90 text-slate-600 border-slate-200/80', dot: 'bg-slate-400' },
    { pill: 'bg-sky-50/90 text-sky-700 border-sky-200/70', dot: 'bg-sky-400' },
    { pill: 'bg-indigo-50/90 text-indigo-700 border-indigo-200/70', dot: 'bg-indigo-400' },
    { pill: 'bg-teal-50/90 text-teal-700 border-teal-200/70', dot: 'bg-teal-400' },
    { pill: 'bg-emerald-50/90 text-emerald-700 border-emerald-200/70', dot: 'bg-emerald-400' },
    { pill: 'bg-amber-50/90 text-amber-700 border-amber-200/70', dot: 'bg-amber-400' },
    { pill: 'bg-rose-50/90 text-rose-700 border-rose-200/70', dot: 'bg-rose-400' },
    { pill: 'bg-violet-50/90 text-violet-700 border-violet-200/70', dot: 'bg-violet-400' }
];

function buildTeamDeptBadgeHtml(rawDept) {
    const dept = typeof rawDept === 'string' ? rawDept.trim() : '';
    if (!dept) return '';
    const norm = dept.toLowerCase();
    let hash = 0;
    for (let i = 0; i < norm.length; i++) {
        hash = ((hash * 31) + norm.charCodeAt(i)) >>> 0;
    }
    const tone = TEAM_DEPT_TONES[hash % TEAM_DEPT_TONES.length];
    const safeDept = escapeHtml(dept);
    return `<span title="${safeDept}" class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[9px] font-semibold border ${tone.pill} shrink-0 max-w-[100px] leading-none"><span class="w-1.5 h-1.5 rounded-full ${tone.dot} shrink-0"></span><span class="truncate">${safeDept}</span></span>`;
}

function getGeneralUnavailabilityOptions({
    hasScheduledFN = false,
    hasScheduledAN = false,
    fnUnavail = false,
    anUnavail = false,
    bothUnavail = false
} = {}) {
    const showFN = !hasScheduledFN || Boolean(fnUnavail);
    const showAN = !hasScheduledAN || Boolean(anUnavail);
    const showWholeDay = true;
    const activeCount = bothUnavail ? 2 : ((fnUnavail ? 1 : 0) + (anUnavail ? 1 : 0));
    let statusLabel = '';
    if (bothUnavail) statusLabel = 'Whole Day Marked';
    else if (fnUnavail && !hasScheduledFN) statusLabel = 'FN Marked';
    else if (anUnavail && !hasScheduledAN) statusLabel = 'AN Marked';
    else if (activeCount > 0) statusLabel = `${activeCount} Marked`;

    return { showFN, showAN, showWholeDay, activeCount, statusLabel };
}

function resolveDayClickTarget({ sessionKeys = [], selectedSlotKey = null, isRestricted = false } = {}) {
    const keys = Array.isArray(sessionKeys) ? [...sessionKeys] : [];
    const isAfternoon = (key) => {
        const timePart = String(key || '').split('|')[1] || '';
        const t = timePart.trim().toUpperCase();
        return t.includes('PM') || t.startsWith('12:') || t.startsWith('12.');
    };
    const sortedKeys = keys.sort((a, b) => {
        const aAn = isAfternoon(a) ? 1 : 0;
        const bAn = isAfternoon(b) ? 1 : 0;
        if (aAn !== bAn) return aAn - bAn;
        return String(a).localeCompare(String(b));
    });

    if (sortedKeys.length === 0) {
        return {
            view: isRestricted ? 'locked_empty' : 'general_unavail',
            sortedKeys,
            targetKey: null
        };
    }

    if (sortedKeys.length > 1 && (!selectedSlotKey || !sortedKeys.includes(selectedSlotKey))) {
        return {
            view: 'picker',
            sortedKeys,
            targetKey: null
        };
    }

    const targetKey = (selectedSlotKey && sortedKeys.includes(selectedSlotKey))
        ? selectedSlotKey
        : sortedKeys[0];

    return {
        view: 'slot_detail',
        sortedKeys,
        targetKey
    };
}

function syncGeneralUnavFooterButton(btnId, badgeId, statusLabel, isRestricted) {
    const btn = document.getElementById(btnId);
    const badge = document.getElementById(badgeId);
    if (!btn) return;

    if (isRestricted) {
        btn.classList.add('hidden');
        if (badge) {
            badge.textContent = '';
            badge.classList.add('hidden');
        }
        return;
    }

    btn.classList.remove('hidden');
    if (badge) {
        if (statusLabel) {
            badge.textContent = statusLabel;
            badge.classList.remove('hidden');
        } else {
            badge.textContent = '';
            badge.classList.add('hidden');
        }
    }
}

window.openDayDetail = function (dateStr, email, selectedSlotKey = null) {
    document.getElementById('modal-day-title').textContent = dateStr;
    const container = document.getElementById('modal-sessions-container');
    container.innerHTML = '';

    // --- 1. DATE VALIDATION CHECK ---
    const [dd, mm, yyyy] = dateStr.split('.');
    const currentD = new Date(yyyy, mm - 1, dd);
    const today = new Date();
    today.setHours(0, 0, 0, 0); 
    
    const maxDate = new Date(today);
    maxDate.setDate(1); 
    maxDate.setMonth(today.getMonth() + 3); 
    // Set to end of month for better boundary
    maxDate.setMonth(maxDate.getMonth() + 1, 0);
    const isPast = currentD < today;
    const isTooFar = currentD > maxDate;
    const isRestricted = isPast || isTooFar;
    
    let restrictLabel = "";
    if (isPast) restrictLabel = "(Past Date - Locked)";
    if (isTooFar) restrictLabel = "(>3 Months - Locked)";

    // TRACK ASSIGNMENTS, SCHEDULED SESSIONS & ADMIN LOCKS
    let isAssignedFN = false;
    let isAssignedAN = false;
    let adminLockFN = false;
    let adminLockAN = false;
    let hasScheduledFN = false;
    let hasScheduledAN = false;

    const rawSessionKeys = Object.keys(invigilationSlots).filter(k => k.startsWith(dateStr));
    const routing = resolveDayClickTarget({
        sessionKeys: rawSessionKeys,
        selectedSlotKey,
        isRestricted
    });
    const sessions = routing.sortedKeys;

    const sessionSummaries = sessions.map(key => {
        const slot = invigilationSlots[key];
        const filled = slot.assigned.length;
        const needed = slot.required - filled;
        const isUnavailable = isUserUnavailable(slot, email, key);
        const isAssigned = slot.assigned.includes(email);
        const isLocked = slot.isLocked;
        const isAdminLocked = slot.isAdminLocked || false;
        const isPostedByMe = slot.exchangeRequests && slot.exchangeRequests.includes(email);
        const marketOffers = slot.exchangeRequests ? slot.exchangeRequests.filter(e => e !== email) : [];

        const timeLabel = (key.split(' | ')[1] || '').trim();
        const t = timeLabel.toUpperCase();
        const isAN = (t.includes("PM") || t.startsWith("12:") || t.startsWith("12."));
        const sessLabel = isAN ? "AFTERNOON (AN)" : "FORENOON (FN)";

        if (isAN) {
            hasScheduledAN = true;
            if (isAssigned) isAssignedAN = true;
            if (isAdminLocked) adminLockAN = true;
        } else {
            hasScheduledFN = true;
            if (isAssigned) isAssignedFN = true;
            if (isAdminLocked) adminLockFN = true;
        }

        let badgeText = needed <= 0 ? `Full · ${filled}/${slot.required}` : `${needed} Open · ${filled}/${slot.required}`;
        let badgeClass = needed <= 0 ? 'bg-gray-100 text-gray-600' : 'bg-indigo-100 text-indigo-700';
        if (isAssigned) {
            badgeText = isPostedByMe ? '⏳ Exchange Posted' : '✅ Assigned';
            badgeClass = isPostedByMe ? 'bg-orange-100 text-orange-700' : 'bg-green-100 text-green-700';
        } else if (isUnavailable) {
            badgeText = '⛔ Unavailable';
            badgeClass = 'bg-red-100 text-red-700';
        } else if (marketOffers.length > 0) {
            badgeText = `♻️ ${marketOffers.length} Exchange`;
            badgeClass = 'bg-purple-100 text-purple-700';
        } else if (isAdminLocked) {
            badgeText = `🛡️ Locked · ${filled}/${slot.required}`;
            badgeClass = 'bg-amber-100 text-amber-700';
        }

        return {
            key, slot, filled, needed, isUnavailable, isAssigned,
            isLocked, isAdminLocked, isPostedByMe, marketOffers,
            timeLabel, isAN, sessLabel, badgeText, badgeClass
        };
    });

    if (!isRestricted) {
        const adv = advanceUnavailability[dateStr] || { FN: [], AN: [] };
        const fnUnavail = adv.FN && adv.FN.some(u => (typeof u === 'string' ? u === email : u.email === email));
        const anUnavail = adv.AN && adv.AN.some(u => (typeof u === 'string' ? u === email : u.email === email));
        const bothUnavail = fnUnavail && anUnavail;

        const getBtnState = (isAssigned, isMarked, label, isAdminLocked) => {
            if (isAdminLocked && !isMarked) return { disabled: 'disabled', class: 'bg-amber-50 text-amber-500 border-amber-100 cursor-not-allowed', text: `🛡️ ${label} Admin Locked` };
            if (isAssigned) return { disabled: 'disabled', class: 'bg-gray-100 text-gray-400 border-gray-200 cursor-not-allowed', text: `🚫 On Duty (${label})` };
            if (isMarked) return { disabled: '', class: 'bg-red-600 text-white border-red-700 hover:bg-red-700', text: `🚫 ${label} Unavailable` };
            return { disabled: '', class: 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50', text: `Mark ${label}` };
        };

        const fnBtn = getBtnState(isAssignedFN, fnUnavail, "FN", adminLockFN);
        const anBtn = getBtnState(isAssignedAN, anUnavail, "AN", adminLockAN);

        const anyDuty = isAssignedFN || isAssignedAN;
        const anyAdminLock = adminLockFN || adminLockAN;

        let wholeClass, wholeText, wholeDisabled;
        if (anyAdminLock) {
            wholeClass = "bg-amber-50 text-amber-500 border-amber-100 cursor-not-allowed";
            wholeText = "🛡️ Whole Day Locked by Admin";
            wholeDisabled = "disabled";
        } else if (anyDuty) {
            wholeClass = "bg-gray-100 text-gray-400 border-gray-200 cursor-not-allowed";
            wholeText = "🚫 Cannot Mark Whole Day (On Duty)";
            wholeDisabled = "disabled";
        } else {
            wholeClass = bothUnavail ? 'bg-red-800 text-white border-red-900' : 'bg-white text-indigo-600 border-indigo-200 hover:bg-indigo-100';
            wholeText = bothUnavail ? '🚫 Clear Whole Day Unavailability' : '📅 Mark Whole Day Unavailable';
            wholeDisabled = "";
        }

        const genOpts = getGeneralUnavailabilityOptions({
            hasScheduledFN,
            hasScheduledAN,
            fnUnavail,
            anUnavail,
            bothUnavail
        });

        window._pendingGeneralUnavState = {
            dateStr,
            email,
            hasSlots: sessions.length > 0,
            hasScheduledFN,
            hasScheduledAN,
            fnBtn,
            anBtn,
            wholeBtn: { class: wholeClass, text: wholeText, disabled: wholeDisabled },
            ...genOpts
        };
    } else {
        window._pendingGeneralUnavState = null;
    }

    const genStatusLabel = window._pendingGeneralUnavState ? window._pendingGeneralUnavState.statusLabel : '';

    if (routing.view === 'general_unavail') {
        window.closeModal('session-picker-modal');
        window.closeModal('day-detail-modal');
        window.openGeneralUnavailModal();
        return;
    }

    if (routing.view === 'picker') {
        window.closeModal('day-detail-modal');
        const pickerTitle = document.getElementById('session-picker-title');
        const pickerList = document.getElementById('session-picker-list');
        if (pickerTitle) pickerTitle.textContent = dateStr;
        if (pickerList) {
            pickerList.innerHTML = '';
            sessionSummaries.forEach(item => {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = "w-full text-left bg-white hover:bg-indigo-50/50 active:scale-[0.99] border border-gray-200 hover:border-indigo-200 rounded-2xl p-3.5 shadow-sm transition flex items-center justify-between gap-3";
                const slotIcon = item.isAN ? '🌤️' : '☀️';
                btn.innerHTML = `
                    <div class="flex items-center gap-3 min-w-0">
                        <span class="w-9 h-9 rounded-xl bg-indigo-50 border border-indigo-100 flex items-center justify-center text-base shrink-0">${slotIcon}</span>
                        <div class="min-w-0">
                            <div class="text-sm font-black text-gray-800 leading-tight truncate">${item.sessLabel}</div>
                            <div class="text-[11px] text-gray-500 font-medium mt-0.5">${escapeHtml(item.timeLabel)} · ${item.slot.assigned.length}/${item.slot.required} filled</div>
                        </div>
                    </div>
                    <div class="flex items-center gap-2 shrink-0">
                        <span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${item.badgeClass}">${item.badgeText}</span>
                        <span class="text-gray-400 text-lg font-bold leading-none">›</span>
                    </div>
                `;
                btn.addEventListener('click', () => window.openDayDetail(dateStr, email, item.key));
                pickerList.appendChild(btn);
            });
            if (isRestricted) {
                const lockedNote = document.createElement('div');
                lockedNote.className = "bg-gray-100 p-2.5 rounded-xl border border-gray-200 text-center";
                lockedNote.innerHTML = `<p class="text-[11px] text-gray-500 font-bold italic">🚫 Unavailability Editing Locked (${restrictLabel.replace(/[()]/g, '')})</p>`;
                pickerList.appendChild(lockedNote);
            }
        }
        syncGeneralUnavFooterButton('picker-general-unav-btn', 'picker-general-unav-badge', genStatusLabel, isRestricted);
        window.openModal('session-picker-modal');
        return;
    }

    // 2. RENDER SINGLE / SELECTED EXAM SESSION CARD
    window.closeModal('session-picker-modal');
    const backPickerBtn = document.getElementById('day-detail-back-picker-btn');
    if (backPickerBtn) {
        if (sessions.length > 1) {
            backPickerBtn.classList.remove('hidden');
            backPickerBtn.onclick = () => window.openDayDetail(dateStr, email);
        } else {
            backPickerBtn.classList.add('hidden');
            backPickerBtn.onclick = null;
        }
    }

    const activeItems = routing.targetKey
        ? sessionSummaries.filter(item => item.key === routing.targetKey)
        : [];

    if (activeItems.length > 0) {
        activeItems.forEach(({ key, slot, filled, needed, isUnavailable, isAssigned, isLocked, isAdminLocked, isPostedByMe, marketOffers, sessLabel }) => {
            // --- MODERN MOBILE CARDS ---
            let cardStatus = "";
            let cardActions = "";
            let cardBg = "bg-white";
            let borderColor = "border-gray-100";

            if (isRestricted) {
                if (isAssigned) {
                    cardActions = `<div class="w-full mt-2 bg-gray-100 text-gray-500 border border-gray-200 text-[10px] py-2 rounded-lg font-bold text-center flex flex-col items-center gap-1"><span>✅ Assigned</span><span class="text-[9px] bg-white/50 px-2 py-0.5 rounded">${restrictLabel}</span></div>`;
                } else if (isUnavailable) {
                    cardActions = `<div class="w-full mt-2 bg-red-50 text-red-500 border border-red-100 text-[10px] py-2 rounded-lg font-bold text-center flex flex-col items-center gap-1"><span>⛔ Unavailable</span><span class="text-[9px] bg-white/50 px-2 py-0.5 rounded">${restrictLabel}</span></div>`;
                } else {
                    cardActions = `<div class="w-full mt-2 bg-gray-50 text-gray-400 border border-gray-100 text-[10px] py-2 rounded-lg text-center italic">Actions Disabled ${restrictLabel}</div>`;
                }
            } else if (isAssigned) {
                cardBg = isPostedByMe ? "bg-orange-50/50" : "bg-green-50/50";
                borderColor = isPostedByMe ? "border-orange-200" : "border-green-200";
                const statusLabel = isPostedByMe ? "⏳ Exchange Posted" : "✅ Assigned";
                const statusColor = isPostedByMe ? "text-orange-700 bg-orange-100" : "text-green-700 bg-green-100";
                cardStatus = `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${statusColor}">${statusLabel}</span>`;

                const meta = slot.assignmentMeta?.[email] || {};
                const isAdminPosted = (meta.source === 'ADMIN' || meta.source === 'Admin' || meta.source === 'AUTO');

                if (isPostedByMe) {
                    cardActions = `<button onclick="withdrawExchange('${key}', '${email}')" class="w-full mt-2 bg-white text-orange-700 border border-orange-200 py-2 rounded-lg text-xs font-bold shadow-sm active:scale-95 transition-all flex items-center justify-center gap-1">↩️ Withdraw Request</button>`;
                } else if (isAdminLocked) {
                    cardActions = `<div class="mt-2 text-center text-[10px] text-amber-600 font-bold bg-amber-50 py-1.5 rounded-lg border border-amber-100">🛡️ Admin is finalizing roster</div>`;
                } else if (isAdminPosted && !isAdmin) {
                    // ADMIN POSTED: No Withdraw, Only Exchange (even if unlocked)
                    cardActions = `<button onclick="postForExchange('${key}', '${email}')" class="w-full mt-2 bg-purple-600 text-white py-2 rounded-lg text-xs font-bold shadow-md active:scale-95 transition-all flex items-center justify-center gap-1">♻️ Post for Exchange</button>`;
                } else if (isLocked && !isAdmin) {
                    cardActions = `<button onclick="postForExchange('${key}', '${email}')" class="w-full mt-2 bg-purple-600 text-white py-2 rounded-lg text-xs font-bold shadow-md active:scale-95 transition-all flex items-center justify-center gap-1">♻️ Post for Exchange</button>`;
                } else {
                    cardActions = `<button onclick="cancelDuty('${key}', '${email}', ${isLocked})" class="w-full mt-2 bg-red-50 text-red-600 border border-red-100 py-2 rounded-lg text-xs font-bold active:scale-95 transition-all">Cancel Duty</button>`;
                }
            } else if (isUnavailable) {
                cardBg = "bg-red-50/30";
                borderColor = "border-red-100";
                cardStatus = `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold text-red-600 bg-red-100">⛔ Unavailable</span>`;
                cardActions = `<button onclick="setAvailability('${key}', '${email}', true)" class="w-full mt-2 bg-white text-blue-600 border border-blue-200 py-2 rounded-lg text-xs font-bold active:scale-95 transition-all">Undo Unavailability</button>`;
            } else if (marketOffers.length > 0) {
                cardBg = "bg-purple-50/50";
                borderColor = "border-purple-200";
                cardStatus = `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold text-purple-700 bg-purple-100">♻️ ${marketOffers.length} Exchange Offer(s)</span>`;
                const takeBtn = marketOffers.map(seller => `<button onclick="acceptExchange('${key}', '${email}', '${seller}')" class="w-full mt-2 bg-purple-600 text-white py-2 rounded-lg text-xs font-bold shadow-md active:scale-95 transition-all">Take Duty from ${getNameFromEmail(seller)}</button>`).join('');
                cardActions = takeBtn;
            } else {
                const isFull = needed <= 0;
                cardStatus = isFull ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold text-gray-500 bg-gray-100">Full</span>` : `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold text-indigo-600 bg-indigo-100">${needed} Spot(s) Open</span>`;

                const volBtn = (isFull || isLocked || isAdminLocked) ? "" : `<button onclick="volunteer('${key}', '${email}')" class="flex-1 bg-indigo-600 text-white py-2 rounded-lg text-xs font-bold shadow-md active:scale-95 transition-all">Volunteer</button>`;
                const unavBtn = (isAdminLocked) ? "" : `<button onclick="setAvailability('${key}', '${email}', false)" class="flex-1 bg-white text-red-600 border border-red-200 py-2 rounded-lg text-xs font-bold active:scale-95 transition-all">Unavailable</button>`;

                if (isAdminLocked) {
                    cardActions = `<div class="mt-2 text-center text-[10px] text-amber-600 font-bold bg-amber-50 py-1.5 rounded-lg border border-amber-100">🛡️ Posting Restricted by Admin</div>`;
                } else if (isLocked && !isFull) {
                    cardActions = `<div class="flex gap-2 mt-2"><div class="flex-1 bg-gray-100 text-gray-400 py-2 rounded-lg text-xs font-bold text-center border border-gray-200">🔒 Locked</div>${unavBtn}</div>`;
                } else if (isFull) {
                    cardActions = `<div class="flex gap-2 mt-2"><div class="flex-1 bg-gray-50 text-gray-400 py-2 rounded-lg text-xs font-bold text-center border border-gray-100">Slot Full</div>${unavBtn}</div>`;
                } else {
                    cardActions = `<div class="flex gap-2 mt-2">${volBtn}${unavBtn}</div>`;
                }
            }

            // --- STAFF LIST RENDER ---
            let staffListHtml = '';
            if (slot.assigned.length > 0) {
                const listItems = slot.assigned.map(st => {
                    const stNorm = String(st || '').trim().toLowerCase();
                    const s = staffMap.get(stNorm)
                        || (Array.isArray(staffData) && staffData.find(x => String(x?.email || '').trim().toLowerCase() === stNorm))
                        || { name: st.split('@')[0] };
                    const isExchanging = slot.exchangeRequests && slot.exchangeRequests.includes(st);
                    const statusIcon = isExchanging ? "⏳" : "✅";
                    const phone = s.phone ? s.phone.replace(/\D/g, '') : '';
                    const isSelf = stNorm === String(email || '').trim().toLowerCase();
                    const deptBadgeHtml = buildTeamDeptBadgeHtml(s.dept);
                    const contactBtns = (phone && !isSelf) ? `
                        <div class="flex items-center gap-1 shrink-0">
                            <a href="tel:${phone}" class="p-1.5 text-green-600 bg-green-50 rounded-full border border-green-100 active:bg-green-100 transition-colors"><svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 5a2 2 0 012-2h3.28a1 1 0 01.948.684l1.498 4.493a1 1 0 01-.502 1.21l-2.257 1.13a11.042 11.042 0 005.516 5.516l1.13-2.257a1 1 0 011.21-.502l4.493 1.498a1 1 0 01.684.949V19a2 2 0 01-2 2h-1C9.716 21 3 14.284 3 6V5z"></path></svg></a>
                            <a href="https://wa.me/91${phone}" target="_blank" class="p-1.5 text-emerald-600 bg-emerald-50 rounded-full border border-emerald-100 active:bg-emerald-100 transition-colors"><svg class="w-3 h-3 fill-current" viewBox="0 0 24 24"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.438 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z"/></svg></a>
                        </div>` : '';
                    return `<div class="flex justify-between items-center gap-2 bg-white/70 px-2 py-1.5 rounded-lg border border-gray-100/80"><div class="flex items-center gap-1.5 min-w-0 flex-1"><span class="text-xs shrink-0">${statusIcon}</span><span class="text-[11px] font-bold text-gray-700 truncate">${escapeHtml(s.name)}</span>${deptBadgeHtml}</div>${contactBtns}</div>`;
                }).join('');

                staffListHtml = `<div class="mt-2.5 pt-2 border-t border-gray-100/70"><div class="text-[9px] font-black text-gray-400 uppercase tracking-widest mb-1 px-0.5">Current Team</div><div class="space-y-1 max-h-48 sm:max-h-56 overflow-y-auto custom-scroll">${listItems}</div></div>`;
            }

            container.innerHTML += `
                <div class="${cardBg} p-3 sm:p-3.5 rounded-2xl border ${borderColor} shadow-sm transition-all duration-300">
                    <div class="flex justify-between items-start mb-2">
                        <div class="min-w-0">
                            <h4 class="font-black text-gray-800 text-sm leading-tight mb-0.5">${sessLabel}</h4>
                            <p class="text-[10px] text-gray-500 font-medium">${key.split('|')[1]}</p>
                        </div>
                        <div class="flex flex-col items-end gap-1">
                            ${cardStatus}
                            <span class="text-[10px] font-bold text-gray-400 bg-white/80 px-2 py-0.5 rounded border border-gray-100">${filled}/${slot.required} filled</span>
                        </div>
                    </div>
                    ${cardActions}
                    ${staffListHtml}
                </div>`;
        });
    } else {
        container.innerHTML = `<p class="text-gray-400 text-xs sm:text-sm text-center py-4 bg-gray-50 rounded-xl border border-gray-100">No exam sessions scheduled for this date.</p>`;
    }

    syncGeneralUnavFooterButton('day-detail-general-unav-btn', 'day-detail-general-unav-badge', genStatusLabel, isRestricted);

    if (isRestricted) {
         let reasonMsg = isPast ? "Date in Past" : "Date > 3 Months ahead";
         container.innerHTML += `<div class="mt-2 pt-2 border-t border-gray-200"><div class="bg-gray-100 p-2.5 rounded-lg border border-gray-200 text-center"><p class="text-[11px] text-gray-500 font-bold italic">🚫 Unavailability Editing Locked (${reasonMsg})</p></div></div>`;
    }

    window.openModal('day-detail-modal');
}

window.openGeneralUnavailModal = function () {
    const state = window._pendingGeneralUnavState;
    if (!state) return;

    const subtitleEl = document.getElementById('general-unavail-subtitle');
    const bodyEl = document.getElementById('general-unavail-body');
    const closeBtn = document.getElementById('general-unavail-close-btn');
    if (!bodyEl) return;

    if (subtitleEl) {
        subtitleEl.textContent = `${state.dateStr} • OD / DL / Leave`;
    }
    if (closeBtn) {
        closeBtn.textContent = state.hasSlots ? 'Back' : 'Close';
    }

    let helperText = 'No exam slots are scheduled on this date. Mark FN, AN, or Whole Day leave below:';
    if (state.hasScheduledFN && !state.hasScheduledAN) {
        helperText = 'Forenoon (FN) is managed directly in the slot card. Mark leave for Afternoon (AN) or Whole Day below:';
    } else if (state.hasScheduledAN && !state.hasScheduledFN) {
        helperText = 'Afternoon (AN) is managed directly in the slot card. Mark leave for Forenoon (FN) or Whole Day below:';
    } else if (state.hasScheduledFN && state.hasScheduledAN) {
        helperText = 'Scheduled FN/AN slots are managed in each slot card. Mark Whole Day leave below:';
    }

    const sessionBtns = [];
    if (state.showFN) {
        sessionBtns.push(`<button onclick="toggleAdvance('${state.dateStr}', '${state.email}', 'FN')" ${state.fnBtn.disabled} class="w-full py-2.5 px-3 text-xs font-bold rounded-xl border transition flex items-center justify-center gap-1.5 ${state.fnBtn.class}">${state.fnBtn.text}</button>`);
    }
    if (state.showAN) {
        sessionBtns.push(`<button onclick="toggleAdvance('${state.dateStr}', '${state.email}', 'AN')" ${state.anBtn.disabled} class="w-full py-2.5 px-3 text-xs font-bold rounded-xl border transition flex items-center justify-center gap-1.5 ${state.anBtn.class}">${state.anBtn.text}</button>`);
    }

    const sessionGridClass = sessionBtns.length === 2 ? 'grid grid-cols-2 gap-2' : (sessionBtns.length === 1 ? 'grid grid-cols-1' : 'hidden');

    bodyEl.innerHTML = `
        <p class="text-[11px] text-gray-600 leading-relaxed">${helperText}</p>
        ${sessionBtns.length > 0 ? `<div class="${sessionGridClass}">${sessionBtns.join('')}</div>` : ''}
        <button onclick="toggleWholeDay('${state.dateStr}', '${state.email}')" ${state.wholeBtn.disabled} class="w-full py-2.5 px-3 text-xs font-bold rounded-xl border transition flex items-center justify-center gap-2 ${state.wholeBtn.class}">${state.wholeBtn.text}</button>
    `;

    window.openModal('general-unavail-modal');
};


// --- HELPERS & ACTIONS ---
function updateHeaderButtons(currentView) {
    const container = document.getElementById('auth-section');
    const existingBtn = document.getElementById('switch-view-btn');
    if (existingBtn) existingBtn.remove();

    if (isAdmin) {
        const btn = document.createElement('button');
        btn.id = 'switch-view-btn';
        btn.className = "bg-indigo-100 text-indigo-700 border border-indigo-200 px-2 py-1 sm:px-2.5 sm:py-1.5 md:px-3 md:py-2 rounded text-xs sm:text-sm font-bold hover:bg-indigo-200 transition shrink-0 whitespace-nowrap flex items-center gap-1 shadow-2xs";
        btn.title = (currentView === 'admin') ? "Switch to My Duties" : "Back to Admin Dashboard";
        btn.innerHTML = (currentView === 'admin') 
            ? `<svg class="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 7h12m0 0l-4-4m4 4l-4 4m0 6H4m0 0l4 4m-4-4l4-4" /></svg><span class="hidden sm:inline">Switch to </span><span class="hidden min-[400px]:inline">My </span>Duties` 
            : `<svg class="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 19l-7-7m0 0l7-7m-7 7h18" /></svg><span class="hidden sm:inline">Back to </span>Admin`;
        btn.onclick = (currentView === 'admin') ? switchToStaffView : initAdminDashboard;
        container.insertBefore(btn, document.getElementById('logout-btn'));
    }

    // Preserve Principal Monitor visibility for Admin / Principal
    const btnPrinc = document.getElementById('btn-principal-monitor');
    if (btnPrinc && (isAdmin || isPrincipalUser())) {
        btnPrinc.classList.remove('hidden');
    }
}

// --- HELPER: Change Month ---
window.changeAdminMonth = function (delta) {
    currentAdminDate.setDate(1);
    currentAdminDate.setMonth(currentAdminDate.getMonth() + delta);
    if (delta < 0 && typeof window.ensureHistoricalSlotsBefore === 'function') {
        window.ensureHistoricalSlotsBefore(currentAdminDate);
    }
    renderSlotsGridAdmin();
}
async function switchToStaffView() {
    const me = staffData.find(s => s.email.toLowerCase() === currentUser.email.toLowerCase());
    if (me) initStaffDashboard(me);
    else {
        if (await UiModal.confirm("No staff profile found. Create one?")) {
            openModal('add-staff-modal');
            document.getElementById('stf-email').value = currentUser.email;
            document.getElementById('stf-email').disabled = true;
        }
    }
}


window.syncSlotsToCloud = async function syncSlotsToCloud(affectedKey = null, options = {}) {
    updateSyncStatus("Saving...", "neutral");
    try {
        try {
            localStorage.setItem('examInvigilationSlots', JSON.stringify(invigilationSlots || {}));
        } catch (_) {}

        const localSlots = invigilationSlots;

        function getShardId(key) {
            try {
                const [dRaw] = key.split(' | ');
                const dStr = dRaw.replace(/-/g, '.');
                const parts = dStr.split('.');
                if (parts.length < 3) return "unknown";
                // Shard by Day: YYYY-MM-DD
                return `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
            } catch (e) { return "unknown"; }
        }

        if (affectedKey && affectedKey !== "FORCE_OVERWRITE" && affectedKey !== "SYSTEM_WIPE") {
            // --- OPTIMIZED SURGICAL SHARD UPDATE (Network-Guarded) ---
            const batch = writeBatch(db);
            const shardId = getShardId(affectedKey);
            const shardRef = doc(db, "colleges", currentCollegeId, "slots_daily", shardId);

            // 🛡️ [SURGICAL PROTECTION]: Fetch current cloud shard and update ONLY 'affectedKey'
            const cloudSnap = await invigCloudOp(getDoc(shardRef), `reading slot shard (${shardId})`, 20000);
            const shardData = cloudSnap.exists() ? JSON.parse(cloudSnap.data().data || '{}') : {};

            if (localSlots[affectedKey]) {
                shardData[affectedKey] = localSlots[affectedKey];
            } else {
                delete shardData[affectedKey];
            }

            if (Object.keys(shardData).length > 0) {
                batch.set(shardRef, { data: JSON.stringify(shardData), lastUpdated: serverTimestamp() });
            } else {
                batch.delete(shardRef);
            }
            await invigCloudOp(batch.commit(), `saving slot (${affectedKey})`, 20000);
        } else {
            // --- FULL SYNC OR BATCH UPDATE (Network-Guarded + People Preservation) ---
            // ⚡ [COST]: Delta-synced shard mirror (slot_mirror.js) instead of reading every day of history
            const existingShardsSnap = await invigCloudOp(invigReadAllSlotShards(), 'reading daily slot shards', 25000);
            const existingShardIds = new Set();
            existingShardsSnap.forEach(s => existingShardIds.add(s.id));

            // 🛡️ [ENHANCED SMART SHIELD]: Prevent catastrophic wipes due to partial data loads.
            const loadedFromIso = window._invigLoadedFromIso || getCurrentAYStartIsoLocal();
            const fullHist = Boolean(window._invigLoadedAllHistoricalSlots);
            const relevantCloudShardCount = Array.from(existingShardIds).filter(id => fullHist || id >= loadedFromIso).length;
            const localKeyCount = Object.keys(localSlots).length;

            if (affectedKey !== "FORCE_OVERWRITE" && affectedKey !== "SYSTEM_WIPE") {
                if (localKeyCount === 0 && existingShardIds.size > 0) {
                    console.error("🛑 CRITICAL: Local slots are empty but cloud has data. Sync Blocked to prevent wipe.");
                    updateSyncStatus("Sync Blocked", "error");
                    return false;
                }
                if (relevantCloudShardCount > 5 && localKeyCount < (relevantCloudShardCount / 2)) {
                    console.error(`🛑 CRITICAL: Partial Data Detected! Local has ${localKeyCount} keys, but Cloud window has ${relevantCloudShardCount} shards. Sync Blocked.`);
                    updateSyncStatus("Partial Load Blocked", "error");
                    await UiModal.alert("⚠️ SYNC BLOCKED: The system detected that not all data was loaded from the server. Saving now would cause data loss. Please REFRESH the page and try again.");
                    return false;
                }
            }

            const shards = {};
            Object.keys(localSlots).forEach(k => {
                const sid = getShardId(k);
                if (!shards[sid]) shards[sid] = {};
                shards[sid][k] = localSlots[k];
            });

            // 🛡️ [PEOPLE PRESERVATION]: Map existing cloud data for merging
            const existingShardsMap = {};
            existingShardsSnap.forEach(s => existingShardsMap[s.id] = s.data().data);

            const allShardIdsSet = new Set([...existingShardIds, ...Object.keys(shards)]);
            const allShardIdsArray = Array.from(allShardIdsSet).filter(sid => {
                // Protect unloaded previous academic year shards from accidental overwrite/delete during Current-AY batch updates
                if (!fullHist && affectedKey !== "SYSTEM_WIPE" && sid < loadedFromIso && (!shards[sid] || Object.keys(shards[sid]).length === 0)) {
                    return false;
                }
                return true;
            });
            const CHUNK_SIZE = 450;

            for (let i = 0; i < allShardIdsArray.length; i += CHUNK_SIZE) {
                const chunkBatch = writeBatch(db);
                const chunk = allShardIdsArray.slice(i, i + CHUNK_SIZE);

                chunk.forEach(sid => {
                    const shardRef = doc(db, "colleges", currentCollegeId, "slots_daily", sid);
                    const shardData = shards[sid] || {};

                    // 🛡️ [PEOPLE PRESERVATION MERGE]: Protects Attendance, Volunteers, Unavailability, Exchanges, Supervision & Ghosts
                    const rawCloud = existingShardsMap[sid];
                    if (rawCloud && affectedKey !== "SYSTEM_WIPE") {
                        const cloudMap = JSON.parse(rawCloud);
                        Object.keys(cloudMap).forEach(key => {
                            const cSlot = cloudMap[key];
                            if (shardData[key]) {
                                shardData[key] = invigMergePeopleIntoSlot(shardData[key], cSlot);
                            } else if (invigSlotHasPeople(cSlot)) {
                                shardData[key] = { ...cSlot, required: 0, studentCount: 0, isGhost: true };
                            }
                        });
                    }

                    if (Object.keys(shardData).length > 0) {
                        chunkBatch.set(shardRef, { data: JSON.stringify(shardData), lastUpdated: serverTimestamp() });
                    } else {
                        const todayStr = getIsoDateLocal();
                        if (sid < todayStr || affectedKey === "FORCE_OVERWRITE" || affectedKey === "SYSTEM_WIPE") {
                            chunkBatch.delete(shardRef);
                        } else {
                            console.warn(`🛡️ Protected Shard: Skipping deletion of future empty shard: ${sid}`);
                        }
                    }
                });

                await invigCloudOp(chunkBatch.commit(), 'saving daily slot batch', 25000);
            }
        }

        if (!options.fromRetry) {
            if (affectedKey && affectedKey !== "FORCE_OVERWRITE" && affectedKey !== "SYSTEM_WIPE") {
                invigCloudSyncState.slotKeys.delete(affectedKey);
            } else {
                invigCloudSyncState.fullSlotsMode = null;
                invigCloudSyncState.slotKeys.clear();
            }
            if (!invigHasAnyPendingSync()) invigCloudSyncState.failedOnce = false;
            persistInvigPendingSyncState();
            renderInvigSyncBanner();
        }
        updateSyncStatus("Synced", "success");
        if (typeof window.triggerReactiveDriveSync === 'function') window.triggerReactiveDriveSync();
        return true;
    } catch (e) {
        console.error("Slot Sync Failed:", e);
        updateSyncStatus("Save Failed", "error");
        const wasFirstFail = !invigCloudSyncState.failedOnce;
        invigCloudSyncState.failedOnce = true;
        invigCloudSyncState.lastError = e.message || 'Cloud sync error';
        if (affectedKey && affectedKey !== "FORCE_OVERWRITE" && affectedKey !== "SYSTEM_WIPE") {
            invigCloudSyncState.slotKeys.add(affectedKey);
        } else {
            invigCloudSyncState.fullSlotsMode = (affectedKey === "SYSTEM_WIPE") ? "SYSTEM_WIPE" : "FORCE_OVERWRITE";
        }
        persistInvigPendingSyncState();
        renderInvigSyncBanner('failed');
        if (!options.fromRetry && wasFirstFail && typeof UiModal !== 'undefined') {
            UiModal.alert(`⚠️ Saved locally only — Cloud sync failed:\n${invigCloudSyncState.lastError}\n\nYour volunteering / attendance / slot change is safe on this device and will auto-sync when internet returns.`);
        }
        return false;
    }
}

// 🔁 [SCR5-COMPAT]: one merge at a time. A newer legacy copy that arrives mid-merge is queued and merged
// right after (the running merge clears the legacy field, so it must not be skipped).
let invigSlotMigrationInFlight = false;
let invigSlotMigrationQueued = null;
async function migrateOldSlotsData(collegeId, oldData, fromMonthlyShards = false) {
    if (!oldData || oldData === '{}') return;
    if (invigSlotMigrationInFlight) {
        invigSlotMigrationQueued = [collegeId, oldData, fromMonthlyShards];
        return;
    }
    invigSlotMigrationInFlight = true;
    try {
        let args = [collegeId, oldData, fromMonthlyShards];
        while (args) {
            invigSlotMigrationQueued = null;
            await migrateOldSlotsDataInner(...args);
            args = invigSlotMigrationQueued;
        }
    } finally { invigSlotMigrationInFlight = false; }
}
async function migrateOldSlotsDataInner(collegeId, oldData, fromMonthlyShards) {
    console.log("🚀 Starting Slot Data Migration to Daily Shards...");
    try {
        const slots = JSON.parse(oldData);
        const shards = {};
        
        function getShardId(key) {
            try {
                const [dRaw] = key.split(' | ');
                const dStr = dRaw.replace(/-/g, '.');
                const parts = dStr.split('.');
                if (parts.length < 3) return "unknown";
                return `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
            } catch (e) { return "unknown"; }
        }

        Object.keys(slots).forEach(k => {
            const sid = getShardId(k);
            if (!shards[sid]) shards[sid] = {};
            shards[sid][k] = slots[k];
        });

        // 🔁 [SCR5-COMPAT]: Live scr5's main app still saves the whole slot map into the legacy
        // system_data/slots.examInvigilationSlots field. Converting it used to OVERWRITE the daily shards,
        // which could drop attendance / volunteering recorded in the shards after scr5 took its copy.
        // Merge people into the existing shards instead (same merge as a full sync); never drop
        // cloud-only sessions. Also commit in ≤450-op batches, legacy-field cleanup in the last one.
        if (window.SCR5_COMPAT) {
            let existingByShard = {};
            try {
                const snap = await invigReadAllSlotShards();
                snap.forEach(d => { try { existingByShard[d.id] = JSON.parse(d.data().data || '{}'); } catch (_) {} });
            } catch (readErr) {
                console.warn('🛑 Slot migration postponed: could not read current shards for a safe merge.', readErr);
                return; // legacy field stays; migration retries on the next listener event
            }
            const ops = [];
            Object.keys(shards).forEach(sid => {
                const cloudShard = existingByShard[sid] || {};
                const merged = { ...cloudShard };
                Object.keys(shards[sid]).forEach(k => {
                    merged[k] = cloudShard[k] ? invigMergePeopleIntoSlot(shards[sid][k], cloudShard[k]) : shards[sid][k];
                });
                ops.push(b => b.set(doc(db, "colleges", collegeId, "slots_daily", sid), { data: JSON.stringify(merged), lastUpdated: serverTimestamp() }));
            });
            if (fromMonthlyShards) {
                const legacySnap = await getDocs(collection(db, "colleges", collegeId, "slots_data"));
                legacySnap.forEach(ls => ops.push(b => b.delete(ls.ref)));
            } else {
                ops.push(b => b.update(doc(db, "colleges", collegeId, "system_data", "slots"), { examInvigilationSlots: deleteField() }));
            }
            for (let i = 0; i < ops.length; i += 450) {
                const b = writeBatch(db);
                ops.slice(i, i + 450).forEach(fn => fn(b));
                await b.commit();
            }
            console.log("✅ Daily Slot Migration Complete (people-preserving merge). Legacy data cleared.");
            return;
        }

        const batch = writeBatch(db);
        Object.keys(shards).forEach(sid => {
            const shardRef = doc(db, "colleges", collegeId, "slots_daily", sid);
            batch.set(shardRef, { data: JSON.stringify(shards[sid]), lastUpdated: serverTimestamp() });
        });

        if (fromMonthlyShards) {
            // Clean up old monthly shards
            const legacyShardsRef = collection(db, "colleges", collegeId, "slots_data");
            const legacySnap = await getDocs(legacyShardsRef);
            legacySnap.forEach(s => batch.delete(s.ref));
        } else {
            // 🛡️ Remove the old bloated field after sharding
            const oldRef = doc(db, "colleges", collegeId, "system_data", "slots");
            batch.update(oldRef, { examInvigilationSlots: deleteField() });
        }

        await batch.commit();
        console.log("✅ Daily Slot Migration Complete. Legacy data cleared.");
    } catch (e) {
        console.error("❌ Slot Migration Failed:", e);
    }
}

async function syncStaffToCloud(affectedEmail = null, options = {}) { // FIX: Tracks explicit deletions & email edits cleanly
    updateSyncStatus("Saving...", "neutral");
    try {
        try {
            localStorage.setItem('examStaffData', JSON.stringify(staffData || []));
        } catch (_) {}

        if (affectedEmail) recordDeletedStaffEmail(affectedEmail);

        const ref = doc(db, "colleges", currentCollegeId, "system_data", "staff");
        const cloudSnap = await invigCloudOp(getDoc(ref), 'reading staff directory', 20000);
        const cloudData = cloudSnap.exists() ? (cloudSnap.data() || {}) : {};
        const cloudStaff = cloudData.examStaffData ? JSON.parse(cloudData.examStaffData || '[]') : [];

        // Deleted emails set = explicit deletions recorded locally or on Cloud, minus anyone currently active in local staffData
        const activeLocalEmails = new Set(staffData.map(ls => String(ls?.email || '').trim().toLowerCase()).filter(Boolean));
        const deletedSet = getDeletedStaffSet();
        if (Array.isArray(cloudData.deletedStaffEmails)) {
            cloudData.deletedStaffEmails.forEach(e => {
                const clean = String(e || '').trim().toLowerCase();
                if (clean && !activeLocalEmails.has(clean)) deletedSet.add(clean);
            });
        }
        activeLocalEmails.forEach(e => deletedSet.delete(e));
        if (affectedEmail) deletedSet.add(String(affectedEmail).trim().toLowerCase());
        try { localStorage.setItem('examDeletedStaff', JSON.stringify(Array.from(deletedSet))); } catch (_) {}

        // 🛡️ SMART MERGE: Preserve Cloud Additions (except explicit deletions) while saving local changes
        const mergedStaff = [...staffData];
        cloudStaff.forEach(cs => {
            const cEmail = String(cs?.email || '').trim().toLowerCase();
            if (!cEmail || deletedSet.has(cEmail)) return;
            if (!mergedStaff.find(ls => String(ls?.email || '').trim().toLowerCase() === cEmail)) {
                mergedStaff.push(cs);
            }
        });

        await invigCloudOp(
            setDoc(ref, {
                examStaffData: JSON.stringify(mergedStaff),
                deletedStaffEmails: Array.from(deletedSet)
            }, { merge: true }),
            'saving staff directory',
            20000
        );

        if (!options.fromRetry) {
            invigCloudSyncState.staff = false;
            invigCloudSyncState.deletedStaffEmails.clear();
            if (!invigHasAnyPendingSync()) invigCloudSyncState.failedOnce = false;
            persistInvigPendingSyncState();
            renderInvigSyncBanner();
        }
        updateSyncStatus("Synced", "success");
        if (typeof window.triggerReactiveDriveSync === 'function') window.triggerReactiveDriveSync();
        return true;
    } catch (e) {
        console.error(e);
        updateSyncStatus("Save Failed", "error");
        const wasFirstFail = !invigCloudSyncState.failedOnce;
        invigCloudSyncState.failedOnce = true;
        invigCloudSyncState.lastError = e.message || 'Staff sync error';
        invigCloudSyncState.staff = true;
        if (affectedEmail) invigCloudSyncState.deletedStaffEmails.add(affectedEmail);
        persistInvigPendingSyncState();
        renderInvigSyncBanner('failed');
        if (!options.fromRetry && wasFirstFail && typeof UiModal !== 'undefined') {
            UiModal.alert(`⚠️ Staff update saved locally only:\n${invigCloudSyncState.lastError}\n\nIt will automatically sync once internet returns.`);
        }
        return false;
    }
}

// --- NEW: ADD STAFF ACCESS (SEPARATE FIELD) ---
async function addStaffAccess(email, options = {}) {
    clearDeletedStaffEmail(email);
    try {
        const ref = doc(db, "colleges", currentCollegeId);
        await invigCloudOp(updateDoc(ref, { staffAccessList: arrayUnion(email) }), `granting portal access (${email})`, 15000);
        if (!options.fromRetry) {
            invigCloudSyncState.addAccess.delete(email);
            invigCloudSyncState.removeAccess.delete(email);
            persistInvigPendingSyncState();
        }
    } catch (e) {
        console.error(e);
        invigCloudSyncState.addAccess.add(email);
        invigCloudSyncState.removeAccess.delete(email);
        invigCloudSyncState.failedOnce = true;
        invigCloudSyncState.lastError = e.message || 'Access sync failed';
        persistInvigPendingSyncState();
        renderInvigSyncBanner('failed');
        if (options.fromRetry) throw e;
    }
}

async function removeStaffAccess(email, options = {}) {
    try {
        const ref = doc(db, "colleges", currentCollegeId);
        await invigCloudOp(updateDoc(ref, { staffAccessList: arrayRemove(email) }), `revoking portal access (${email})`, 15000);
        if (!options.fromRetry) {
            invigCloudSyncState.removeAccess.delete(email);
            invigCloudSyncState.addAccess.delete(email);
            persistInvigPendingSyncState();
        }
    } catch (e) {
        console.error(e);
        invigCloudSyncState.removeAccess.add(email);
        invigCloudSyncState.addAccess.delete(email);
        invigCloudSyncState.failedOnce = true;
        invigCloudSyncState.lastError = e.message || 'Access revoke failed';
        persistInvigPendingSyncState();
        renderInvigSyncBanner('failed');
        if (options.fromRetry) throw e;
    }
}
// --- NEW: MANUAL SLOT ADDITION ---

// --- NEW: MANUAL SLOT ADDITION (Time Based) ---

function openAddSlotModal() {
    document.getElementById('manual-slot-date').valueAsDate = new Date();
    // Set default time to 09:30
    const timeInput = document.getElementById('manual-slot-time');
    if (timeInput) timeInput.value = "09:30";

    document.getElementById('manual-slot-req').value = 5;
    window.openModal('add-slot-modal');
}

async function saveManualSlot() {
    // 🛡️ DOUBLE-CLICK PROTECTION
    if (window._isSavingManualSlot) return;

    const btn = document.querySelector('#add-slot-modal button[onclick="saveManualSlot()"]');
    const originalText = btn ? btn.innerText : "Save Slot";

    const dateInput = document.getElementById('manual-slot-date').value;
    const timeInput = document.getElementById('manual-slot-time').value;
    const reqInput = parseInt(document.getElementById('manual-slot-req').value);

    if (!dateInput || !timeInput || isNaN(reqInput) || reqInput < 1) {
        await UiModal.alert("Please enter a valid date, time, and required count.");
        return;
    }

    window._isSavingManualSlot = true;
    if (btn) { btn.disabled = true; btn.innerText = "Saving..."; }

    try {

    // 1. Format Date: YYYY-MM-DD -> DD.MM.YYYY
    const [y, m, d] = dateInput.split('-');
    const formattedDate = `${d}.${m}.${y}`;

    // 2. Format Time: HH:MM -> hh:mm AM/PM
    let [hours, minutes] = timeInput.split(':');
    hours = parseInt(hours);
    const ampm = hours >= 12 ? 'PM' : 'AM';
    hours = hours % 12;
    hours = hours ? hours : 12; // the hour '0' should be '12'
    const formattedTime = `${String(hours).padStart(2, '0')}:${minutes} ${ampm}`;

    // 3. Generate Key
    const key = `${formattedDate} | ${formattedTime}`;

    // 4. Check for existing
    if (invigilationSlots[key]) {
        if (!await UiModal.confirm(`A slot for ${key} already exists (Req: ${invigilationSlots[key].required}).\n\nOverwrite with ${reqInput}?`)) {
            return;
        }
    }

    // 5. Create/Update Slot
    const existing = invigilationSlots[key] || { assigned: [], unavailable: [], isLocked: true };

    invigilationSlots[key] = {
        ...existing,
        required: reqInput,
        assigned: existing.assigned || [],
        unavailable: existing.unavailable || [],
        isLocked: existing.isLocked !== undefined ? existing.isLocked : true
    };
    await logActivity("Session Created", `Admin created/updated session: ${key} (Req: ${reqInput}).`);
        await syncSlotsToCloud(key); // FIX: Slot changes must be authoritative
        window.closeModal('add-slot-modal');
        renderSlotsGridAdmin();
    } catch (e) {
        await UiModal.alert("Save failed: " + e.message);
    } finally {
        window._isSavingManualSlot = false;
        if (btn) { btn.disabled = false; btn.innerText = originalText; }
    }
}

// Expose to window for HTML onclick handlers
window.openAddSlotModal = openAddSlotModal;
window.saveManualSlot = saveManualSlot;

// --- NEW: Delete Slot Function ---
window.deleteSlot = async function (key) {
    // 1. Security Check
    if (!await UiModal.confirm(`⚠️ DANGER ZONE ⚠️\n\nAre you sure you want to PERMANENTLY DELETE this slot?\n\nSlot: ${key}\n\nThis will remove all assigned staff and records for this session.`)) return;

    // 2. Delete from local object
    if (invigilationSlots[key]) {
        delete invigilationSlots[key];

        // 3. Save to Cloud
        await syncSlotsToCloud(key); // FIX: Ensure slot deletion persists

        // 4. Refresh Grid
        renderSlotsGridAdmin();

        // 5. Log it
        if (typeof logActivity === 'function') logActivity("Slot Deleted", `Admin deleted slot: ${key}`);
    }
}


// --- MISSING HELPER FUNCTIONS ---

async function saveAdvanceUnavailability(affectedDate = null, options = {}) { // Network-guarded advance leave sync
    updateSyncStatus("Saving...", "neutral");
    try {
        try {
            localStorage.setItem('invigAdvanceUnavailability', JSON.stringify(advanceUnavailability || {}));
        } catch (_) {}

        const ref = doc(db, "colleges", currentCollegeId, "system_data", "slots");
        const cloudSnap = await invigCloudOp(getDoc(ref), 'reading advance unavailability', 20000);
        const cloudUnav = cloudSnap.exists() ? JSON.parse(cloudSnap.data().invigAdvanceUnavailability || '{}') : {};
        
        if (affectedDate === "FORCE_OVERWRITE") {
             console.log("⚡ FORCE OVERWRITE: Saving advance unavailability authoritatively.");
        } else {
            // 🛡️ SMART MERGE: Combine local and cloud leave records
            Object.keys(cloudUnav).forEach(date => {
                if (date === affectedDate) return; // AUTHORITATIVE FIX: Skip merge for the cleared date
                
                if (!advanceUnavailability[date]) {
                    advanceUnavailability[date] = cloudUnav[date];
                } else {
                ['FN', 'AN'].forEach(sess => {
                    const cSess = cloudUnav[date][sess] || [];
                    const lSess = advanceUnavailability[date][sess] || [];
                    // Deduplicate by email
                    advanceUnavailability[date][sess] = [...lSess];
                    cSess.forEach(cu => {
                        if (!advanceUnavailability[date][sess].find(lu => lu.email === cu.email)) {
                            advanceUnavailability[date][sess].push(cu);
                        }
                    });
                });
            }
        });
        }

        await invigCloudOp(
            setDoc(ref, { invigAdvanceUnavailability: JSON.stringify(advanceUnavailability) }, { merge: true }),
            'saving advance unavailability',
            20000
        );
        if (!options.fromRetry) {
            if (affectedDate && affectedDate !== "FORCE_OVERWRITE") invigCloudSyncState.advanceUnavDates.delete(affectedDate);
            else {
                invigCloudSyncState.advanceUnav = false;
                invigCloudSyncState.advanceUnavDates.clear();
            }
            if (!invigHasAnyPendingSync()) invigCloudSyncState.failedOnce = false;
            persistInvigPendingSyncState();
            renderInvigSyncBanner();
        }
        updateSyncStatus("Synced", "success");
        return true;
    } catch (e) {
        console.error("Save Error:", e);
        updateSyncStatus("Save Failed", "error");
        const wasFirstFail = !invigCloudSyncState.failedOnce;
        invigCloudSyncState.failedOnce = true;
        invigCloudSyncState.lastError = e.message || 'Unavailability sync error';
        invigCloudSyncState.advanceUnav = true;
        if (affectedDate) invigCloudSyncState.advanceUnavDates.add(affectedDate);
        persistInvigPendingSyncState();
        renderInvigSyncBanner('failed');
        if (!options.fromRetry && wasFirstFail && typeof UiModal !== 'undefined') {
            UiModal.alert(`⚠️ Unavailability / Leave saved locally only:\n${invigCloudSyncState.lastError}\n\nIt will automatically sync once internet returns.`);
        }
        return false;
    }
}
// Function to toggle the "Details" box in the unavailability modal
window.toggleUnavDetails = function() {
    const reasonEl = document.getElementById('unav-reason');
    const container = document.getElementById('unav-details-container');
    if (!reasonEl || !container) return;
    
    const reason = reasonEl.value;
    // Show details box only for specific reasons
    if (['OD', 'DL', 'Medical', 'Other'].includes(reason)) {
        container.classList.remove('hidden');
    } else {
        container.classList.add('hidden');
    }
}


window.toggleAdvance = async function(dateStr, email, session) {
    // [VALIDATION CHECK]
    if (!isActionAllowed(dateStr)) return;

    // --- NEW: ADMIN POSTING LOCK CHECK ---
    // Look for ANY slot on this specific Date and Session that is Admin Locked
    const hasAdminLock = Object.keys(invigilationSlots).some(k => {
        // 1. Check Date Match
        if (!k.startsWith(dateStr)) return false;

        // 2. Check Session Match (FN/AN)
        const tPart = k.split(' | ')[1] || "";
        const t = tPart.toUpperCase();
        const slotSession = (t.includes("PM") || t.startsWith("12:") || t.startsWith("12.")) ? "AN" : "FN";

        // 3. Return true if session matches AND it is locked by Admin
        return slotSession === session && invigilationSlots[k].isAdminLocked;
    });

    if (hasAdminLock) {
        return await UiModal.alert(`🚫 Posting Locked! The Admin has locked the ${session} session on ${dateStr} for manual assignment. You cannot change unavailability now.`);
    }
    // -------------------------------------

    // 1. Safety check for data structure
    if (!advanceUnavailability[dateStr]) advanceUnavailability[dateStr] = { FN: [], AN: [] };
    if (!advanceUnavailability[dateStr][session]) advanceUnavailability[dateStr][session] = [];

    const list = advanceUnavailability[dateStr][session];
    // Ensure we handle mixed data types (legacy strings vs objects)
    const existingEntry = list.find(u => (typeof u === 'string' ? u === email : u.email === email));

    if (existingEntry) {
        // REMOVE (Simple Confirm)
        if(await UiModal.confirm(`Remove 'Unavailable' status for ${session}?`)) {
            // A. UPDATE LOCAL DATA INSTANTLY
            advanceUnavailability[dateStr][session] = list.filter(u => (typeof u === 'string' ? u !== email : u.email !== email));
            
            // B. UPDATE UI INSTANTLY
            try {
                if(typeof renderStaffCalendar === 'function') renderStaffCalendar(email);
                if(typeof renderStaffUpcomingSummary === 'function') renderStaffUpcomingSummary(email);
            } catch(e) { console.error("UI Update failed", e); }

            // C. CLOSE MODALS INSTANTLY
            window.closeModal('general-unavail-modal');
            window.closeModal('session-picker-modal');
            window.closeModal('day-detail-modal'); 

            // D. SYNC TO CLOUD (Background)
            try {
                // Logging (Safe)
                try {
                    const staffName = getNameFromEmail(email);
                    logActivity("Advance Unavailability Removed", `Removed ${staffName} from ${dateStr} (${session}) unavailability list.`);
                } catch (e) {}

                await saveAdvanceUnavailability(dateStr); // FIX: Ensure removal sticks
            } catch (err) {
                console.error("Cloud Save Error:", err);
                updateSyncStatus("Save Failed", "error");
            }
        }
    } else {
        // ADD (Open Modal for Reason)
        document.getElementById('unav-key').value = `ADVANCE|${dateStr}|${session}`; 
        document.getElementById('unav-email').value = email;
        document.getElementById('unav-marked-by').value = 'Self'; // <--- ADD THIS
        
        document.getElementById('unav-reason').value = "";
        document.getElementById('unav-details').value = "";
        const detailsContainer = document.getElementById('unav-details-container');
        if(detailsContainer) detailsContainer.classList.add('hidden');
        
        window.closeModal('general-unavail-modal');
        window.closeModal('session-picker-modal');
        window.closeModal('day-detail-modal');
        window.openModal('unavailable-modal');
    }
}

window.toggleWholeDay = async function(dateStr, email) {
    // [VALIDATION CHECK 1: Date Restrictions]
    if (!isActionAllowed(dateStr)) return;

    // --- NEW: ADMIN POSTING LOCK CHECK ---
    // Check if ANY slot on this date is locked by the Admin.
    // If even one session (FN or AN) is locked, we block "Whole Day" changes.
    const hasAdminLock = Object.keys(invigilationSlots).some(k => {
        // 1. Check if key starts with the date (e.g. "01.12.2025")
        if (!k.startsWith(dateStr)) return false;

        // 2. Check if this specific slot is Admin Locked
        return invigilationSlots[k].isAdminLocked;
    });

    if (hasAdminLock) {
        return await UiModal.alert(`🚫 Posting Locked! The Admin has locked sessions on ${dateStr} for manual assignment. You cannot change 'Whole Day' unavailability right now.`);
    }
    // -------------------------------------

    // 1. Safety check for data structure
    if (!advanceUnavailability[dateStr]) advanceUnavailability[dateStr] = { FN: [], AN: [] };
    
    const fnList = advanceUnavailability[dateStr].FN || [];
    const anList = advanceUnavailability[dateStr].AN || [];
    
    // Check if user is in BOTH lists
    const isFn = fnList.some(u => (typeof u === 'string' ? u === email : u.email === email));
    const isAn = anList.some(u => (typeof u === 'string' ? u === email : u.email === email));
    const isFullDay = isFn && isAn;

    if (isFullDay) {
        // CLEAR BOTH
        if(await UiModal.confirm("Clear unavailability for the WHOLE DAY?")) {
            // A. UPDATE LOCAL DATA INSTANTLY
            advanceUnavailability[dateStr].FN = fnList.filter(u => (typeof u === 'string' ? u !== email : u.email !== email));
            advanceUnavailability[dateStr].AN = anList.filter(u => (typeof u === 'string' ? u !== email : u.email !== email));
            
            // B. UPDATE UI INSTANTLY
            try {
                if(typeof renderStaffCalendar === 'function') renderStaffCalendar(email);
                if(typeof renderStaffUpcomingSummary === 'function') renderStaffUpcomingSummary(email);
            } catch(e) { console.error("UI Update failed", e); }

            // C. CLOSE MODALS INSTANTLY
            window.closeModal('general-unavail-modal');
            window.closeModal('session-picker-modal');
            window.closeModal('day-detail-modal');

            // D. SYNC TO CLOUD (Background)
            try {
                try {
                    const staffName = getNameFromEmail(email);
                    logActivity("Advance Unavailability Removed", `Removed ${staffName} from Whole Day ${dateStr}.`);
                } catch (e) {}

                await saveAdvanceUnavailability(dateStr); // FIX: Ensure removal sticks
            } catch (err) {
                console.error("Cloud Save Error:", err);
                updateSyncStatus("Save Failed", "error");
            }
        }
    } else {
        // MARK BOTH
        document.getElementById('unav-key').value = `ADVANCE|${dateStr}|WHOLE`; 
        document.getElementById('unav-email').value = email;
        document.getElementById('unav-marked-by').value = 'Self'; // <--- ADD THIS
        document.getElementById('unav-reason').value = "";
        document.getElementById('unav-details').value = "";
        const detailsContainer = document.getElementById('unav-details-container');
        if(detailsContainer) detailsContainer.classList.add('hidden');
        
        window.closeModal('general-unavail-modal');
        window.closeModal('session-picker-modal');
        window.closeModal('day-detail-modal');
        window.openModal('unavailable-modal');
    }
}



// --- STANDARD EXPORTS ---
window.toggleLock = async function (key) {
    if (!invigilationSlots[key]) return;

    invigilationSlots[key].isLocked = !invigilationSlots[key].isLocked;
    
    // 1. Render immediately
    renderSlotsGridAdmin();

    const status = invigilationSlots[key].isLocked ? "LOCKED" : "UNLOCKED";
    logActivity("Session Lock Toggle", `Admin ${status} session ${key}.`);
    
    await syncSlotsToCloud(key);
}

// --- NEW: Lock All Function ---
window.lockAllSessions = async function () {
    if (!await UiModal.confirm("🔒 Are you sure you want to LOCK ALL sessions?\n\nInvigilators will not be able to volunteer for any session.")) return;

    let changed = false;
    Object.keys(invigilationSlots).forEach(key => {
        if (!invigilationSlots[key].isLocked) {
            invigilationSlots[key].isLocked = true;
            changed = true;
        }
    });

    if (changed) {
        await syncSlotsToCloud("FORCE_OVERWRITE");
        await UiModal.alert("✅ All sessions have been LOCKED.");
    } else {
        await UiModal.alert("ℹ️ All sessions were already locked.");
    }
}


window.changeSlotReq = async function (key, delta) {
    const slot = invigilationSlots[key];
    const newReq = slot.required + delta;
    if (newReq < slot.assigned.length) return await UiModal.alert("Cannot reduce slots below assigned count.");
    if (newReq < 1) return;
    slot.required = newReq;
    await syncSlotsToCloud(key);
    renderSlotsGridAdmin();
}


window.cancelDuty = async function (key, email, isLocked) {
    if (isLocked && !isAdmin) return await UiModal.alert("🚫 Slot Locked! Contact Admin.");

    // Check if it's Admin Posted
    const slot = invigilationSlots[key];
    const meta = slot && slot.assignmentMeta ? slot.assignmentMeta[email] : {};
    const isAdminPosted = meta && (meta.source === 'ADMIN' || meta.source === 'Admin' || meta.source === 'AUTO');
    if (isAdminPosted && !isAdmin) {
        return await UiModal.alert("🚫 Action Denied.\n\nThis duty was assigned by the Admin and cannot be cancelled. Please use the 'Exchange' option.");
    }

    if (await UiModal.confirm("Cancel duty?")) {
        invigilationSlots[key].assigned = invigilationSlots[key].assigned.filter(e => e !== email);
        // 🛡️ [CLEANUP FIX]: Remove from exchange market immediately if cancelled
        if (invigilationSlots[key].exchangeRequests) {
            invigilationSlots[key].exchangeRequests = invigilationSlots[key].exchangeRequests.filter(e => e !== email);
        }
        const me = staffData.find(s => s.email === email);
        if (me && me.dutiesAssigned > 0) me.dutiesAssigned--;
        logActivity("Duty Cancelled", `${getNameFromEmail(email)} cancelled duty for ${key}.`);
        await syncSlotsToCloud(key); // FIX: Passing key allows the cancellation to persist in cloud
        await syncStaffToCloud();
        window.closeModal('day-detail-modal');
    }
}
function toggleUnavDetails() {
    const reasonEl = document.getElementById('unav-reason');
    const container = document.getElementById('unav-details-container');
    if (!reasonEl || !container) return;

    const reason = reasonEl.value;
    if (['OD', 'DL', 'Medical'].includes(reason)) {
        container.classList.remove('hidden');
    } else {
        container.classList.add('hidden');
    }
}

window.setAvailability = async function (key, email, isAvailable) {
    // [VALIDATION CHECK 1: Date Restrictions]
    const [dateStr] = key.split(' | ');
    if (!isActionAllowed(dateStr)) return;

    // [VALIDATION CHECK 2: Admin Posting Lock]
    // If trying to mark UNAVAILABLE and Admin Lock is ON -> BLOCK IT
    const slot = invigilationSlots[key];
    if (!isAvailable && slot && slot.isAdminLocked) {
        await UiModal.alert("🚫 Posting Locked! You cannot mark unavailability for this slot as the Admin is finalizing assignments.");
        return;
    }

    if (isAvailable) {
        if (await UiModal.confirm("Mark available?")) {
            invigilationSlots[key].unavailable = invigilationSlots[key].unavailable.filter(u => (typeof u === 'string' ? u !== email : u.email !== email));
            logActivity("Marked Available", `${getNameFromEmail(email)} marked as available for ${key}.`);
            await syncSlotsToCloud(key); // FIX: Passing key ensures availability status syncs correctly

            // *** FIX: Update List Live ***
            if (typeof renderStaffUpcomingSummary === 'function') renderStaffUpcomingSummary(email);

            window.closeModal('day-detail-modal');
            renderStaffCalendar(email); // Update calendar colors
        }
    } else {
        document.getElementById('unav-key').value = key;
        document.getElementById('unav-email').value = email;
        document.getElementById('unav-marked-by').value = 'Self'; // <--- ADD THIS
        document.getElementById('unav-reason').value = "";
        document.getElementById('unav-details').value = "";
        document.getElementById('unav-details-container').classList.add('hidden');
        window.closeModal('day-detail-modal');
        window.openModal('unavailable-modal');
    }
}

window.confirmUnavailable = async function () {
    // 🛡️ DOUBLE-CLICK PROTECTION: Prevent duplicate writes/costs
    if (window._isConfirmingUnavailable) return;
    
    // UI Feedback: Target the "Confirm" button
    const confirmBtn = document.querySelector('#unavailable-modal button.bg-red-600');
    const originalBtnText = confirmBtn ? confirmBtn.innerText : "Confirm";

    const key = document.getElementById('unav-key').value;
    const email = document.getElementById('unav-email').value;
    const reason = document.getElementById('unav-reason').value;
    const details = document.getElementById('unav-details').value.trim();
    const markedBy = document.getElementById('unav-marked-by').value || 'Self'; 

    // 1. Validation
    if (invigilationSlots[key] && invigilationSlots[key].isAdminLocked && markedBy !== 'Admin') {
        return await UiModal.alert("🚫 Posting Locked! Admin has locked this slot.");
    }
    if (!reason) return await UiModal.alert("Select a reason.");
    if (['OD', 'DL', 'Medical', 'Other'].includes(reason) && !details) return await UiModal.alert("Details required.");

    // LOCK THE BUTTON IMMEDIATELY
    window._isConfirmingUnavailable = true;
    if (confirmBtn) {
        confirmBtn.disabled = true;
        confirmBtn.innerText = "Saving...";
        confirmBtn.classList.add('opacity-50', 'cursor-not-allowed');
    }

    try {
        const entry = { 
            email: email, reason: reason, details: details || "",
            markedBy: markedBy, timestamp: new Date().toISOString()
        };

        if (key.startsWith('ADVANCE|')) {
            const [_, dateStr, session] = key.split('|');
            if (!advanceUnavailability[dateStr]) advanceUnavailability[dateStr] = { FN: [], AN: [] };

            if (session === 'WHOLE') {
                advanceUnavailability[dateStr].FN = (advanceUnavailability[dateStr].FN || []).filter(u => (typeof u === 'string' ? u : u.email) !== email);
                advanceUnavailability[dateStr].AN = (advanceUnavailability[dateStr].AN || []).filter(u => (typeof u === 'string' ? u : u.email) !== email);
                advanceUnavailability[dateStr].FN.push(entry);
                advanceUnavailability[dateStr].AN.push(entry);
                await logActivity("Advance Unavailability", `${markedBy} marked ${getNameFromEmail(email)} unavailable for WHOLE DAY on ${dateStr}.`);   
            } else {
                advanceUnavailability[dateStr][session] = (advanceUnavailability[dateStr][session] || []).filter(u => (typeof u === 'string' ? u : u.email) !== email);
                advanceUnavailability[dateStr][session].push(entry);
                await logActivity("Advance Unavailability", `${markedBy} marked ${getNameFromEmail(email)} unavailable for ${dateStr} (${session}).`);   
            }
            await saveAdvanceUnavailability(dateStr); // FIX: Make addition authoritative
        } else {
            if (!invigilationSlots[key].unavailable) invigilationSlots[key].unavailable = [];
            invigilationSlots[key].unavailable = invigilationSlots[key].unavailable.filter(u => (typeof u === 'string' ? u !== email : u.email !== email));
            invigilationSlots[key].unavailable.push(entry);
            await logActivity("Session Unavailability", `${markedBy} marked ${getNameFromEmail(email)} unavailable for ${key}.`);
            await syncSlotsToCloud(key); // FIX: Ensure unavailability is saved correctly
        }

        // Cleanup & Success
        window.closeModal('unavailable-modal');
        window.closeModal('general-unavail-modal');
        window.closeModal('session-picker-modal');
        window.closeModal('day-detail-modal');
    } catch (e) {
        await UiModal.alert("Execution Error: " + e.message);
    } finally {
        // UNLOCK FOR NEXT TIME
        window._isConfirmingUnavailable = false;
        if (confirmBtn) {
            confirmBtn.disabled = false;
            confirmBtn.innerText = originalBtnText;
            confirmBtn.classList.remove('opacity-50', 'cursor-not-allowed');
        }
    }

    // Refresh Manual Modal if open
    const manualKey = document.getElementById('manual-session-key').value;
    if (!document.getElementById('manual-allocation-modal').classList.contains('hidden') && manualKey === key) {
        window.openManualAllocationModal(key);
    } else {
        renderStaffCalendar(email);
        if (typeof renderStaffUpcomingSummary === 'function') renderStaffUpcomingSummary(email);
    }
};

window.waNotify = function (key) {
    const slot = invigilationSlots[key];
    if (!slot || slot.assigned.length === 0) return UiModal.alert("No staff assigned.");

    // Get first valid phone with prefix
    let phone = "";
    for (const email of slot.assigned) {
        const s = staffData.find(st => st.email === email);
        if (s && s.phone) {
            let p = s.phone.replace(/\D/g, '');
            if (p.length === 10) p = "91" + p;
            if (p.length >= 10) {
                phone = p;
                break;
            }
        }
    }

    if (!phone) return UiModal.alert("No valid phone numbers found.");
    const msg = encodeURIComponent(`Exam Duty: ${key}.`);
    window.open(`https://wa.me/${phone}?text=${msg}`, '_blank');
}

// LIGHTWEIGHT VERSION: Just refreshes the slots from the cloud
window.calculateSlotsFromSchedule = async function () {
    const btn = document.querySelector('button[onclick="calculateSlotsFromSchedule()"]');
    if (btn) { btn.disabled = true; btn.innerText = "⏳ Refreshing Slots..."; }

    try {
        if(!currentCollegeId) throw new Error("You are not logged in.");

        updateSyncStatus("Fetching Slots...", "neutral");
        
        // 1. Fetch ALL shards from the subcollection
        const { db, collection, getDocs, doc, getDoc } = window.firebase;
        const shardsSnap = await invigReadAllSlotShards();

        let cloudSlots = {};
        shardsSnap.forEach(shardDoc => {
            try {
                const shardMap = JSON.parse(shardDoc.data().data || '{}');
                Object.assign(cloudSlots, shardMap);
            } catch (e) { console.error("Error parsing shard:", shardDoc.id, e); }
        });

        // 2. Fallback for unmigrated data
        const oldSlotsRef = doc(db, "colleges", currentCollegeId, "system_data", "slots");
        const oldSnap = await getDoc(oldSlotsRef);
        if (oldSnap.exists()) {
            const oldData = oldSnap.data();
            if (oldData.examInvigilationSlots && oldData.examInvigilationSlots !== '{}') {
                const legacySlots = JSON.parse(oldData.examInvigilationSlots);
                Object.assign(cloudSlots, legacySlots);
            }
            if (oldData.invigAdvanceUnavailability) {
                advanceUnavailability = JSON.parse(oldData.invigAdvanceUnavailability || '{}');
                localStorage.setItem('invigAdvanceUnavailability', oldData.invigAdvanceUnavailability);
            }
        }

        if (Object.keys(cloudSlots).length > 0) {
            // 3. Update Local State
            invigilationSlots = cloudSlots;
            window._invigLoadedAllHistoricalSlots = true;
            window._invigLoadedFromIso = '0000-01-01';
            localStorage.setItem('examInvigilationSlots', JSON.stringify(invigilationSlots));
            
            // 4. Update UI
            if (typeof renderSlotsGridAdmin === 'function') renderSlotsGridAdmin();
            
            await UiModal.alert("✅ Synced! Loaded latest invigilation requirements from cloud.");
            updateSyncStatus("Synced", "success");
        } else {
            await UiModal.alert("⚠️ No slot data found in cloud. Please save data in the main Exam App first.");
        }

    } catch (e) {
        console.error("Slot Sync Error:", e);
        await UiModal.alert("❌ Error: " + e.message);
        updateSyncStatus("Sync Failed", "error");
    } finally {
        if (btn) { btn.disabled = false; btn.innerText = "Check Cloud for Updates"; }
    }
}



// --- HELPER: Get Slot Reserves (Last N assigned staff) ---
window.getSlotReserves = function (key) {
    const slot = invigilationSlots[key];
    if (!slot || !slot.assigned) return [];

    // 1. Determine Reserve Count
    let rCount = slot.reserveCount;
    
    // Fallback if 'reserveCount' missing (Legacy Data)
    if (rCount === undefined) {
        // Formula: Base = floor(Total / 1.1)
        const estBase = Math.floor(slot.required / 1.1);
        rCount = Math.max(0, slot.required - estBase);
    }

    // 2. Calculate Base Requirement (Active Duty)
    const baseReq = slot.required - rCount;

    // 3. Identification:
    // Reserves are any staff assigned AFTER the Base Requirement is met.
    if (slot.assigned.length <= baseReq) return []; // Slot not full enough to have reserves

    const reserveEmails = slot.assigned.slice(baseReq);
    return reserveEmails.map(e => staffData.find(s => s.email === e)).filter(s => s);
}

window.notifySlotReserves = async function (key) {
    const reserves = getSlotReserves(key);
    if (reserves.length === 0) return await UiModal.alert("No reserves identified (Assigned <= Required).");

    const names = reserves.map(r => r.name).join(", ");
    if (!await UiModal.confirm(`Send Notifications to ${reserves.length} Reserves?\n\n${names}`)) return;

    updateSyncStatus("Sending...", "neutral");
    // Email Logic Reuse
    let sent = 0;
    for (const r of reserves) {
        try {
            await sendSingleEmail(null, r.email, r.name, "Reserve Duty Alert", `You are on RESERVE duty for ${key}. Please be available.`);
            sent++;
        } catch (e) { }
    }
    updateSyncStatus("Done", "success");
    await UiModal.alert(`Sent ${sent} notifications.`);
}

// --- REFINED AUTO-ALLOCATION (Session-Based Reserves) ---
window.runAutoAllocation = async function () {
    if (!await UiModal.confirm("⚡ Run SESSION-BASED Auto-Assignment?\n\nThis will fill slots to REQUIRED + 10% (Reserves).\n\nRules:\n1. Highest Pending First.\n2. Exclude Adjacent Days (Rules applied to EVERYONE).\n3. Dept Saturation (Exempt Single Faculty).\n\nAssign?")) return;

    // 1. Identify Target Slots
    const targetSlots = [];
    Object.keys(invigilationSlots).forEach(key => {
        const slot = invigilationSlots[key];
        if (!slot.isLocked) {
            targetSlots.push({ key, date: parseDate(key), slot });
        }
    });

    if (targetSlots.length === 0) return await UiModal.alert("No unlocked slots found.");

    targetSlots.sort((a, b) => a.date - b.date);

    // 2. Prepare Staff Stats
    const deptCounts = {};
    const singleFacultyDepts = new Set();

    // First Pass: Count Depts
    staffData.forEach(s => {
        if (s.status !== 'archived') {
            deptCounts[s.dept] = (deptCounts[s.dept] || 0) + 1;
        }
    });

    Object.keys(deptCounts).forEach(d => {
        if (deptCounts[d] === 1) singleFacultyDepts.add(d);
    });

    let eligibleStaff = staffData.map(s => ({
        ...s,
        pending: calculateStaffTarget(s) - getDutiesDoneCount(s.email),
        weeklyLoad: {}
    }));

    // Pre-fill existing assignment load
    Object.keys(invigilationSlots).forEach(k => {
        const d = parseDate(k);
        const mStr = d.toLocaleString('default', { month: 'long', year: 'numeric' });
        const wNum = getWeekOfMonth(d);
        const weekKey = `${mStr}-${wNum}`;

        invigilationSlots[k].assigned.forEach(email => {
            const s = eligibleStaff.find(st => st.email === email);
            if (s) {
                if (!s.weeklyLoad[weekKey]) s.weeklyLoad[weekKey] = 0;
                s.weeklyLoad[weekKey]++;
            }
        });
    });

    let assignedCount = 0;
    const logEntries = [];

    // 3. Process Slots
    for (const target of targetSlots) {
        const { key, date, slot } = target;

        // TARGET: Required + 10%
        const targetCount = slot.required;
        const needed = targetCount - slot.assigned.length;

        if (needed <= 0) continue;

        const currentWeekKey = `${date.toLocaleString('default', { month: 'long', year: 'numeric' })}-${getWeekOfMonth(date)}`;

        // Context for Adjacent Rule (Global Check)
        const prevDate = new Date(date); prevDate.setDate(date.getDate() - 1);
        const nextDate = new Date(date); nextDate.setDate(date.getDate() + 1);

        const prevKeyStart = `${prevDate.getDate().toString().padStart(2, '0')}.${(prevDate.getMonth() + 1).toString().padStart(2, '0')}.${prevDate.getFullYear()}`;
        const nextKeyStart = `${nextDate.getDate().toString().padStart(2, '0')}.${(nextDate.getMonth() + 1).toString().padStart(2, '0')}.${nextDate.getFullYear()}`;

        // Lookup adjacent assignments
        const adjacentAssigned = new Set();
        Object.keys(invigilationSlots).forEach(k => {
            if (k.startsWith(prevKeyStart) || k.startsWith(nextKeyStart)) {
                invigilationSlots[k].assigned.forEach(e => adjacentAssigned.add(e));
            }
        });

        // Dept Context
        const slotDeptCounts = {};
        slot.assigned.forEach(email => {
            const s = staffData.find(st => st.email === email);
            if (s && s.dept) slotDeptCounts[s.dept] = (slotDeptCounts[s.dept] || 0) + 1;
        });

        // Score Candidates
        const candidates = eligibleStaff.map(s => {
            if (s.status === 'archived') return null;
            if (slot.assigned.includes(s.email)) return null;
            if (isUserUnavailable(slot, s.email, key)) return null;

            // --- EXEMPTION LOGIC ---
            const isSingleFaculty = singleFacultyDepts.has(s.dept);

            // 1. Adjacent Day Rule (Applies to ALL, logic: Skip if adjacent)
            if (adjacentAssigned.has(s.email)) return null;

            // 2. Dept Saturation (Skip if > 60%, UNLESS Single Faculty)
            const dTotal = deptCounts[s.dept] || 0;
            if (!isSingleFaculty && dTotal > 1) {
                const dAssigned = slotDeptCounts[s.dept] || 0;
                if (dAssigned >= Math.ceil(dTotal * 0.6)) return null;
            }

            const dynamicPending = getPendingCountForSession(s.email, key);
            let score = dynamicPending * 1000;
            let warnings = [];

            // Weekly Soft Limit
            if (s.weeklyLoad[currentWeekKey] >= 3) {
                score -= 5000;
                warnings.push("Max 3/wk");
            }

            return { staff: s, score, warnings };
        }).filter(c => c !== null);

        // Sort: Highest Score First, then Least Duties Done First, then Alphabetical
        candidates.sort((a, b) => {
            if (b.score !== a.score) return b.score - a.score;
            const doneA = getDutiesDoneCount(a.staff.email);
            const doneB = getDutiesDoneCount(b.staff.email);
            if (doneA !== doneB) return doneA - doneB; // Least duties done on top
            return a.staff.name.localeCompare(b.staff.name);
        });

        // Take Top candidates
        const toAssign = candidates.slice(0, needed);

        toAssign.forEach(choice => {
            slot.assigned.push(choice.staff.email);
            choice.staff.pending--;
            if (!choice.staff.weeklyLoad[currentWeekKey]) choice.staff.weeklyLoad[currentWeekKey] = 0;
            choice.staff.weeklyLoad[currentWeekKey]++;

            slotDeptCounts[choice.staff.dept] = (slotDeptCounts[choice.staff.dept] || 0) + 1;
            assignedCount++;
        });
    }

    // 5. Logging
    if (assignedCount > 0) {
        logActivity("Global Auto-Assign", `Admin ran session-based auto-assign. Filled ${assignedCount} slots.`);
    }

   await syncSlotsToCloud(key);
    renderSlotsGridAdmin();

   await UiModal.alert(`✅ Session Auto-Assign Complete!\nFilled ${assignedCount} positions.`);
}
//-------------------


// ==========================================
// 👋 WELCOME MESSAGE SYSTEM
// ==========================================

window.generateWelcomeText = function(name, dept) {
    // 1. Dynamic College Name
    const cName = (typeof collegeName !== 'undefined' && collegeName) ? collegeName : "Government Victoria College";
    // 2. Find Active CS and SAS
    const today = new Date();
    
    const getRolePhone = (role) => {
        const staff = staffData.find(s => 
            s.roleHistory && s.roleHistory.some(r => {
                if (!r.role || (r.role !== role && !r.role.toLowerCase().includes(role.toLowerCase()))) return false;
                const sDate = r.start ? new Date(r.start) : new Date(0);
                const eDate = (r.end && String(r.end).trim()) ? new Date(r.end) : new Date("9999-12-31");
                if (!isNaN(sDate.getTime())) sDate.setHours(0, 0, 0, 0);
                if (!isNaN(eDate.getTime())) eDate.setHours(23, 59, 59, 999);
                return sDate <= today && eDate >= today;
            })
        );
        if (staff && staff.phone) {
             return staff.phone.replace(/\D/g, ''); // Return clean phone
        }
        return "9447955360"; // Default Fallback if no one assigned
    };
    const sasPhone = getRolePhone("Senior Asst. Superintendent");
    const csPhone = getRolePhone("Chief Superintendent");
    // Construct Name-Dept format
    const displayName = `${name}-${dept}`;
    
    return `🔴🔴🔴
Hi, ${displayName}, Welcome to ${cName}. You will be getting notifications regarding the examination duties posted for you on whatsapp from this number. You can view and manage duties by accessing the link 
https://examflow-india.web.app/invigilation.html
 Any changes may be reported in advance to SAS @ ${sasPhone} or to CS @ ${csPhone}. 
🟢 *Kindly check the General instructions to invigilators here: https://examflow-india.web.app/instructions.html*
Please join the examination whatsapp group for latest updates using the following link
 https://chat.whatsapp.com/LvfrheUDh4d4T63r7Bg1cv
Also join IQAC GVC Whatsapp group Here
https://chat.whatsapp.com/5VW4qyHBLbEEk34Bb5adZb
Staff Club GVC group here
https://chat.whatsapp.com/3qZbuKa4Sj2A65rcKOj4Kt
United Victorians here
https://chat.whatsapp.com/EK9bvCADLDDEQfuExJIV4Y
All links will be active after replying to this message
For any queries contact examinations@gvc.ac.in _Exam Committee - ${sasPhone}_ This is an automatically generated message`;
};

window.sendWelcomeMessage = function(email) {
    // Safe robust lookup
    const staff = staffData.find(s => s.email && email && s.email.toLowerCase() === email.toLowerCase());
    if (!staff) return UiModal.alert("Staff record not found.");
    const msg = window.generateWelcomeText(staff.name, staff.dept);
    
    let phone = staff.phone || "";
    phone = phone.replace(/\D/g, ''); // Clean number
    if (phone.length === 10) phone = "91" + phone;
    // Open WhatsApp
    const url = phone 
        ? `https://wa.me/${phone}?text=${encodeURIComponent(msg)}` 
        : `https://wa.me/?text=${encodeURIComponent(msg)}`;
        
    window.open(url, '_blank');
};




window.saveNewStaff = async function () {
    // 1. Capture Inputs
    const indexStr = document.getElementById('stf-edit-index').value;
    const isEditMode = (indexStr !== "");
    const index = isEditMode ? parseInt(indexStr) : -1;

    const name = document.getElementById('stf-name').value.trim();
    const email = document.getElementById('stf-email').value.trim();
    const phone = document.getElementById('stf-phone').value.trim();
    const dept = document.getElementById('stf-dept').value;
    const designation = document.getElementById('stf-designation').value;
    const date = document.getElementById('stf-join').value;

    // --- LOGIC: Available Days ---
    let availableDays = [1, 2, 3, 4, 5, 6]; // Default: Full Availability

    if (designation === "Guest Lecturer") {
        availableDays = Array.from(document.querySelectorAll('.stf-day-chk:checked')).map(c => parseInt(c.value));
    }

    // 2. Validation
    if (!name || !email) return await UiModal.alert("Name and Email are required.");

    // Change Button to Loading State
    const saveBtn = document.querySelector('#add-staff-modal button[onclick="saveNewStaff()"]');
    const originalText = saveBtn ? saveBtn.innerText : "Save";
    if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.innerText = "Saving...";
    }

    let migratedOldEmail = null;
    try {
        if (isEditMode) {
            // --- UPDATE EXISTING STAFF ---
            const oldData = staffData[index];
            const oldEmail = oldData.email;

            // Email Migration Logic
            if (oldEmail !== email) {
                if (staffData.some(s => s.email === email && s !== oldData)) {
                    throw new Error("This email is already used by another staff member.");
                }
                if (!await UiModal.confirm(`Change email from ${oldEmail} to ${email}?\n\nThis will update their system access AND migrate all their past records.`)) {
                    throw new Error("Cancelled by user.");
                }
                migratedOldEmail = oldEmail;
                recordDeletedStaffEmail(oldEmail);
                clearDeletedStaffEmail(email);

                await removeStaffAccess(oldEmail);
                await addStaffAccess(email);

                // Deep Find & Replace in Slots (Migration)
                let slotsChanged = false;
                Object.keys(invigilationSlots).forEach(key => {
                    const slot = invigilationSlots[key];
                    if (slot.assigned.includes(oldEmail)) { slot.assigned = slot.assigned.map(e => e === oldEmail ? email : e); slotsChanged = true; }
                    if (slot.attendance && slot.attendance.includes(oldEmail)) { slot.attendance = slot.attendance.map(e => e === oldEmail ? email : e); slotsChanged = true; }
                    if (slot.exchangeRequests && slot.exchangeRequests.includes(oldEmail)) { slot.exchangeRequests = slot.exchangeRequests.map(e => e === oldEmail ? email : e); slotsChanged = true; }
                    if (slot.supervision) {
                        if (slot.supervision.cs === oldEmail) { slot.supervision.cs = email; slotsChanged = true; }
                        if (slot.supervision.sas === oldEmail) { slot.supervision.sas = email; slotsChanged = true; }
                    }
                    if (slot.unavailable) {
                        let unavChanged = false;
                        slot.unavailable = slot.unavailable.map(u => {
                            if (typeof u === 'string' && u === oldEmail) { unavChanged = true; return email; }
                            if (typeof u === 'object' && u.email === oldEmail) { unavChanged = true; return { ...u, email: email }; }
                            return u;
                        });
                        if (unavChanged) slotsChanged = true;
                    }
                });
                if (slotsChanged) await syncSlotsToCloud("FORCE_OVERWRITE"); // FIX: Authoritative pool migration

                // Migrate Advance Unavailability
                let advanceChanged = false;
                Object.keys(advanceUnavailability).forEach(dateKey => {
                    ['FN', 'AN'].forEach(sess => {
                        if (advanceUnavailability[dateKey] && advanceUnavailability[dateKey][sess]) {
                            advanceUnavailability[dateKey][sess] = advanceUnavailability[dateKey][sess].map(u => {
                                if (u.email === oldEmail) { advanceChanged = true; return { ...u, email: email }; }
                                return u;
                            });
                        }
                    });
                });
                if (advanceChanged) await saveAdvanceUnavailability("FORCE_OVERWRITE"); // FIX: Batch action
            }

            logActivity("Staff Profile Updated", `Admin updated profile for ${name} (${email}).`);
            
            // Update Local Array
            staffData[index] = {
                ...oldData,
                name, email, phone, dept, designation, joiningDate: date,
                preferredDays: availableDays
            };

        } else {
            // --- ADD NEW STAFF ---
            if (staffData.some(s => s.email === email)) throw new Error("Staff with this email already exists.");

            const newObj = {
                name, email, phone, dept, designation, joiningDate: date,
                dutiesDone: 0, roleHistory: [],
                preferredDays: availableDays
            };
            
            // 1. Update Permissions First
            clearDeletedStaffEmail(email);
            await addStaffAccess(email);
            
            // 2. Update Local Data
            staffData.push(newObj);
            logActivity("New Staff Added", `Admin added new staff: ${name} (${email}).`);
        }

        // --- CRITICAL FIX: SYNC BEFORE CLOSING (Pass oldEmail on email change so union merge doesn't resurrect duplicate!) ---
        await syncStaffToCloud(migratedOldEmail); 
        
        // --- UI Updates ---
        window.closeModal('add-staff-modal');
        
        if (!isAdmin) {
            window.location.reload();
        } else {
            renderStaffTable();
            updateAdminUI();
            
            if (isEditMode) {
                await UiModal.alert("Staff profile updated successfully.");
            } else {
                // ✅ NEW: Prompt to send welcome message immediately
                if (await UiModal.confirm("✅ New staff added successfully.\n\nDo you want to send the 'Welcome to GVC' WhatsApp message now?")) {
                    window.sendWelcomeMessage(email);
                }
            }
        }

    } catch (e) {
        console.error(e);
        if (e.message !== "Cancelled by user.") {
            await UiModal.alert("❌ Error: " + e.message);
        }
    } finally {
        if (saveBtn) {
            saveBtn.disabled = false;
            saveBtn.innerText = originalText;
        }
    }
}


window.deleteStaff = async function (index) { 
const staff = staffData[index]; 
if (!staff) return;
// 1. Ask the user to choose the action (ARCHIVE vs DELETE)
const promptMsg = "Choose action for " + staff.name + ":\n\n" +
                  "Type 'ARCHIVE' to hide them but keep their history.\n" +
                  "Type 'DELETE' to permanently remove their profile.\n\n" +
                  "(Recommended: ARCHIVE)";
                  
const action = await UiModal.prompt("Staff Profile Action", promptMsg, "ARCHIVE");

if (!action) return; // User cancelled

const cleanAction = action.trim().toUpperCase();

if (cleanAction === 'ARCHIVE') {
    // Soft Delete Logic
    staffData[index].status = 'archived';
    logActivity("Staff Archived", "Admin archived staff member: " + staff.name + " (" + staff.email + ").");
    await syncStaffToCloud(staff.email); // FIX: Make archive permanent
    await removeStaffAccess(staff.email); // Block login
    renderStaffTable();
    await UiModal.alert("Staff archived successfully.");
}
else if (cleanAction === 'DELETE') {
    // Hard Delete Logic with Safety Confirmation
    const matchText = "DELETE " + staff.name.toUpperCase();
    
    const msgPart1 = "⚠️ CRITICAL WARNING ⚠️\n\n" +
                     "You are about to PERMANENTLY DELETE the profile for:\n" + staff.name + "\n\n";
    const msgPart2 = "Their past duties will remain in old reports, but they will be completely ";
    const msgPart3 = "erased from the active directory.\n\nTo confirm, type exactly: " + matchText;

    const confirmDelete = await UiModal.prompt("⚠️ Permanent Staff Deletion", msgPart1 + msgPart2 + msgPart3, "");

    if (confirmDelete === matchText) {
        // Remove from the data array completely
        staffData.splice(index, 1);
 
        logActivity("Staff Deleted", "Admin permanently deleted staff member: " + staff.name + " (" + staff.email + ").");
        await syncStaffToCloud(staff.email); // FIX: Make deletion permanent
        await removeStaffAccess(staff.email); // Block login
        renderStaffTable();
        await UiModal.alert("Staff profile permanently deleted.");
    } else {
        await UiModal.alert("Deletion cancelled. The confirmation text did not match.");
    }
}
else {
    await UiModal.alert("Invalid action. Please type either ARCHIVE or DELETE.");
}
};

window.reactivateStaff = async function (index) {
    const staff = staffData[index];
    if (!staff) return;

    if (await UiModal.confirm(`Reactivate ${staff.name}?\n\nThey will be able to log in to the portal again and will be included in duty assignments.`)) {
        delete staff.status; // Remove 'archived' status
        clearDeletedStaffEmail(staff.email);
        logActivity("Staff Reactivated", `Admin reactivated staff member: ${staff.name} (${staff.email}).`);
        await syncStaffToCloud();
        await addStaffAccess(staff.email); // Restore login access
        renderStaffTable();
        await UiModal.alert("Staff reactivated successfully.");
    }
}

window.openRoleAssignmentModal = function (index) {
    const staff = staffData[index];
    const modal = document.getElementById('role-assignment-modal');
    document.getElementById('role-assign-name').textContent = staff.name;
    document.getElementById('role-assign-index').value = index;
    const select = document.getElementById('assign-role-select');
    select.innerHTML = Object.keys(rolesConfig).map(r => `<option value="${r}">${r}</option>`).join('');
    const hist = document.getElementById('role-history-list');
        // FIX: Render interactive date editors for each active role block
    hist.innerHTML = (staff.roleHistory || []).map((h, i) => `
        <div class="flex flex-col gap-1 text-xs p-2 bg-gray-50 mb-2 rounded border border-gray-200 shadow-sm">
            <div class="flex justify-between items-center font-bold text-gray-700">
                <span class="text-indigo-700">${h.role}</span>
                <button onclick="removeRoleFromStaff(${index},${i})" class="text-red-400 hover:text-red-600 bg-red-50 hover:bg-red-100 border border-red-200 px-2 py-0.5 rounded transition shadow-sm font-black text-xs" title="Remove entire role layout">&times; Revoke</button>
            </div>
            <div class="flex gap-2 items-center mt-1">
                <div class="flex flex-col flex-1">
                    <label class="text-[9px] text-gray-500 uppercase font-black">Start Date</label>
                    <input type="date" value="${h.start || ''}" onchange="updateRolePeriod(${index}, ${i}, 'start', this.value)" class="border border-gray-300 rounded px-1.5 py-1 text-xs focus:ring-2 focus:ring-indigo-300 outline-none w-full bg-white transition cursor-pointer">
                </div>
                <div class="flex flex-col flex-1">
                    <label class="text-[9px] text-gray-500 uppercase font-black">End Date</label>
                    <input type="date" value="${h.end || ''}" onchange="updateRolePeriod(${index}, ${i}, 'end', this.value)" class="border border-gray-300 rounded px-1.5 py-1 text-xs focus:ring-2 focus:ring-indigo-300 outline-none w-full bg-white transition cursor-pointer">
                </div>
            </div>
        </div>
    `).join('');

    modal.classList.remove('hidden');
}

window.saveRoleAssignment = async function () {
    const idx = document.getElementById('role-assign-index').value;
    const role = document.getElementById('assign-role-select').value;
    const start = document.getElementById('assign-start-date').value;
    const end = document.getElementById('assign-end-date').value;
    if (!start) return await UiModal.alert("Dates required");
    if (!staffData[idx].roleHistory) staffData[idx].roleHistory = [];
    staffData[idx].roleHistory.push({ role, start, end });
    logActivity("Role Assigned", `Assigned role '${role}' to ${staffData[idx].name}.`);
    await syncStaffToCloud();
    window.closeModal('role-assignment-modal');
    renderStaffTable();
}

window.removeRoleFromStaff = async function (sIdx, rIdx) {
    // 1. Capture the role name BEFORE deleting it
    const roleName = staffData[sIdx].roleHistory[rIdx].role; 
    
    // 2. Delete the role
    staffData[sIdx].roleHistory.splice(rIdx, 1);
    
    // 3. Log it (Now roleName is defined)
    logActivity("Role Removed", `Removed role '${roleName}' from ${staffData[sIdx].name}.`);
    
    await syncStaffToCloud();
    window.closeModal('role-assignment-modal');
    renderStaffTable();
};

// NEW: Instantly edits underlying roles right from the active list UI  
window.updateRolePeriod = async function (sIdx, rIdx, field, value) {
    if (!staffData[sIdx] || !staffData[sIdx].roleHistory || !staffData[sIdx].roleHistory[rIdx]) return;

    // 1. Update memory immediately for UI responsiveness
    staffData[sIdx].roleHistory[rIdx][field] = value;
    renderStaffTable();

    // 2. DEBOUNCE THE CLOUD WRITE (Cost Protection)
    // Prevents 10 writes if user clicks through the calendar quickly
    clearTimeout(window._roleUpdateTimer);
    window._roleUpdateTimer = setTimeout(async () => {
        try {
            const roleName = staffData[sIdx].roleHistory[rIdx].role;
            const staffName = staffData[sIdx].name;
            await logActivity("Role Period Edited", `Updated ${field} date for historical role '${roleName}' on ${staffName} to [${value || 'No End Date'}].`);
            await syncStaffToCloud();
            console.log(`✅ Cloud Sync: Role updated for ${staffName}`);
        } catch (e) {
            console.error("Role Sync Failed:", e);
        }
    }, 1500); // Wait 1.5s after last click before saving
};



// [In invigilation.js]


window.openInconvenienceModal = function (key) {
    const slot = invigilationSlots[key];
    if (!slot) return;

    // ... (Gathering logic same as before) ...
    // Note: Ensure your gathering logic copies the whole object 'u', not just email/reason

    // 1. Gather Slot Specific
    const allUnavailable = [];
    if (slot.unavailable) {
        slot.unavailable.forEach(u => {
            const entry = (typeof u === 'string') ? { email: u, reason: "Unspecified" } : u;
            allUnavailable.push({ ...entry, type: 'Session' });
        });
    }

    // 2. Gather Advance
    const [dateStr, timeStr] = key.split(' | ');
    let session = "FN";
    const t = timeStr ? timeStr.toUpperCase() : "";
    if (t.includes("PM") || t.startsWith("12:") || t.startsWith("12.")) session = "AN";

    if (advanceUnavailability && advanceUnavailability[dateStr] && advanceUnavailability[dateStr][session]) {
        advanceUnavailability[dateStr][session].forEach(u => {
             const email = (typeof u === 'string') ? u : u.email;
             // Prevent duplicates
             if (!allUnavailable.some(existing => existing.email === email)) {
                 const entry = (typeof u === 'string') ? { email: u, reason: "Leave/OD" } : u;
                 allUnavailable.push({ ...entry, type: 'Advance' });
             }
        });
    }
    
    // ... (Empty check) ...

    const list = document.getElementById('inconvenience-list');
    list.innerHTML = '';

    let html = "";
    allUnavailable.forEach(u => {
        const s = staffData.find(st => st.email === u.email) || { name: u.email };

        // --- GOD MODE TAGS ---
        let sourceTag = "";
        if (u.markedBy === 'Admin') {
            sourceTag = `<span class="bg-amber-100 text-amber-700 text-[9px] px-2 py-0.5 rounded border border-amber-200 font-bold ml-2">🛡️ Marked by Admin</span>`;
        } else if (u.markedBy === 'Self') {
             sourceTag = `<span class="bg-blue-50 text-blue-600 text-[9px] px-2 py-0.5 rounded border border-blue-100 ml-2">👤 Self Reported</span>`;
        }

        const reason = u.reason || "N/A";
        const details = u.details || "No details provided.";
        const badgeColor = u.type === 'Advance' ? 'bg-orange-100 text-orange-700' : 'bg-red-50 text-red-600';

        html += `
            <div class="bg-white border border-gray-200 p-3 rounded-lg shadow-sm mb-2">
                <div class="flex justify-between items-start mb-1">
                    <div>
                        <div class="font-bold text-gray-800 text-sm flex items-center">
                            ${s.name} ${sourceTag}
                        </div>
                        <div class="text-[10px] text-gray-500 uppercase font-bold">${s.dept || ""}</div>
                    </div>
                    <span class="${badgeColor} text-[10px] font-bold px-2 py-0.5 rounded border shadow-sm">${reason}</span>
                </div>
                <div class="text-xs text-gray-600 bg-gray-50 p-2 rounded border border-gray-100 italic mb-2">"${details}"</div>
            </div>`;
    });
    list.innerHTML = html;    window.openModal('inconvenience-modal');
};


// --- MISSING HELPER FUNCTIONS ---

// 0. Modal Helpers (Restored)
window.openModal = function (id) {
    const el = document.getElementById(id);
    if (el) el.classList.remove('hidden');
    else console.error("Modal not found:", id);
}

window.closeModal = function (id) {
    const el = document.getElementById(id);
    if (el) el.classList.add('hidden');
}

// 1. Get Name from Email (Fixes your console error)
// 🛡️ PERFORMANCE OPTIMIZATION: Global Staff Map for O(1) Lookups
let staffMap = new Map();
function refreshStaffMap() {
    staffMap = new Map();
    if (staffData && Array.isArray(staffData)) {
        staffData.forEach(s => {
            if (s.email) staffMap.set(s.email.toLowerCase(), s);
        });
    }
}

function getNameFromEmail(email) {
    if (!email) return "N/A";
    const e = email.toLowerCase();
    if (staffMap.has(e)) return staffMap.get(e).name;
    if (!staffData || staffData.length === 0) return email.split('@')[0];
    
    // Fallback and update map if found
    const s = staffData.find(st => st.email.toLowerCase() === e);
    if (s) {
        staffMap.set(e, s);
        return s.name;
    }
    return email.split('@')[0];
}

// Helper: Calculate Academic Year Boundaries for a SPECIFIC date
function getAcademicYearForDate(date) {
    const d = new Date(date);
    const year = d.getFullYear();
    const month = d.getMonth(); // 0-11
    const startYear = (month < 5) ? year - 1 : year;
    return {
        label: `${startYear}-${startYear + 1}`,
        start: new Date(startYear, 5, 1), // June 1st
        end: new Date(startYear + 1, 4, 31) // May 31st
    };
}

// 2. Calculate Academic Year (Needed for stats)
function getCurrentAcademicYear() {
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth(); // 0-11

    // Academic Year starts June 1st (Month 5)
    // If we are in Jan-May (0-4), the AY started in the previous year.
    const startYear = (month < 5) ? year - 1 : year;

    return {
        label: `${startYear}-${startYear + 1}`,
        start: new Date(startYear, 5, 1), // June 1st
        end: new Date(startYear + 1, 4, 31) // May 31st
    };
}
// --- ROLE EDITOR FUNCTIONS ---
window.openRoleConfigModal = function () {
    // 1. Reset ALL Locks
    isRoleLocked = true;
    isDeptLocked = true;
    isEmailConfigLocked = true;
    isGlobalTargetLocked = true; // <--- NEW

    // 2. Update UI for Locks
    updateLockIcon('role-lock-btn', true);
    updateLockIcon('dept-lock-btn', true);
    updateLockIcon('email-config-lock-btn', true);
    updateLockIcon('global-target-lock-btn', true); // <--- NEW

    toggleInputVisibility('role-input-row', true);
    toggleInputVisibility('dept-input-row', true);

    // 3. Configure Inputs (Locked by default)
    const urlInput = document.getElementById('google-script-url');
    if (urlInput) { urlInput.value = googleScriptUrl; urlInput.disabled = true; }

    const targetInput = document.getElementById('global-duty-target');
    if (targetInput) {
        targetInput.value = globalDutyTarget;
        targetInput.disabled = true;
    }

const mathDateInput = document.getElementById('vacation-math-date-input');
    if (mathDateInput) {
        mathDateInput.value = "";
        renderVacationMathDates();
    }


    
    const guestInput = document.getElementById('guest-duty-target');
    if (guestInput) {
        guestInput.value = guestGlobalTarget;
        guestInput.disabled = true;
    }

    

    const vacationInput = document.getElementById('vacation-duty-target');
    if (vacationInput) {
        vacationInput.value = vacationDutyTarget;
        vacationInput.disabled = true; // Will be toggled by the lock button
    }

    
    // 4. Render Lists
    renderRolesList();
    if (typeof renderDepartmentsList === "function") renderDepartmentsList();

    window.openModal('role-config-modal');
}

function renderRolesList() {
    const container = document.getElementById('roles-list-container');
    if (!container) return;

    container.innerHTML = '';
    const sortedRoles = Object.entries(rolesConfig).sort((a, b) => a[0].localeCompare(b[0]));

    if (sortedRoles.length === 0) {
        container.innerHTML = '<p class="text-gray-400 text-xs text-center py-2">No custom roles defined.</p>';
        return;
    }

    sortedRoles.forEach(([role, target]) => {
        // Check if this is a Protected System Role
        const isSystemRole = SYSTEM_ROLES.includes(role);

        let actionButtons = '';

        if (!isRoleLocked) {
            // If System Role -> Hide Delete Button
            const deleteBtn = isSystemRole
                ? `<span class="text-gray-300 text-[10px] cursor-not-allowed px-1.5" title="System Default">🚫</span>`
                : `<button onclick="deleteRoleConfig('${role}')" class="text-red-500 hover:text-red-700 font-bold px-1.5">&times;</button>`;

            actionButtons = `
                <div class="flex items-center gap-2">
                    <button onclick="editRoleConfig('${role}', ${target})" class="text-indigo-600 hover:text-indigo-900 text-[10px] font-bold bg-indigo-50 px-2 py-0.5 rounded">✎</button>
                    ${deleteBtn}
                </div>`;
        }

        const tag = isSystemRole ? `<span class="ml-1 text-[8px] bg-gray-100 text-gray-500 px-1 rounded border">Sys</span>` : "";

        container.innerHTML += `
            <div class="flex justify-between items-center text-xs bg-white p-2 rounded border mb-1 border-gray-100">
                <span class="font-bold text-gray-700 flex items-center">${role} ${tag}</span>
                <div class="flex items-center gap-3">
                    <span class="bg-gray-50 text-gray-600 px-2 py-0.5 rounded font-mono font-bold text-[10px]">${target}/mo</span>
                    ${actionButtons}
                </div>
            </div>`;
    });
}

window.addNewRoleConfig = function () {
    const name = document.getElementById('new-role-name').value.trim();
    const target = parseInt(document.getElementById('new-role-target').value);

    if (!name) return UiModal.alert("Enter a Role Name");
    if (isNaN(target)) return UiModal.alert("Enter a Target Number");

    rolesConfig[name] = target;
    renderRolesList();

    document.getElementById('new-role-name').value = '';
    document.getElementById('new-role-target').value = '';
}

window.editRoleConfig = async function (role, currentTarget) {
    const newTarget = await UiModal.prompt("Edit Role Target", `Update monthly duty target for "${role}":`, currentTarget, "number");

    if (newTarget === null) return; // Cancelled

    const targetNum = parseInt(newTarget);
    if (isNaN(targetNum) || targetNum < 0) {
        await UiModal.alert("Please enter a valid number (0 or greater).");
        return;
    }

    // Update Config
    rolesConfig[role] = targetNum;

    // Refresh List
    renderRolesList();
}

window.deleteRoleConfig = async function (role) {
    if (SYSTEM_ROLES.includes(role)) {
        return await UiModal.alert("⚠️ Cannot delete System Default roles (CS, SAS, Principal).");
    }
    if (await UiModal.confirm(`Delete role "${role}"? This will affect calculations for staff assigned this role.`)) {
        delete rolesConfig[role];
        renderRolesList();
    }
}

window.saveRoleConfig = async function () {
    const newGlobal = parseInt(document.getElementById('global-duty-target').value);
    const newGuest = parseInt(document.getElementById('guest-duty-target').value);
    const newVacation = parseInt(document.getElementById('vacation-duty-target').value) || 0;
    const newExtraDates = window.vacationDutyDates ? window.vacationDutyDates.join(',') : "";


    if (isNaN(newGlobal) || newGlobal < 0) return await UiModal.alert("Invalid Global Target");
    if (isNaN(newGuest) || newGuest < 0) return await UiModal.alert("Invalid Guest Target");

    globalDutyTarget = newGlobal;
    guestGlobalTarget = newGuest;
    vacationDutyTarget = newVacation;


    // CAPTURE URL
    const newUrl = document.getElementById('google-script-url').value.trim();
    googleScriptUrl = newUrl;
    logActivity("Settings Updated", `Admin updated Global Target to ${globalDutyTarget} and Guest Target to ${guestGlobalTarget}.`);
   
        // 💾 Sync to Local Storage for Backups
    localStorage.setItem('invigDepartments', JSON.stringify(departmentsConfig));
    localStorage.setItem('invigRoles', JSON.stringify(rolesConfig));
    localStorage.setItem('invigGlobalTarget', globalDutyTarget);
    localStorage.setItem('invigGuestTarget', guestGlobalTarget);
    localStorage.setItem('invigVacationTarget', vacationDutyTarget);
    localStorage.setItem('invigGoogleScriptUrl', googleScriptUrl);

    // Save to Cloud
    const ref = doc(db, "colleges", currentCollegeId);
    await updateDoc(ref, {
        invigRoles: JSON.stringify(rolesConfig),
        invigDepartments: JSON.stringify(departmentsConfig),
        invigGlobalTarget: globalDutyTarget,
        invigGuestTarget: guestGlobalTarget, // <--- SAVED HERE
        invigVacationTarget: vacationDutyTarget,
        invigVacationDutyDates: newExtraDates,


        invigGoogleScriptUrl: googleScriptUrl
    });
    
    if (typeof window.triggerReactiveDriveSync === 'function') window.triggerReactiveDriveSync();

    window.closeModal('role-config-modal');
    updateAdminUI();
}

// --- NEW: Open Norms Modal (Shows Roles & Global Target) ---
window.openDutyNormsModal = function () {
    // 1. Set Global Target
    const globalTargetEl = document.getElementById('ref-global-target');
    if (globalTargetEl) globalTargetEl.textContent = globalDutyTarget; // e.g. "2"

    // 2. List Special Roles (Warden, VP, etc.)
    const container = document.getElementById('ref-roles-list');
    if (!container) return;

    container.innerHTML = '';

    if (Object.keys(rolesConfig).length === 0) {
        container.innerHTML = '<p class="text-gray-400 italic text-xs text-center py-2">No special roles defined.</p>';
    } else {
        // Sort alphabetically
        const sortedRoles = Object.entries(rolesConfig).sort((a, b) => a[0].localeCompare(b[0]));

        sortedRoles.forEach(([role, target]) => {
            // Highlight exemptions (0 target)
            const isExempt = target === 0;
            const bgClass = isExempt ? "bg-green-50 border-green-100" : "bg-white border-gray-100";
            const textClass = isExempt ? "text-green-700" : "text-gray-700";
            const countDisplay = isExempt ? "EXEMPT" : `<b>${target}</b> / mo`;

                        container.innerHTML += `
                <div class="flex justify-between items-center text-xs p-2.5 rounded border ${bgClass} mb-1.5">
                    <span class="${textClass} font-bold">${role}</span>
                    <span class="text-gray-600 ${isExempt ? 'font-bold text-green-600 text-[10px]' : ''}">${countDisplay}</span>
                </div>
            `;
        });
    }

    window.openModal('norms-modal');
};

/** ✅ NEW: Populate Completion Session Dropdown (Properly Placed Outside) **/
/** ✅ MODERNIZED: Populate Completion Session Dropdown (Date-Wise Sorting) **/
window.updateCompletionSessionDropdown = function() {
    const select = document.getElementById('dept-completion-session-select');
    if (!select) return;

    const currentVal = select.value;
    select.innerHTML = '<option value="">-- Select Completed Session --</option>';

    // Filter sessions that have attendance and sort them by date (Descending)
    const completedSessionKeys = Object.keys(invigilationSlots).filter(key => {
        const slot = invigilationSlots[key];
        return slot.attendance && slot.attendance.length > 0;
    }).sort((a, b) => {
        // --- Date-Wise Sorting (Descending) ---
        return parseDate(b) - parseDate(a); 
    });

    if (completedSessionKeys.length === 0) {
        select.innerHTML = '<option value="">No completed records found</option>';
        return;
    }

    completedSessionKeys.forEach(key => {
        const opt = document.createElement('option');
        opt.value = key;
        // Text format: "✅ DD.MM.YYYY | HH:MM AM/PM"
        opt.textContent = `✅ ${key}`; 
        select.appendChild(opt);
    });

    if (currentVal) select.value = currentVal;
};


window.updateCompletionSessionDropdown();


// --- ATTENDANCE MARKING LOGIC ---

function populateAttendanceSessions() {
    if (!ui.attSessionSelect) return;

    // Sort Sessions: Latest Date/Time First (Descending)
    const sortedKeys = Object.keys(invigilationSlots)
        // 🛡️ FILTER: Hide ghost data & sessions without invigilators
        .filter(k => {
            const slot = invigilationSlots[k];
            return !slot.isHidden && slot.assigned && slot.assigned.length > 0;
        })
        .sort((a, b) => {
            // Normalize dates to prevent sort failure on hyphens/slashes
            const normA = a.replace(/^(\d{2})[-.](\d{2})[-.](\d{4})/, '$1.$2.$3');
            const normB = b.replace(/^(\d{2})[-.](\d{2})[-.](\d{4})/, '$1.$2.$3');
            return parseDate(normB) - parseDate(normA); // Descending (B - A)
        });
    ui.attSessionSelect.innerHTML = '<option value="">-- Select Session --</option>';

    sortedKeys.forEach(key => {
        const slot = invigilationSlots[key];
        // Add checkmark if attendance has been marked (array exists and not empty)
        const mark = (slot.attendance && slot.attendance.length > 0) ? "✅ " : "";

        const opt = document.createElement('option');
        opt.value = key;
        opt.textContent = `${mark}${key}`;
        ui.attSessionSelect.appendChild(opt);
    });
    // ✅ NEW: Keep the Completion Dropdown in sync
    if (typeof window.updateCompletionSessionDropdown === 'function') {
        window.updateCompletionSessionDropdown();
    }

}

window.loadSessionAttendance = function () {
    const key = ui.attSessionSelect.value;
    if (!key) {
        ui.attArea.classList.add('hidden');
        ui.attPlaceholder.classList.remove('hidden');
        return;
    }

    const slot = invigilationSlots[key];
    const isLocked = slot.attendanceLocked || false;

    ui.attArea.classList.remove('hidden');
    ui.attPlaceholder.classList.add('hidden');
    ui.attList.innerHTML = '';

    // --- RESET SEARCH INPUTS ---
    const inputs = ['att-substitute-search', 'att-cs-search', 'att-sas-search'];
    inputs.forEach(id => {
        const el = document.getElementById(id);
        if (el) {
            el.value = "";
            el.disabled = isLocked;
            if (isLocked) el.classList.add('bg-gray-100', 'cursor-not-allowed');
            else el.classList.remove('bg-gray-100', 'cursor-not-allowed');
        }
    });

    // Clear Hidden IDs
    document.getElementById('att-cs-email').value = "";
    document.getElementById('att-sas-email').value = "";
    currentSubstituteCandidate = null;

    // --- 1. SUPERVISION LOGIC (Robust & Date-Aware) ---
    const sessionDate = parseDate(key);
    const startOfDay = new Date(sessionDate); startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date(sessionDate); endOfDay.setHours(23, 59, 59, 999);

    let defaultCS = "";
    let defaultSAS = "";

    // Helper for Role Matching
    const isCS = (r) => { const s = r.toLowerCase().trim(); return s === "cs" || s.includes("chief"); };
    const isSAS = (r) => { const s = r.toLowerCase().trim(); return s === "sas" || s.includes("senior"); };

       staffData.forEach(s => {
        if (s.roleHistory) {
            // Sort history so most recent assignments take automatic precedence
            const sortedHistory = [...s.roleHistory].sort((a, b) => new Date(b.start) - new Date(a.start));
            
            const activeRole = sortedHistory.find(r => {
                // Must be a CS or SAS variant
                if (!(isCS(r.role) || isSAS(r.role))) return false;
                
                const rStart = new Date(r.start); 
                rStart.setHours(0, 0, 0, 0);
                
                // If no end date is provided, role continues indefinitely into the future
                let rEnd = new Date("9999-12-31"); 
                if (r.end) {
                    rEnd = new Date(r.end);
                    rEnd.setHours(23, 59, 59, 999);
                }
                
                return rStart <= endOfDay && rEnd >= startOfDay;
            });

            if (activeRole) {
                if (isCS(activeRole.role)) defaultCS = s.email;
                if (isSAS(activeRole.role)) defaultSAS = s.email;
            }
        }
    });


    const savedSup = slot.supervision || {};
    const currentCS = savedSup.cs || defaultCS;
    const currentSAS = savedSup.sas || defaultSAS;

    // --- POPULATE SEARCH INPUTS ---
    if (currentCS) {
        const s = staffData.find(st => st.email === currentCS);
        if (s) {
            document.getElementById('att-cs-search').value = s.name;
            document.getElementById('att-cs-email').value = s.email;
        }
    }
    if (currentSAS) {
        const s = staffData.find(st => st.email === currentSAS);
        if (s) {
            document.getElementById('att-sas-search').value = s.name;
            document.getElementById('att-sas-email').value = s.email;
        }
    }

    // --- 2. ATTENDANCE LIST ---
    let presentSet = new Set(slot.attendance && slot.attendance.length > 0 ? slot.attendance : (slot.assigned || []));

    // Auto-Mark CS/SAS as Present
    if (currentCS && !presentSet.has(currentCS)) presentSet.add(currentCS);
    if (currentSAS && !presentSet.has(currentSAS)) presentSet.add(currentSAS);

    presentSet.forEach(email => {
        addAttendanceRow(email, isLocked);
    });

    // --- 3. LOCK STATE UI ---
    const addBtn = document.getElementById('btn-att-add');
    const saveBtn = document.getElementById('btn-att-save');
    const lockBtn = document.getElementById('btn-att-lock');
    const statusText = document.getElementById('att-lock-status');

    if (isLocked) {
        if (addBtn) { addBtn.disabled = true; addBtn.classList.add('opacity-50', 'cursor-not-allowed'); }
        if (saveBtn) {
            saveBtn.disabled = true;
            saveBtn.classList.add('opacity-50', 'cursor-not-allowed', 'bg-gray-400');
            saveBtn.innerHTML = `<span>✅ Saved & Locked</span>`;
        }
        if (lockBtn) {
            lockBtn.innerHTML = `<span>🔓</span> Unlock Register`;
            lockBtn.className = "bg-red-50 text-red-600 border border-red-200 px-4 py-2 rounded shadow-sm hover:bg-red-100 font-bold text-sm flex items-center gap-2 transition";
            lockBtn.onclick = () => window.toggleAttendanceLock(key, false);
        }
        if (statusText) statusText.textContent = "Attendance is finalized and locked.";
    } else {
        if (addBtn) { addBtn.disabled = false; addBtn.classList.remove('opacity-50', 'cursor-not-allowed'); }
        if (saveBtn) {
            saveBtn.disabled = false;
            saveBtn.classList.remove('opacity-50', 'cursor-not-allowed', 'bg-gray-400');
            saveBtn.innerHTML = `<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"></path></svg> Confirm & Update Counts`;
        }
        if (lockBtn) {
            lockBtn.innerHTML = `<span>🔒</span> Lock Register`;
            lockBtn.className = "bg-gray-100 text-gray-600 border border-gray-300 px-4 py-2 rounded shadow-sm hover:bg-gray-200 font-bold text-sm flex items-center gap-2 transition";
            lockBtn.onclick = () => window.toggleAttendanceLock(key, true);
        }
        if (statusText) statusText.textContent = "Editing allowed.";
    }

    updateAttCount();
}

function addAttendanceRow(email, isLocked) {
    const s = staffData.find(st => st.email === email);
    if (!s) return;

    const div = document.createElement('div');
    // Responsive Layout: Column on Mobile (Card), Row on Desktop
    div.className = `group flex flex-col md:flex-row justify-between items-start md:items-center p-3 rounded-lg border shadow-sm transition mb-2 gap-2 md:gap-4 ${isLocked ? 'border-green-200 bg-green-50' : 'glass-card bg-white/70 backdrop-blur border-white/40'}`;

    // Checkbox State
    const chkState = isLocked ? "disabled" : "onchange='window.updateAttCount()'";

    // Render Action Button (Full width on mobile, Auto on desktop)
    let actionHtml = "";
    if (!isLocked) {
        actionHtml = `
            <div class="w-full md:w-auto pt-2 md:pt-0 border-t md:border-0 border-gray-100 md:border-transparent">
                <button class="text-xs font-bold px-3 py-1.5 rounded border transition w-full md:w-auto text-center flex items-center justify-center gap-1 bg-white text-red-600 border-red-200 hover:bg-red-50 cursor-pointer" 
                    onclick="this.closest('.group').remove(); window.updateAttCount();">
                    <svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/></svg>
                    Remove
                </button>
            </div>
        `;
    }

    div.innerHTML = `
        <div class="flex items-center gap-3 w-full md:w-auto">
            <input type="checkbox" class="att-chk w-5 h-5 text-green-600 rounded focus:ring-green-500 shrink-0" value="${email}" checked ${chkState}>
            <div class="min-w-0 flex-1">
                <div class="font-bold text-gray-800 text-sm truncate">${s.name}</div>
                <div class="text-xs text-gray-500 truncate">${s.dept}</div>
            </div>
        </div>
        ${actionHtml}
    `;
    ui.attList.appendChild(div);
}

window.addSubstituteToAttendance = function () {
    // Check if a user was selected from search
    if (!currentSubstituteCandidate) {
        return UiModal.alert("Please search and select a faculty member first.");
    }

    const email = currentSubstituteCandidate.email;

    // Check duplicates
    const existing = Array.from(document.querySelectorAll('.att-chk')).map(c => c.value);
    if (existing.includes(email)) {
        return UiModal.alert("This person is already in the attendance list.");
    }

    addAttendanceRow(email);

    // Reset Search
    const searchInput = document.getElementById('att-substitute-search');
    if (searchInput) searchInput.value = "";
    currentSubstituteCandidate = null;

    updateAttCount();
}

window.updateAttCount = function () {
    const count = document.querySelectorAll('.att-chk:checked').length;
    document.getElementById('att-count-display').textContent = `${count} Present`;
}
window.saveAttendance = async function () {
    const key = ui.attSessionSelect.value;
    if (!key) return;

    // GET VALUES FROM HIDDEN INPUTS
    const csVal = document.getElementById('att-cs-email').value;
    const sasVal = document.getElementById('att-sas-email').value;

    // Validate
    if (!csVal || !sasVal) {
        await UiModal.alert("⚠️ Mandatory Fields Missing\n\nPlease search and select both a Chief Superintendent (CS) and a Senior Assistant Superintendent (SAS).");
        return;
    }

    if (!await UiModal.confirm(`Confirm attendance for ${key}?\n\nThis will update the 'Duties Done' count for all checked staff.`)) return;

    const presentEmails = Array.from(document.querySelectorAll('.att-chk:checked')).map(c => c.value);

    // Update Cloud Data
    invigilationSlots[key].attendance = presentEmails;
    invigilationSlots[key].supervision = { cs: csVal, sas: sasVal };

    // LOGGING
    logActivity("Attendance Marked", `Marked ${presentEmails.length} staff present for ${key}. CS: ${getNameFromEmail(csVal)}, SAS: ${getNameFromEmail(sasVal)}`);

    await syncSlotsToCloud(key);
    window.updateCompletionSessionDropdown();
    populateAttendanceSessions();
    renderStaffTable();
    await UiModal.alert("Attendance & Supervision Saved!");
}

window.toggleAttendanceLock = async function (key, lockState) {
    if (lockState && !await UiModal.confirm("Lock this attendance register? \n\nNo further changes will be allowed unless you unlock it.")) return;

    if (!invigilationSlots[key]) return;

    // Save state
    invigilationSlots[key].attendanceLocked = lockState;
    logActivity("Attendance Register Lock", `Admin ${lockState ? 'LOCKED' : 'UNLOCKED'} attendance for ${key}.`);
    // If locking, ensure we save the current list too, just in case
    if (lockState) {
        const presentEmails = Array.from(document.querySelectorAll('.att-chk:checked')).map(c => c.value);
        invigilationSlots[key].attendance = presentEmails;
    }

    await syncSlotsToCloud(key);
    loadSessionAttendance(); // Refresh UI
}

// 3. Updated Volunteer (Handles Picking Up Exchange)
async function volunteer(key, email) {
    // 🛡️ DOUBLE-CLICK PROTECTION
    if (window._isVolunteering) return;

    const slot = invigilationSlots[key];
    // 1. NEW CHECK: Admin Lock
    if (slot.isAdminLocked) {
        return await UiModal.alert("🚫 Posting Locked! This slot is reserved for manual assignment by the Admin.");
    }
    
    // 2. Standard Lock
    if (slot.isLocked) {
        return await UiModal.alert("🚫 Slot Locked! Contact Admin.");
    }
    
    // 3. Prevent Double Volunteering Check
    if (slot.assigned && slot.assigned.includes(email)) {
        return await UiModal.alert("You are already assigned to this slot.");
    }
    
    const [datePart] = key.split(' | ');


    // Check conflicts
    const sameDaySessions = Object.keys(invigilationSlots).filter(k => k.startsWith(datePart) && k !== key);
    const conflict = sameDaySessions.some(k => invigilationSlots[k].assigned.includes(email));
    if (conflict && !await UiModal.confirm("🦸‍♂️ SUPERHERO ALERT! 🦸‍♀️\n\nYou are already on duty that day. Taking a double shift?\n\nWe appreciate your dedication! Click OK to confirm.")) return;

    // CHECK IF TAKING AN EXCHANGE
    if (slot.exchangeRequests && slot.exchangeRequests.length > 0) {
        // Pick the first person offering
        const originalOwner = slot.exchangeRequests[0];

        if (await UiModal.confirm(`Accept duty exchange from ${getNameFromEmail(originalOwner)}?`)) {
            // Remove Original
            slot.assigned = slot.assigned.filter(e => e !== originalOwner);
            slot.exchangeRequests = slot.exchangeRequests.filter(e => e !== originalOwner);

            // Update Original Owner Stats
            const ownerObj = staffData.find(s => s.email === originalOwner);
            if (ownerObj && ownerObj.dutiesAssigned > 0) ownerObj.dutiesAssigned--;

            // Add New (You)
            slot.assigned.push(email);
            updateAssignmentMeta(slot, email, 'EXCHANGE');
            const me = staffData.find(s => s.email === email);
            if (me) me.dutiesAssigned = (me.dutiesAssigned || 0) + 1;

            await syncSlotsToCloud(key);
            await syncStaffToCloud();
            window.closeModal('day-detail-modal');
            renderStaffCalendar(email);
            return;
        } else {
            return; // Cancelled
        }
    }

// Standard Volunteer Logic
    if (!await UiModal.confirm("Confirm duty?")) return;

    window._isVolunteering = true;
    try {
        slot.assigned.push(email);
        updateAssignmentMeta(slot, email, 'VOLUNTEER');
        const me = staffData.find(s => s.email === email);
        if (me) me.dutiesAssigned = (me.dutiesAssigned || 0) + 1;

        // ✅ LOG the volunteering action so it appears in Activity Feed
        await logActivity("Volunteered", `${getNameFromEmail(email)} volunteered for duty on ${key}.`);

        await syncSlotsToCloud(key); // FIX: Ensure state syncs authoritatively
        await syncStaffToCloud();
        window.closeModal('day-detail-modal');
        if (typeof renderStaffCalendar === 'function') renderStaffCalendar(email);
    } catch (e) {
        await UiModal.alert("Volunteering failed: " + e.message);
    } finally {
        window._isVolunteering = false;
    }
}

// ==========================================
// 📧 GRAPHICAL EXCHANGE EMAIL TEMPLATES
// ==========================================

function generateExchangeSellerEmail(seller, buyer, key) {
    const college = (typeof currentCollegeName !== 'undefined' && currentCollegeName ? currentCollegeName : localStorage.getItem('examCollegeName')) || "GOVT. VICTORIA COLLEGE, PALAKKAD";
    const [dateStr, rawTimeStr] = key.split(' | ');
    const timeStr = rawTimeStr ? rawTimeStr.trim() : "";
    let session = "FN";
    const tUpper = timeStr.toUpperCase();
    if (tUpper.includes("PM") || tUpper.startsWith("12:") || tUpper.startsWith("12.")) {
        session = "AN";
    }
    let dayStr = "";
    if (dateStr) {
        const parts = dateStr.split('.');
        if (parts.length === 3) {
            const dObj = new Date(parseInt(parts[2]), parseInt(parts[1]) - 1, parseInt(parts[0]));
            dayStr = dObj.toLocaleDateString('en-US', { weekday: 'short' });
        }
    }
    const buyerDeptStr = buyer && buyer.dept ? ` (${buyer.dept})` : "";

    return `
    <div style="font-family:Arial,Helvetica,sans-serif;color:#1f2937;max-width:600px;border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;margin:0 auto;box-shadow:0 4px 6px -1px rgba(0,0,0,0.05);">
        <div style="background:#4f46e5;color:white;padding:24px 20px;text-align:center;">
            <img src="https://examflow-india.web.app/CollegeLogo.png" alt="Logo" style="height:50px;width:auto;margin-bottom:6px;display:inline-block;">
            <h2 style="margin:0;font-size:18px;text-transform:uppercase;letter-spacing:0.5px;color:#ffffff;">${college}</h2>
            <p style="margin:5px 0 0;font-size:13px;color:#e0e7ff;opacity:0.95;">Invigilation Duty Exchange • Relieved Confirmation</p>
        </div>
        <div style="padding:24px;background:#ffffff;">
            <p style="font-size:15px;margin:0 0 16px;color:#111827;">Dear <b>${seller.name}</b>,</p>
            <div style="background:#ecfdf5;border:1px solid #a7f3d0;border-left:4px solid #10b981;border-radius:8px;padding:14px 16px;margin-bottom:20px;">
                <p style="margin:0;font-size:14px;font-weight:bold;color:#065f46;">✅ Duty Exchange Accepted</p>
                <p style="margin:6px 0 0;font-size:13px;color:#047857;line-height:1.5;">
                    Good news! Your request to exchange the invigilation duty has been accepted by <b>${buyer.name}</b>${buyerDeptStr}.
                    You have been <b>officially relieved</b> of this duty assignment.
                </p>
            </div>
            <table style="width:100%;border-collapse:collapse;margin:18px 0;background:#f9fafb;border-radius:8px;overflow:hidden;border:1px solid #e5e7eb;">
                <thead>
                    <tr style="background:#eef2ff;text-align:left;">
                        <th style="padding:10px 14px;border:1px solid #e5e7eb;font-size:11px;color:#4338ca;text-transform:uppercase;">EXCHANGED DATE</th>
                        <th style="padding:10px 14px;border:1px solid #e5e7eb;font-size:11px;color:#4338ca;text-transform:uppercase;">SESSION &amp; TIME</th>
                        <th style="padding:10px 14px;border:1px solid #e5e7eb;font-size:11px;color:#4338ca;text-transform:uppercase;">ACCEPTED BY</th>
                    </tr>
                </thead>
                <tbody>
                    <tr>
                        <td style="padding:12px 14px;border:1px solid #e5e7eb;font-size:14px;font-weight:bold;color:#1f2937;">
                            ${dateStr}<br><span style="font-size:12px;font-weight:normal;color:#6b7280;">${dayStr}</span>
                        </td>
                        <td style="padding:12px 14px;border:1px solid #e5e7eb;font-size:14px;color:#1f2937;">
                            <b>${session}</b><br><span style="font-size:12px;color:#6b7280;">${timeStr}</span>
                        </td>
                        <td style="padding:12px 14px;border:1px solid #e5e7eb;font-size:14px;color:#111827;">
                            <span style="font-weight:bold;color:#4338ca;">${buyer.name}</span><br><span style="font-size:11px;color:#6b7280;">${buyer.dept || 'Faculty'}</span>
                        </td>
                    </tr>
                </tbody>
            </table>
            <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:12px 14px;margin-top:16px;font-size:12.5px;color:#475569;line-height:1.5;">
                <strong style="color:#0f172a;">ℹ️ Record Updated:</strong>
                <p style="margin:4px 0 0;">This slot has been removed from your active schedule in the Invigilation Portal and your pending duty quota has been adjusted automatically.</p>
            </div>
            <p style="font-size:12px;color:#94a3b8;margin:22px 0 0;border-top:1px solid #f1f5f9;padding-top:14px;text-align:center;">
                <em>Automated Exam Cell Notification • ExamFlow Invigilation System</em>
            </p>
        </div>
    </div>`;
}

function generateExchangeBuyerEmail(seller, buyer, key) {
    const college = (typeof currentCollegeName !== 'undefined' && currentCollegeName ? currentCollegeName : localStorage.getItem('examCollegeName')) || "GOVT. VICTORIA COLLEGE, PALAKKAD";
    const [dateStr, rawTimeStr] = key.split(' | ');
    const timeStr = rawTimeStr ? rawTimeStr.trim() : "";
    let session = "FN";
    let reportTime = "09:30 AM";
    const tUpper = timeStr.toUpperCase();
    if (tUpper.includes("PM") || tUpper.startsWith("12:") || tUpper.startsWith("12.")) {
        session = "AN";
        reportTime = "01:30 PM";
    }
    if (typeof window.calculateReportTime === "function" && timeStr) {
        reportTime = window.calculateReportTime(timeStr);
    }
    let dayStr = "";
    if (dateStr) {
        const parts = dateStr.split('.');
        if (parts.length === 3) {
            const dObj = new Date(parseInt(parts[2]), parseInt(parts[1]) - 1, parseInt(parts[0]));
            dayStr = dObj.toLocaleDateString('en-US', { weekday: 'short' });
        }
    }
    const sellerDeptStr = seller && seller.dept ? ` (${seller.dept})` : "";

            const dForCal = {
                date: dateStr,
                day: dayStr,
                session: session,
                time: timeStr
            };
            const gcalUrl = (typeof window.createGoogleCalendarDutyLink === 'function')
                ? window.createGoogleCalendarDutyLink(dForCal, college)
                : 'https://calendar.google.com/calendar/render';

            return `
    <div style="font-family:Arial,Helvetica,sans-serif;color:#1f2937;max-width:600px;border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;margin:0 auto;box-shadow:0 4px 6px -1px rgba(0,0,0,0.05);">
        <div style="background:#4f46e5;color:white;padding:24px 20px;text-align:center;">
            <img src="https://examflow-india.web.app/CollegeLogo.png" alt="Logo" style="height:50px;width:auto;margin-bottom:6px;display:inline-block;">
            <h2 style="margin:0;font-size:18px;text-transform:uppercase;letter-spacing:0.5px;color:#ffffff;">${college}</h2>
            <p style="margin:5px 0 0;font-size:13px;color:#e0e7ff;opacity:0.95;">Invigilation Duty • Assignment Confirmation</p>
        </div>
        <div style="padding:24px;background:#ffffff;">
            <p style="font-size:15px;margin:0 0 16px;color:#111827;">Dear <b>${buyer.name}</b>,</p>
            <div style="background:#eff6ff;border:1px solid #bfdbfe;border-left:4px solid #3b82f6;border-radius:8px;padding:14px 16px;margin-bottom:20px;">
                <p style="margin:0;font-size:14px;font-weight:bold;color:#1e40af;">📋 Invigilation Duty Assigned</p>
                <p style="margin:6px 0 0;font-size:13px;color:#1d4ed8;line-height:1.5;">
                    Thank you! You have accepted the invigilation duty previously assigned to <b>${seller.name}</b>${sellerDeptStr}.
                    This duty has been added to your official schedule.
                </p>
            </div>
            <table style="width:100%;border-collapse:collapse;margin:18px 0;background:#f9fafb;border-radius:8px;overflow:hidden;border:1px solid #e5e7eb;">
                <thead>
                    <tr style="background:#eef2ff;text-align:left;">
                        <th style="padding:10px 14px;border:1px solid #e5e7eb;font-size:11px;color:#4338ca;text-transform:uppercase;">DUTY DATE</th>
                        <th style="padding:10px 14px;border:1px solid #e5e7eb;font-size:11px;color:#4338ca;text-transform:uppercase;">SESSION &amp; TIME</th>
                        <th style="padding:10px 14px;border:1px solid #e5e7eb;font-size:11px;color:#4338ca;text-transform:uppercase;">REPORT BY</th>
                        <th style="padding:10px 14px;border:1px solid #e5e7eb;font-size:11px;color:#4338ca;text-transform:uppercase;text-align:center;">CALENDAR</th>
                    </tr>
                </thead>
                <tbody>
                    <tr>
                        <td style="padding:12px 14px;border:1px solid #e5e7eb;font-size:14px;font-weight:bold;color:#1f2937;">
                            ${dateStr}<br><span style="font-size:12px;font-weight:normal;color:#6b7280;">${dayStr}</span>
                        </td>
                        <td style="padding:12px 14px;border:1px solid #e5e7eb;font-size:14px;color:#1f2937;">
                            <b>${session}</b><br><span style="font-size:12px;color:#6b7280;">${timeStr}</span>
                        </td>
                        <td style="padding:12px 14px;border:1px solid #e5e7eb;font-size:14px;color:#047857;">
                            <span style="font-weight:bold;color:#047857;">${reportTime}</span><br><span style="font-size:11px;color:#6b7280;">(30 mins before)</span>
                        </td>
                        <td style="padding:12px 14px;border:1px solid #e5e7eb;text-align:center;">
                            <a href="${gcalUrl}" target="_blank" style="display:inline-block;background-color:#4f46e5;color:#ffffff !important;padding:7px 12px;border-radius:5px;font-size:11px;font-weight:bold;text-decoration:none;white-space:nowrap;">
                                📅 + Google Cal
                            </a>
                        </td>
                    </tr>
                </tbody>
            </table>
            <div style="background:#fff1f2;border-left:4px solid #f43f5e;border-radius:8px;padding:14px 16px;margin-top:18px;font-size:13px;color:#881337;">
                <strong>⚠️ Important Instructions:</strong>
                <ul style="margin:6px 0 0 20px;padding:0;line-height:1.5;">
                    <li>Please report to the Exam Cell at least <strong>30 minutes</strong> before the session start time.</li>
                    <li>Mobile phones must strictly be maintained in silent mode inside the exam halls.</li>
                </ul>
            </div>
            <p style="font-size:12px;color:#94a3b8;margin:22px 0 0;border-top:1px solid #f1f5f9;padding-top:14px;text-align:center;">
                <em>Automated Exam Cell Notification • ExamFlow Invigilation System</em>
            </p>
        </div>
    </div>`;
}

// Export to window for console/external testing
window.generateExchangeSellerEmail = generateExchangeSellerEmail;
window.generateExchangeBuyerEmail = generateExchangeBuyerEmail;

window.triggerTestExchangeEmails = async function (testEmail = "sureshmagnolia@gmail.com", key = "09.11.2026 | 02:00 PM") {
    const scriptUrl = googleScriptUrl || localStorage.getItem('invigGoogleScriptUrl') || document.getElementById('google-script-url')?.value;
    if (!scriptUrl) {
        alert("⚠️ Google Apps Script URL not configured.");
        return console.error("No script URL found.");
    }
    const seller = { name: "Dr. Suresh (Exchanger)", email: testEmail, dept: "Botany" };
    const buyer = { name: "Dr. Suresh (Acceptor)", email: testEmail, dept: "Exam Cell" };

    console.log("📨 [1/2] Sending Exchanger (Relieved) email to " + testEmail + " via system template...");
    await fetch(scriptUrl, {
        method: "POST",
        mode: "no-cors",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            to: testEmail,
            subject: `Duty Exchange Accepted: ${key}`,
            body: generateExchangeSellerEmail(seller, buyer, key)
        })
    }).catch(e => console.error("Seller test email failed", e));

    console.log("📨 [2/2] Sending Acceptor (Assigned) email to " + testEmail + " via system template...");
    await fetch(scriptUrl, {
        method: "POST",
        mode: "no-cors",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            to: testEmail,
            subject: `Duty Assignment Confirmation: ${key} (Exchanged)`,
            body: generateExchangeBuyerEmail(seller, buyer, key)
        })
    }).catch(e => console.error("Buyer test email failed", e));

    console.log("%c🎉 Done! Both exchange emails sent to " + testEmail, "color:#10b981;font-weight:bold;font-size:13px;");
};

window.triggerTestDutyReminderEmail = async function (testEmail = "sureshmagnolia@gmail.com", dateStr = "10.11.2026") {
    const scriptUrl = googleScriptUrl || localStorage.getItem('invigGoogleScriptUrl') || document.getElementById('google-script-url')?.value;
    if (!scriptUrl) {
        alert("⚠️ Google Apps Script URL not configured.");
        return console.error("No script URL found.");
    }
    const duties = [
        { date: dateStr, day: "Tuesday", session: "FN", time: "09:30 AM" }
    ];
    const htmlBody = window.generateProfessionalEmail("Dr. Suresh (Faculty Preview)", duties, "Exam Duty Tomorrow (Reminder)");
    console.log("📨 Sending Previous-Day Alert Test Email to " + testEmail + "...");
    await fetch(scriptUrl, {
        method: "POST",
        mode: "no-cors",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            to: testEmail,
            subject: `[TEST] Reminder: Exam Duty Tomorrow (${dateStr})`,
            body: htmlBody
        })
    });
    console.log("%c🎉 Test Previous-Day Alert Email sent to " + testEmail, "color:#10b981;font-weight:bold;font-size:13px;");
};

window.triggerTestWeeklyScheduleEmail = async function (testEmail = "sureshmagnolia@gmail.com") {
    const scriptUrl = googleScriptUrl || localStorage.getItem('invigGoogleScriptUrl') || document.getElementById('google-script-url')?.value;
    if (!scriptUrl) {
        alert("⚠️ Google Apps Script URL not configured.");
        return console.error("No script URL found.");
    }
    const duties = [
        { date: "15.11.2026", day: "Monday", session: "FN", time: "09:30 AM" },
        { date: "18.11.2026", day: "Thursday", session: "AN", time: "01:30 PM" }
    ];
    const htmlBody = window.generateHtmlEmailBody("Dr. Suresh (Faculty Preview)", duties);
    console.log("📨 Sending Weekly Duty Schedule Test Email to " + testEmail + "...");
    await fetch(scriptUrl, {
        method: "POST",
        mode: "no-cors",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            to: testEmail,
            subject: `[TEST] Exam Duty Assignment - Week Schedule`,
            body: htmlBody
        })
    });
    console.log("%c🎉 Test Weekly Schedule Email sent to " + testEmail, "color:#10b981;font-weight:bold;font-size:13px;");
};

async function acceptExchange(key, buyerEmail, sellerEmail) {
    // 🛡️ DOUBLE-CLICK PROTECTION
    if (window._isAcceptingExchange) return;

    const slot = invigilationSlots[key];
    const sellerName = getNameFromEmail(sellerEmail);

    // --- NEW: ADMIN LOCK CHECK ---
    if (slot.isAdminLocked) {
        return await UiModal.alert("🛡️ Market Suspended.\n\nThe Admin has locked this slot for manual assignment. Exchanges cannot be processed right now.");
    }

    // 🛡️ GATE 1: Initial Session Details Review
    const firstConfirm = await UiModal.confirm(
        `📋 Accept Invigilation Duty?\n\n` +
        `• Session: ${key}\n` +
        `• Releasing Faculty: ${sellerName}\n\n` +
        `Do you want to proceed with accepting this duty?`
    );
    if (!firstConfirm) return;

    // 🛡️ GATE 2: Explicit Second Confirmation (Accidental Tap Protection)
    const secondConfirm = await UiModal.confirm(
        `⚠️ FINAL CONFIRMATION REQUIRED\n\n` +
        `You are officially taking over this examination duty on ${key}.\n\n` +
        `Once accepted, this duty will be bound to your account and recorded in your official attendance record.\n\n` +
        `Are you absolutely sure you want to confirm?`
    );
    if (!secondConfirm) return;

      // 1. Validation (🛡️ Anti-Ghosting Shield)
      if (!slot.assigned.includes(sellerEmail)) {
          // Seller was removed by admin or already swapped.
          // Force cleanup of the stale request.
          if (slot.exchangeRequests) {
              slot.exchangeRequests = slot.exchangeRequests.filter(e => e !== sellerEmail);
              await syncSlotsToCloud(key); // <--- ADD 'key' HERE
          }
          await UiModal.alert("⚠️ This exchange is no longer valid. The original owner is no longer assigned to this duty.");
          if (typeof renderExchangeMarket === 'function') renderExchangeMarket(buyerEmail);
          return;
      }

    window._isAcceptingExchange = true;
    try {
        // 2. Perform Swap
        slot.assigned = slot.assigned.filter(e => e !== sellerEmail);
        slot.exchangeRequests = slot.exchangeRequests.filter(e => e !== sellerEmail);
        slot.assigned.push(buyerEmail);
        updateAssignmentMeta(slot, buyerEmail, 'EXCHANGE');

        // 3. Update Stats
        const seller = staffData.find(s => s.email === sellerEmail);
        const buyer = staffData.find(s => s.email === buyerEmail);

        if (seller && seller.dutiesAssigned > 0) seller.dutiesAssigned--;
        if (buyer) buyer.dutiesAssigned = (buyer.dutiesAssigned || 0) + 1;

        // 4. LOGGING
        await logActivity("Exchange Accepted", `${getNameFromEmail(buyerEmail)} took duty ${key} from ${getNameFromEmail(sellerEmail)}.`);

        // --- GRAPHICAL NOTIFICATION EMAILS (TO BOTH SELLER & BUYER) ---
        if (googleScriptUrl) {
            // 1. Notify Exchanger (Seller): Officially Relieved Confirmation
            if (seller && seller.email) {
                const sellerSubject = `Duty Exchange Accepted: ${key}`;
                const sellerBody = generateExchangeSellerEmail(seller, buyer, key);
                fetch(googleScriptUrl, {
                    method: "POST",
                    mode: "no-cors",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ to: seller.email, subject: sellerSubject, body: sellerBody })
                }).catch(e => console.error("Seller exchange email failed", e));
            }

            // 2. Notify Acceptor (Buyer): Duty Assignment Confirmation
            if (buyer && buyer.email) {
                const buyerSubject = `Duty Assignment Confirmation: ${key} (Exchanged)`;
                const buyerBody = generateExchangeBuyerEmail(seller, buyer, key);
                fetch(googleScriptUrl, {
                    method: "POST",
                    mode: "no-cors",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ to: buyer.email, subject: buyerSubject, body: buyerBody })
                }).catch(e => console.error("Buyer exchange email failed", e));
            }
        }

            // 5. Sync
            await syncSlotsToCloud(key);
            await syncStaffToCloud();

            await UiModal.alert(`Success! You have accepted the duty from ${sellerName}.`);

            window.closeModal('day-detail-modal');
            renderStaffCalendar(buyerEmail);
            renderExchangeMarket(buyerEmail);
            initStaffDashboard(buyer);
        } catch (e) {
            await UiModal.alert("Exchange failed: " + e.message);
        } finally {
            window._isAcceptingExchange = false;
        }
}

window.postForExchange = async function (key, email) {
    // 🛡️ DOUBLE-CLICK PROTECTION
    if (window._isPostingExchange) return;

    const slot = invigilationSlots[key];

    if (slot.isAdminLocked) {
        return await UiModal.alert("🛡️ Action Denied.\n\nThe Admin is currently finalizing assignments for this slot. New exchange requests are disabled.");
    }

    if (!slot.isLocked) {
        const meta = slot.assignmentMeta?.[email] || {};
        const isAdminPosted = (meta.source === 'ADMIN' || meta.source === 'Admin' || meta.source === 'AUTO');
        
        if (!isAdminPosted) {
            await UiModal.alert("⚠️ Action Denied.\n\nThis slot is currently OPEN (Unlocked). Use 'Cancel Duty' if you cannot attend.");
            return;
        }
    }

    if (!await UiModal.confirm("Post this duty for exchange?\n\nNOTE: You remain responsible until someone else accepts it.")) return;

    window._isPostingExchange = true;
    try {
        if (!slot.exchangeRequests) slot.exchangeRequests = [];

        if (!slot.exchangeRequests.includes(email)) {
            slot.exchangeRequests.push(email);
            await logActivity("Exchange Posted", `${getNameFromEmail(email)} posted ${key} for exchange.`);

            try {
                renderStaffCalendar(email);
                if (typeof renderExchangeMarket === "function") renderExchangeMarket(email);
                if (typeof renderStaffUpcomingSummary === "function") renderStaffUpcomingSummary(email);
                window.closeModal('day-detail-modal');
            } catch (e) { }

            await syncSlotsToCloud(key);
        }
    } catch (e) {
        await UiModal.alert("Error posting exchange: " + e.message);
    } finally {
        window._isPostingExchange = false;
    }
}
window.withdrawExchange = async function (key, email) {
    // 🛡️ DOUBLE-CLICK PROTECTION
    if (window._isWithdrawingExchange) return;

    const slot = invigilationSlots[key];

    if (slot.isAdminLocked) {
        return await UiModal.alert("🛡️ Action Denied.\n\nThe Admin is currently finalizing assignments for this slot. Withdrawal is disabled to prevent roster changes.");
    }

    if (!await UiModal.confirm("Are you sure you want to withdraw this request and keep the duty?")) return;

    window._isWithdrawingExchange = true;
    try {
        if (slot.exchangeRequests) {
            slot.exchangeRequests = slot.exchangeRequests.filter(e => e !== email);
            await logActivity("Exchange Withdrawn", `${getNameFromEmail(email)} withdrew request for ${key}.`);

            try {
                renderStaffCalendar(email);
                if (typeof renderExchangeMarket === "function") renderExchangeMarket(email);
                window.closeModal('day-detail-modal');
            } catch (e) { console.error("UI Update Error:", e); }

            await syncSlotsToCloud(key);
        }
    } catch (e) {
        await UiModal.alert("Error withdrawing exchange: " + e.message);
    } finally {
        window._isWithdrawingExchange = false;
    }
}

// --- EXPOSE DUTY FUNCTIONS TO WINDOW FOR HTML ONCLICK ---
window.volunteer = volunteer;
window.acceptExchange = acceptExchange;
window.postForExchange = postForExchange;
window.withdrawExchange = withdrawExchange;

// --- DEPARTMENT MANAGEMENT FUNCTIONS ---

function populateDepartmentSelect() {
    const select = document.getElementById('stf-dept');
    if (!select) return;

    // Convert & Sort
    const cleanDepts = departmentsConfig.map(d => (typeof d === 'string') ? { name: d, email: "" } : d);
    cleanDepts.sort((a, b) => a.name.localeCompare(b.name));

    select.innerHTML = `<option value="">Select Department...</option>` +
        cleanDepts.map(d => `<option value="${d.name}">${d.name}</option>`).join('');
}

function renderDepartmentsList() {
    const container = document.getElementById('dept-list-container');
    if (!container) return;

    container.innerHTML = '';
    const cleanDepts = departmentsConfig.map(d => (typeof d === 'string') ? { name: d, email: "" } : d);
    cleanDepts.sort((a, b) => a.name.localeCompare(b.name));

    cleanDepts.forEach(dept => {
        // Only show buttons if NOT locked
        const actionBtns = isDeptLocked ? '' : `
            <div class="flex items-center gap-1 ml-2">
                <button onclick="editDepartment('${dept.name}')" class="text-blue-400 hover:text-blue-600 font-bold px-1" title="Edit Email">✏️</button>
                <button onclick="deleteDepartment('${dept.name}')" class="text-red-400 hover:text-red-600 font-bold px-1">&times;</button>
            </div>
        `;

        const emailDisplay = dept.email ? `<span class="text-[9px] text-gray-400 ml-1 italic">&lt;${dept.email}&gt;</span>` : "";

        container.innerHTML += `
            <div class="flex items-center justify-between bg-white px-2 py-1.5 rounded text-xs border border-gray-100 shadow-sm">
                <div class="flex items-center truncate">
                    <span class="font-bold text-gray-700">${dept.name}</span>
                    ${emailDisplay}
                </div>
                ${actionBtns}
            </div>`;
    });
}
window.editDepartment = function (name) {
    const dept = departmentsConfig.find(d => (typeof d === 'object' ? d.name : d) === name);
    const email = (typeof dept === 'object') ? (dept.email || "") : "";

    // Populate and Open Modal
    document.getElementById('edit-dept-name').value = name;
    document.getElementById('edit-dept-email').value = email;
    window.openModal('dept-edit-modal');
};

window.saveDepartmentEdit = function() {
    const name = document.getElementById('edit-dept-name').value;
    const email = document.getElementById('edit-dept-email').value.trim();

    // 🛡️ Email Validation Lock
    if (email !== "" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return UiModal.alert("❌ Invalid Email Format. Please enter a valid email (e.g., hod@college.com)");
    }

    // Update Config
    departmentsConfig = departmentsConfig.map(d => {
        const dName = (typeof d === 'object') ? d.name : d;
        if (dName === name) return { name: dName, email: email };
        return d;
    });

    logActivity("Department Updated", `Edited email for ${name} via professional modal.`);
    closeModal('dept-edit-modal');
    renderDepartmentsList();
    
    // Sync to Cloud
    if (typeof syncDataToCloud === 'function') syncDataToCloud('settings');
};



window.addNewDepartment = function () {
    const nameInput = document.getElementById('new-dept-name');
    const emailInput = document.getElementById('new-dept-email');

    const name = nameInput.value.trim();
    const email = emailInput.value.trim();

    if (!name) return UiModal.alert("Enter department name");
    // Email Validation Lock
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return UiModal.alert("❌ Invalid Email Format. Please enter a valid email address.");
    }

    // Convert legacy strings if present
    departmentsConfig = departmentsConfig.map(d => (typeof d === 'string') ? { name: d, email: "" } : d);

    if (departmentsConfig.some(d => d.name.toLowerCase() === name.toLowerCase())) {
        return UiModal.alert("Department already exists");
    }

    departmentsConfig.push({ name: name, email: email });
    logActivity("Department Added", `Admin added new department: ${name}.`);
    renderDepartmentsList();

    nameInput.value = '';
    emailInput.value = '';
}

window.deleteDepartment = async function (name) {
    if (await UiModal.confirm(`Delete department "${name}"?`)) {
        departmentsConfig = departmentsConfig.map(d => (typeof d === 'string') ? { name: d, email: "" } : d);
        departmentsConfig = departmentsConfig.filter(d => d.name !== name);
        logActivity("Department Deleted", `Admin deleted department: ${name}.`);
        renderDepartmentsList();
    }
}
window.toggleRoleLock = function () {
    isRoleLocked = !isRoleLocked;
    renderRolesList(); // Re-render list
    toggleInputVisibility('role-input-row', isRoleLocked); // Hide/Show Inputs
    updateLockIcon('role-lock-btn', isRoleLocked); // Update Icon
}

window.toggleDeptLock = function () {
    isDeptLocked = !isDeptLocked;
    renderDepartmentsList();
    toggleInputVisibility('dept-input-row', isDeptLocked);
    updateLockIcon('dept-lock-btn', isDeptLocked);
}

function toggleInputVisibility(id, isLocked) {
    const el = document.getElementById(id);
    if (el) isLocked ? el.classList.add('hidden') : el.classList.remove('hidden');
}

function updateLockIcon(btnId, isLocked) {
    const btn = document.getElementById(btnId);
    if (btn) btn.textContent = isLocked ? "🔒 Locked" : "🔓 Editing";
    if (btn) btn.className = isLocked
        ? "text-[10px] bg-gray-100 text-gray-500 px-2 py-0.5 rounded border border-gray-200 hover:bg-gray-200 transition"
        : "text-[10px] bg-red-50 text-red-600 px-2 py-0.5 rounded border border-red-200 hover:bg-red-100 transition font-bold";
}
window.toggleWeekLock = async function (monthStr, weekNum, lockState) {
    if (!await UiModal.confirm(`${lockState ? '🔒 Lock' : '🔓 Unlock'} all slots in ${monthStr} - Week ${weekNum}?`)) return;

    let changed = false;
    Object.keys(invigilationSlots).forEach(key => {
        const date = parseDate(key);
        const mStr = date.toLocaleString('default', { month: 'long', year: 'numeric' });
        const wNum = getWeekOfMonth(date);

        // Check if slot belongs to the target Week & Month
        if (mStr === monthStr && wNum === weekNum) {
            // Only update if state is different
            if (invigilationSlots[key].isLocked !== lockState) {
                invigilationSlots[key].isLocked = lockState;
                changed = true;
            }
        }
    });

    if (changed) {
        logActivity("Weekly Lock Toggle", `Admin ${lockState ? 'LOCKED' : 'UNLOCKED'} all slots for ${monthStr} Week ${weekNum}.`);
        await syncSlotsToCloud("FORCE_OVERWRITE"); // FIX: Batch lock must stick
        renderSlotsGridAdmin();
        await UiModal.alert(`Week ${weekNum} has been ${lockState ? 'LOCKED' : 'UNLOCKED'}.`);
    } else {
        await UiModal.alert("No slots needed updating in this week.");
    }
}
window.printSessionReport = function (key) {
    const slot = invigilationSlots[key];
    if (!slot) return UiModal.alert("Error: Slot not found.");

    const [datePart, timePart] = key.split(' | ');
    const collegeName = collegeData.examCollegeName || "College Name";
    const sessionName = (timePart.includes("AM") || timePart.startsWith("09") || timePart.startsWith("10")) ? "FORENOON SESSION" : "AFTERNOON SESSION";

    // 1. Exam Name
    let examName = slot.examName;
    if (!examName && typeof window.getExamName === "function") {
        examName = window.getExamName(datePart, timePart, "Regular");
    }
    if (!examName) examName = "University Examinations";

    // 2. CALCULATE ROWS (The 1:1 Math)
    // Candidates need 1:30, Scribes need 1:1
    const scribes = slot.scribeCount || 0;
    const totalStudents = slot.studentCount || 0;
    const regularStudents = Math.max(0, totalStudents - scribes);

    const regularInvigs = Math.ceil(regularStudents / 30);
    const scribeInvigs = scribes; // 1:1 Ratio
    const theoreticalNeed = regularInvigs + scribeInvigs;

    // Ensure we have enough rows for:
    // A. Already assigned staff
    // B. The theoretical 1:1 requirement
    // C. Minimum of 20 (for standard A4)
    const totalRowsToPrint = Math.max(slot.assigned.length + 3, theoreticalNeed + 2, 20);

    // 3. Generate Rows
    let rowsHtml = "";

    // A. Assigned Staff
    slot.assigned.forEach((email, index) => {
        const staff = staffData.find(s => s.email === email) || { name: getNameFromEmail(email), dept: "" };
        rowsHtml += `
            <tr>
                <td style="text-align:center;">${index + 1}</td>
                <td>${staff.name}</td>
                <td>${staff.dept}</td>
                <td></td> <td></td> <td></td> <td></td> <td></td> <td></td>
            </tr>
        `;
    });

    // B. Blank Rows
    for (let i = slot.assigned.length; i < totalRowsToPrint; i++) {
        rowsHtml += `
            <tr>
                <td style="text-align:center;">${i + 1}</td>
                <td></td> <td></td> <td></td> <td></td> <td></td> <td></td> <td></td> <td></td>
            </tr>
        `;
    }

    // 4. Print
    const printWindow = window.open('', '_blank');
    printWindow.document.write(`
        <html>
        <head>
            <title>Invigilation Report - ${datePart}</title>
            <style>
                @page { size: A4 portrait; margin: 15mm; }
                body { font-family: 'Times New Roman', serif; margin: 0; padding: 0; }
                .header { text-align: center; margin-bottom: 20px; }
                .header h1 { margin: 0; font-size: 18px; text-transform: uppercase; }
                .header h2 { margin: 5px 0; font-size: 14px; font-weight: bold; }
                .meta { display: flex; justify-content: space-between; font-size: 14px; margin-bottom: 15px; font-weight: bold; }
                table { width: 100%; border-collapse: collapse; font-size: 12px; }
                th, td { border: 1px solid black; padding: 8px 4px; }
                th { background-color: #f0f0f0; }
                .footer { margin-top: 50px; display: flex; justify-content: space-between; font-size: 14px; }
                .footer div { text-align: center; width: 40%; border-top: 1px solid black; padding-top: 5px; }
            </style>
        </head>
        <body>
            <div class="header">
                <h1>${collegeName}</h1>
                <h2>Invigilation Duty List</h2>
                <h2 style="text-transform: uppercase; margin-top:5px;">${examName}</h2>
            </div>
            
            <div class="meta">
                <span>Date: ${datePart}</span>
                <span>Session: ${sessionName} (${timePart})</span>
            </div>

            <table>
                <thead>
                    <tr>
                        <th style="width: 30px;">Sl</th>
                        <th style="width: 150px;">Name of Invigilator</th>
                        <th style="width: 80px;">Dept</th>
                        <th style="width: 50px;">RNBB</th>
                        <th style="width: 50px;">Asgd<br>Script</th>
                        <th style="width: 50px;">Used<br>Script</th>
                        <th style="width: 50px;">Retd<br>Script</th>
                        <th>Remarks</th>
                        <th style="width: 80px;"></th>
                    </tr>
                </thead>
                <tbody>
                    ${rowsHtml}
                </tbody>
            </table>

            <div class="footer">
                <div>Senior Assistant Superintendent</div>
                <div>Chief Superintendent</div>
            </div>
        </body>
        </html>
    `);
    printWindow.document.close();
    printWindow.print();
}




function renderAdminTodayStats() {
    const container = document.getElementById('admin-today-container');
    if (!container) return;

    // 1. Calculate Dates
    const today = new Date();
    const dd = String(today.getDate()).padStart(2, '0');
    const mm = String(today.getMonth() + 1).padStart(2, '0');
    const yyyy = today.getFullYear();
    const todayStr = `${dd}.${mm}.${yyyy}`;

    const tomorrow = new Date(today);
    tomorrow.setDate(today.getDate() + 1);
    const ddT = String(tomorrow.getDate()).padStart(2, '0');
    const mmT = String(tomorrow.getMonth() + 1).padStart(2, '0');
    const yyyyT = tomorrow.getFullYear();
    const tomorrowStr = `${ddT}.${mmT}.${yyyyT}`;

    // 2. Find Sessions
    const todaySessions = Object.keys(invigilationSlots).filter(k => k.startsWith(todayStr));
    const tomorrowSessions = Object.keys(invigilationSlots).filter(k => k.startsWith(tomorrowStr));

    // 3. Hide if empty
    if (todaySessions.length === 0 && tomorrowSessions.length === 0) {
        container.classList.add('hidden');
        container.innerHTML = '';
        return;
    }

    container.classList.remove('hidden');
    container.innerHTML = '';

    // --- PART 1: TODAY'S EXAMS (View & Bulk SMS) ---
    if (todaySessions.length > 0) {
        todaySessions.sort();
        let buttonsHtml = '';
        todaySessions.forEach(key => {
            const timePart = key.split(' | ')[1];

            // Grouped Container for Time + Buttons
            buttonsHtml += `
                <div class="flex items-center gap-2 bg-white/10 p-1.5 rounded-lg border border-white/20 w-full sm:w-auto justify-between sm:justify-start">
                    <span class="text-white text-xs font-bold mr-1 ml-1 whitespace-nowrap">${timePart}</span>
                    
                    <div class="flex gap-2">
                        <button onclick="openDashboardInvigModal('${key}')" class="bg-white text-indigo-700 hover:bg-indigo-50 font-bold py-1.5 px-3 rounded shadow-sm text-xs flex items-center gap-1 transition" title="View Staff List">
                            <svg xmlns="http://www.w3.org/2000/svg" class="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" /><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" /></svg>
                            View
                        </button>
                        
                        <button onclick="sendSessionSMS('${key}')" class="bg-green-500 hover:bg-green-600 text-white font-bold py-1.5 px-3 rounded shadow-sm text-xs flex items-center gap-1 transition" title="Send Bulk SMS">
                            <svg xmlns="http://www.w3.org/2000/svg" class="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 5v-5z" /></svg>
                            SMS
                        </button>
                    </div>
                </div>
            `;
        });

        container.innerHTML += `
            <div class="bg-gradient-to-r from-indigo-600 to-blue-600 rounded-lg shadow-md p-4 text-white mb-4">
                <div class="flex flex-col md:flex-row justify-between items-center gap-4">
                    <div class="flex items-center gap-3">
                        <div class="bg-white/20 p-2 rounded-full backdrop-blur-sm">
                            <svg class="w-6 h-6 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-3 7h3m-3 4h3m-6-4h.01M9 16h.01" /></svg>
                        </div>
                        <div>
                            <h2 class="text-lg font-bold leading-tight">Exams Today (${todayStr})</h2>
                            <p class="text-indigo-100 text-xs font-medium">${todaySessions.length} Session(s) Active</p>
                        </div>
                    </div>
                    <div class="flex flex-wrap gap-2 justify-center md:justify-end w-full md:w-auto">
                        ${buttonsHtml}
                    </div>
                </div>
            </div>
        `;
    }

    // --- PART 2: TOMORROW'S EXAMS (Unchanged) ---
    if (tomorrowSessions.length > 0) {
        tomorrowSessions.sort();
        let buttonsHtml = '';
        tomorrowSessions.forEach(key => {
            const timePart = key.split(' | ')[1];
            buttonsHtml += `
                <div class="flex items-center gap-2 bg-white/10 p-2 rounded-lg border border-white/20">
                    <span class="text-white text-sm font-bold mr-1">${timePart}</span>
                    <button onclick="openSlotReminderModal('${key}')" class="bg-white text-orange-700 hover:bg-orange-50 font-bold py-1.5 px-3 rounded shadow-sm text-xs flex items-center gap-1 transition">Notify</button>
                    <button onclick="printDutyNotification('${key}')" class="bg-blue-600 text-white hover:bg-blue-700 font-bold py-1.5 px-3 rounded shadow-sm text-xs flex items-center gap-1 transition">PDF</button>
                </div>
            `;
        });

        container.innerHTML += `
            <div class="bg-gradient-to-r from-orange-500 to-red-500 rounded-lg shadow-md p-4 text-white">
                <div class="flex flex-col md:flex-row justify-between items-center gap-4">
                    <div class="flex items-center gap-3">
                        <div class="bg-white/20 p-2 rounded-full backdrop-blur-sm">
                            <svg class="w-6 h-6 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                        </div>
                        <div>
                            <h2 class="text-lg font-bold leading-tight">Exams Tomorrow</h2>
                             <p class="text-orange-100 text-xs font-medium">${tomorrowSessions.length} Session(s) Scheduled</p>
                        </div>
                    </div>
                    <div class="flex flex-wrap gap-2 justify-center md:justify-end">
                        ${buttonsHtml}
                    </div>
                </div>
            </div>
        `;
    }
}



// Updated: Show Completed Duties Modal (AY Filtered + Neat UI + Admin-Only WhatsApp Share)
window.openCompletedDutiesModal = function (email) {
    const list = document.getElementById('completed-duties-list');
    if (!list) return;

    list.innerHTML = '';
    const history = [];
    const acYear = getCurrentAcademicYear();
    const staffName = getNameFromEmail(email);

    // Update Modal Header with Name & AY
    const headerTitle = document.querySelector('#completed-duties-modal h3');
    const headerSub = document.querySelector('#completed-duties-modal p');
    if (headerTitle) headerTitle.innerHTML = `Duty History: <span class="text-indigo-700">${staffName}</span>`;
    if (headerSub) headerSub.textContent = `Verified Records for AY ${acYear.label}`;

    // 1. Scan for completed duties in current AY
    Object.keys(invigilationSlots).forEach(key => {
        const slot = invigilationSlots[key];
        const dateObj = parseDate(key);

        // Filter by Academic Year
        if (dateObj < acYear.start || dateObj > acYear.end) return;

        if (slot.attendance && slot.attendance.includes(email)) {
            // Determine Role
            let role = "Invigilator";
            if (slot.supervision) {
                if (slot.supervision.cs === email) role = "Chief Supt.";
                else if (slot.supervision.sas === email) role = "Senior Asst.";
            }
            history.push({ key, role, dateObj });
        }
    });

    // 2. Sort (Newest First)
        // 2. Sort (Newest First)
    history.sort((a, b) => b.dateObj - a.dateObj);

    // --- NEW: Calculate Role Breakdown ---
    let csCount = 0, sasCount = 0, invigCount = 0;
    history.forEach(h => {
        if (h.role === "Chief Supt.") csCount++;
        else if (h.role === "Senior Asst.") sasCount++;
        else invigCount++;
    });

    // Update Modal Header with Breakdown Badges
    if (headerSub) {
        let statsHtml = `<span class="font-bold text-gray-700">Total: ${history.length}</span> <span class="text-gray-400 font-normal ml-1"> (AY ${acYear.label})</span> <br>`;
        if (csCount > 0) statsHtml += `<span class="mt-1 inline-block px-1.5 py-0.5 bg-purple-100 text-purple-700 rounded text-[10px] font-bold border border-purple-200 shadow-sm mr-1">CS: ${csCount}</span>`;
        if (sasCount > 0) statsHtml += `<span class="mt-1 inline-block px-1.5 py-0.5 bg-blue-100 text-blue-700 rounded text-[10px] font-bold border border-blue-200 shadow-sm mr-1">SAS: ${sasCount}</span>`;
        if (invigCount > 0) statsHtml += `<span class="mt-1 inline-block px-1.5 py-0.5 bg-green-100 text-green-700 rounded text-[10px] font-bold border border-green-200 shadow-sm">INV: ${invigCount}</span>`;
        headerSub.innerHTML = statsHtml;
    }
    // -------------------------------------

    // 3. Render Neat List
    if (history.length === 0) {
        list.innerHTML = `
            <div class="text-center py-8 bg-gray-50 rounded-lg border-2 border-dashed border-gray-200">
                <p class="text-gray-400 text-xs italic">No duties completed in this Academic Year.</p>
            </div>`;
    } else {
        history.forEach(item => {
            const [date, time] = item.key.split(' | ');
            const isSup = item.role !== "Invigilator";

            const itemHtml = `
                <div class="flex justify-between items-center p-3 bg-white border border-gray-100 rounded-lg hover:bg-gray-50 transition shadow-sm mb-2">
                    <div class="flex items-center gap-3">
                        <div class="flex flex-col items-center justify-center w-10 h-10 bg-indigo-50 text-indigo-600 rounded-md border border-indigo-100">
                            <span class="text-[10px] font-bold uppercase leading-none">${item.dateObj.toLocaleString('default', { month: 'short' })}</span>
                            <span class="text-sm font-black leading-none">${item.dateObj.getDate()}</span>
                        </div>
                        <div>
                            <div class="text-xs font-bold text-gray-800">${date}</div>
                            <div class="text-[10px] text-gray-500">${time}</div>
                        </div>
                    </div>
                    
                    <span class="text-[9px] font-bold uppercase px-2 py-1 rounded-full border ${isSup ? 'bg-purple-100 text-purple-700 border-purple-200' : 'bg-green-100 text-green-700 border-green-200'}">
                        ${item.role}
                    </span>
                </div>`;

            list.innerHTML += itemHtml;
        });
    }

    // --- 4. NEW: INJECT WHATSAPP SHARE BUTTON (ADMIN ONLY) ---
    const footer = document.querySelector('#completed-duties-modal .text-right');
    
    if (footer) {
        let waBtn = '';
        
        // CHECK isAdmin HERE
        if (history.length > 0 && typeof isAdmin !== 'undefined' && isAdmin) {
            // Find staff phone
            const staff = staffData.find(s => s.email === email);
            const phone = staff && staff.phone ? staff.phone.replace(/\D/g, '') : "";
            const validPhone = phone.length >= 10 ? (phone.length === 10 ? "91" + phone : phone) : "";
            
            // Build Message
            let msg = `*Duty History: ${staffName}*\nAY: ${acYear.label}\n----------------\n`;

            history.forEach((h, i) => {
                const [dStr, tStr] = h.key.split(' | ');
                const [d, m, y] = dStr.split('.'); // Get full date components
                const shortYear = y.slice(-2);     // Extract last 2 digits (e.g., 2025 -> 25)
                
                const isAN = (tStr.includes("PM") || tStr.startsWith("12"));
                const sess = isAN ? "AN" : "FN";
                
                // Format: DD.MM.YY
                msg += `${i+1}. ${d}.${m}.${shortYear} (${sess}) - ${h.role}\n`;
            });



            
            msg += `----------------\n*Total: ${history.length}*`;
            
            const link = validPhone ? `https://wa.me/${validPhone}?text=${encodeURIComponent(msg)}` : `https://wa.me/?text=${encodeURIComponent(msg)}`;
            
            waBtn = `
                <a href="${link}" target="_blank" class="inline-flex items-center gap-1 bg-green-500 hover:bg-green-600 text-white text-xs font-bold px-3 py-1.5 rounded transition shadow-sm mr-2 no-underline">
                    <svg class="w-4 h-4" fill="currentColor" viewBox="0 0 24 24"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.008-.57-.008-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z"/></svg>
                    WhatsApp
                </a>`;
        }
        
        // Update Footer HTML
        footer.innerHTML = `
            ${waBtn}
            <button onclick="closeModal('completed-duties-modal')" class="text-sm text-gray-500 hover:underline">Close</button>
        `;
    }

    window.openModal('completed-duties-modal');
}








window.runWeeklyAutoAssign = async function (monthStr, weekNum) {
    // 1. CHECK: Confirm Intent
    if (!await UiModal.confirm(`⚡ Run Auto-Assignment for ${monthStr}, Week ${weekNum}?\n\nIMPORTANT: This will only fill slots with ADMIN LOCK (🛡️).\n\nRules Applied:\n1. Max 3 duties/week\n2. Avoid Same Day & Adjacent Days\n3. Dept Cap: Max 50% (Soft Limit)`)) return;

    // 2. Identify Target Slots (MUST BE ADMIN LOCKED)
    const targetSlots = [];
    Object.keys(invigilationSlots).forEach(key => {
        const date = parseDate(key);
        const mStr = date.toLocaleString('default', { month: 'long', year: 'numeric' });
        const wNum = getWeekOfMonth(date);
        const slot = invigilationSlots[key];

        // Check for isAdminLocked
        if (mStr === monthStr && wNum === weekNum && slot.isAdminLocked) {
            targetSlots.push({ key, date, slot });
        }
    });

    if (targetSlots.length === 0) {
        return await UiModal.alert(`⚠️ No ADMIN LOCKED (🛡️) slots found in Week ${weekNum}.\n\nPlease lock the week using the '🛡️ Admin' button first.`);
    }

    // 3. Sort Slots Chronologically
    targetSlots.sort((a, b) => a.date - b.date);

    // 4. Prepare Staff Stats
    const deptCounts = {};
    const singleFacultyDepts = new Set();

    // First Pass: Count Depts
    staffData.forEach(s => {
        if (s.status !== 'archived') {
            deptCounts[s.dept] = (deptCounts[s.dept] || 0) + 1;
        }
    });

    Object.keys(deptCounts).forEach(d => {
        if (deptCounts[d] === 1) singleFacultyDepts.add(d);
    });

    let eligibleStaff = staffData.map(s => ({
        ...s,
        pending: calculateStaffTarget(s) - getDutiesDoneCount(s.email),
        weeklyLoad: {}
    }));

    // Pre-fill existing assignment load
    Object.keys(invigilationSlots).forEach(k => {
        const d = parseDate(k);
        const mStr = d.toLocaleString('default', { month: 'long', year: 'numeric' });
        const wNum = getWeekOfMonth(d);
        const weekKey = `${mStr}-${wNum}`;

        invigilationSlots[k].assigned.forEach(email => {
            const s = eligibleStaff.find(st => st.email === email);
            if (s) {
                if (!s.weeklyLoad[weekKey]) s.weeklyLoad[weekKey] = 0;
                s.weeklyLoad[weekKey]++;
            }
        });
    });

    let assignedCount = 0;
    const logEntries = [];
    const timestamp = new Date().toLocaleString('en-GB');

    // 5. Process Each Slot
    for (const target of targetSlots) {
        const { key, date, slot } = target;

        // TARGET: Fill to Required (Already includes 10% reserve)
        const targetCount = slot.required;
        const needed = targetCount - slot.assigned.length;

        if (needed <= 0) continue;

        const currentWeekKey = `${date.toLocaleString('default', { month: 'long', year: 'numeric' })}-${getWeekOfMonth(date)}`;

        // Contexts
        const prevDate = new Date(date); prevDate.setDate(date.getDate() - 1);
        const nextDate = new Date(date); nextDate.setDate(date.getDate() + 1);

        const slotDeptCounts = {};
        slot.assigned.forEach(email => {
            const s = staffData.find(st => st.email === email);
            if (s && s.dept) slotDeptCounts[s.dept] = (slotDeptCounts[s.dept] || 0) + 1;
        });

        // Loop 'needed' times to fill
        for (let i = 0; i < needed; i++) {
            const candidates = eligibleStaff.map(s => {
                // Hard Constraints (Must Fail)
                if (s.status === 'archived') return null;
                if (slot.assigned.includes(s.email)) return null;
                if (isUserUnavailable(slot, s.email, key)) return null;

                const dynamicPending = getPendingCountForSession(s.email, key);
                 // --- VACATION SPECIFIC OVERRIDE ---
                let score;
                const slotYYYY = date.getFullYear();
                const slotMM = String(date.getMonth() + 1).padStart(2, '0');
                const slotDD = String(date.getDate()).padStart(2, '0');
                const slotDateStr = `${slotYYYY}-${slotMM}-${slotDD}`;
                    // FIX: Also check if the date falls inside the main vacation start/end period
                    if (isDateInVacation(date) || (window.vacationDutyDates && window.vacationDutyDates.includes(slotDateStr))) {

                    // FIX: Replaced window.vacationDefaultTarget with global vacationDutyTarget
                    const vacTarget = vacationDutyTarget || 0;
                    const vacDone = getVacationDutiesDoneCount(s.email);
                    
                    // If you want pure ranking by lowest duties done (ignoring target bounds):
                    // score = -(vacDone * 100); 
                    
                    // OR, using the target boundary math (Standard Way):
                    const vacPending = Math.max(0, vacTarget - vacDone);
                    score = vacPending * 1000;
                } else {

                    score = dynamicPending * 1000;
                }
                let warnings = [];

                // --- 1. Adjacent Day Rule ---
                let hasAdjacent = false;
                const prevDateStr = prevDate.toDateString();
                const nextDateStr = nextDate.toDateString();
                
                targetSlots.forEach(t => {
                   if ((t.date.toDateString() === prevDateStr || t.date.toDateString() === nextDateStr) && t.slot.assigned.includes(s.email)) {
                       hasAdjacent = true;
                   }
                });
                
                if (hasAdjacent) { 
                    score -= 1000; 
                    warnings.push("Adjacent"); 
                }

                // --- 2. Same Day Rule ---
                const sameDayKeys = targetSlots.filter(t => t.date.toDateString() === date.toDateString() && t.key !== key).map(t => t.key);
                if (sameDayKeys.some(sdk => invigilationSlots[sdk].assigned.includes(s.email))) { 
                    score -= 2000; 
                    warnings.push("Same Day"); 
                }

                // --- 3. Weekly Soft Limit ---
                const dutiesThisWeek = s.weeklyLoad[currentWeekKey] || 0;
                if (dutiesThisWeek >= 3) { 
                    score -= 5000; 
                    warnings.push("Max 3/wk"); 
                }

                // --- 4. Dept Saturation (Soft Penalty) ---
                const dTotal = deptCounts[s.dept] || 0;
                const isSingleFaculty = singleFacultyDepts.has(s.dept);
                
                if (!isSingleFaculty && dTotal > 1) {
                    const dAssigned = slotDeptCounts[s.dept] || 0;
                    const totalAssignedInSlot = slot.assigned.length + (i + 1);
                    const potentialRatio = (dAssigned + 1) / targetCount;
                    
                    if (potentialRatio > 0.5) {
                        score -= 4000; 
                        warnings.push("Dept Saturation");
                    }
                }
                
                // Add score penalty for unassigned staff (who have zero duties) if the pending count is already 0
                // This is a subtle tie-breaker to prevent over-assigning staff who hit their target (pending=0)
                if (s.pending <= 0) {
                     score -= 50;
                }
                
                // Final score rounding for cleaner logs
                score = Math.round(score);

                return { staff: s, score, warnings };
            }).filter(c => c !== null);

            // Sort: Highest Score First
            candidates.sort((a, b) => b.score - a.score);

            if (candidates.length > 0) {
                const choice = candidates[0];
                slot.assigned.push(choice.staff.email);
                updateAssignmentMeta(slot, choice.staff.email, 'AUTO'); // <--- ADD THIS LINE
                // Update internal load tracking
                choice.staff.pending--;
                if (!choice.staff.weeklyLoad[currentWeekKey]) choice.staff.weeklyLoad[currentWeekKey] = 0;
                choice.staff.weeklyLoad[currentWeekKey]++;

                slotDeptCounts[choice.staff.dept] = (slotDeptCounts[choice.staff.dept] || 0) + 1;
                assignedCount++;

                // --- ENHANCED LOGGING ---
                const warningText = choice.warnings.length > 0 
                    ? `<span class="text-red-500 ml-1">(${choice.warnings.join(", ")})</span>` 
                    : '<span class="text-gray-400 ml-1">(No Breaches)</span>';

                let logEntry = `<div class="text-[10px] border-b border-gray-100/50 pb-1 mb-1">
                    <span class="text-green-700 font-bold">Assigned:</span> <b>${choice.staff.name}</b> 
                    <span class="text-gray-500">(Score: ${choice.score})</span> 
                    ${warningText}
                </div>`;
                
                if (!slot.allocationLog) slot.allocationLog = `<div class="mb-2 pb-2 border-b border-gray-200/50"><div class="font-bold text-gray-700 text-xs">Auto-Assign Run (${timestamp})</div></div>`;
                slot.allocationLog += logEntry;

                if (choice.warnings.length > 0) {
                    logEntries.push({ type: "WARN", msg: `Assigned ${choice.staff.name} to ${key}. Breached: ${choice.warnings.join(", ")}` });
                }
            } else {
                 // Log failure to fill slot
                 let logEntry = `<div class="text-[10px] border-b border-gray-100/50 pb-1 mb-1">
                    <span class="text-red-700 font-bold">Failed:</span> Could not find an eligible staff member for position ${slot.assigned.length + 1}.
                </div>`;
                if (!slot.allocationLog) slot.allocationLog = `<div class="mb-2 pb-2 border-b border-gray-200/50"><div class="font-bold text-gray-700 text-xs">Auto-Assign Run (${timestamp})</div></div>`;
                slot.allocationLog += logEntry;
            }
        }
    }

// 6. Final Sync and Alerts
      if (logEntries.length > 0) {
          const logRef = doc(db, "colleges", currentCollegeId);
          const newLogs = logEntries.map(e => `[${timestamp}] ${e.type}: ${e.msg}`);
          try {
              const { arrayUnion } = window.firebase;
              await updateDoc(logRef, { autoAssignLogs: arrayUnion(...newLogs) });
          } catch (e) { console.warn("Log write failed", e); }
      }

    logActivity("Auto-Assign Week", `Run for ${monthStr} Week ${weekNum}. Filled ${assignedCount} slots.`);
    await syncSlotsToCloud("FORCE_OVERWRITE"); // FIX: Authoritative batch assignment
    renderSlotsGridAdmin();

    // --- Bulk Reserve Notification Check (Unchanged) ---
    await UiModal.alert(`✅ Session Auto-Assign Complete!\nFilled ${assignedCount} positions.`);
}

window.openFacultyPeriodReport = function() {
    const normalizeKey = k => k.replace(/^(\d{2})[-.](\d{2})[-.](\d{4})/, '$1.$2.$3');
    const seenNorm = new Set();
    const keys = Object.keys(invigilationSlots)
        .filter(k => !invigilationSlots[k].isHidden)
        .filter(k => {
            const nk = normalizeKey(k);
            if (seenNorm.has(nk)) return false;
            seenNorm.add(nk);
            return true;
        })
        .sort((a, b) => parseDate(normalizeKey(a)) - parseDate(normalizeKey(b))); // 🛡️ Fix: Normalize before sorting
    const fromSel = document.getElementById('period-from');
    const toSel = document.getElementById('period-to');
    fromSel.innerHTML = '';
    toSel.innerHTML = '';
    keys.forEach(k => {
        const display = normalizeKey(k);
        fromSel.innerHTML += `<option value="${display}">${display}</option>`;
        toSel.innerHTML   += `<option value="${display}">${display}</option>`;
    });
    if (keys.length > 0) toSel.value = normalizeKey(keys[keys.length - 1]);

    document.getElementById('faculty-period-table').classList.add('hidden');
    document.getElementById('faculty-period-placeholder').classList.remove('hidden');
    document.getElementById('faculty-period-footer').classList.add('hidden');
    window.openModal('faculty-period-modal');
};

window.generateFacultyPeriodReport = function() {
    const fromKey = document.getElementById('period-from').value;
    const toKey   = document.getElementById('period-to').value;
    if (!fromKey || !toKey) return UiModal.alert('Please select both From and To sessions.');

    const fromDate = parseDate(fromKey);
    const toDate   = parseDate(toKey);
    if (fromDate > toDate) return UiModal.alert('From session must be before To session.');

    const normalizeKey = k => k.replace(/^(\d{2})[-.](\d{2})[-.](\d{4})/, '$1.$2.$3');
    const seenRange = new Set();
    const slotKeysInRange = Object.keys(invigilationSlots).filter(k => {
        if (invigilationSlots[k].isHidden) return false;
        const d = parseDate(k);
        if (isNaN(d) || d < fromDate || d > toDate) return false;
        const nk = normalizeKey(k);
        if (seenRange.has(nk)) return false;
        seenRange.add(nk);
        return true;
    });


    const report = staffData
        .filter(s => s.status !== 'archived')
        .map(s => {
            const assignedSessions = slotKeysInRange.filter(k =>
                (invigilationSlots[k].assigned || []).includes(s.email)
            );

            // Collect session-level unavailability
            const unavSessions = slotKeysInRange.filter(k => {
                const slot = invigilationSlots[k];
                const myEmail = s.email.toLowerCase();
                return slot.unavailable && slot.unavailable.some(u => {
                    const uRaw = (typeof u === 'string' ? u : u.email || '');
                    return uRaw.toLowerCase() === myEmail;
                });
            });
            // Collect advance unavailability dates in range
            const unavDates = Object.keys(advanceUnavailability || {}).filter(dateStr => {
                const d = parseDate(dateStr + ' | 00:01 AM'); // Set to very start of day
                const startLimit = new Date(fromDate);
                startLimit.setHours(0, 0, 0, 0); // Start of fromDate
                const endLimit = new Date(toDate);
                endLimit.setHours(23, 59, 59, 999); // End of toDate
                
                if (isNaN(d)) return false;
                if (d < startLimit || d > endLimit) return false;
                
                const sessions = advanceUnavailability[dateStr];
                const myEmail = s.email.toLowerCase();
                
                // Safety: Extract email string from either "string" or {email: "..."} object
                const getEmail = (item) => (typeof item === 'string' ? item : item.email || '').toLowerCase();
                
                const fn = (sessions.FN || []).map(getEmail);
                const an = (sessions.AN || []).map(getEmail);
                return fn.includes(myEmail) || an.includes(myEmail);
            });


            const allUnavDates = [...new Set([
                ...unavSessions.map(k => k.split(' | ')[0]),
                ...unavDates
            ])].sort();

            return {
                name:       s.name,
                dept:       s.dept || '—',
                count:      assignedSessions.length,
                sessions:   assignedSessions,
                unavCount:  allUnavDates.length,
                unavDates:  allUnavDates
            };
        })
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

    const tbody = document.getElementById('faculty-period-tbody');
    tbody.innerHTML = '';

    report.forEach((r, i) => {
        const sessionList = r.sessions.length
            ? `<div class="flex flex-wrap gap-1.5">${r.sessions.map(k => `<span class="period-badge text-teal-700 bg-teal-50 border border-teal-100 rounded px-2 py-0.5 font-bold shadow-sm">${normalizeKey(k)}</span>`).join('')}</div>`
            : '<span class="text-gray-400 italic">None</span>';

        const unavList = r.unavDates.length
            ? `<div class="flex flex-wrap gap-1.5">${r.unavDates.map(d => `<span class="period-badge text-red-600 bg-red-50 border border-red-100 rounded px-2 py-0.5 font-bold shadow-sm">${d}</span>`).join('')}</div>`
            : '<span class="text-gray-300 italic">None</span>';

        const rowBg = i % 2 === 0 ? 'bg-white' : 'bg-gray-50';
        tbody.innerHTML += `
            <tr class="${rowBg}">
                <td class="px-4 py-2 text-gray-400">${i + 1}</td>
                <td class="px-4 py-2 font-bold text-gray-800">${r.name}</td>
                <td class="px-4 py-2 text-gray-500">${r.dept}</td>
                <td class="px-4 py-2 text-center">
                    <span class="text-lg font-black ${r.count > 0 ? 'text-teal-700' : 'text-gray-300'}">${r.count}</span>
                </td>
                <td class="px-4 py-2">${sessionList}</td>
                <td class="px-4 py-2 text-center">
                    <span class="font-bold ${r.unavCount > 0 ? 'text-red-600' : 'text-gray-300'}">${r.unavCount}</span>
                </td>
                <td class="px-4 py-2">${unavList}</td>
            </tr>`;
    });

    const totalSessions = slotKeysInRange.length; // already deduplicated above
    const totalAssigned = report.reduce((s, r) => s + r.count, 0);
    document.getElementById('faculty-period-summary').textContent =
        `Period: ${fromKey}  →  ${toKey}  |  ${totalSessions} session(s)  |  ${report.length} faculty  |  ${totalAssigned} total assignments`;

    document.getElementById('faculty-period-placeholder').classList.add('hidden');
    document.getElementById('faculty-period-table').classList.remove('hidden');
    document.getElementById('faculty-period-footer').classList.remove('hidden');
};

window.printFacultyPeriodReport = function() {
    const table = document.getElementById('faculty-period-table');
    if (table.classList.contains('hidden')) return UiModal.alert('Generate the report first.');
    const summary = document.getElementById('faculty-period-summary').textContent;
    const w = window.open('', '_blank');
    w.document.write(`<html><head><title>Faculty Period Report</title>
    <style>
        body { font-family: Segoe UI, Arial, sans-serif; font-size: 10px; margin: 10mm; color: #333; }
        table { width: 100%; border-collapse: collapse; margin-top: 10px; }
        th, td { border: 1px solid #eee; padding: 8px 10px; text-align: left; vertical-align: top; }
        th { background: #f8fafc; font-weight: 800; color: #475569; text-transform: uppercase; font-size: 9px; }
        tr:nth-child(even) { background: #fcfcfc; }
        .period-badge { 
            display: inline-block; 
            padding: 2px 6px; 
            margin: 2px; 
            border-radius: 4px; 
            font-weight: bold; 
            font-size: 9px; 
            white-space: nowrap;
            border: 1px solid #e2e8f0;
            background: #f1f5f9;
        }
        .footer { margin-top: 20px; font-size: 9px; color: #94a3b8; border-top: 1px solid #eee; padding-top: 10px; }
        h2 { color: #1e293b; margin-bottom: 2px; }
        .summary-header { font-size: 10px; color: #64748b; margin-bottom: 15px; font-weight: 500; }
    </style>
    </head>
    <body>
    <h2 style="margin-bottom:4px">Faculty Period Report</h2>
    <p style="font-size:10px;color:#666;margin-bottom:12px">${summary}</p>
    ${table.outerHTML}
    <div class="footer">Printed: ${new Date().toLocaleString()}</div>
    </body></html>`);
    w.document.close();
    w.print();
};





// --- OPTIMIZED ACTIVITY LOGGING (Sub-Collection Strategy) ---
async function logActivity(action, details) {
    if (!currentCollegeId) return;

    try {
        const userEmail = currentUser ? currentUser.email : "Unknown";
        const timestamp = new Date().toISOString();

        // Create a new document reference in the 'logs' sub-collection
        const logsColRef = collection(db, "colleges", currentCollegeId, "logs");
        
        // Write a new document (Infinite scaling, no 1MB limit)
        // ⚡ [COST]: `expireAt` lets a Firestore TTL policy (collection group "logs", field
        // "expireAt", enabled in the Firebase console) remove logs after ~18 months, which still
        // covers the current and previous academic year for Emergency Log Recovery.
        // Without the TTL policy enabled the field is inert and nothing is deleted.
        await setDoc(doc(logsColRef), {
            t: timestamp,
            u: userEmail,
            a: action,
            d: details,
            expireAt: new Date(Date.now() + 548 * 24 * 60 * 60 * 1000)
        });

    } catch (e) {
        console.error("Logging Error:", e);
        // Optional: Alert user if permission denied (helps debug "missing users")
        if (e.code === 'permission-denied') {
            console.warn("User not authorized to log activity.");
        }
    }
}


// --- UPDATED LIVE LOG VIEWER (Scalable Version) ---
let activityLogUnsubscribe = null;

window.viewActivityLogs = function () {
    const list = document.getElementById('inconvenience-list');
    const titleEl = document.querySelector('#inconvenience-modal h3');
    const subtitleEl = document.getElementById('inconvenience-modal-subtitle');

    // 1. Setup UI
    titleEl.textContent = "🕒 Live Activity Feed";
 subtitleEl.innerHTML = `
            <div class="flex flex-col gap-3 mt-4">
                <!-- Row 1: Search & Status -->
                <div class="flex items-center gap-2">
                    <div class="relative flex-1">
                        <span class="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-xs">🔍</span>
                        <input type="text" id="act-search" placeholder="Search activities..."
                               class="w-full pl-8 pr-3 py-2 border border-gray-200 rounded-xl text-xs bg-gray-50/50 focus:bg-white focus:ring-4 focus:ring-indigo-500/10 focus:border-indigo-500 outline-none
  transition-all shadow-inner">
                    </div>
                    <div class="flex items-center gap-1.5 text-[10px] font-black text-green-600 bg-green-50 px-2.5 py-1.5 rounded-lg border border-green-100 shadow-sm shrink-0">
                        <span class="relative flex h-2 w-2">
                          <span class="animate-ping absolute inline-flex h-full w-full rounded-full bg-green-400 opacity-75"></span>
                          <span class="relative inline-flex rounded-full h-2 w-2 bg-green-500"></span>
                        </span>
                        LIVE FEED
                    </div>
                </div>

                <!-- Row 2: Navigation & Actions -->
                <div class="grid grid-cols-2 gap-2">
                    <div class="flex items-center justify-between bg-white border border-gray-200 p-1 rounded-xl shadow-sm">
                        <button id="log-prev" class="p-1.5 hover:bg-gray-50 rounded-lg transition-colors disabled:opacity-20" title="Previous Page">
                            <svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4 text-gray-600" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round"
  stroke-width="2" d="M15 19l-7-7 7-7" /></svg>
                        </button>
                        <div class="flex flex-col items-center">
                            <span id="log-page-info" class="text-[9px] font-black text-gray-400 uppercase tracking-tighter">Page 1</span>
                            <span id="log-loading-indicator" class="hidden text-[8px] text-indigo-600 font-bold animate-pulse absolute -bottom-3">Loading...</span>
                        </div>
                        <button id="log-next" class="p-1.5 hover:bg-gray-50 rounded-lg transition-colors disabled:opacity-20" title="Next Page">
                            <svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4 text-gray-600" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round"
  stroke-width="2" d="M9 5l7 7-7 7" /></svg>
                        </button>
                    </div>

                    <button onclick="if(window.downloadFullActivityLogs) window.downloadFullActivityLogs(this)"
                            class="flex items-center justify-center gap-2 bg-indigo-600 hover:bg-indigo-700 text-white py-2 px-3 rounded-xl text-[10px] font-bold shadow-md shadow-indigo-100 transition-all
  active:scale-95">
                        <svg xmlns="http://www.w3.org/2000/svg" class="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
  d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" /></svg>
                        Export Logs
                    </button>
                </div>
            </div>
          `;

    window.openModal('inconvenience-modal');
    list.innerHTML = '<div class="text-center py-6 text-gray-400 italic text-xs">Loading latest activities...</div>';

    // 2. Attach Search Listener
    const searchInput = document.getElementById('act-search');
    if (searchInput) {
        searchInput.addEventListener('input', (e) => filterDisplayedLogs(e.target.value));
    }

// 3. Pagination State
      let firstDoc = null;
      let lastDoc = null;
      let currentPage = 1;
      const PAGE_SIZE = 100;

            const fetchLogs = async (direction = 'initial') => {
          // 🛡️ Smooth UX: Fade the list and show indicator instead of clearing everything
          const loader = document.getElementById('log-loading-indicator');
          const btnNext = document.getElementById('log-next');
          const btnPrev = document.getElementById('log-prev');

          if (loader) loader.classList.remove('hidden');
          list.style.opacity = "0.5";
          list.style.pointerEvents = "none";
          if (btnNext) btnNext.disabled = true;
          if (btnPrev) btnPrev.disabled = true;

          const logsColRef = collection(db, "colleges", currentCollegeId, "logs");
          let q;

          if (direction === 'next' && lastDoc) {
              q = query(logsColRef, orderBy("t", "desc"), startAfter(lastDoc), limit(PAGE_SIZE));
          } else if (direction === 'prev' && firstDoc) {
              q = query(logsColRef, orderBy("t", "desc"), endBefore(firstDoc), limitToLast(PAGE_SIZE));
          } else {
              q = query(logsColRef, orderBy("t", "desc"), limit(PAGE_SIZE));
          }

          try {
              const snapshot = await getDocs(q);
              if (snapshot.empty) {
                  if (direction !== 'initial') await UiModal.alert("No more activities found in this direction.");
                  list.innerHTML = '<div class="text-center py-6 text-gray-400 italic text-xs">No logs found on this page.</div>';
                  return;
              }

              firstDoc = snapshot.docs[0];
              lastDoc = snapshot.docs[snapshot.docs.length - 1];

              const logs = [];
              snapshot.forEach(doc => logs.push(doc.data()));
              window.cachedLogs = logs;
              filterDisplayedLogs(document.getElementById('act-search')?.value || "");

                // Update UI State
              document.getElementById('log-page-info').textContent = `Page ${currentPage}`;
              document.getElementById('log-prev').disabled = (currentPage === 1);
              document.getElementById('log-next').disabled = (snapshot.docs.length < PAGE_SIZE);
          } catch (error) {
              console.error("Log Read Error:", error);
              list.innerHTML = '<div class="text-center py-6 text-red-400 italic text-xs">Error loading page ' + currentPage + '.</div>';
          } finally {
              // 🛡️ Cleanup: Restore visibility and hide loader
              if (loader) loader.classList.add('hidden');
              list.style.opacity = "1";
              list.style.pointerEvents = "auto";
              // Scroll to top of list for new page
              list.parentElement.scrollTop = 0;
          }
      };

// 4. Attach Navigation Listeners
      document.getElementById('log-next').onclick = () => { currentPage++; fetchLogs('next'); };
      document.getElementById('log-prev').onclick = () => { if (currentPage > 1) { currentPage--; fetchLogs('prev'); } };

      fetchLogs(); // Initial load

};

// --- NEW: Global Log Downloader ---
window.downloadFullActivityLogs = async function(btnElement) {
    if (!currentCollegeId) return await UiModal.alert("❌ Error: College ID not found.");

    // 🛡️ COST PROTECTION: Default to last 30 days
    if (!await UiModal.confirm("Download Activity Logs for the LAST 30 DAYS?\n\n(This avoids excessive data costs).")) return;

    const originalText = btnElement.innerHTML;
    btnElement.innerHTML = "⏳ Compiling Archive...";
    btnElement.disabled = true;
    btnElement.classList.add('opacity-50');

    try {
        const logsColRef = collection(db, "colleges", currentCollegeId, "logs");

        // Calculate 30-day cutoff
        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - 30);
        const cutoffStr = cutoff.toISOString();

        // 🛡️ Filtered Query
        const q = query(logsColRef, where("t", ">=", cutoffStr), orderBy("t", "desc"));
        const snapshot = await getDocs(q);

        const allLogs = [];
        snapshot.forEach(doc => {
            const data = doc.data();
            if (data.t) data.readable_time = new Date(data.t).toLocaleString();
            delete data.expireAt; // internal TTL field, keep exports unchanged
            allLogs.push(data);
        });

        if (allLogs.length === 0) {
            await UiModal.alert("⚠️ No logs found to download.");
        } else {
            const blob = new Blob([JSON.stringify(allLogs, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `Full_Activity_Logs_${currentCollegeId}_${getIsoDateLocal()}.json`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
        }
    } catch (error) {
        console.error("Export Failed:", error);
        await UiModal.alert("❌ Failed to download logs. Check console for details.");
    } finally {
        btnElement.innerHTML = originalText;
        btnElement.disabled = false;
        btnElement.classList.remove('opacity-50');
    }
};

// Helper to render the logs (Paste this below viewActivityLogs)
function filterDisplayedLogs(query) {
    const list = document.getElementById('inconvenience-list');
    if (!list || !window.cachedLogs) return;

    const q = query.toLowerCase();
    const filtered = window.cachedLogs.filter(e =>
        (e.u && e.u.toLowerCase().includes(q)) ||
        (e.a && e.a.toLowerCase().includes(q)) ||
        (e.d && e.d.toLowerCase().includes(q))
    );

    if (filtered.length === 0) {
        list.innerHTML = '<div class="text-center py-6 text-gray-400 italic text-xs">No matching records found.</div>';
        return;
    }

    list.innerHTML = filtered.map(e => {
        const dateObj = new Date(e.t);
        const timeStr = dateObj.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
        const dateStr = dateObj.toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit' });
        
        // Handle cases where email might be missing or short
        const userDisplay = e.u ? e.u.split('@')[0] : "Unknown";

        let borderClass = "border-l-4 border-gray-300";
        if (e.a.includes("Assigned")) borderClass = "border-l-4 border-green-500";
        if (e.a.includes("Removed") || e.a.includes("Cancelled")) borderClass = "border-l-4 border-red-500";
        if (e.a.includes("Unavailable")) borderClass = "border-l-4 border-orange-500";

        return `
            <div class="p-3 mb-2 rounded shadow-sm border border-gray-200 ${borderClass} bg-white text-xs">
                <div class="flex justify-between text-gray-500 mb-1">
                    <span class="font-bold text-gray-700">${userDisplay}</span>
                    <span class="font-mono text-[10px]">${dateStr} ${timeStr}</span>
                </div>
                <div class="font-bold text-gray-900">${e.a}</div>
                <div class="text-gray-600 mt-0.5">${e.d}</div>
            </div>
        `;
    }).join('');
}

// --- LISTENER FOR EXCHANGE SEARCH ---
const exchangeSearch = document.getElementById('exchange-search-input');
if (exchangeSearch) {
    exchangeSearch.addEventListener('input', () => {
        if (currentUser) renderExchangeMarket(currentUser.email);
    });
}
window.openAllUpcomingNotificationModal = function () {
    const list = document.getElementById('notif-list-container');
    const title = document.getElementById('notif-modal-title');
    const subtitle = document.getElementById('notif-modal-subtitle');

    title.textContent = "📢 Notify All Upcoming Duties";
    subtitle.textContent = "Today onwards • All Sessions";
    list.innerHTML = `
        <div class="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2">
            <div onclick="triggerBulkStaffEmail(null, null)" class="group bg-white border border-gray-200 hover:border-indigo-500 rounded-xl p-5 cursor-pointer transition-all shadow-sm">
                <div class="flex items-center gap-4 mb-3">
                    <div class="h-12 w-12 rounded-full bg-indigo-50 text-indigo-600 flex items-center justify-center text-2xl group-hover:scale-110 transition-transform">👮</div>
                    <div>
                        <h3 class="font-bold text-gray-800 text-lg group-hover:text-indigo-700">Invigilators</h3>
                        <p class="text-xs text-gray-500">All Upcoming Alerts</p>
                    </div>
                </div>
                <p class="text-sm text-gray-600 mb-4">Send personalized reminders for ALL upcoming sessions to each faculty.</p>
                <div class="text-right text-xs font-bold text-indigo-600 uppercase group-hover:underline">Proceed &rarr;</div>
            </div>

            <div onclick="triggerBulkDeptEmail(null, null)" class="group bg-white border border-gray-200 hover:border-teal-500 rounded-xl p-5 cursor-pointer transition-all shadow-sm">
                <div class="flex items-center gap-4 mb-3">
                    <div class="h-12 w-12 rounded-full bg-teal-50 text-teal-600 flex items-center justify-center text-2xl group-hover:scale-110 transition-transform">🏢</div>
                    <div>
                        <h3 class="font-bold text-gray-800 text-lg group-hover:text-teal-700">Departments</h3>
                        <p class="text-xs text-gray-500">Upcoming Summaries</p>
                    </div>
                </div>
                <p class="text-sm text-gray-600 mb-4">Send consolidated upcoming duty lists to HoDs.</p>
                <div class="text-right text-xs font-bold text-teal-600 uppercase group-hover:underline">Proceed &rarr;</div>
            </div>
        </div>
    `;
    window.openModal('notification-modal');
};

// ==========================================
// 📢 MESSAGING MENU (Selection Screen)
// ==========================================
window.openWeeklyNotificationModal = function (monthStr, weekNum) {
    const list = document.getElementById('notif-list-container');
    const title = document.getElementById('notif-modal-title');
    const subtitle = document.getElementById('notif-modal-subtitle');

    title.textContent = `📢 Notify Week ${weekNum} (${monthStr})`;
    subtitle.textContent = "Select category to proceed.";
    list.innerHTML = ''; 

    // Check for duties first
    let totalDuties = 0;
    Object.keys(invigilationSlots).forEach(key => {
        if (invigilationSlots[key].isHidden) return;
        const date = parseDate(key);
        const mStr = date.toLocaleString('default', { month: 'long', year: 'numeric' });
        const wNum = getWeekOfMonth(date);
        if (mStr === monthStr && wNum === weekNum) totalDuties++;
    });

    if (totalDuties === 0) {
        list.innerHTML = `<div class="text-center text-gray-400 py-12 italic">No duties found for this week.</div>`;
        window.openModal('notification-modal');
        return;
    }

    // Render Two Big Options
    list.innerHTML = `
        <div class="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2">
            <div onclick="triggerBulkStaffEmail('${monthStr}', ${weekNum})" 
                 class="group bg-white border border-gray-200 hover:border-indigo-500 hover:ring-1 hover:ring-indigo-500 rounded-xl p-5 cursor-pointer transition-all shadow-sm">
                <div class="flex items-center gap-4 mb-3">
                    <div class="h-12 w-12 rounded-full bg-indigo-50 text-indigo-600 flex items-center justify-center text-2xl group-hover:scale-110 transition-transform">
                        👮
                    </div>
                    <div>
                        <h3 class="font-bold text-gray-800 text-lg group-hover:text-indigo-700">Invigilators</h3>
                        <p class="text-xs text-gray-500">Individual Alerts (WhatsApp/Email)</p>
                    </div>
                </div>
                <p class="text-sm text-gray-600 mb-4">Send personalized duty reminders to each faculty member.</p>
                <div class="text-right text-xs font-bold text-indigo-600 uppercase tracking-wide group-hover:underline">Open List &rarr;</div>
            </div>

            <div onclick="triggerBulkDeptEmail('${monthStr}', ${weekNum})" 
                 class="group bg-white border border-gray-200 hover:border-teal-500 hover:ring-1 hover:ring-teal-500 rounded-xl p-5 cursor-pointer transition-all shadow-sm">
                <div class="flex items-center gap-4 mb-3">
                    <div class="h-12 w-12 rounded-full bg-teal-50 text-teal-600 flex items-center justify-center text-2xl group-hover:scale-110 transition-transform">
                        🏢
                    </div>
                    <div>
                        <h3 class="font-bold text-gray-800 text-lg group-hover:text-teal-700">Departments</h3>
                        <p class="text-xs text-gray-500">Consolidated Summaries</p>
                    </div>
                </div>
                <p class="text-sm text-gray-600 mb-4">Send one email per department to HoDs with full list.</p>
                <div class="text-right text-xs font-bold text-teal-600 uppercase tracking-wide group-hover:underline">Open List &rarr;</div>
            </div>
        </div>
    `;

    window.openModal('notification-modal');
}

window.openSlotReminderModal = function (key) {
    const list = document.getElementById('notif-list-container');
    const title = document.getElementById('notif-modal-title');
    const subtitle = document.getElementById('notif-modal-subtitle');

    // ... (Keep existing Date/Slot logic) ...
    // Identify Date
    const [targetDateStr] = key.split(' | ');
    title.textContent = `🔔 Daily Reminder: ${targetDateStr}`;
    subtitle.textContent = "Send reminders for ALL duties on this day.";
    list.innerHTML = '';
    window.currentEmailQueue = [];

    // Find ALL Sessions for this Date
    const dailyDuties = {};
    Object.keys(invigilationSlots).forEach(slotKey => {
        if (slotKey.startsWith(targetDateStr)) {
            const slot = invigilationSlots[slotKey];
            const [d, t] = slotKey.split(' | ');
            const isAN = (t.includes("PM") || t.startsWith("12"));
            const sessionCode = isAN ? "AN" : "FN";
            
            // ✅ FIX: Calculate Day Name (e.g. MONDAY)
            // Parse DD.MM.YYYY
            const [dayPart, monthPart, yearPart] = d.split('.');
            const dateObj = new Date(`${yearPart}-${monthPart}-${dayPart}`); 
            const dayName = dateObj.toLocaleString('en-us', { weekday: 'long' }); // e.g. Monday
            slot.assigned.forEach(email => {
                if (!dailyDuties[email]) dailyDuties[email] = [];
                // ✅ FIX: Include 'day' in the object
                dailyDuties[email].push({ date: d, day: dayName, time: t, session: sessionCode });
            });
        }
    });

    if (Object.keys(dailyDuties).length === 0) return UiModal.alert("No duties assigned for this date.");

    // ADD BULK BUTTONS (WITH CANCEL)
    list.innerHTML = `
        <div class="mb-4 pb-4 border-b border-gray-100 flex justify-between items-center">
            <div class="text-xs text-gray-500">Queue: <b>${Object.keys(dailyDuties).length}</b> faculty.</div>
            <div class="flex gap-2">
                <button id="btn-cancel-bulk" onclick="cancelBulkSending()" class="hidden bg-red-100 text-red-700 border border-red-200 text-xs font-bold px-4 py-2 rounded shadow-sm hover:bg-red-200 transition items-center gap-2">
                    Stop / Cancel
                </button>
                <button onclick="sendBulkEmails('new')" class="bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold px-4 py-2 rounded shadow-md transition flex items-center gap-2">
                    Send to NEW Only
                </button>
                <button onclick="sendBulkEmails('all')" class="bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold px-4 py-2 rounded shadow-md transition flex items-center gap-2">
                    Send to ALL
                </button>
            </div>
        </div>
    `;


    // ... (Rest of the loop logic is same as previous) ...
    // (Use the loop from the previous openSlotReminderModal)
    const sortedEmails = Object.keys(dailyDuties).sort((a, b) => getNameFromEmail(a).localeCompare(getNameFromEmail(b)));

    sortedEmails.forEach((email, index) => {
        const duties = dailyDuties[email];
        duties.sort((a, b) => a.time.localeCompare(b.time));

        // FIX: Case-insensitive search + Fallback
        const staff = staffData.find(s => s.email.toLowerCase() === email.toLowerCase());
        const fullName = staff ? staff.name : email;
        const firstName = getFirstName(fullName);
        // FIX: If staff not found, use the raw email from the duty list
        const staffEmail = staff ? staff.email : email;

        let phone = staff ? (staff.phone || "") : "";
        phone = phone.replace(/\D/g, '');
        if (phone.length === 10) phone = "91" + phone;

        const emailSubject = `Reminder: Exam Duty Tomorrow (${targetDateStr})`;
        const emailBody = generateProfessionalEmail(fullName, duties, "Exam Duty Tomorrow (Reminder)");
        const btnId = `email-btn-${index}`;

        const dutyKeys = duties.map(d => `${d.date} | ${d.time}`);
        

    // Check mail and WA separately
        let isMailed = true;
        let isWA = true;
        dutyKeys.forEach(k => {
            const as = invigilationSlots[k] && invigilationSlots[k].alertStatus && invigilationSlots[k].alertStatus[email];
            if (!as || !as.email) isMailed = false;
            if (!as || !as.wa) isWA = false;
        });

        const mailedBadge = isMailed ? '<span class="ml-1 text-[10px] bg-blue-100 text-blue-800 px-2 py-0.5 rounded border border-blue-200">✉ Mailed</span>' : '';
        const waBadge = isWA ? '<span class="ml-1 text-[10px] bg-green-100 text-green-800 px-2 py-0.5 rounded border border-green-200">✔ WA Sent</span>' : '';
        const newBadge = (!isMailed && !isWA) ? '<span class="ml-1 text-[10px] bg-red-100 text-red-800 px-2 py-0.5 rounded border border-red-200">🔔 New</span>' : '';
        const statusBadge = mailedBadge + waBadge + newBadge;

        const isNew = !isMailed; // Only email counts for "New" in bulk queue


        if (staffEmail) {
            window.currentEmailQueue.push({ 
                email: staffEmail, name: fullName, subject: emailSubject, body: emailBody, btnId: btnId,
                 isNew: !isMailed, dutyKeys: dutyKeys
            });
        }


        // *** UPDATED: Generate detailed daily message ***
        // WhatsApp (Elaborate & Detailed)
        const sessionsStr = duties.map(d => d.session).join(' & ');
        const waMsg = generateDailyWhatsApp(fullName, targetDateStr, duties);
        const waLink = phone ? `https://wa.me/${phone}?text=${encodeURIComponent(waMsg)}` : "#";

        // SMS (Shortest Possible)
        const smsMsg = generateDailySMS(firstName, targetDateStr, duties);
        const smsLink = phone ? `sms:${phone}?body=${encodeURIComponent(smsMsg)}` : "#";
        // *** NEW: Update Preview Box (Show 1st person's message) ***
        if (index === 0) {
            const previewEl = document.getElementById('notif-message-preview');
            if (previewEl) {
                previewEl.textContent = "--- WhatsApp Format ---\n" + waMsg + "\n\n--- SMS Format ---\n" + smsMsg;
            }
        }
        const shortDate = targetDateStr.slice(0, 5);


        const phoneDisabled = phone ? "" : "disabled";
        const emailDisabled = staffEmail ? "" : "disabled";
        const noEmailWarning = staffEmail ? "" : `<span class="text-red-500 text-xs ml-2">(No Email)</span>`;
        const safeName = fullName.replace(/'/g, "\\'");
        const safeSubject = emailSubject.replace(/'/g, "\\'");
        const safeBody = emailBody.replace(/'/g, "\\'").replace(/"/g, '&quot;').replace(/\n/g, '');

        list.innerHTML += `
            <div class="flex justify-between items-center bg-white border border-gray-200 p-3 rounded-lg shadow-sm hover:shadow-md transition mt-2">
                <div class="flex-1 min-w-0 pr-2">
                    <div class="font-bold text-gray-800 truncate">${fullName} ${noEmailWarning} ${statusBadge}</div>
                    <div class="text-xs text-gray-500 mt-1 font-bold text-indigo-600">Sessions: ${sessionsStr}</div>
                </div>
                <div class="flex gap-2 shrink-0">
                    <button id="${btnId}"  onclick="sendSingleEmail(this, '${staffEmail}', '${safeName}', '${safeSubject}', '${safeBody}')" data-duty-keys='${JSON.stringify(dutyKeys)}' ${emailDisabled} class="bg-gray-700 hover:bg-gray-800 text-white text-xs font-bold px-3 py-2 rounded shadow transition flex items-center gap-1">Mail</button>
                    <a href="${smsLink}" target="_blank" ${phoneDisabled} class="bg-green-600 hover:bg-green-700 text-white text-xs font-bold px-3 py-2 rounded shadow transition">SMS</a>
                    <a href="${waLink}" target="_blank" ${phoneDisabled} onclick="markAsSent(this); markUserAlerted('${email}', ${JSON.stringify(dutyKeys).replace(/"/g, "'")}, 'wa');" class="bg-orange-600 hover:bg-orange-700 text-white text-xs font-bold px-3 py-2 rounded shadow transition">WA Alert</a>
                </div>
            </div>

        `;
    });

    window.openModal('notification-modal');
}

// ==========================================
// 💬 UNIFIED MESSAGE GENERATORS (WhatsApp, SMS, Email)
// ==========================================

// --- 1. TIME HELPER (Global) ---
window.calculateReportTime = function(timeStr) {
    try {
        let [time, mod] = timeStr.split(' ');
        let [h, m] = time.split(':');
        let date = new Date();
        
        let hour = parseInt(h);
        if (mod === 'PM' && hour !== 12) hour += 12;
        if (mod === 'AM' && hour === 12) hour = 0;
        
        date.setHours(hour);
        date.setMinutes(parseInt(m));

        // Subtract 30 mins
        date.setMinutes(date.getMinutes() - 30);

        // Format back
        let rh = date.getHours();
        let rm = date.getMinutes();
        let rMod = rh >= 12 ? 'PM' : 'AM';
        rh = rh % 12;
        rh = rh ? rh : 12; // 0 becomes 12
        
        return `${String(rh).padStart(2, '0')}:${String(rm).padStart(2, '0')} ${rMod}`;
    } catch (e) { 
        return timeStr; // Fallback if parsing fails
    }
};

// --- 2. WEEKLY WHATSAPP (Professional & Official) ---
window.generateWeeklyWhatsApp = function(name, duties) {
    const now = new Date();
    const hours = now.getHours();
    
    let greeting = "Greetings";
    if (hours < 12) greeting = "Good Morning";
    else if (hours < 16) greeting = "Good Afternoon";
    else greeting = "Good Evening";

    const college = (typeof currentCollegeName !== 'undefined' ? currentCollegeName : localStorage.getItem('examCollegeName')) || "GOVERNMENT VICTORIA COLLEGE";
    
    let msg = `🏛️ *${college.toUpperCase()}*\n`;
    msg += `📝 *INVIGILATION DUTY INTIMATION*\n`;
    msg += `─────────────────────\n\n`;
    
    msg += `${greeting} *${name}*,\n\n`;
    msg += `This is an official intimation regarding your assigned invigilation duties. Please find the schedule below:\n\n`;

    duties.forEach(d => {
        const rTime = window.calculateReportTime(d.time);
        msg += `🗓 *${d.date}* (${d.day})\n`;
        msg += `⏰ ${d.session} Session  |  ${d.time}\n`;
        msg += `↪️ Report by: *${rTime}*\n`;
        msg += `─────────────────────\n`;
    });

    msg += `\n🛑 *GENERAL INSTRUCTIONS:*\n`;
    msg += `1️⃣ Please report to the Chief Superintendent's office *30 minutes prior* to the commencement of the examination.\n`;
    msg += `2️⃣ Mobile phones must be kept in *silent mode* inside the examination hall.\n`;
    msg += `3️⃣ View detailed guidelines: https://examflow-india.web.app/instructions.html\n\n`;
    
    msg += `♻️ *DUTY EXCHANGE / ADJUSTMENTS:*\n`;
    msg += `If you are unable to attend a session, please post a request in the Exam Portal:\n`;
    msg += `🔗 *Portal Link:* https://examflow-india.web.app/invigilation.html\n\n`;
    msg += `⚠️ *Important:* Posting a request does not exempt you from duty. You remain responsible until a colleague accepts your request.\n\n`;
    
    msg += `Thank you for your cooperation.\n\n`;
    msg += `Regards,\n`;
    msg += `*Chief Superintendent*\n`;
    msg += `Exam Cell, ${college}`;

    return msg;
};

// --- 3. WEEKLY SMS (Concise) ---
window.generateWeeklySMS = function(firstName, duties) {
   const shortList = duties.map(d => {
        const [dd, mm, yyyy] = d.date.split('.');
        const shortDate = `${dd}.${mm}`;
        return `${shortDate}(${d.session})`;
    }).join(', ');

    return `${firstName}: Exam Duties: ${shortList}. Portal: https://examflow-india.web.app/invigilation.html -CS`;
};

// --- 4. DAILY WHATSAPP (Reminder) ---
window.generateDailyWhatsApp = function(name, dateStr, duties) {
    const college = (typeof currentCollegeName !== 'undefined' ? currentCollegeName : localStorage.getItem('examCollegeName')) || "Exam Cell";

    let dutyList = "";
    duties.forEach(d => {
        const rTime = window.calculateReportTime(d.time);
        dutyList += `\n▪️ *Session:* ${d.session} (${d.time})\n   🕒 *Report by:* ${rTime}\n`;
    });

    return `🔔 *DUTY REMINDER FOR TOMORROW* 🔔\n\n` +
           `Dear *${name}*,\n\n` +
           `This is a reminder regarding your invigilation duty scheduled for tomorrow, *${dateStr}*.\n\n` +
           `*Duty Details:*${dutyList}\n` +
           `🛑 *INSTRUCTIONS:*\n` +
           `1. Report to Chief Supdt office *30 mins before* exam.\n` +
           `2. Keep mobile phones in *silent mode*.\n\n` +
           `♻️ *Portal:* https://examflow-india.web.app/invigilation.html\n\n` +
           `Thank you,\n` +
           `*Chief Superintendent*\n${college}\n` + 
           `_Automated Alert_`;
};

// --- 5. DAILY SMS (Concise) ---
window.generateDailySMS = function(firstName, dateStr, duties) {
    const sessions = duties.map(d => d.session).join('&');
    const firstTime = window.calculateReportTime(duties[0].time);
    return `${firstName}: Duty Tmrw ${dateStr} (${sessions}). Report ${firstTime}. Link: https://examflow-india.web.app/invigilation.html -CS`;
};

// --- 6. GOOGLE CALENDAR LINK GENERATOR (For Email Action Buttons) ---
window.createGoogleCalendarDutyLink = function(d, collegeName) {
    try {
        const college = collegeName || (typeof currentCollegeName !== 'undefined' ? currentCollegeName : localStorage.getItem('examCollegeName')) || "Government Victoria College";
        const [dayStr, monthStr, yearStr] = (d.date || "").split('.');
        if (!dayStr || !monthStr || !yearStr) return "https://calendar.google.com/calendar/render";

        const day = String(dayStr).padStart(2, '0');
        const month = String(monthStr).padStart(2, '0');
        const year = String(yearStr);

        const isAN = d.session === 'AN' || (d.time && (d.time.includes('PM') || d.time.startsWith('12:') || d.time.startsWith('13:') || d.time.startsWith('14:')));

        let h = isAN ? 13 : 9;
        let m = 30;

        if (d.time && d.time.includes(':')) {
            const parts = d.time.trim().split(' ');
            const [hStr, mStr] = parts[0].split(':');
            let parsedH = parseInt(hStr, 10);
            let parsedM = parseInt(mStr, 10) || 0;
            const mod = parts[1] ? parts[1].toUpperCase() : (isAN ? 'PM' : 'AM');
            if (mod === 'PM' && parsedH !== 12) parsedH += 12;
            if (mod === 'AM' && parsedH === 12) parsedH = 0;
            if (!isNaN(parsedH)) {
                h = parsedH;
                m = parsedM;
            }
        }

        const examStartDate = new Date(year, parseInt(month, 10) - 1, parseInt(day, 10), h, m);
        const reportDate = new Date(examStartDate.getTime() - 30 * 60 * 1000);
        const endDate = new Date(examStartDate.getTime() + 3 * 60 * 60 * 1000);

        const pad = (n) => String(n).padStart(2, '0');
        const startIso = `${year}${month}${day}T${pad(reportDate.getHours())}${pad(reportDate.getMinutes())}00`;
        const endIso = `${year}${month}${day}T${pad(endDate.getHours())}${pad(endDate.getMinutes())}00`;

        const reportTimeStr = (typeof window.calculateReportTime === 'function' && d.time)
            ? window.calculateReportTime(d.time)
            : `${pad(reportDate.getHours() % 12 || 12)}:${pad(reportDate.getMinutes())} ${reportDate.getHours() >= 12 ? 'PM' : 'AM'}`;

        const eventTitle = encodeURIComponent(`Exam Duty (${d.session || 'FN'}) [Report ${reportTimeStr}] - ${college}`);
        const details = encodeURIComponent(
            `📝 INVIGILATION DUTY INTIMATION\n` +
            `----------------------------------------\n` +
            `• Date: ${d.date} (${d.day || ''})\n` +
            `• Session: ${d.session} (${d.time})\n` +
            `• ⏰ Mandatory Reporting Time: ${reportTimeStr} (Report to Chief Superintendent's office 30 mins prior)\n` +
            `• Exam Portal: https://examflow-india.web.app/invigilation.html\n\n` +
            `🔔 REMINDER INSTRUCTIONS:\n` +
            `Make sure your Google Calendar notifications are active so you receive pre-departure alarms.`
        );
        const location = encodeURIComponent(`${college}, Examination Wing`);

        return `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${eventTitle}&dates=${startIso}/${endIso}&details=${details}&location=${location}`;
    } catch (e) {
        return "https://calendar.google.com/calendar/render";
    }
};

// --- 7. PROFESSIONAL EMAIL GENERATOR (Unified with Google Calendar Integration) ---
window.generateProfessionalEmail = function(name, dutiesArray, title) {
    const collegeName = (typeof currentCollegeName !== 'undefined' ? currentCollegeName : localStorage.getItem('examCollegeName')) || "Government Victoria College";
    const safeTitle = title || "Invigilation Duty Schedule";
    const isTomorrowReminder = Boolean(safeTitle && (safeTitle.includes("Tomorrow") || safeTitle.includes("Reminder")));

    const primaryGCalUrl = (dutiesArray && dutiesArray.length > 0)
        ? window.createGoogleCalendarDutyLink(dutiesArray[0], collegeName)
        : "https://calendar.google.com/calendar/render";

    let rows = (dutiesArray || []).map(d => {
        const reportTime = (typeof window.calculateReportTime === 'function' && d.time)
            ? window.calculateReportTime(d.time)
            : "30 mins prior";
        const gcalUrl = (typeof window.createGoogleCalendarDutyLink === 'function')
            ? window.createGoogleCalendarDutyLink(d, collegeName)
            : "https://calendar.google.com/calendar/render";

        return `
        <tr style="border-bottom: 1px solid #eee;">
            <td style="padding: 12px; border: 1px solid #e5e7eb; color: #374151;">
                <strong>${d.date}</strong> <br> 
                <span style="font-size: 11px; color: #6b7280; text-transform: uppercase;">${d.day || ''}</span>
            </td>
            <td style="padding: 12px; border: 1px solid #e5e7eb; color: #374151;">
                <span style="background-color: #f3f4f6; padding: 2px 6px; border-radius: 4px; font-weight: bold; font-size: 11px;">${d.session || 'FN'}</span> 
                ${d.time || ''}
            </td>
            <td style="padding: 12px; border: 1px solid #e5e7eb; color: #c0392b; font-weight: bold;">
                ${reportTime}
            </td>
            <td style="padding: 12px; border: 1px solid #e5e7eb; text-align: center;">
                <a href="${gcalUrl}" target="_blank" style="display: inline-block; background-color: #4f46e5; color: #ffffff !important; padding: 7px 12px; border-radius: 4px; font-size: 11px; font-weight: bold; text-decoration: none; white-space: nowrap;">
                    📅 + Google Cal
                </a>
            </td>
        </tr>`;
    }).join('');

    // Special Alert Banner for Previous-Day / Urgent Tomorrow Reminders (Placed at bottom of email body)
    const tomorrowBanner = isTomorrowReminder ? `
        <div style="background: linear-gradient(135deg, #fff7ed 0%, #ffedd5 100%); border: 1px solid #fdba74; border-radius: 8px; padding: 18px 16px; margin: 22px 0 0 0; text-align: center;">
            <p style="margin: 0 0 10px 0; color: #9a3412; font-weight: bold; font-size: 14px;">
                ⏰ Tomorrow Morning's Duty Alert: Don't miss your session!
            </p>
            <a href="${primaryGCalUrl}" target="_blank" style="display: inline-block; background-color: #ea580c; color: #ffffff !important; padding: 11px 22px; border-radius: 6px; font-weight: bold; font-size: 13px; text-decoration: none; box-shadow: 0 2px 4px rgba(234, 88, 12, 0.25);">
                🔔 Add Tomorrow's Duty to Google Calendar with Alert
            </a>
            <p style="margin: 8px 0 0 0; color: #7c2d12; font-size: 11px;">
                Starts at mandatory reporting time so your phone alerts you before departure.
            </p>
        </div>` : '';

    return `
    <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; max-width: 600px; border: 1px solid #e5e7eb; border-radius: 8px; overflow: hidden; background-color: #ffffff; margin: 0 auto;">
        <div style="background-color: #4f46e5; color: white; padding: 20px; text-align: center;">
            <!-- ✅ College Logo -->
            <img src="https://examflow-india.web.app/CollegeLogo.png" alt="Logo" style="height: 50px; width: auto; margin-bottom: 2px; display: inline-block;">
            <h2 style="margin: 0; font-size: 18px; text-transform: uppercase; letter-spacing: 0.5px;">${collegeName}</h2>
            <p style="margin: 5px 0 0; font-size: 13px; opacity: 0.9;">${safeTitle}</p>
        </div>

        <div style="padding: 25px;">
            <p style="font-size: 15px; color: #111827; margin-top: 0;">Dear <b>${name}</b>,</p>
            <p style="color: #4b5563; line-height: 1.6; font-size: 14px;">
                This is an official intimation regarding your invigilation duties. Please find your schedule below:
            </p>
            
            <table style="width: 100%; border-collapse: collapse; margin: 20px 0; font-size: 13px;">
                <thead>
                    <tr style="background-color: #f9fafb; text-align: left;">
                        <th style="padding: 10px; border: 1px solid #e5e7eb; font-weight: 600; color: #4b5563;">Date</th>
                        <th style="padding: 10px; border: 1px solid #e5e7eb; font-weight: 600; color: #4b5563;">Session</th>
                        <th style="padding: 10px; border: 1px solid #e5e7eb; font-weight: 600; color: #4b5563;">Reporting Time</th>
                        <th style="padding: 10px; border: 1px solid #e5e7eb; font-weight: 600; color: #4b5563; text-align: center;">Calendar</th>
                    </tr>
                </thead>
                <tbody>${rows}</tbody>
            </table>

            <div style="margin-top: 15px; padding: 12px; background-color: #eef2ff; border-left: 4px solid #6366f1; border-radius: 4px; font-size: 12px; color: #3730a3;">
                <strong>📅 Google Calendar Reminder:</strong> Tap <strong>"+ Google Cal"</strong> next to any session above to sync it directly to your personal Google Calendar. Your phone will trigger an alert before your reporting time.
            </div>

            <div style="background-color: #fffbeb; border-left: 4px solid #f59e0b; padding: 15px; border-radius: 4px; margin-top: 20px;">
                <strong style="color: #92400e; font-size: 13px;">🛑 Instructions:</strong>
                <ul style="margin: 8px 0 0 20px; padding: 0; color: #78350f; font-size: 13px; line-height: 1.6;">
                    <li>Please report to the <strong>Chief Superintendent's office 30 minutes prior</strong> to the commencement of the examination.</li>
                    <li>Mobile phones must be kept in <strong>silent mode</strong> inside the hall.</li>
                    <li><a href="https://examflow-india.web.app/instructions.html" style="color: #d97706; text-decoration: underline;">View General Instructions</a></li>
                </ul>
            </div>

            <div style="margin-top: 15px; padding: 10px; background-color: #f3f4f6; border-radius: 4px; font-size: 13px; color: #374151;">
                <p style="margin: 0 0 8px 0;">
                    ♻️ For adjustments, please post in the <a href="https://examflow-india.web.app/invigilation.html" style="color: #4f46e5; font-weight: bold;">Exam Portal</a>.
                </p>
                <p style="margin: 0; color: #dc2626; font-weight: bold;">
                    Important: If your Exchange Request is not picked up, you must arrange a replacement personally.
                </p>
            </div>

            ${tomorrowBanner}
        </div>

        <div style="background-color: #f9fafb; padding: 15px; text-align: center; border-top: 1px solid #e5e7eb;">
            <p style="margin: 0; font-size: 12px; color: #6b7280; line-height: 1.4;">
                <strong>Exam Cell, ${collegeName}, Palakkad</strong><br>
                This is an automated system alert. Please do not reply directly to this email.
            </p>
        </div>
    </div>
    `;
};

// --- 8. ALIAS FOR BACKWARD COMPATIBILITY ---
// This ensures that any code calling 'generateHtmlEmailBody' still works but uses the new beautiful template.
window.generateHtmlEmailBody = window.generateProfessionalEmail;

// --- 8. UI HELPER: Mark Sent ---
window.markAsSent = function (btn) {
    btn.classList.remove('bg-blue-600', 'bg-orange-600', 'hover:bg-blue-700', 'hover:bg-orange-700');
    btn.classList.add('bg-green-600', 'hover:bg-green-700', 'cursor-default');
    btn.innerHTML = `
        <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"></path></svg>
        Sent
    `;
};

// --- 9. SEND SESSION SMS (Native App) ---
window.sendSessionSMS = function (key) {
    const slot = invigilationSlots[key];
    if (!slot || slot.assigned.length === 0) return UiModal.alert("No staff assigned.");

    // 1. Get Data
    const [dateStr, timeStr] = key.split(' | ');
    const reportTime = window.calculateReportTime(timeStr);

    // 2. Gather Phones
    const phones = [];
    slot.assigned.forEach(email => {
        const s = staffData.find(st => st.email === email);
        if (s && s.phone) {
            let p = s.phone.replace(/\D/g, '');
            if (p.length === 10) p = `91${p}`;
            phones.push(p);
        }
    });

    if (phones.length === 0) return UiModal.alert("No valid phone numbers found.");

    // 3. Create Message
    const msg = `Duty: ${dateStr} ${timeStr}. Report: ${reportTime}. Link: https://examflow-india.web.app/invigilation.html -CS GVC`;

    // 4. Launch Native SMS App
    window.location.href = `sms:${phones.join(',')}?body=${encodeURIComponent(msg)}`;
};


// --- YEARLY ATTENDANCE CSV EXPORT (Updated Status) ---
window.downloadAttendanceCSV = function () {
    // Collect all available academic years from invigilationSlots that have attendance
    const availableYearsMap = {};
    Object.keys(invigilationSlots).forEach(key => {
        const slot = invigilationSlots[key];
        if (!slot.attendance || slot.attendance.length === 0) return;
        const dateObj = parseDate(key);
        const acYear = getAcademicYearForDate(dateObj);
        availableYearsMap[acYear.label] = acYear;
    });

    const availableYearLabels = Object.keys(availableYearsMap).sort().reverse();

    if (availableYearLabels.length === 0) {
        return UiModal.alert("No attendance records found.");
    }

    const selectEl = document.getElementById('download-register-ay-select');
    if (selectEl) {
        selectEl.innerHTML = '';
        availableYearLabels.forEach(label => {
            const option = document.createElement('option');
            option.value = label;
            option.textContent = label;
            selectEl.appendChild(option);
        });
    }

    window.openModal('download-register-modal');
};

window.executeDownloadAttendanceCSV = function() {
    const selectEl = document.getElementById('download-register-ay-select');
    if (!selectEl) return;
    const selectedLabel = selectEl.value;
    if (!selectedLabel) return;

    // Collect all available academic years to get the acYear object
    const availableYearsMap = {};
    Object.keys(invigilationSlots).forEach(key => {
        const slot = invigilationSlots[key];
        if (!slot.attendance || slot.attendance.length === 0) return;
        const dateObj = parseDate(key);
        const acYear = getAcademicYearForDate(dateObj);
        availableYearsMap[acYear.label] = acYear;
    });

    const selectedAcYear = availableYearsMap[selectedLabel];
    if (!selectedAcYear) {
        return UiModal.alert("Selected Academic Year not found.");
    }

    window.closeModal('download-register-modal');

    const acYear = selectedAcYear;
    const rows = [];

    // Header Row
    rows.push(['Date', 'Session', 'Exam Name', 'Faculty Name', 'Department', 'Designation', 'Duty Status', 'Phone']);

    // 1. Get Sorted Sessions
    const sortedKeys = Object.keys(invigilationSlots).sort((a, b) => {
        const dateA = parseDate(a);
        const dateB = parseDate(b);
        return dateA - dateB;
    });

    sortedKeys.forEach(key => {
        const slot = invigilationSlots[key];
        const dateObj = parseDate(key);

        // Filter by Academic Year
        if (dateObj < acYear.start || dateObj > acYear.end) return;

        // Only process if attendance is marked
        if (!slot.attendance || slot.attendance.length === 0) return;

        const [dateStr, timeStr] = key.split(' | ');
        const sessionType = (timeStr.includes("PM") || timeStr.startsWith("12")) ? "AN" : "FN";
        const examName = slot.examName || "University Examination";

        // Identify Supervision
        const csEmail = slot.supervision ? slot.supervision.cs : "";
        const sasEmail = slot.supervision ? slot.supervision.sas : "";

        slot.attendance.forEach(email => {
            const staff = staffData.find(s => s.email === email);
            const name = staff ? staff.name : getNameFromEmail(email);
            const dept = staff ? staff.dept : "N/A";
            const desig = staff ? staff.designation : "N/A";
            const phone = staff ? (staff.phone || "") : "";

            // Determine Role (Updated Abbreviations)
            let status = "Invigilator";
            if (email === csEmail) status = "CS";
            else if (email === sasEmail) status = "SAS";

            // Add Row
            rows.push([
                dateStr,
                sessionType,
                `"${examName}"`,
                `"${name}"`,
                `"${dept}"`,
                `"${desig}"`,
                status,
                phone
            ]);
        });
    });

    if (rows.length <= 1) {
        return UiModal.alert("No attendance records found for this Academic Year.");
    }

    // Generate CSV
    const csvContent = rows.map(e => e.join(",")).join("\n");
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.setAttribute("href", url);
    link.setAttribute("download", `Attendance_Register_${acYear.label}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
};
// ==========================================
// 📤 BULK STAFF UPLOAD LOGIC
// ==========================================

// 1. Download Template (Updated for DD-MM-YY)
window.downloadStaffTemplate = function () {
    // Header clearly indicates format
    const headers = ["Name", "Email", "Phone", "Department", "Designation", "Joining Date (DD-MM-YY)"];
    // Sample follows the format
    const sample = ["John Doe,john@example.com,9876543210,Physics,Assistant Professor,01-06-23"];

    const csvContent = "data:text/csv;charset=utf-8," + headers.join(",") + "\n" + sample.join("\n");
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement("a");
    link.setAttribute("href", encodedUri);
    link.setAttribute("download", "Staff_Upload_Template.csv");
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
}

// 2. Global Vars for Upload State
let tempStaffData = [];
let tempUniqueStaff = [];

// 3. Handle File Selection
window.handleStaffCSVUpload = function (input) {
    const file = input.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = function (e) {
        const text = e.target.result;
        processStaffCSV(text);
        input.value = ''; // Reset
    };
    reader.readAsText(file);
}

// 4. Parse & Analyze CSV (Robust Date Parsing)
function processStaffCSV(csvText) {
    const lines = csvText.split('\n');
    if (lines.length < 2) return UiModal.alert("CSV is empty or invalid.");

    const headers = lines[0].split(',').map(h => h.trim().toLowerCase().replace(/['"]+/g, ''));

    // Column Mapping
    const getIndex = (possibleNames) => headers.findIndex(h => possibleNames.some(name => h.includes(name)));

    const nameIdx = getIndex(['name', 'staff name', 'faculty']);
    const emailIdx = getIndex(['email', 'gmail', 'mail']);
    const phoneIdx = getIndex(['phone', 'mobile', 'whatsapp']);
    const deptIdx = getIndex(['dept', 'department']);
    const desigIdx = getIndex(['designation', 'role']);
    const joinIdx = getIndex(['joining date', 'join date', 'doj', 'date of joining']);

    if (nameIdx === -1 || emailIdx === -1 || deptIdx === -1) {
        UiModal.alert(`Error: Missing required columns (Name, Email, Department).\nFound headers: ${headers.join(', ')}`);
        return;
    }

    const parsedData = [];

    // --- FIXED DATE HELPER (Handles DD-MM-YY & DD-MM-YYYY) ---
    const formatDate = (dateStr) => {
        if (!dateStr) return getIsoDateLocal();
        try {
            let cleanStr = dateStr.replace(/[./]/g, '-').trim();
            let parts = cleanStr.split('-');

            let y, m, d;
            if (parts.length !== 3) return getIsoDateLocal();

            // Case 1: YYYY-MM-DD
            if (parts[0].length === 4) { y = parts[0]; m = parts[1]; d = parts[2]; }
            // Case 2: DD-MM-YYYY
            else if (parts[2].length === 4) { y = parts[2]; m = parts[1]; d = parts[0]; }
            // Case 3: DD-MM-YY (Auto-add "20")
            else if (parts[2].length === 2) { y = "20" + parts[2]; m = parts[1]; d = parts[0]; }
            else { return getIsoDateLocal(); }

            // Pad single digits (6 -> 06)
            m = m.padStart(2, '0');
            d = d.padStart(2, '0');

            return `${y}-${m}-${d}`; // HTML5 Input Standard
        } catch (e) {
            return getIsoDateLocal();
        }
    };

    // Parse Rows
    for (let i = 1; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;

        const regex = /,(?=(?:(?:[^"]*"){2})*[^"]*$)/; // Handle commas in quotes
        const row = line.split(regex).map(val => val.trim().replace(/^"|"$/g, ''));

        const name = row[nameIdx];
        const email = row[emailIdx];

        if (name && email) {
            parsedData.push({
                name: name,
                email: email,
                phone: phoneIdx !== -1 ? row[phoneIdx] : "",
                dept: deptIdx !== -1 ? row[deptIdx] : "",
                designation: desigIdx !== -1 ? row[desigIdx] : "Assistant Professor",
                joiningDate: joinIdx !== -1 ? formatDate(row[joinIdx]) : getIsoDateLocal(),
                // Defaults
                dutiesDone: 0,
                roleHistory: [],
                preferredDays: [1, 2, 3, 4, 5, 6] // Default Full Availability
            });
        }
    }

    if (parsedData.length === 0) {
        UiModal.alert("No valid data found in CSV.");
        return;
    }

    // Analyze Conflicts
    tempStaffData = parsedData;
    const existingEmails = new Set(staffData.map(s => s.email.toLowerCase()));
    tempUniqueStaff = parsedData.filter(s => !existingEmails.has(s.email.toLowerCase()));

    // Show Modal
    document.getElementById('staff-existing-count').textContent = staffData.length;
    document.getElementById('staff-new-count').textContent = parsedData.length;
    document.getElementById('staff-unique-count').textContent = tempUniqueStaff.length;

    window.openModal('staff-conflict-modal');
}

// 5. Modal Button Listeners
document.getElementById('btn-staff-merge').addEventListener('click', async () => {
    if (tempUniqueStaff.length === 0) {
        await UiModal.alert("No new unique staff to add.");
        window.closeModal('staff-conflict-modal');
        return;
    }

    tempUniqueStaff.forEach(s => { if (s?.email) clearDeletedStaffEmail(s.email); });
    staffData = [...staffData, ...tempUniqueStaff];
    await syncStaffToCloud();

    // Optional: Grant access if using whitelist
    if (typeof addStaffAccess === 'function') {
        for (const s of tempUniqueStaff) { await addStaffAccess(s.email); }
    }

    await UiModal.alert(`✅ Successfully added ${tempUniqueStaff.length} new staff members.`);
    window.closeModal('staff-conflict-modal');
    renderStaffTable();
    updateAdminUI();
});

// 5. Replace Logic (Overwrite Database) - FIXED
document.getElementById('btn-staff-replace').addEventListener('click', async () => {
    if (await UiModal.confirm("⚠️ WARNING: This will DELETE all existing staff data and replace it with the CSV data.\n\nAre you sure?")) {
        staffData = tempStaffData;
        staffData.forEach(s => { if (s?.email) clearDeletedStaffEmail(s.email); });
        await syncStaffToCloud();

        // *** FIX: Grant Access to New List ***
        if (typeof addStaffAccess === 'function') {
            // Optional: Clear old access list first if you want strict replacement
            // For now, we just ensure new people get access
            let count = 0;
            for (const s of staffData) {
                await addStaffAccess(s.email);
                count++;
            }
            console.log(`Access granted to ${count} staff.`);
        }
        // **************************************

        await UiModal.alert("✅ Database replaced successfully & Permissions updated.");
        window.closeModal('staff-conflict-modal');
        renderStaffTable();
        updateAdminUI();
    }
});

// --- MAINTENANCE: MANAGE HISTORICAL DATA ---

window.openManageHistoricalDataModal = async function() {
    await window.ensureAllHistoricalSlotsLoaded();
    const currentAY = getCurrentAcademicYear();
    const historicalAYs = {}; // label -> { acYear, recordCount }

    // Aggregate records by Academic Year
    Object.keys(invigilationSlots).forEach(key => {
        const dateObj = parseDate(key);
        const acYear = getAcademicYearForDate(dateObj);
        
        // Skip current Academic Year (Protection)
        if (acYear.label === currentAY.label) return;

        if (!historicalAYs[acYear.label]) {
            historicalAYs[acYear.label] = { acYear, recordCount: 0 };
        }
        historicalAYs[acYear.label].recordCount++;
    });

    const labels = Object.keys(historicalAYs).sort(); // Sort chronological

    if (labels.length === 0) {
        return UiModal.alert("No past Academic Year data is available for deletion.\n(The Current Academic Year is protected).");
    }

    const selectEl = document.getElementById('historical-ay-select');
    if (selectEl) {
        selectEl.innerHTML = '';
        labels.forEach(label => {
            const count = historicalAYs[label].recordCount;
            const option = document.createElement('option');
            option.value = label;
            option.textContent = `${label} (${count} records)`;
            selectEl.appendChild(option);
        });
    }

    window.openModal('historical-data-modal');
};

window.confirmDeleteHistoricalData = async function() {
    await window.ensureAllHistoricalSlotsLoaded();
    const selectEl = document.getElementById('historical-ay-select');
    if (!selectEl) return;
    
    const targetLabel = selectEl.value;
    if (!targetLabel) return;

    const currentAY = getCurrentAcademicYear();
    if (targetLabel === currentAY.label) {
        await UiModal.alert("SECURITY ERROR: Cannot delete the Current Academic Year.");
        return;
    }

    if (!await UiModal.confirm(`⚠️ CRITICAL WARNING: You are about to PERMANENTLY DELETE all data for Academic Year ${targetLabel}.\n\nHave you downloaded all necessary reports and certificates for this year?\n\nClick OK to permanently delete.`)) {
        return;
    }

    if (!await UiModal.confirm(`FINAL CONFIRMATION:\nAre you absolutely sure you want to delete ${targetLabel}? This cannot be undone.`)) {
        return;
    }

    const newSlots = {};
    let removedCount = 0;

    Object.keys(invigilationSlots).forEach(key => {
        const dateObj = parseDate(key);
        const acYear = getAcademicYearForDate(dateObj);

        // Keep slots that DO NOT match the target academic year
        if (acYear.label !== targetLabel) {
            newSlots[key] = invigilationSlots[key];
        } else {
            removedCount++;
        }
    });

    const previousSlots = { ...invigilationSlots };

    if (removedCount > 0) {
        invigilationSlots = newSlots;
        
        // Use authoritative sync to permanently wipe the historical data
        const success = await syncSlotsToCloud("SYSTEM_WIPE"); 
        
        if (success !== false) {
            logActivity("Data Cleanup", `Admin surgically deleted ${removedCount} records for AY ${targetLabel}.`);
            window.closeModal('historical-data-modal');
            renderSlotsGridAdmin();
            await UiModal.alert(`✅ Surgical Cleanup Complete.\n\nPermanently removed ${removedCount} records for Academic Year ${targetLabel}.`);
        } else {
            // Rollback local memory if cloud sync fails
            invigilationSlots = previousSlots;
            await UiModal.alert("❌ Failed to delete historical data from the cloud. Please check your connection and try again. Your local view has been restored.");
        }
    } else {
        await UiModal.alert("No records found for that academic year.");
        window.closeModal('historical-data-modal');
    }
};



// --- STAFF MANAGEMENT: ADD & EDIT ---

// Helper to toggle weekly days visibility
function toggleDaysVisibility() {
    const desig = document.getElementById('stf-designation').value;
    const wrapper = document.getElementById('weekly-availability-section');
    if (wrapper) {
        if (desig === "Guest Lecturer") {
            wrapper.classList.remove('hidden');
        } else {
            wrapper.classList.add('hidden');
        }
    }
}

window.openAddStaffModal = function () {
    // Clear Form
    document.getElementById('stf-edit-index').value = "";
    document.getElementById('stf-name').value = "";
    document.getElementById('stf-email').value = "";
    document.getElementById('stf-email').disabled = false;
    document.getElementById('stf-phone').value = "";
    document.getElementById('stf-dept').value = "";
    document.getElementById('stf-designation').value = "";
    document.getElementById('stf-join').value = "";

    // Reset Days
    document.querySelectorAll('.stf-day-chk').forEach(c => c.checked = true);

    // Attach Listener for Designation Change
    const desigSelect = document.getElementById('stf-designation');
    if (desigSelect) {
        desigSelect.onchange = toggleDaysVisibility;
    }
    toggleDaysVisibility(); // Run once to set initial state

    document.getElementById('staff-modal-title').textContent = "Add New Invigilator";
    window.openModal('add-staff-modal');
}

window.editStaff = function (index) {
    const staff = staffData[index];
    if (!staff) return;

    // Populate Form
    document.getElementById('stf-edit-index').value = index;
    document.getElementById('stf-name').value = staff.name;
    document.getElementById('stf-email').value = staff.email;
    document.getElementById('stf-email').disabled = false;
    document.getElementById('stf-phone').value = staff.phone || "";
    document.getElementById('stf-dept').value = staff.dept;
    document.getElementById('stf-designation').value = staff.designation;
    document.getElementById('stf-join').value = staff.joiningDate || "";

    // Populate Days
    const days = staff.preferredDays || [1, 2, 3, 4, 5, 6];
    document.querySelectorAll('.stf-day-chk').forEach(c => {
        c.checked = days.includes(parseInt(c.value));
    });

    // Attach Listener
    const desigSelect = document.getElementById('stf-designation');
    if (desigSelect) {
        desigSelect.onchange = toggleDaysVisibility;
    }
    toggleDaysVisibility(); // Run once to set correct state

    document.getElementById('staff-modal-title').textContent = "Edit Staff Profile";
    window.openModal('add-staff-modal');
}


// --- HELPER: Professional HTML Email Generator is canonically defined above with unified Google Calendar Integration ---


// --- HELPER: Convert WhatsApp Text to HTML for Email ---
function formatMessageForEmail(text) {
    if (!text) return "";
    let html = text
        .replace(/\n/g, '<br>')
        .replace(/\*(.*?)\*/g, '<b>$1</b>')       // Bold *text*
        .replace(/_(.*?)_/g, '<i>$1</i>');       // Italic _text_
    return html;
}


window.sendBulkEmails = async function (mode) {
    // Determine the target queue based on Mode
    let queue = window.currentEmailQueue;
    if (mode === 'new') {
        queue = queue.filter(item => item.isNew);
    }

    if (queue.length === 0) return await UiModal.alert("No emails match this criteria. Everyone is already alerted!");
    if (!await UiModal.confirm(`Send ${queue.length} emails to faculty members?`)) return;

    // UI Setup
    const progressBar = document.getElementById('bulk-progress-bar');
    const progressFill = document.getElementById('bulk-progress-fill');
    const statusText = document.getElementById('bulk-status-text');

    if (progressBar) progressBar.classList.remove('hidden');
    if (statusText) statusText.classList.remove('hidden');

    let sentCount = 0;
    
    for (let i = 0; i < queue.length; i++) {
        const item = queue[i];
        
        if (statusText) statusText.textContent = `Sending ${i+1} of ${queue.length} to ${item.name}...`;
        if (progressFill) progressFill.style.width = `${Math.round(((i+1) / queue.length) * 100)}%`;

        const rowBtn = document.getElementById(item.btnId);
        if (rowBtn) { rowBtn.textContent = "..."; rowBtn.disabled = true; }

        try {
            await fetch(googleScriptUrl, {
                method: "POST", mode: "no-cors",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ to: item.email, subject: item.subject, body: item.body })
            });

            if (rowBtn) {
                rowBtn.innerHTML = "✅";
                rowBtn.classList.remove('bg-gray-700', 'hover:bg-gray-800');
                rowBtn.classList.add('bg-green-600', 'cursor-default');
            }
            sentCount++;
            window.markUserAlerted(item.email, item.dutyKeys); // Saves the state to Cloud

            await new Promise(r => setTimeout(r, 800)); 
        } catch (e) {
            if (rowBtn) { rowBtn.textContent = "Failed"; rowBtn.disabled = false; }
        }
    }

    if (statusText) statusText.textContent = "Completed.";
    await UiModal.alert(`Batch Complete.\\nSent ${sentCount} emails.`);
    if (typeof logActivity === 'function') logActivity("Bulk Email", `Sent ${sentCount} duty intimations (${mode}).`);
};




// --- HELPER: Consolidated Department Email Template ---
function generateDepartmentConsolidatedEmail(deptName, facultyData, weekNum, monthStr) {
    const collegeName = collegeData.examCollegeName || "Government Victoria College";

    let tableRows = "";

    // 1. Build Table Rows
    // facultyData is an array of { name: "John", duties: [ {date, session, time}, ... ] }
    facultyData.sort((a, b) => a.name.localeCompare(b.name));

    facultyData.forEach((f, index) => {
        const bgClass = index % 2 === 0 ? "#ffffff" : "#f9fafb";

        // Rowspan for Faculty Name
        const rowSpan = f.duties.length;

        f.duties.forEach((d, dIndex) => {
            const nameCell = (dIndex === 0)
                ? `<td rowspan="${rowSpan}" style="padding: 8px; border: 1px solid #ddd; font-weight: bold; vertical-align: top; background-color: ${bgClass};">${f.name}</td>`
                : "";

            tableRows += `
            <tr style="background-color: ${bgClass};">
                ${nameCell}
                <td style="padding: 8px; border: 1px solid #ddd;">${d.date}</td>
                <td style="padding: 8px; border: 1px solid #ddd;">${d.session}</td>
                <td style="padding: 8px; border: 1px solid #ddd; color: #555;">${d.time}</td>
            </tr>`;
        });
    });

    return `
    <div style="font-family: Helvetica, Arial, sans-serif; color: #333; line-height: 1.6; max-width: 800px;">


        <!-- ✅ NEW: Header Block with Logo -->
        <div style="background-color: #4f46e5; color: white; padding: 20px; text-align: center; border-radius: 6px 6px 0 0; margin-bottom: 20px;">
            <img src="https://examflow-india.web.app/CollegeLogo.png" alt="Logo" style="height: 50px; width: auto; margin-bottom: 2px; display: inline-block;">
            <h2 style="margin: 0; font-size: 18px; text-transform: uppercase;">${collegeName}</h2>
            <p style="margin: 5px 0 0; font-size: 13px; opacity: 0.9;">Department Duty List</p>
        </div>
    
        <p>Dear Head of Department (<b>${deptName}</b>),</p>
        <p>Please find below the consolidated invigilation duty list for faculty members of your department for <b>Week ${weekNum} (${monthStr})</b>.</p>
        
        <table style="width: 100%; border-collapse: collapse; margin: 15px 0; font-size: 13px;">
            <thead>
                <tr style="background-color: #4f46e5; color: white; text-align: left;">
                    <th style="padding: 10px; border: 1px solid #4f46e5; width: 30%;">Faculty Name</th>
                    <th style="padding: 10px; border: 1px solid #4f46e5;">Date</th>
                    <th style="padding: 10px; border: 1px solid #4f46e5;">Session</th>
                    <th style="padding: 10px; border: 1px solid #4f46e5;">Time</th>
                </tr>
            </thead>
            <tbody>
                ${tableRows}
            </tbody>
        </table>

        <p style="font-size: 13px; color: #666;">
            <i>Note: Individual notifications have been sent to the respective faculty members.</i>
        </p>
        
        <hr style="border: 0; border-top: 1px solid #eee; margin: 20px 0;">
        <p style="font-size: 12px; color: #999;">
            <b>Exam Cell, ${collegeName}</b>
        </p>
    </div>
    `;
}

// --- NEW: Daily Completion Email Template ---
function generateDepartmentCompletionEmail(deptName, facultyData, dateStr) {
    const collegeName = (typeof collegeData !== 'undefined' ? collegeData.examCollegeName : "") || "Government Victoria College";
    let rows = "";
    
    facultyData.sort((a,b) => a.name.localeCompare(b.name)).forEach((f, idx) => {
        const bg = idx % 2 === 0 ? "#ffffff" : "#f9fafb";
        f.duties.forEach((d, dIdx) => {
            const nameCell = (dIdx === 0) ? `<td rowspan="${f.duties.length}" style="padding: 10px; border: 1px solid #ddd; font-weight: bold; vertical-align: top; background-color: ${bg};">${f.name}</td>` : "";
            rows += `
            <tr style="background-color: ${bg};">
                ${nameCell}
                <td style="padding: 10px; border: 1px solid #ddd;">${d.session}</td>
                <td style="padding: 10px; border: 1px solid #ddd; color: #555;">${d.time}</td>
            </tr>`;
        });
    });

    return `
    <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 700px; border: 1px solid #e5e7eb; border-radius: 8px; overflow: hidden;">
        <div style="background-color: #4f46e5; color: white; padding: 20px; text-align: center;">
            <img src="https://examflow-india.web.app/CollegeLogo.png" alt="Logo" style="height: 45px; margin-bottom: 5px;">
            <h2 style="margin: 0; font-size: 16px; text-transform: uppercase;">${collegeName}</h2>
            <p style="margin: 5px 0 0; font-size: 12px; opacity: 0.9;">Duty Completion Report (Daily)</p>
        </div>
        <div style="padding: 25px;">
            <p>Dear Head of Department (<b>${deptName}</b>),</p>
            <p>This is to inform you that the following faculty members from your department have <b>successfully completed</b> their assigned invigilation duties for <b>${dateStr}</b>:</p>
            <table style="width: 100%; border-collapse: collapse; margin: 20px 0; font-size: 13px;">
                <thead>
                    <tr style="background-color: #f3f4f6; text-align: left;">
                        <th style="padding: 10px; border: 1px solid #ddd;">Faculty Name</th>
                        <th style="padding: 10px; border: 1px solid #ddd;">Session</th>
                        <th style="padding: 10px; border: 1px solid #ddd;">Time</th>
                    </tr>
                </thead>
                <tbody>${rows}</tbody>
            </table>
            <p style="font-size: 13px; color: #6b7280; line-height: 1.6;">
                The duty participation has been recorded in the central attendance register. No further action is required from the department.
            </p>
        </div>
        <div style="background-color: #f9fafb; padding: 15px; text-align: center; border-top: 1px solid #e5e7eb;">
            <p style="margin: 0; font-size: 11px; color: #9ca3af;">Exam Cell, ${collegeName}</p>
        </div>
    </div>`;
}




window.toggleStaffListLock = function () {
    isStaffListLocked = !isStaffListLocked;
    const btn = document.getElementById('btn-staff-list-lock');

    if (btn) {
        if (isStaffListLocked) {
            btn.innerHTML = `<span>🔒</span> Locked`;
            btn.className = "bg-gray-100 text-gray-500 border border-gray-300 px-3 py-1 rounded text-xs font-bold transition flex items-center gap-1 hover:bg-gray-200";
        } else {
            btn.innerHTML = `<span>🔓</span> Editing`;
            btn.className = "bg-red-50 text-red-600 border border-red-200 px-3 py-1 rounded text-xs font-bold transition flex items-center gap-1 hover:bg-red-100 animate-pulse";
        }
    }
    renderStaffTable();
}

window.toggleEmailConfigLock = function () {
    isEmailConfigLocked = !isEmailConfigLocked;
    const input = document.getElementById('google-script-url');
    const btn = document.getElementById('email-config-lock-btn');

    if (input) input.disabled = isEmailConfigLocked;
    if (btn) updateLockIcon('email-config-lock-btn', isEmailConfigLocked);
}

// --- SUBSTITUTE SEARCH LOGIC ---
const subInput = document.getElementById('att-substitute-search');
const subResults = document.getElementById('att-substitute-results');

if (subInput) {
    subInput.addEventListener('input', function () {
        const query = this.value.toLowerCase();
        currentSubstituteCandidate = null; // Reset selection on typing

        if (query.length < 3) {
            subResults.classList.add('hidden');
            return;
        }

        // Get currently listed staff to exclude them
        const presentEmails = Array.from(document.querySelectorAll('.att-chk')).map(c => c.value);

        const matches = staffData.filter(s =>
            (s.name.toLowerCase().includes(query) || s.dept.toLowerCase().includes(query)) &&
            !presentEmails.includes(s.email) &&
            s.status !== 'archived'
        );

        subResults.innerHTML = '';
        if (matches.length === 0) {
            subResults.innerHTML = `<div class="p-2 text-xs text-gray-400 italic text-center">No matches found.</div>`;
        } else {
            matches.forEach(s => {
                const div = document.createElement('div');
                div.className = "p-2 hover:bg-indigo-50 cursor-pointer border-b border-gray-100 last:border-0 transition";
                div.innerHTML = `
                    <div class="font-bold text-gray-800 text-xs">${s.name}</div>
                    <div class="text-[10px] text-gray-500 uppercase">${s.dept}</div>
                `;
                div.onclick = () => {
                    subInput.value = s.name;
                    currentSubstituteCandidate = s;
                    subResults.classList.add('hidden');
                };
                subResults.appendChild(div);
            });
        }
        subResults.classList.remove('hidden');
    });

    // Hide results on click outside
    document.addEventListener('click', function (e) {
        if (!subInput.contains(e.target) && !subResults.contains(e.target)) {
            subResults.classList.add('hidden');
        }
    });
}
window.toggleGlobalTargetLock = function () {
    isGlobalTargetLocked = !isGlobalTargetLocked;
    const input = document.getElementById('global-duty-target');
    const guestInput = document.getElementById('guest-duty-target');
    const btn = document.getElementById('global-target-lock-btn');
    const vacInput = document.getElementById('vacation-duty-target');


    if (input) {
        input.disabled = isGlobalTargetLocked;
        // Visual feedback
        if (!isGlobalTargetLocked) {
            input.classList.remove('text-gray-600');
            input.classList.add('text-black', 'bg-white');
        } else {
            input.classList.add('text-gray-600');
            input.classList.remove('text-black', 'bg-white');
        }
    }

    if (guestInput) {
        guestInput.disabled = isGlobalTargetLocked;
        if (!isGlobalTargetLocked) {
            guestInput.classList.remove('text-gray-600');
            guestInput.classList.add('text-black', 'bg-white');
        } else {
            guestInput.classList.add('text-gray-600');
            guestInput.classList.remove('text-black', 'bg-white');
        }
    }

    if (vacInput) {
        vacInput.disabled = isGlobalTargetLocked;
        if (!isGlobalTargetLocked) {
            vacInput.classList.remove('text-gray-600');
            vacInput.classList.add('text-black', 'bg-white');
        } else {
            vacInput.classList.add('text-gray-600');
            vacInput.classList.remove('text-black', 'bg-white');
        }
    }

    const mathDateInput = document.getElementById('vacation-math-date-input');
    const mathDateBtn = document.getElementById('vacation-math-date-btn');
    if (mathDateInput && mathDateBtn) {
        mathDateInput.disabled = isGlobalTargetLocked;
        mathDateBtn.disabled = isGlobalTargetLocked;
        // Re-render so the "X" buttons appear when unlocked
        if (typeof renderVacationMathDates === "function") renderVacationMathDates();
    }



    
    if (btn) updateLockIcon('global-target-lock-btn', isGlobalTargetLocked);
    if (!isGlobalTargetLocked && input) input.focus();
}





// ==========================================
// 💾 MASTER BACKUP & RESTORE SYSTEM
// ==========================================

window.downloadMasterBackup = async function () {
    await window.ensureAllHistoricalSlotsLoaded();
    const collegeName = collegeData ? collegeData.examCollegeName : "Exam_System";
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

    const backup = {
        meta: {
            version: "1.0",
            timestamp: new Date().toISOString(),
            college: collegeName
        },
        data: {
              staffData,
              invigilationSlots,
              advanceUnavailability,
              invigilatorMapping: JSON.parse(localStorage.getItem('examInvigilatorMapping') || '{}'),
              rolesConfig,
              designationsConfig,
              departmentsConfig,
              globalDutyTarget,
              guestGlobalTarget,
              vacationDutyTarget,
              vacationDutyDates,
              vacationConfig: JSON.parse(localStorage.getItem('invigVacationConfig') || '{}'),
              googleScriptUrl
          }
    };


    const dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(backup, null, 2));
    const link = document.createElement('a');
    link.setAttribute("href", dataStr);
    link.setAttribute("download", `Invigilation_MASTER_BACKUP_${collegeName}_${timestamp}.json`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
}

window.emergencyLogRecovery = async function() {
    if (!await UiModal.confirm("⚠️ EMERGENCY RECOVERY ⚠️\n\nThis will scan all activity logs on the server to rebuild lost Volunteering and Unavailability data.\n\nAre you sure you want to proceed?")) return;

    try {
        updateSyncStatus("Fetching Logs for Recovery...", "syncing");
        
        // Fetch logs
        const logsRef = collection(db, "colleges", currentCollegeId, "logs");
        // Using getDocs to fetch all. For safety, we pull all and sort client-side.
        const snapshot = await getDocs(logsRef);
        
        let logs = [];
        snapshot.forEach(doc => logs.push(doc.data()));
        
        if (logs.length === 0) {
            await UiModal.alert("❌ No logs found on the server to recover from.");
            updateSyncStatus("Synced", "success");
            return;
        }

        // Sort oldest to newest
        logs.sort((a, b) => new Date(a.t).getTime() - new Date(b.t).getTime());

        // Regex helpers
        function extractDateAndTime(str) {
            const match = str.match(/(\d{2}\.\d{2}\.\d{4} \| \d{2}:\d{2} [AP]M)/i);
            return match ? match[1] : null;
        }
        function timeToSession(tStr) {
            const upper = tStr.toUpperCase();
            return (upper.includes("PM") || upper.includes("12:") || upper.includes("12.")) ? "AN" : "FN";
        }

        let recoveredCount = 0;

        logs.forEach(log => {
            const a = log.a;
            const d = log.d || "";
            const email = log.u;
            
            if (!email) return;

            if (a === 'Volunteered' || a === 'Admin Override Add') {
                const dt = extractDateAndTime(d);
                if (dt) {
                    if (!invigilationSlots[dt]) invigilationSlots[dt] = { assigned: [], unavailable: [] };
                    if (!invigilationSlots[dt].assigned) invigilationSlots[dt].assigned = [];
                    if (!invigilationSlots[dt].assigned.includes(email)) {
                        invigilationSlots[dt].assigned.push(email);
                        recoveredCount++;
                    }
                }
            } 
            else if (a === 'Duty Cancelled' || a === 'Admin Force Remove' || a === 'Admin Removed (Exchange Cleared)') {
                const dt = extractDateAndTime(d);
                if (dt && invigilationSlots[dt] && invigilationSlots[dt].assigned) {
                    invigilationSlots[dt].assigned = invigilationSlots[dt].assigned.filter(e => e !== email);
                }
            }
            else if (a === 'Advance Unavailability' || a === 'Session Unavailability' || d.includes('unavailable')) {
                let dates = [];
                const wholeMatch = d.match(/WHOLE DAY on (\d{2}\.\d{2}\.\d{4})/i);
                const fnanMatch = d.match(/(\d{2}\.\d{2}\.\d{4})\s*\((FN|AN)\)/i);
                const dtMatch = extractDateAndTime(d);

                if (wholeMatch) {
                    dates.push({ date: wholeMatch[1], session: 'FN' });
                    dates.push({ date: wholeMatch[1], session: 'AN' });
                } else if (fnanMatch) {
                    dates.push({ date: fnanMatch[1], session: fnanMatch[2].toUpperCase() });
                } else if (dtMatch) {
                    const split = dtMatch.split(' | ');
                    dates.push({ date: split[0].trim(), session: timeToSession(split[1]) });
                }

                dates.forEach(({date, session}) => {
                    if (!advanceUnavailability[date]) advanceUnavailability[date] = { FN: [], AN: [] };
                    if (!advanceUnavailability[date][session]) advanceUnavailability[date][session] = [];
                    if (!advanceUnavailability[date][session].includes(email)) {
                        advanceUnavailability[date][session].push(email);
                        recoveredCount++;
                    }
                });
            }
            else if (a === 'Advance Unavailability Removed') {
                let dates = [];
                const wholeMatch = d.match(/Whole Day (\d{2}\.\d{2}\.\d{4})/i);
                const fnanMatch = d.match(/(\d{2}\.\d{2}\.\d{4})\s*\((FN|AN)\)/i);

                if (wholeMatch) {
                    dates.push({ date: wholeMatch[1], session: 'FN' });
                    dates.push({ date: wholeMatch[1], session: 'AN' });
                } else if (fnanMatch) {
                    dates.push({ date: fnanMatch[1], session: fnanMatch[2].toUpperCase() });
                }

                dates.forEach(({date, session}) => {
                    if (advanceUnavailability[date] && advanceUnavailability[date][session]) {
                        advanceUnavailability[date][session] = advanceUnavailability[date][session].filter(e => e !== email);
                    }
                });
            }
        });

        // Save back to local storage
        localStorage.setItem('invigilationSlots', JSON.stringify(invigilationSlots));
        localStorage.setItem('invigAdvanceUnavailability', JSON.stringify(advanceUnavailability));
        
        // Sync authoritatively to cloud
        await syncSlotsToCloud("FORCE_OVERWRITE");
        
        // Update root doc for advanceUnavailability
        const collegeRef = doc(db, "colleges", currentCollegeId);
        await updateDoc(collegeRef, {
            invigAdvanceUnavailability: JSON.stringify(advanceUnavailability)
        });

        if (typeof window.triggerReactiveDriveSync === 'function') window.triggerReactiveDriveSync();

        await UiModal.alert(`✅ Recovery Complete!\n\nSuccessfully reconstructed ${recoveredCount} data points from activity logs.\n\nThe page will now reload to apply the recovered data.`);
        location.reload();

    } catch (error) {
        console.error("Recovery failed:", error);
        await UiModal.alert("❌ Recovery Failed: " + error.message);
        updateSyncStatus("Error", "error");
    }
}

window.restoreInvigilationCloudData = async function(rawBackup, mode, showPrompts = true) {
    // Normalize backup formats
    let src = rawBackup;
    if (rawBackup.data) {
        src = rawBackup.data;
    }
    
    // Now normalize src, regardless of whether it came from root or .data
    let d = {
        staffData: typeof src.examStaffData === 'string' ? JSON.parse(src.examStaffData) : (src.staffData || src.examStaffData || []),
        invigilationSlots: typeof src.examInvigilationSlots === 'string' ? JSON.parse(src.examInvigilationSlots) : (src.invigilationSlots || src.examInvigilationSlots || {}),
        advanceUnavailability: typeof src.invigAdvanceUnavailability === 'string' ? JSON.parse(src.invigAdvanceUnavailability) : (src.advanceUnavailability || src.invigAdvanceUnavailability || {}),
        rolesConfig: typeof src.invigRoles === 'string' ? JSON.parse(src.invigRoles) : (src.rolesConfig || src.invigRoles || {}),
        designationsConfig: typeof src.invigDesignations === 'string' ? JSON.parse(src.invigDesignations) : (src.designationsConfig || src.invigDesignations || {}),
        departmentsConfig: typeof src.invigDepartments === 'string' ? JSON.parse(src.invigDepartments) : (src.departmentsConfig || src.invigDepartments || []),
        globalDutyTarget: src.invigGlobalTarget !== undefined ? parseInt(src.invigGlobalTarget) : (src.globalDutyTarget !== undefined ? parseInt(src.globalDutyTarget) : 2),
        guestGlobalTarget: src.invigGuestTarget !== undefined ? parseInt(src.invigGuestTarget) : (src.guestGlobalTarget !== undefined ? parseInt(src.guestGlobalTarget) : 1),
        vacationDutyTarget: src.invigVacationTarget !== undefined ? parseInt(src.invigVacationTarget) : (src.vacationDutyTarget !== undefined ? parseInt(src.vacationDutyTarget) : 0),
        vacationDutyDates: typeof src.invigVacationDutyDates === 'string' ? (src.invigVacationDutyDates.startsWith('[') ? JSON.parse(src.invigVacationDutyDates) : src.invigVacationDutyDates.split(',').map(x=>x.trim()).filter(Boolean)) : (src.vacationDutyDates || src.invigVacationDutyDates || []),
        googleScriptUrl: src.invigGoogleScriptUrl || src.googleScriptUrl || ""
    };

    if (mode === '1') {
        // --- FULL RESTORE ---
        staffData = d.staffData || [];
        invigilationSlots = d.invigilationSlots || {};
        advanceUnavailability = d.advanceUnavailability || {};

        if (d.rolesConfig) localStorage.setItem('invigRoles', JSON.stringify(d.rolesConfig));
        if (d.designationsConfig) localStorage.setItem('invigDesignations', JSON.stringify(d.designationsConfig));
        if (d.departmentsConfig) localStorage.setItem('invigDepartments', JSON.stringify(d.departmentsConfig));
        if (d.globalDutyTarget !== undefined) localStorage.setItem('invigGlobalTarget', d.globalDutyTarget);
        if (d.guestGlobalTarget !== undefined) localStorage.setItem('invigGuestTarget', d.guestGlobalTarget);
        if (d.vacationDutyTarget !== undefined) localStorage.setItem('invigVacationTarget', d.vacationDutyTarget);
        if (d.vacationDutyDates !== undefined) localStorage.setItem('invigVacationDutyDates', JSON.stringify(d.vacationDutyDates));
        if (d.googleScriptUrl !== undefined) localStorage.setItem('invigGoogleScriptUrl', d.googleScriptUrl);

    } else if (mode === '2') {
        // --- SMART MERGE (PEOPLE PRESERVATION) ---
        const importedSlots = d.invigilationSlots || {};
        let modifiedCount = 0;

        Object.keys(importedSlots).forEach(key => {
            const source = importedSlots[key];
            if (invigilationSlots[key]) {
                const target = invigilationSlots[key];
                let changed = false;

                // 1. Union assigned invigilators (preserves volunteers & existing assignments)
                if (source.assigned && source.assigned.length > 0) {
                    const beforeLen = (target.assigned || []).length;
                    target.assigned = [...new Set([...(target.assigned || []), ...source.assigned])];
                    if (target.assigned.length !== beforeLen) changed = true;
                }

                // 2. Merge assignment metadata (preserves VOLUNTEER badges)
                if (source.assignmentMeta || target.assignmentMeta) {
                    target.assignmentMeta = {
                        ...(source.assignmentMeta || {}),
                        ...(target.assignmentMeta || {}) // Live state takes precedence
                    };
                    changed = true;
                }

                // 3. Merge slot-specific inconveniences / unavailability
                if (source.unavailable && source.unavailable.length > 0) {
                    const targetUnavEmails = (target.unavailable || []).map(u => typeof u === 'string' ? u : u.email);
                    const sourceUnavEmails = source.unavailable.map(u => typeof u === 'string' ? u : u.email);
                    const allUnavEmails = [...new Set([...targetUnavEmails, ...sourceUnavEmails])];
                    target.unavailable = allUnavEmails.map(email => {
                        const tObj = (target.unavailable || []).find(u => (typeof u === 'string' ? u : u.email) === email);
                        const sObj = source.unavailable.find(u => (typeof u === 'string' ? u : u.email) === email);
                        return tObj || sObj || email;
                    });
                    changed = true;
                }

                // 4. Merge duty exchanges, attendance, supervision & replacements
                if (source.exchangeRequests && source.exchangeRequests.length > 0) {
                    target.exchangeRequests = [...new Set([...(target.exchangeRequests || []), ...source.exchangeRequests])];
                    changed = true;
                }
                if (source.attendance && source.attendance.length > 0) {
                    target.attendance = [...new Set([...(target.attendance || []), ...source.attendance])];
                    changed = true;
                }
                if (source.supervision || target.supervision) {
                    target.supervision = { ...(source.supervision || {}), ...(target.supervision || {}) };
                    changed = true;
                }
                if (Array.isArray(source.replaced) && source.replaced.length > 0) {
                    const seenRep = new Set();
                    target.replaced = [...(source.replaced || []), ...(target.replaced || [])].filter(item => {
                        const sig = JSON.stringify(item);
                        if (seenRep.has(sig)) return false;
                        seenRep.add(sig);
                        return true;
                    });
                    changed = true;
                }

                // 5. Backwards compatibility for legacy volunteers & inconvenience fields
                if (source.volunteers && source.volunteers.length > 0) {
                    if (!target.volunteers) target.volunteers = [];
                    source.volunteers.forEach(v => {
                        if (!target.volunteers.includes(v)) {
                            target.volunteers.push(v);
                            changed = true;
                        }
                    });
                }
                if (source.inconvenience && source.inconvenience.length > 0) {
                    if (!target.inconvenience) target.inconvenience = [];
                    source.inconvenience.forEach(v => {
                        if (!target.inconvenience.includes(v)) {
                            target.inconvenience.push(v);
                            changed = true;
                        }
                    });
                }
                if (changed) modifiedCount++;
            } else {
                // New slot from imported backup
                invigilationSlots[key] = source;
                modifiedCount++;
            }
        });

        // 6. Deep-merge advance leaves / unavailability in Mode 2
        if (d.advanceUnavailability && typeof d.advanceUnavailability === 'object') {
            Object.keys(d.advanceUnavailability).forEach(date => {
                if (!advanceUnavailability[date]) {
                    advanceUnavailability[date] = d.advanceUnavailability[date];
                } else {
                    ['FN', 'AN'].forEach(sess => {
                        const curList = advanceUnavailability[date][sess] || [];
                        const impList = d.advanceUnavailability[date][sess] || [];
                        const curEmails = curList.map(u => typeof u === 'string' ? u : u.email);
                        const merged = [...curList];
                        impList.forEach(u => {
                            const email = typeof u === 'string' ? u : u.email;
                            if (!curEmails.includes(email)) merged.push(u);
                        });
                        advanceUnavailability[date][sess] = merged;
                    });
                }
            });
        }
        
        if (showPrompts) await UiModal.alert(`Merge Complete: ${modifiedCount} slots and advance leaves updated with imported data.`);
    }

    localStorage.setItem('examStaffData', JSON.stringify(staffData));
    localStorage.setItem('invigAdvanceUnavailability', JSON.stringify(advanceUnavailability));
    localStorage.setItem('examInvigilationSlots', JSON.stringify(invigilationSlots));

    // --- DIAGNOSTIC START ---
    let totalSlots = Object.keys(invigilationSlots).length;
    let pastYearSlots = 0;
    const now = new Date();
    const currentYearStart = new Date(now.getMonth() < 5 ? now.getFullYear() - 1 : now.getFullYear(), 5, 1);
    Object.keys(invigilationSlots).forEach(k => {
        if (parseDate(k) < currentYearStart) pastYearSlots++;
    });
    if (showPrompts) await UiModal.alert(`Diagnostic: Uploading ${totalSlots} total slots, including ${pastYearSlots} slots from previous academic years.`);
    // --- DIAGNOSTIC END ---

    // Save Slots using Sharded Logic
    await syncSlotsToCloud(mode === '1' ? "SYSTEM_WIPE" : "FORCE_OVERWRITE");
};

window.handleMasterRestore = function (input) {
    const file = input.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = async function (e) {
        try {
            const backup = JSON.parse(e.target.result);

            // Normalize backup formats
            let d = null;
            if (backup.data) {
                d = backup.data;
            } else if (backup.examInvigilationSlots || backup.examStaffData) {
                d = {
                    staffData: typeof backup.examStaffData === 'string' ? JSON.parse(backup.examStaffData) : (backup.examStaffData || []),
                    invigilationSlots: typeof backup.examInvigilationSlots === 'string' ? JSON.parse(backup.examInvigilationSlots) : (backup.examInvigilationSlots || {}),
                    advanceUnavailability: typeof backup.invigAdvanceUnavailability === 'string' ? JSON.parse(backup.invigAdvanceUnavailability) : (backup.invigAdvanceUnavailability || {}),
                    rolesConfig: typeof backup.invigRoles === 'string' ? JSON.parse(backup.invigRoles) : (backup.invigRoles || {}),
                    designationsConfig: typeof backup.invigDesignations === 'string' ? JSON.parse(backup.invigDesignations) : (backup.invigDesignations || {}),
                    departmentsConfig: typeof backup.invigDepartments === 'string' ? JSON.parse(backup.invigDepartments) : (backup.invigDepartments || []),
                    globalDutyTarget: backup.invigGlobalTarget !== undefined ? parseInt(backup.invigGlobalTarget) : 2,
                    guestGlobalTarget: backup.invigGuestTarget !== undefined ? parseInt(backup.invigGuestTarget) : 1,
                    vacationDutyTarget: backup.invigVacationTarget !== undefined ? parseInt(backup.invigVacationTarget) : 0,
                    vacationDutyDates: typeof backup.invigVacationDutyDates === 'string' ? (backup.invigVacationDutyDates.startsWith('[') ? JSON.parse(backup.invigVacationDutyDates) : backup.invigVacationDutyDates.split(',').map(x=>x.trim()).filter(Boolean)) : (backup.invigVacationDutyDates || []),
                    googleScriptUrl: backup.invigGoogleScriptUrl || ""
                };
            }

            if (!d) return await UiModal.alert("Invalid Backup File File.");

            // 1. Ask User for Mode
            const mode = await UiModal.prompt(
                "♻️ RESTORE OPTIONS",
                "Type '1' for FULL RESTORE (Overwrites everything)\n" +
                "Type '2' for VOLUNTEERS & INCONVENIENCE ONLY (Merges into current slots)\n\n" +
                "Enter choice (1 or 2):",
                "1"
            );

            if (mode !== '1' && mode !== '2') {
                input.value = "";
                return; // Cancelled silently or invalid
            }

            // Calls the shared restore function
            await window.restoreInvigilationCloudData(d, mode, true);

            // 4. Refresh UI and reload
            updateSyncStatus("Restored", "success");
            await UiModal.alert(`✅ System successfully restored (${mode === '1' ? 'Full' : 'Partial'}).\n\nThe page will now reload to apply all restored configurations.`);
            location.reload();

        } catch (err) {
            console.error("Restore Error:", err);
            await UiModal.alert("Restore Failed: " + err.message);
            updateSyncStatus("Error", "error");
        }
        input.value = ""; // Reset input
    };
    reader.readAsText(file);
}

// ==========================================
// 📥 BULK ATTENDANCE UPLOAD LOGIC
// ==========================================

// 1. Download Template
window.downloadAttendanceTemplate = function () {
    const headers = ["Date (DD-MM-YY)", "Session (FN/AN)", "Staff Email", "Duty Role (Invigilator/CS/SAS)"];
    const sample = ["01-12-25,FN,teacher@gmail.com,Invigilator", "01-12-25,FN,chief@gmail.com,CS"];

    const csvContent = "data:text/csv;charset=utf-8," + headers.join(",") + "\n" + sample.join("\n");
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement("a");
    link.setAttribute("href", encodedUri);
    link.setAttribute("download", "Attendance_Upload_Template.csv");
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
}

// 2. Handle Upload
window.handleAttendanceCSVUpload = function (input) {
    const file = input.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = function (e) {
        const text = e.target.result;
        processAttendanceCSV(text);
        input.value = '';
    };
    reader.readAsText(file);
}

// 3. Process CSV (Auto-Create Slots for Past Duties)
async function processAttendanceCSV(csvText) {
    const lines = csvText.split('\n');
    if (lines.length < 2) return await UiModal.alert("CSV is empty or invalid.");

    const headers = lines[0].split(',').map(h => h.trim().toLowerCase());
    const dateIdx = headers.findIndex(h => h.includes('date'));
    const sessIdx = headers.findIndex(h => h.includes('session'));
    const emailIdx = headers.findIndex(h => h.includes('email'));
    const roleIdx = headers.findIndex(h => h.includes('role') || h.includes('status'));

    if (dateIdx === -1 || sessIdx === -1 || emailIdx === -1) {
        return await UiModal.alert("Error: CSV must have Date, Session, and Staff Email columns.");
    }

    tempAttendanceBatch = {}; // Reset batch
    let totalRecords = 0;
    let createdSlots = 0;
    const unknownEmails = new Set();

    // --- DATE PARSER ---
    const parseDateKey = (dateStr) => {
        if (!dateStr) return null;
        try {
            let clean = dateStr.replace(/[./]/g, '-').trim();
            let parts = clean.split('-');
            let d, m, y;
            if (parts.length !== 3) return null;

            if (parts[0].length === 4) { y = parts[0]; m = parts[1]; d = parts[2]; }
            else if (parts[2].length === 4) { d = parts[0]; m = parts[1]; y = parts[2]; }
            else if (parts[2].length === 2) { d = parts[0]; m = parts[1]; y = "20" + parts[2]; }
            else return null;

            d = d.padStart(2, '0');
            m = m.padStart(2, '0');
            return `${d}.${m}.${y}`;
        } catch (e) { return null; }
    };

    for (let i = 1; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;

        const row = line.split(',').map(v => v.trim());
        const rawDate = row[dateIdx];
        const sessionType = row[sessIdx] ? row[sessIdx].toUpperCase() : "FN";
        const email = row[emailIdx];
        const role = roleIdx !== -1 ? row[roleIdx].toUpperCase() : "INVIGILATOR";
        // Update Role (Robust CSV Matching)
        if (role === "CS" || role === "CHIEF" || role === "CHIEF SUPERINTENDENT") {
            slot.supervision.cs = email;
        }
        if (role === "SAS" || role === "SENIOR" || role === "SENIOR ASST. SUPERINTENDENT" || role === "SAS") {
            slot.supervision.sas = email;
        }
        if (!rawDate || !email) continue;

        const dateStr = parseDateKey(rawDate);
        if (!dateStr) continue;

        // 1. Try to Find Existing Slot
        let matchingKey = Object.keys(invigilationSlots).find(key => {
            if (!key.startsWith(dateStr)) return false;
            const tStr = key.split(' | ')[1].toUpperCase();
            const isAN = (tStr.includes("PM") || tStr.startsWith("12"));
            const slotSession = isAN ? "AN" : "FN";
            return slotSession === sessionType;
        });

        // 2. If Not Found, CREATE VIRTUAL SLOT
        if (!matchingKey) {
            // Default Times: FN = 09:30 AM, AN = 01:30 PM
            const defaultTime = (sessionType === "AN" || sessionType.includes("PM")) ? "01:30 PM" : "09:30 AM";
            matchingKey = `${dateStr} | ${defaultTime}`;

            // Add to System immediately (so next row finds it)
            if (!invigilationSlots[matchingKey]) {
                invigilationSlots[matchingKey] = {
                    required: 0, // No requirement, just a record
                    assigned: [],
                    attendance: [], // Will fill below
                    unavailable: [],
                    isLocked: true,
                    isVirtual: true, // Mark as auto-created
                    examName: "Previous Duty Record"
                };
                createdSlots++;
            }
        }

        // 3. Add to Batch
        if (!tempAttendanceBatch[matchingKey]) {
            tempAttendanceBatch[matchingKey] = { attendance: [], supervision: { cs: "", sas: "" } };
        }

        tempAttendanceBatch[matchingKey].attendance.push(email);
        if (role === "CS" || role === "CHIEF") tempAttendanceBatch[matchingKey].supervision.cs = email;
        if (role === "SAS" || role === "SENIOR") tempAttendanceBatch[matchingKey].supervision.sas = email;

        if (!staffData.some(s => s.email.toLowerCase() === email.toLowerCase())) {
            unknownEmails.add(email);
        }

        totalRecords++;
    }

    if (totalRecords === 0) {
        return await UiModal.alert("No valid records found in CSV.");
    }

    if (unknownEmails.size > 0) {
        await UiModal.alert(`⚠️ Warning: ${unknownEmails.size} emails are not in your Staff Database.\nThey will be marked present, but details will be missing in reports.`);
    }

    // Show Conflict Modal
    document.getElementById('att-csv-count').textContent = totalRecords;
    document.getElementById('att-session-count').textContent = Object.keys(tempAttendanceBatch).length;

    // Add note about created slots
    if (createdSlots > 0) {
        const note = document.createElement('p');
        note.className = "text-xs text-indigo-600 font-bold mt-2";
        note.textContent = `ℹ️ ${createdSlots} new 'Virtual Slots' will be created for past dates.`;
        document.getElementById('att-session-count').parentNode.appendChild(note);
    }

    window.openModal('att-conflict-modal');
}

// 4. Merge Logic (Add Missing)
document.getElementById('btn-att-merge').addEventListener('click', async () => {
    let updatedCount = 0;

    Object.keys(tempAttendanceBatch).forEach(key => {
        const slot = invigilationSlots[key];
        const batch = tempAttendanceBatch[key];

        if (!slot.attendance) slot.attendance = [];
        if (!slot.supervision) slot.supervision = { cs: "", sas: "" };

        // Add unique emails
        batch.attendance.forEach(email => {
            if (!slot.attendance.includes(email)) {
                slot.attendance.push(email);
                updatedCount++;
            }
        });

        // Update Supervision (Overwrite if present in CSV)
        if (batch.supervision.cs) slot.supervision.cs = batch.supervision.cs;
        if (batch.supervision.sas) slot.supervision.sas = batch.supervision.sas;
    });

    await finishAttendanceUpload(updatedCount, "Merged");
});

// 5. Replace Logic (Overwrite Lists)
document.getElementById('btn-att-replace').addEventListener('click', async () => {
    if (!await UiModal.confirm("⚠️ This will OVERWRITE the attendance lists for the affected sessions with data from the CSV.\n\nAre you sure?")) return;

    let updatedCount = 0;

    Object.keys(tempAttendanceBatch).forEach(key => {
        const slot = invigilationSlots[key];
        const batch = tempAttendanceBatch[key];

        // Overwrite
        slot.attendance = batch.attendance; // Replaces entire array
        updatedCount += batch.attendance.length;

        if (!slot.supervision) slot.supervision = { cs: "", sas: "" };
        if (batch.supervision.cs) slot.supervision.cs = batch.supervision.cs;
        if (batch.supervision.sas) slot.supervision.sas = batch.supervision.sas;
    });

    await finishAttendanceUpload(updatedCount, "Replaced");
});

async function finishAttendanceUpload(count, action) {
        // FIX: Bulk attendance replacement must stick
    await syncSlotsToCloud("FORCE_OVERWRITE"); 
    window.closeModal('att-conflict-modal');
    await UiModal.alert(`✅ Success! ${action} attendance records for ${count} entries.`);
    populateAttendanceSessions();
    if (ui.attSessionSelect && ui.attSessionSelect.value) {
        loadSessionAttendance();
    }
}


// --- MANUAL ALLOCATION CORE LOGIC ---
// Holds state temporarily when modal is open to avoid massive DOM manipulation lag
window.manualState = {
    rankedStaff: [],
    slotsToAutoFill: 0,
    isFullEditMode: false,
    key: "",
    slotInfo: null
};

window.filterManualStaff = function () {
    const query = document.getElementById('manual-staff-search').value.toLowerCase();
    const cards = document.querySelectorAll('#manual-available-list .manual-card');
    const noResults = document.getElementById('manual-no-results');
    let hasVisible = false;

    cards.forEach(card => {
        const nameNode = card.querySelector('.search-name');
        const deptNode = card.querySelector('.search-dept');
        const text = ((nameNode ? nameNode.textContent : '') + " " + (deptNode ? deptNode.textContent : '')).toLowerCase();
        
        if (text.includes(query)) {
            card.style.display = 'flex';
            hasVisible = true;
        } else {
            card.style.display = 'none';
        }
    });

    if (noResults) {
        if (hasVisible || cards.length === 0) noResults.classList.add('hidden');
        else noResults.classList.remove('hidden');
    }
}

window.renderManualCards = function() {
    const availList = document.getElementById('manual-available-list');
    const selList = document.getElementById('manual-selected-list');
    availList.innerHTML = '';
    selList.innerHTML = '';

    let currentSelectionCount = 0;

    window.manualState.rankedStaff.forEach(s => {
        const isUnavailable = isUserUnavailable(window.manualState.slotInfo, s.email, window.manualState.key);
        if (s.isChecked) currentSelectionCount++;

        // Hide unavailable from Available pane
        //if (isUnavailable && !s.isChecked) return; 

        const disabledState = (!window.manualState.isFullEditMode && !s.isChecked) ? 'opacity-60 cursor-not-allowed pointer-events-none bg-gray-50' : 'cursor-pointer hover:shadow-md hover:border-indigo-300';
        const pendingColor = s.pending > 0 ? 'text-red-600 bg-red-50' : 'text-green-700 bg-green-50';
        
        const warningHtml = s.badges.map(b => `<span class="text-[9px] bg-amber-100 text-amber-800 px-1.5 py-0.5 rounded shadow-sm border border-amber-200 font-bold">${b}</span>`).join('');
        const sourceMeta = window.manualState.slotInfo.assignmentMeta ? window.manualState.slotInfo.assignmentMeta[s.email] : null;
        const sourceBadge = sourceMeta ? getSourceBadge(sourceMeta.source) : '';

        const actionText = s.isChecked ? "Remove" : "+ Select";
        const actionColor = s.isChecked ? "text-red-500 bg-red-50 hover:bg-red-500 hover:text-white border-red-200" : "text-indigo-600 bg-indigo-50 hover:bg-indigo-600 hover:text-white border-indigo-200";

        // HTML for the precise modern card
        const cardHtml = `
            <div title="Click anywhere to ${actionText.toLowerCase()}" class="manual-card flex w-full justify-between items-center p-3 bg-white border border-gray-200 shadow-sm rounded-xl transition-all duration-200 ${disabledState}" onclick="window.toggleManualStaffCard('${s.email}')">
                <div class="flex flex-col overflow-hidden">
                    <div class="flex items-center gap-1.5 mb-1.5">
                        <span class="font-black text-gray-800 text-sm truncate search-name">${s.name}</span>
                        ${warningHtml}
                    </div>
                    <div class="text-[10px] text-gray-500 leading-tight search-dept flex items-center gap-1.5">
                        <span class="font-bold">${s.dept}</span> | 
                        <span class="font-mono font-bold px-1.5 py-0.5 rounded border border-gray-100 ${pendingColor}">${isDateInVacation(parseDate(window.manualState.key)) ? 'Vac Rem:' : 'Rem:'} ${s.pending} (D:${s.doneBase}+V:${s.volCount})</span>
                    </div>
                    <div class="flex flex-wrap gap-1 mt-2">
                        <span class="flex items-center gap-0.5 text-[9px] bg-blue-50 text-blue-700 px-1.5 py-0.5 rounded border border-blue-200 font-bold shadow-sm">📅 Wk: ${s.weekCount || 0}</span>
                        <span class="flex items-center gap-0.5 text-[9px] bg-purple-50 text-purple-700 px-1.5 py-0.5 rounded border border-purple-200 font-bold shadow-sm">${isDateInVacation(parseDate(window.manualState.key)) ? '🏖️ Vac Sc:' : '⚡ Sc:'} ${s.score}</span>
                        ${sourceBadge}
                    </div>
                </div>
                <div class="flex flex-col justify-center items-end shrink-0 gap-2 ml-2">
                    <!-- Hidden checkbox powers saveManualAllocation effortlessly -->
                    <input type="checkbox" class="manual-chk hidden" value="${s.email}" ${s.isChecked ? 'checked' : ''}>
                    
                    <button class="text-[10px] font-black uppercase px-3 py-1.5 rounded-lg border ${actionColor} transition shadow-sm w-full" onclick="event.stopPropagation(); ${s.isChecked ? `window.adminForceRemoveFromSlot('${s.email}')` : `window.toggleManualStaffCard('${s.email}')`}">${actionText}</button>

                    
                    ${s.isChecked ? '' : `<button onclick="event.stopPropagation(); adminMarkUnavailable('${window.manualState.key}', '${s.email}')" class="text-[9px] text-gray-500 bg-gray-100 hover:text-white hover:bg-red-500 hover:border-red-600 border border-gray-200 px-2 py-1 rounded transition w-full font-bold shadow-sm">⛔ Unavail.</button>`}
                </div>
            </div>`;

        if (s.isChecked) selList.innerHTML += cardHtml;
        else availList.innerHTML += cardHtml;
    });

    document.getElementById('manual-sel-count').textContent = currentSelectionCount;
    window.filterManualStaff();
}

window.toggleManualStaffCard = async function(email) {
    if (!window.manualState.isFullEditMode) return;
    const staff = window.manualState.rankedStaff.find(s => s.email === email);
    if (staff) {
        // ALERT IF UNAVAILABLE OR EXCL
        if (!staff.isChecked && window.manualState.allUnavailable) {
            const unav = window.manualState.allUnavailable.find(u => (typeof u === 'string' ? u === email : (u.email === email)));
            if (unav) {
                const isRole = unav.type === 'Role';
                const reason = unav.reason || (isRole ? `Admin Role (${unav.role})` : "Marked Unavailable");
                const warningMsg = isRole 
                    ? `🛡️ EXEMPTION ALERT: This staff member is marked as EXCL (Role: ${unav.role}).`
                    : `⚠️ UNAVAILABILITY ALERT: This staff member is marked as UNAVAILABLE for this session.`;
                
                if (!await UiModal.confirm(`${warningMsg}\n\nReason: ${reason}\n\nAre you sure you want to assign them for this invigilation?`)) {
                    return;
                }
            }
        }
        staff.isChecked = !staff.isChecked;
        renderManualCards();
    }
}

window.adminForceRemoveFromSlot = async function(email) {
    const key = window.manualState.key;
    const name = typeof getNameFromEmail === 'function' ? getNameFromEmail(email) : email;
    if (!await UiModal.confirm('⚠️ Force Remove: ' + name + '\n\nThis removes them from slot:\n' + key + '\n\nNo lock required. Proceed?')) return;

    const slot = invigilationSlots[key];
    if (!slot) return;

    // Remove from assigned and exchange requests
    slot.assigned = (slot.assigned || []).filter(e => e !== email);
    if (slot.exchangeRequests) {
        slot.exchangeRequests = slot.exchangeRequests.filter(e => e !== email);
    }

    // Update duty count
    const staffMember = staffData.find(s => s.email === email);
    if (staffMember && staffMember.dutiesAssigned > 0) staffMember.dutiesAssigned--;

    logActivity('Admin Force Remove', name + ' force-removed from ' + key + ' by admin (no lock required).');

    // Also update manualState so UI reflects it immediately
    const stateEntry = window.manualState.rankedStaff.find(s => s.email === email);
    if (stateEntry) stateEntry.isChecked = false;

    await syncSlotsToCloud(key);
    await syncStaffToCloud();
    window.renderManualCards();
    console.log('%c✅ Removed & saved.', 'color:green;font-weight:bold');
};


window.openManualAllocationModal = function (key) {
    const slot = invigilationSlots[key];
    const requiredCount = parseInt(slot.required) || 0; 
    const isFullEditMode = slot.isAdminLocked;

    // Reset UI
    const searchInput = document.getElementById('manual-staff-search');
    if (searchInput) searchInput.value = "";
    
    document.getElementById('manual-session-key').value = key;
    document.getElementById('manual-modal-title').textContent = key;
    document.getElementById('manual-modal-req').textContent = requiredCount; 
    const displayReq = document.getElementById('manual-modal-req-display');
    if (displayReq) displayReq.textContent = requiredCount;

    // Handle Header Locking
    const saveBtn = document.getElementById('manual-save-btn');
    const existingMsg = document.getElementById('manual-lock-msg');
    const badge = document.getElementById('manual-lock-status-badge');
    if (existingMsg) existingMsg.remove();

    if (!isFullEditMode) {
        if (saveBtn) {
            saveBtn.disabled = true;
            saveBtn.innerHTML = "🔒 Slot is Unlocked (Read Only)";
        }
        if (badge) badge.classList.remove('hidden');
        const container = document.getElementById('manual-lock-msg-container');
        if (container) {
            container.innerHTML = `<div id="manual-lock-msg" class="mt-1.5 inline-flex items-center gap-1.5 bg-blue-50 border border-blue-200 text-blue-800 text-[10px] px-2 py-1 rounded-md shadow-sm font-medium"><span>ℹ️</span> <b>Read-Only Mode:</b> Must <b>Admin Lock (🛡️)</b> slot in dashboard to edit.</div>`;
        }
    } else {
        if (saveBtn) {
            saveBtn.disabled = false;
            saveBtn.innerHTML = "Save Assignments";
        }
        if (badge) badge.classList.add('hidden');
        const container = document.getElementById('manual-lock-msg-container');
        if (container) container.innerHTML = '';
    }

    // Logic Context
    const targetDate = parseDate(key);
    const monthStr = targetDate.toLocaleString('default', { month: 'long', year: 'numeric' });
    const weekNum = getWeekOfMonth(targetDate);
    const targetDateString = targetDate.toDateString();
    
    // Sort logic exactly as before
    const prevDate = new Date(targetDate); prevDate.setDate(targetDate.getDate() - 1);
    const nextDate = new Date(targetDate); nextDate.setDate(targetDate.getDate() + 1);
    const staffContext = {};
    staffData.forEach(s => staffContext[s.email] = { weekCount: 0, hasSameDay: false, hasAdjacent: false });

    Object.keys(invigilationSlots).forEach(k => {
        if (k === key) return;
        const sDate = parseDate(k);
        (invigilationSlots[k].assigned || []).forEach(email => {
            if (staffContext[email]) {
                if (sDate.toLocaleString('default', { month: 'long', year: 'numeric' }) === monthStr && getWeekOfMonth(sDate) === weekNum) staffContext[email].weekCount++;
                if (sDate.toDateString() === targetDateString) staffContext[email].hasSameDay = true;
                if (sDate.toDateString() === prevDate.toDateString() || sDate.toDateString() === nextDate.toDateString()) staffContext[email].hasAdjacent = true;
            }
        });
    });

   const exemptRoles = ['EXCL', 'Principal', 'Chief Superintendent', 'Chief Supt', 'CS', 'Senior Asst. Superintendent', 'Senior Assistant Superintendent', 'Senior Assistant Supt', 'SAS', 'Exam Chief'];
    const slotTargetDateStr = `${targetDate.getFullYear()}-${String(targetDate.getMonth() + 1).padStart(2, '0')}-${String(targetDate.getDate()).padStart(2, '0')}`;
    const targetStamp = new Date(slotTargetDateStr).getTime();

    // 1. Build allUnavailable list FIRST so we can use it in the ranking
    const allUnavailable = [];
    if (slot.unavailable) {
        slot.unavailable.forEach(u => {
            const entry = (typeof u === 'string') ? { email: u, reason: "Marked Unavailable" } : u;
            allUnavailable.push({ ...entry, type: 'Session' });
        });
    }

    const [dateStr, timeStr] = key.split(' | ');
    let session = "FN";
    if (timeStr && (timeStr.toUpperCase().includes("PM") || timeStr.startsWith("12:") || timeStr.startsWith("12."))) session = "AN";

    if (advanceUnavailability && advanceUnavailability[dateStr] && advanceUnavailability[dateStr][session]) {
        advanceUnavailability[dateStr][session].forEach(u => {
             const email = (typeof u === 'string') ? u : u.email;
             if (!allUnavailable.some(existing => (typeof existing.email === 'undefined' ? existing : existing.email) === email)) {
                 allUnavailable.push({...((typeof u === 'string') ? { email: u, reason: "Advance Leave" } : u), type: 'Advance'});
             }
        });
    }

    // Role-based exclusions
    staffData.forEach(s => {
        if (s.roleHistory && Array.isArray(s.roleHistory)) {
            s.roleHistory.forEach(r => {
                if (exemptRoles.includes(r.role)) {
                    const startStamp = new Date(r.start).getTime();
                    const endStamp = r.end ? new Date(r.end).setHours(23, 59, 59, 999) : Infinity;
                    if (targetStamp >= startStamp && targetStamp <= endStamp) {
                        if (!allUnavailable.some(existing => (typeof existing.email === 'undefined' ? existing : existing.email) === s.email)) {
                            allUnavailable.push({ email: s.email, reason: `Admin Role: ${r.role}`, type: 'Role', role: r.role });
                        }
                    }
                }
            });
        }
    });

    // 2. Pre-calculate Volunteered Duties (Not Yet Assigned)
    const vacationVolunteeredCount = {};
    const regularVolunteeredCount = {};
    staffData.forEach(s => {
        vacationVolunteeredCount[s.email] = 0;
        regularVolunteeredCount[s.email] = 0;
    });

    const targetMonthStr = targetDate.toLocaleString('default', { month: 'long', year: 'numeric' });

    Object.keys(invigilationSlots).forEach(k => {
        const slotObj = invigilationSlots[k];
        const dObj = parseDate(k);
        const isoD = `${dObj.getFullYear()}-${String(dObj.getMonth() + 1).padStart(2, '0')}-${String(dObj.getDate()).padStart(2, '0')}`;
        const isVacSlot = isDateInVacation(dObj) || (window.vacationDutyDates && window.vacationDutyDates.includes(isoD));
        const mStr = dObj.toLocaleString('default', { month: 'long', year: 'numeric' });

        if (slotObj.volunteers) {
            slotObj.volunteers.forEach(email => {
                // Count if they volunteered but aren't assigned yet
                if (!(slotObj.assigned && slotObj.assigned.includes(email))) {
                    if (isVacSlot) {
                        if (vacationVolunteeredCount[email] !== undefined) vacationVolunteeredCount[email]++;
                    } else if (mStr === targetMonthStr) {
                        if (regularVolunteeredCount[email] !== undefined) regularVolunteeredCount[email]++;
                    }
                }
            });
        }
    });

    const isCurrentSlotVacation = isDateInVacation(targetDate) || (window.vacationDutyDates && window.vacationDutyDates.includes(slotTargetDateStr));

    // 3. Filter and Rank Staff (Modified: Do not exclude admin roles, sort them to bottom instead)
    const rankedStaff = staffData
        .filter(s => {
            if (s.status === 'archived') return false;
            return true;
        })
        .map(s => {
            let done = 0, target = 0, pending = 0, score = 0;
            let badges = [];
            let doneBase = 0, volCount = 0;

            if (isCurrentSlotVacation) {
                // Vacation Logic: Calculate "Total Committed"
                doneBase = getVacationDutiesDoneCount(s.email);
                volCount = vacationVolunteeredCount[s.email] || 0;
                done = doneBase + volCount; // Factor in what they already volunteered for!
                target = vacationDutyTarget || 0;
                pending = target - done;
                score = pending * 1000; // EQUAL JUSTICE: Normalizing vacation debt weight
            } else {
                // Standard Logic
                // 🛡️ [REMISSION FIX]: Pass targetDate to ensure target is only for the session month
                doneBase = getDutiesDoneCount(s.email, targetDate);
                volCount = regularVolunteeredCount[s.email] || 0;
                done = doneBase + volCount;
                target = calculateStaffTarget(s, targetDate);
                pending = Math.max(0, target - done);
                score = pending * 1000; // EQUAL JUSTICE: Increased multiplier for regular pending
            }

            const ctx = staffContext[s.email] || { weekCount: 0, hasSameDay: false, hasAdjacent: false };

// 🛡️ Volunteer Badge for THIS slot
            const hasVolunteered = slot.volunteers && slot.volunteers.includes(s.email);
            if (hasVolunteered) {
                badges.push("Volunteer");
            }

            // 🛡️ Smart Unavailability Penalty (Prevent Dodging & Sort to Bottom)
            const unavailableRecord = allUnavailable.find(u => (typeof u.email === 'undefined' ? u : u.email) === s.email);
            if (unavailableRecord) {
                if (unavailableRecord.type === 'Role') {
                    // Admin/Role Exclusions are fully excused - Massive penalty to keep at bottom
                    score -= 2000000; 
                    badges.push(unavailableRecord.role || "EXCL");
                } else {
                    // Self-reported or Advance Unavailability - Large penalty to keep below available staff
                    score -= 1000000; 
                    badges.push("Unavailable");
                }
            }

            // Spread Rules & Fatigue Penalties
            if (ctx.weekCount >= 3) { score -= 5000; badges.push("Max 3/wk"); }
            if (ctx.hasSameDay) { score -= 5000; badges.push("Same Day"); }
            if (ctx.hasAdjacent) { score -= 2000; badges.push("Adjacent"); }

            // Department Saturation (Skip during Vacation)
            if (!isCurrentSlotVacation) {
                const dTotal = staffData.filter(st => st.dept === s.dept).length;
                if (dTotal > 1) {
                    const dAssigned = (slot.assigned || []).filter(e => staffData.find(st => st.email === e)?.dept === s.dept).length;
                    // Logic: If 2 faculty, max 1 (50%). If >2, 60% is ok.
                    if (dAssigned >= Math.ceil(dTotal * 0.6)) {
                        score -= 4000; badges.push("Dept Sat");
                    }
                }
            }

            return { ...s, pending, score, badges, weekCount: ctx.weekCount + ((slot.assigned || []).includes(s.email) ? 1 : 0), doneBase, volCount };
        })
        .sort((a, b) => b.score - a.score);

    if (typeof lastManualRanking !== 'undefined') lastManualRanking = rankedStaff;

    const assignedSet = new Set(slot.assigned || []);

    // Only mark as checked if they are ALREADY in the saved assigned list
    rankedStaff.forEach(s => {
        s.isChecked = assignedSet.has(s.email);
    });

        // Store allUnavailable in state for selection alerts
    window.manualState = { rankedStaff, isFullEditMode, key, slotInfo: slot, allUnavailable };
    renderManualCards();

    // Render Unavailable List manually at bottom right
    const unavList = document.getElementById('manual-unavailable-list');
    unavList.innerHTML = '';

    if (allUnavailable.length > 0) {
                // --- REPLACE THE ORIGINAL FOREACH LOOP WITH THIS ONE ---
        allUnavailable.forEach(u => {
            const email = typeof u === 'string' ? u : u.email;
            const reason = (typeof u === 'object' && u.reason) ? u.reason : "Marked Unavailable";
            const s = staffData.find(st => st.email === email) || { name: email };
            
            // Determine the badge text based on the unavailability type
            let badgeText = 'This Slot';
            if (u.type === 'Advance') badgeText = 'Full Day';
            if (u.type === 'Role') badgeText = u.role;

            unavList.innerHTML += `
                <div class="bg-white p-2.5 rounded-lg border border-red-200 shadow-sm flex flex-col gap-1">
                    <div class="flex items-center justify-between">
                        <span class="font-black text-red-800 text-[11px] truncate">${s.name}</span>
                        <span class="text-[9px] bg-red-50 text-red-600 px-1 border border-red-100 rounded font-bold">${badgeText}</span>
                    </div>
                    <div class="flex items-center justify-between mt-1 pt-1 border-t border-red-50">
                        <span class="text-[10px] text-gray-500 font-medium truncate">${reason}</span>
                        ${u.type === 'Role' ? '' : `<button onclick="adminRemoveUnavailable('${key}', '${email}', ${u.type === 'Advance'})" class="text-red-500 hover:text-white hover:bg-red-500 border border-red-200 rounded px-2 py-0.5 font-bold text-[10px] transition shadow-sm">Remove</button>`}
                    </div>
                </div>`;
        });
        // --- END REPLACEMENT ---
    } else {
        unavList.innerHTML = `<div class="col-span-full py-6 text-center text-red-400 text-xs font-bold italic">No requests.</div>`;
    }

    window.openModal('manual-allocation-modal');
}

window.updateManualCounts = function () {
    // Legacy function replaced by State Engine renderManualCards
}

window.unselectAllManualStaff = function () {
    if (!window.manualState.isFullEditMode) return;
    window.manualState.rankedStaff.forEach(s => s.isChecked = false);
    renderManualCards();
}




// --- BULK CANCEL FUNCTION ---
window.cancelBulkSending = async function () {
    if (await UiModal.confirm("Stop sending remaining emails?")) {
        isBulkSendingCancelled = true;
        const btn = document.getElementById('btn-cancel-bulk');
        if (btn) {
            btn.disabled = true;
            btn.textContent = "Stopping...";
            btn.classList.add('opacity-50');
        }
    }
}



// --- UNIFIED SEARCH HANDLER (CS, SAS, SUBSTITUTE) ---
function setupSearchHandler(inputId, resultsId, hiddenId, excludeCurrentList) {
    const input = document.getElementById(inputId);
    const results = document.getElementById(resultsId);
    const hidden = hiddenId ? document.getElementById(hiddenId) : null;

    if (!input || !results) return;

    // --- NEW: Capture "Old" Email on Focus (Before it gets cleared by typing) ---
    input.addEventListener('focus', function() {
        if (hidden && hidden.value) {
            input.dataset.oldValue = hidden.value;
        }
    });
    // --------------------------------------------------------------------------

    input.addEventListener('input', function () {
        const query = this.value.toLowerCase();

        // Clear hidden value on type (force re-selection)
        if (hidden) hidden.value = "";

        if (query.length < 2) {
            results.classList.add('hidden');
            return;
        }

        // Filter Logic
        let matches = staffData.filter(s => s.status !== 'archived');

        // Exclude those already in attendance (Only for Substitute search)
        if (excludeCurrentList) {
            const presentEmails = Array.from(document.querySelectorAll('.att-chk')).map(c => c.value);
            matches = matches.filter(s => !presentEmails.includes(s.email));
        }

        // Search Name or Dept
        matches = matches.filter(s => s.name.toLowerCase().includes(query) || s.dept.toLowerCase().includes(query));

        // SORT ALPHABETICALLY
        matches.sort((a, b) => a.name.localeCompare(b.name));

        results.innerHTML = '';
        if (matches.length === 0) {
            results.innerHTML = `<div class="p-2 text-xs text-gray-400 italic text-center">No matches found.</div>`;
        } else {
            matches.forEach(s => {
                const div = document.createElement('div');
                
               
                div.className = "p-2 hover:bg-indigo-50 cursor-pointer border-b border-gray-100 last:border-0 transition flex justify-between items-center";
                                // Start NEW code
                const currentSessionKey = document.getElementById('manual-session-key').value;
                const dynamicPending = getPendingCountForSession(s.email, currentSessionKey);
                
                div.innerHTML = `
                    <span class="font-bold text-gray-800 text-xs">${s.name}</span>
                    <div class="flex items-center gap-2">
                        <span class="text-[9px] text-gray-500 uppercase bg-gray-50 px-1 rounded">${s.dept}</span>
                        <span class="text-[10px] font-bold ${dynamicPending > 0 ? 'text-red-500' : 'text-green-500'}">P: ${dynamicPending}</span>
                    </div>
                `;
                // End NEW code


                // --- CHANGED: ONCLICK LOGIC WITH AUTO-SWAP ---
                div.onclick = () => {
                    // 1. Retrieve the Old Email we saved during 'focus'
                    let oldEmail = input.dataset.oldValue || null;
                    
                    // 2. Set New Values
                    input.value = s.name;
                    if (hidden) hidden.value = s.email;
                    
                    // Update dataset for next time (So if they swap again immediately, it works)
                    input.dataset.oldValue = s.email; 

                    // Special case for Substitute
                    if (inputId === 'att-substitute-search') {
                        currentSubstituteCandidate = s;
                    }

                    // 3. AUTO-SWAP: Remove Old & Add New
                    if (inputId === 'att-cs-search' || inputId === 'att-sas-search') {
                        // A. Remove Previous Supervisor (Using the captured oldEmail)
                        if (oldEmail && oldEmail !== s.email) {
                            const oldCheckbox = document.querySelector(`.att-chk[value="${oldEmail}"]`);
                            if (oldCheckbox) {
                                oldCheckbox.closest('.group').remove();
                            }
                        }

                        // B. Add New Supervisor (Check duplicates)
                        const existing = Array.from(document.querySelectorAll('.att-chk')).map(c => c.value);
                        if (!existing.includes(s.email)) {
                            if (typeof addAttendanceRow === 'function') {
                                addAttendanceRow(s.email);
                            }
                        }
                        
                        // C. Update Counts
                        if (window.updateAttCount) window.updateAttCount();
                    }

                    results.classList.add('hidden');
                };
                // ---------------------------------------------
                results.appendChild(div);
            });
        }
        results.classList.remove('hidden');
    });

    // Hide on click outside
    document.addEventListener('click', function (e) {
        if (!input.contains(e.target) && !results.contains(e.target)) {
            results.classList.add('hidden');
        }
    });
}






window.viewSlotHistory = function (key) {
    const slot = invigilationSlots[key];
    if (!slot || !slot.allocationLog) return UiModal.alert("No logic log available for this slot.\n(Try re-assigning via Manual Allocation to generate one).");

    const list = document.getElementById('inconvenience-list');
    const title = document.getElementById('inconvenience-modal-subtitle');

    // Reuse the Inconvenience Modal
    document.querySelector('#inconvenience-modal h3').textContent = "📜 Allocation Logic";
    title.textContent = `Justification for ${key}`;

    list.innerHTML = slot.allocationLog;
    window.openModal('inconvenience-modal');
}

// --- NEW: SYNC STAFF PERMISSIONS BUTTON ---
window.syncAllStaffPermissions = async function () {
    if (!staffData || staffData.length === 0) return await UiModal.alert("No staff data to sync.");

    if (!await UiModal.confirm(`🛡️ Sync Permissions?\n\nThis will iterate through all ${staffData.length} staff members in your database and ensure they have "Staff Access" in Firebase.\n\nUse this if people cannot log in.`)) return;

    const btn = document.getElementById('btn-sync-perms');
    const originalText = btn ? btn.innerHTML : "Sync Permissions";
    if (btn) { btn.disabled = true; btn.innerHTML = "Syncing..."; }

    let count = 0;
    try {
        for (const staff of staffData) {
            if (staff.email && staff.email.includes('@')) {
                await addStaffAccess(staff.email);
                count++;
            }
        }
        await UiModal.alert(`✅ Success! Permissions verified/added for ${count} staff members.`);
    } catch (e) {
        console.error(e);
        await UiModal.alert("Error syncing permissions: " + e.message);
    } finally {
        if (btn) { btn.disabled = false; btn.innerHTML = originalText; }
    }
};

// --- SYNC STATUS & NETWORK LOGIC ---

function updateSyncStatus(msg, type) {
    const el = document.getElementById('sync-status');
    if (!el) return;

    let color = "bg-gray-400";
    let textClass = "text-gray-500";

    if (type === 'success') {
        color = "bg-green-500";
        textClass = "text-green-600";
    } else if (type === 'error') {
        color = "bg-red-500";
        textClass = "text-red-600";
    } else if (type === 'neutral') {
        color = "bg-blue-500 animate-pulse";
        textClass = "text-blue-600";
    }

    el.className = `text-[9px] md:text-[10px] font-bold ${textClass} flex items-center gap-1 shrink-0`;
    el.title = `Cloud Sync: ${msg}`;
    el.innerHTML = `<span class="w-1.5 h-1.5 rounded-full ${color}"></span><span class="hidden md:inline">${msg}</span>`;
}

// ==========================================
// 🗓️ RESCHEDULE & ALERT SYSTEM
// ==========================================

window.openRescheduleModal = function (key) {
    if (!invigilationSlots[key]) return;

    document.getElementById('reschedule-old-key').value = key;
    document.getElementById('reschedule-current-key').textContent = key;

    // Pre-fill current values for easier editing
    const [datePart, timePart] = key.split(' | ');

    // Convert DD.MM.YYYY -> YYYY-MM-DD for input
    const [d, m, y] = datePart.split('.');
    document.getElementById('reschedule-new-date').value = `${y}-${m}-${d}`;

    // Convert Time (e.g., 09:30 AM -> 09:30)
    // Basic parser (assuming standard format)
    let time24 = "";
    const match = timePart.match(/(\d+):(\d+)\s*(AM|PM)/i);
    if (match) {
        let [_, h, min, p] = match;
        h = parseInt(h);
        if (p.toUpperCase() === 'PM' && h < 12) h += 12;
        if (p.toUpperCase() === 'AM' && h === 12) h = 0;
        time24 = `${String(h).padStart(2, '0')}:${min}`;
    }
    document.getElementById('reschedule-new-time').value = time24;

    window.openModal('reschedule-modal');
}

window.executeReschedule = async function () {
    const oldKey = document.getElementById('reschedule-old-key').value;
    const dateInput = document.getElementById('reschedule-new-date').value;
    const timeInput = document.getElementById('reschedule-new-time').value;

    if (!dateInput || !timeInput) return await UiModal.alert("Please select new Date and Time.");

    // 1. Generate New Key
    const [y, m, d] = dateInput.split('-');
    const formattedDate = `${d}.${m}.${y}`;

    let [hours, minutes] = timeInput.split(':');
    hours = parseInt(hours);
    const ampm = hours >= 12 ? 'PM' : 'AM';
    hours = hours % 12;
    hours = hours ? hours : 12;
    const formattedTime = `${String(hours).padStart(2, '0')}:${minutes} ${ampm}`;

    const newKey = `${formattedDate} | ${formattedTime}`;

    if (newKey === oldKey) return await UiModal.alert("New time is the same as the old time.");
    if (invigilationSlots[newKey]) {
        if (!await UiModal.confirm(`Slot ${newKey} already exists! Merge staff into it?`)) return;
    }

    // 2. Move Data
    const oldSlot = invigilationSlots[oldKey];
    const affectedStaff = [...oldSlot.assigned]; // Copy list for notification

    if (!invigilationSlots[newKey]) {
        // Create new
        invigilationSlots[newKey] = JSON.parse(JSON.stringify(oldSlot));
    } else {
        // Merge
        const newSlot = invigilationSlots[newKey];
        oldSlot.assigned.forEach(email => {
            if (!newSlot.assigned.includes(email)) newSlot.assigned.push(email);
        });
        // Merge Scribes/Counts if needed logic here...
    }

    // 3. Delete Old
    delete invigilationSlots[oldKey];
    logActivity("Session Rescheduled", `Admin moved session from ${oldKey} to ${newKey}. Staff moved: ${affectedStaff.length}.`);
    // 4. Save & Close
    await syncSlotsToCloud(oldKey); // FIX: Ensure old slot is deleted
    window.closeModal('reschedule-modal');
    renderSlotsGridAdmin();

    // 5. Trigger Notification Modal
    if (affectedStaff.length > 0) {
        setTimeout(() => openRescheduleNotification(affectedStaff, oldKey, newKey), 500);
    } else {
        await UiModal.alert(`✅ Session moved to ${newKey}. (No staff were assigned).`);
    }
}



// --- Reschedule Notification Modal ---
function openRescheduleNotification(staffList, oldKey, newKey) {
    const list = document.getElementById('notif-list-container');
    const title = document.getElementById('notif-modal-title');
    const subtitle = document.getElementById('notif-modal-subtitle');
    const previewEl = document.getElementById('notif-message-preview');

    title.textContent = "⚠️ Send Reschedule Alerts";
    subtitle.textContent = `Notify ${staffList.length} staff about the time change.`;
    list.innerHTML = '';
    currentEmailQueue = [];

    staffList.forEach((email, index) => {
        const staff = staffData.find(s => s.email === email);
        const fullName = staff ? staff.name : email;
        const phone = staff ? (staff.phone || "").replace(/\D/g, '') : "";
        const validPhone = phone.length >= 10 ? (phone.length === 10 ? "91" + phone : phone) : "";
        const staffEmail = staff ? staff.email : "";

        // --- GENERATE MESSAGES ---
        const waMsg = `⚠️ *URGENT: EXAM RESCHEDULED* ⚠️\n\nDear *${fullName}*,\n\nThe exam session originally scheduled for:\n❌ *${oldKey}*\n\nHas been moved to:\n✅ *${newKey}*\n\nYour invigilation duty has been transferred to this new time. Please adjust your calendar accordingly.\n\n- Exam Wing`;

        const emailBody = `
            <div style="font-family:Arial,sans-serif; color:#333;">
                <h2 style="color:#c0392b;">⚠️ Exam Reschedule Alert</h2>
                <p>Dear <b>${fullName}</b>,</p>
                <p>This is to inform you that an exam session has been rescheduled.</p>
                <div style="background:#fff5f5; border-left:4px solid #c0392b; padding:15px; margin:15px 0;">
                    <p style="margin:0;"><b>Previous Schedule:</b> <strike>${oldKey}</strike></p>
                    <p style="margin:5px 0 0 0; font-size:1.1em;"><b>New Schedule:</b> <span style="color:#c0392b;">${newKey}</span></p>
                </div>
                <p>Your duty assignment has been automatically moved to the new slot.</p>
                <p>Regards,<br><b>Chief Superintendent</b></p>
            </div>
        `;

        const waLink = validPhone ? `https://wa.me/${validPhone}?text=${encodeURIComponent(waMsg)}` : "#";
        const btnId = `email-btn-${index}`;

        if (staffEmail) {
            currentEmailQueue.push({
                email: staffEmail,
                name: fullName,
                subject: "URGENT: Invigilation Duty Rescheduled",
                body: emailBody,
                btnId: btnId
            });
        }

        // Show preview for first user
        if (index === 0 && previewEl) {
            previewEl.textContent = waMsg;
        }

        list.innerHTML += `
            <div class="flex justify-between items-center bg-orange-50 border border-orange-200 p-3 rounded-lg shadow-sm mb-2">
                <div>
                    <div class="font-bold text-gray-800">${fullName}</div>
                    <div class="text-xs text-orange-700">Moved to: ${newKey.split('|')[0]}</div>
                </div>
                <div class="flex gap-2">
                     <button id="${btnId}" onclick="sendSingleEmail(this, '${staffEmail}', '${fullName}', 'URGENT: Reschedule Alert', '${emailBody.replace(/"/g, '&quot;')}')" ${staffEmail ? '' : 'disabled'} class="bg-gray-700 hover:bg-gray-800 text-white text-xs font-bold px-3 py-2 rounded shadow transition">Mail</button>
                     <a href="${waLink}" target="_blank" ${validPhone ? '' : 'disabled'} class="bg-green-600 hover:bg-green-700 text-white text-xs font-bold px-3 py-2 rounded shadow transition">WA Alert</a>
                </div>
            </div>
        `;
    });

    // Add Bulk Button Logic
    list.insertAdjacentHTML('afterbegin', `
        <div class="mb-3 flex justify-end">
            <button onclick="sendBulkEmails('btn-bulk-reschedule')" id="btn-bulk-reschedule" class="bg-orange-600 text-white text-xs font-bold px-4 py-2 rounded shadow hover:bg-orange-700 transition flex items-center gap-2">
                <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"/></svg>
                Send All Emails
            </button>
        </div>
    `);

    window.openModal('notification-modal');
}

// ==========================================
// 📄 DUTY NOTIFICATION PREVIEW (No Signature, No Blank Page)
// ==========================================


window.printDutyNotification = function (key) {
    const slot = invigilationSlots[key];
    if (!slot || slot.assigned.length === 0) return UiModal.alert("No staff assigned to this session.");

    const [dateStr, timeStr] = key.split(' | ');
    const [d, m, y] = dateStr.split('.');
    const examDate = new Date(`${y}-${m}-${d}`);
    const excelBaseDate = new Date(1899, 11, 30);
    const dayDiff = Math.floor((examDate - excelBaseDate) / (1000 * 60 * 60 * 24));
    const isAN = (timeStr.includes("PM") || timeStr.startsWith("12:") || timeStr.startsWith("12."));
    const sessionCode = isAN ? "AN" : "FN";
    const reportTime = calculateReportTime(timeStr);

    const totalStaff = slot.assigned.length;
    let cols = totalStaff > 32 ? 3 : (totalStaff > 16 ? 2 : 1);

    const staffListJson = JSON.stringify(slot.assigned.map((email, idx) => {
        const staff = staffData.find(s => s.email === email) || { name: getNameFromEmail(email), dept: "", phone: "-" };
        let nameDisplay = staff.name.length > 28 ? staff.name.substring(0, 26) + ".." : staff.name;
        return { no: idx + 1, name: nameDisplay, dept: staff.dept, phone: staff.phone || "-" };
    }));

    const w = window.open('', '_blank');
    w.document.write(`
        <html>
        <head>
            <title>Notification_${dateStr}_${sessionCode}</title>
            <script src="jspdf.umd.min.js"><\/script>
            <script src="jspdf.plugin.autotable.min.js"><\/script>
            <style>
                body { font-family: 'Times New Roman', serif; background: #f3f4f6; margin: 0; padding: 20px; text-align: center; }
                #controls { margin-bottom: 20px; background: white; padding: 15px; border-radius: 8px; box-shadow: 0 2px 5px rgba(0,0,0,0.1); display: inline-block; }
                .btn { padding: 10px 20px; font-weight: bold; border: none; border-radius: 4px; cursor: pointer; font-size: 15px; margin: 0 5px; }
                .btn-download { background-color: #2563eb; color: white; }
                p { color: #555; font-size: 14px; margin-top: 10px;}
                
                /* New Preview Styles */
                .preview-page { 
                    width: 210mm; min-height: 297mm; padding: 15mm; 
                    margin: 20px auto; background: white; 
                    box-shadow: 0 0 10px rgba(0,0,0,0.1); text-align: left; 
                    color: #000; position: relative; font-size: 11pt;
                }
                .preview-header { text-align: center; border-bottom: 2px solid #000; padding-bottom: 5px; margin-bottom: 15px; position: relative; }
                .preview-table { width: 100%; border-collapse: collapse; margin-top: 15px; font-size: 9pt; }
                .preview-table th, .preview-table td { border: 1px solid #000; padding: 4px; text-align: left; }
                .preview-table th { background: #f0f0f0; }
                .justified { text-align: justify; line-height: 1.5; margin: 15px 0; }
                @media print { #controls { display: none; } body { background: white; padding: 0; margin: 0; } .preview-page { box-shadow: none; margin: 0; width: 100%; border: 0; } }
            </style>

        </head>
                <body>
            <div id="controls">
                <h2>Native Vector PDF Ready</h2>
                <button class="btn btn-download" onclick="downloadVectorPDF()">⬇️ Instantly Download PDF</button>
                <p>Click the button to generate a crisp, selectable, single-page native PDF.</p>
            </div>

            <div id="preview-page" class="preview-page">
                <div class="preview-header">
                    <img src="CollegeLogo.png" style="width: 50px; display: block; margin: 0 auto 5px;">
                    <h1 style="font-size: 15pt; margin: 0;">GOVERNMENT VICTORIA COLLEGE, PALAKKAD</h1>
                    <p style="font-size: 8pt; margin: 2px 0;">Kerala, India, PIN 678001 | Affiliation: University of Calicut</p>
                    <p style="font-size: 8pt; margin: 2px 0;">Phone: 0491 2576773 | Email: victoriapkd@gmail.com</p>
                </div>

                <div style="display: flex; justify-content: space-between; font-weight: bold; font-size: 10pt; margin-bottom: 15px;">
                    <div>Chief Superintendent</div>
                    <div style="text-align: right;">No: EXAM/${dayDiff}${sessionCode}<br>Date: ${new Date().toLocaleDateString('en-GB')}</div>
                </div>

                <div class="justified">
                    The following teachers have been assigned invigilation duty for the upcoming Calicut University examinations. Invigilators are requested to report to the Chief Superintendent's office 30 minutes before the commencement of the exam. 
                </div>

                <div style="background: #f5f5f5; border: 1px solid #ccc; padding: 8px; text-align: center; font-weight: bold; font-size: 9pt;">
                    EXAM: ${dateStr}   |   SESSION: ${sessionCode}   |   REPORT BY: ${reportTime}
                </div>

                <table class="preview-table">
                    <thead>
                        <tr><th>No</th><th>Name & Dept</th><th>Mobile</th></tr>
                    </thead>
                    <tbody id="preview-table-body"></tbody>
                </table>

                <div style="margin-top: 40px; text-align: right; font-weight: bold;">Chief Superintendent</div>
            </div>

            <script>

function downloadVectorPDF() {
    const btn = document.querySelector('.btn-download');
    btn.textContent = "Generating Vector PDF...";
    btn.disabled = true;

    setTimeout(() => {
        const { jsPDF } = window.jspdf;
        const doc = new jsPDF('p', 'mm', 'a4');
        const staffList = ${staffListJson};
        
        // --- DYNAMIC STRATEGY: 1 PAGE FIT ---
        const totalStaff = staffList.length;
        const availableHeight = 185; 

        let dCols = 1;
        if (totalStaff > 20 && totalStaff <= 40) dCols = 2;
        else if (totalStaff > 40) dCols = 3;

        const rowsPerCol = Math.ceil(totalStaff / dCols);
        let dFontSize = 10;
        let dPadding = 2;

        if (rowsPerCol > 30) { dFontSize = 7; dPadding = 0.5; }
        else if (rowsPerCol > 20) { dFontSize = 8; dPadding = 1; }
        else if (rowsPerCol > 15) { dFontSize = 9; dPadding = 1.5; }

        // Add College Logo (Professional Size)
        try {
            doc.addImage("CollegeLogo.png", "PNG", 96.5, 4, 17, 17);
        } catch (e) { console.warn("Logo failed to load:", e); }

        doc.setFont("times", "bold");
        doc.setFontSize(15);
        doc.text("GOVERNMENT VICTORIA COLLEGE, PALAKKAD", 105, 25, { align: "center" });
        doc.setFontSize(8);
        doc.text("Kerala, India, PIN 678001 | Affiliation: University of Calicut", 105, 29, { align: "center" });
        doc.text("Phone: 0491 2576773 | Email: victoriapkd@gmail.com", 105, 33, { align: "center" });
        
        doc.setDrawColor(0); 
        doc.setLineWidth(0.4);
        doc.line(10, 36, 200, 36);

        doc.setFontSize(10);
        doc.text("Chief Superintendent, University Examinations", 10, 43);
        doc.text("No: EXAM/${dayDiff}${sessionCode}", 200, 43, { align: "right" });
        doc.text("Date: ${new Date().toLocaleDateString('en-GB')}", 200, 47, { align: "right" });

        doc.setFont("times", "normal");
        const letterText = "The following teachers have been assigned invigilation duty for the upcoming Calicut University examinations. Invigilators are requested to report to the Chief Superintendent's office 30 minutes before the commencement of the exam. In case of any inconvenience, invigilators must arrange for a substitute and inform the office accordingly.";
        const splitText = doc.splitTextToSize(letterText, 190);
        doc.text(splitText, 10, 53, { maxWidth: 190, align: "justify" });

        doc.setDrawColor(0);
        doc.setFillColor(242, 242, 242);
        doc.rect(10, 65, 190, 8, "FD");
        doc.setFont("times", "bold");
        doc.setFontSize(9.5);
        doc.text("EXAM: ${dateStr}   |   SESSION: ${sessionCode} (${timeStr})   |   REPORT BY: ${reportTime}", 105, 70, { align: "center" });

        let headRow = [];
        let colConfig = {};
        for (let c = 0; c < dCols; c++) {
            headRow.push("No", "Name & Dept", "Mobile");
            const offset = c * 3;
            colConfig[offset] = { halign: "center", cellWidth: 8 };
            colConfig[offset + 1] = { cellWidth: "auto" };
            // Dynamic Mobile Width to prevent wrap
            colConfig[offset + 2] = { halign: "center", cellWidth: (dCols === 1 ? 30 : (dCols === 2 ? 22 : 20)) };
        }

        let tableRows = [];
        for (let r = 0; r < rowsPerCol; r++) {
            let row = [];
            for (let c = 0; c < dCols; c++) {
                let idx = c * rowsPerCol + r;
                if (idx < staffList.length) {
                    let s = staffList[idx];
                    // Name: CAPS | Mobile: Strips EVERYTHING non-numeric, takes last 10
                    const displayName = s.name.toUpperCase();
                    const sanitizedPhone = s.phone ? s.phone.replace(/[^0-9]/g, '').slice(-10) : "-";
                    const deptName = s.dept ? "\\n(" + s.dept + ")" : "";
                    row.push(s.no, displayName + deptName, sanitizedPhone);
                } else {
                    row.push("", "", "");
                }
            }
            tableRows.push(row);
        }

        doc.autoTable({
            startY: 75,
            head: [headRow],
            body: tableRows,
            theme: "grid",
            headStyles: { 
                fillColor: [220, 220, 220], 
                textColor: [0, 0, 0], 
                fontStyle: "bold", 
                halign: "center",
                lineWidth: 0.2,
                lineColor: [0, 0, 0] 
            },
            styles: { 
                fontSize: dFontSize, 
                font: "times", 
                cellPadding: dPadding, 
                valign: "middle", 
                textColor: [0, 0, 0],
                lineWidth: 0.15,
                lineColor: [0, 0, 0] 
            },
            columnStyles: colConfig,
            margin: { left: 10, right: 10, bottom: 25 }
        });

        const finalY = doc.lastAutoTable.finalY || 200;
        doc.setFontSize(11);
        doc.setFont("times", "bold");
        
        // Final Signature Block
        const sigY = Math.max(finalY + 15, 270);
        doc.setDrawColor(0);
        doc.setLineWidth(0.3);
        doc.line(140, sigY - 2, 195, sigY - 2); 
        doc.text("Chief Superintendent", 195, sigY + 4, { align: "right" });

        doc.save("Duty_Notification_${dateStr}_${sessionCode}.pdf");
        
        btn.textContent = "✅ File Saved!";
        setTimeout(() => { btn.textContent = "⬇️ Instantly Download PDF"; btn.disabled = false; }, 2000);
    }, 300);
}

                // Populate HTML table on load
                (function render() {
                    const staff = ${staffListJson};
                    const tbody = document.getElementById('preview-table-body');
                    staff.forEach(s => {
                        // 🔥 BOTH backticks must have a \ before them!
                        tbody.innerHTML += \`<tr>
                            <td style="text-align: center;">\${s.no}</td>
                            <td><b>\${s.name}</b><br><small>\${s.dept}</small></td>
                            <td style="text-align: center;">\${s.phone}</td>
                        </tr>\`;
;
                    });
                })();
            <\/script>

        </body>
        </html>
    `);
    w.document.close();
}



// Network Listeners
window.addEventListener('online', () => {
    updateSyncStatus("Back Online", "success");
    if (typeof window.retryPendingInvigSyncs === 'function' && invigHasAnyPendingSync()) {
        setTimeout(() => window.retryPendingInvigSyncs({ manual: false }), 800);
    }
});

window.addEventListener('offline', () => {
    updateSyncStatus("No Internet", "error");
});

// ==========================================
// 📋 STAFF UPCOMING SCHEDULE (Interactive & Auto-Height)
// ==========================================
function renderStaffUpcomingSummary(email) {
    const viewStaff = document.getElementById('view-staff');
    if (!viewStaff) return;

    // 1. Cleanup Old
    const oldBox = document.getElementById('my-upcoming-duties');
    if (oldBox) oldBox.remove();

    // 2. Create/Find Container
    let container = document.getElementById('staff-upcoming-summary');
    if (!container) {
        const statsGrid = viewStaff.querySelector('.grid');
        container = document.createElement('div');
        container.id = 'staff-upcoming-summary';
        container.className = "mb-6 bg-white rounded-lg shadow-sm border border-gray-200 overflow-hidden flex flex-col";

        if (statsGrid && statsGrid.nextSibling) {
            statsGrid.parentNode.insertBefore(container, statsGrid.nextSibling);
        } else {
            viewStaff.appendChild(container);
        }
    }

    // 3. Gather Data
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const upcomingDuties = [];
    const unavailableDates = [];

    // A. Gather Assignments
    Object.keys(invigilationSlots).forEach(key => {
        const slot = invigilationSlots[key];
        const date = parseDate(key);

        if (date >= today && slot.assigned.includes(email)) {
            const isPosted = slot.exchangeRequests && slot.exchangeRequests.includes(email);
            const label = isPosted ? "⏳ Posted" : "✅ Duty";
            const style = isPosted ? "bg-orange-100 text-orange-700 border-orange-200" : "bg-green-100 text-green-700 border-green-200";

            // --- FIXED ACTION LOGIC ---
            let action = "";
            let hint = "";

            if (isPosted) {
                action = `withdrawExchange('${key}', '${email}')`;
                hint = "Click to Withdraw Request";
            } else if (slot.isLocked) {
                // Only allow exchange if locked
                action = `postForExchange('${key}', '${email}')`;
                hint = "Click to Post for Exchange";
            } else {
                // If unlocked, open details (to allow Cancel)
                const [dStr] = key.split(' | ');
                action = `openDayDetail('${dStr}', '${email}')`;
                hint = "Slot Open: Click to View/Cancel";
            }
            // --------------------------

            upcomingDuties.push({
                date: date,
                key: key,
                label: label,
                style: style,
                details: slot.examName || "University Exam",
                action: action,
                hint: hint,
                isDuty: true
            });
        }
    });

    // B. Gather Inconveniences (Slot Specific)
    Object.keys(invigilationSlots).forEach(key => {
        const slot = invigilationSlots[key];
        const date = parseDate(key);
        
        // Find the specific entry object for this user
        const unavEntry = slot.unavailable 
            ? slot.unavailable.find(u => (typeof u === 'string' ? u === email : u.email === email)) 
            : null;

        if (date >= today && unavEntry) {
            const [dStr, tStr] = key.split(' | ');
            const sess = tStr.includes("PM") || tStr.startsWith("12") ? "AN" : "FN";
            
            // Check for Admin Tag
            const markedByAdmin = (typeof unavEntry === 'object' && unavEntry.markedBy === 'Admin');
            const tag = markedByAdmin ? " (🛡️ By Admin)" : "";

            unavailableDates.push(`${dStr} (${sess})${tag}`);
        }
    });

    // C. Gather Inconveniences (Advance)
    Object.keys(advanceUnavailability).forEach(dateStr => {
        const d = parseDate(dateStr + " | 00:00 AM");
        if (d >= today) {
            const entry = advanceUnavailability[dateStr];
            
            // Helpers to find specific entry objects
            const findEntry = (list) => list ? list.find(u => (typeof u === 'string' ? u === email : u.email === email)) : null;
            
            const fnEntry = findEntry(entry.FN);
            const anEntry = findEntry(entry.AN);

            // Determine Tags
            const fnTag = (fnEntry && typeof fnEntry === 'object' && fnEntry.markedBy === 'Admin') ? " (🛡️ By Admin)" : "";
            const anTag = (anEntry && typeof anEntry === 'object' && anEntry.markedBy === 'Admin') ? " (🛡️ By Admin)" : "";

            if (fnEntry && anEntry) {
                // If both exist, check if at least one is Admin for the tag (or specific logic)
                const combinedTag = (fnTag || anTag) ? " (🛡️ By Admin)" : "";
                unavailableDates.push(`${dateStr} (Whole Day)${combinedTag}`);
            } else {
                if (fnEntry) unavailableDates.push(`${dateStr} (FN)${fnTag}`);
                if (anEntry) unavailableDates.push(`${dateStr} (AN)${anTag}`);
            }
        }
    });

    // 4. Sort
    upcomingDuties.sort((a, b) => a.date - b.date);
    const uniqueUnav = [...new Set(unavailableDates)];

    // 5. Render HTML
    let htmlContent = `
        <div class="bg-gray-50 px-4 py-3 border-b border-gray-200 font-bold text-gray-800 text-sm flex justify-between items-center sticky top-0 z-20 shadow-sm">
            <span class="flex items-center gap-2">📋 Your Upcoming Schedule</span>
            <span class="text-xs bg-blue-600 text-white px-2 py-0.5 rounded-full shadow-sm">${upcomingDuties.length}</span>
        </div>
    `;

    // Unavailability Warning
    if (uniqueUnav.length > 0) {
        htmlContent += `
            <div class="bg-red-50 px-4 py-3 border-b border-red-100 flex items-start gap-2">
                <span class="text-xs font-bold text-red-600 shrink-0 mt-0.5">⛔ Unavailable:</span>
                <div class="text-xs text-red-700 leading-relaxed font-medium">
                    ${uniqueUnav.join(', ')}
                </div>
            </div>
        `;
    }

    // Duty List Container
    htmlContent += `<div class="overflow-y-auto custom-scroll bg-white" style="max-height: 60vh; height: auto;">`;

    if (upcomingDuties.length === 0) {
        htmlContent += `
            <div class="flex flex-col items-center justify-center py-8 text-center text-gray-400 text-sm italic">
                <svg class="w-10 h-10 mb-2 text-gray-200" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z"></path></svg>
                No upcoming duties assigned.
            </div>`;
    } else {
        htmlContent += `<div class="divide-y divide-gray-100">`;
        upcomingDuties.forEach(item => {
            let title = item.key;
            if (item.key.includes('|')) {
                title = item.key.split('|')[1].trim();
            }

            const isToday = item.date.toDateString() === new Date().toDateString();
            const rowBg = isToday ? "bg-blue-50/50" : "hover:bg-indigo-50";

            htmlContent += `
                <div class="p-3 flex items-center justify-between transition cursor-pointer group ${rowBg}" 
                     onclick="${item.action}" title="${item.hint}">
                    
                    <div class="flex items-center gap-3 overflow-hidden">
                         <div class="flex flex-col items-center justify-center w-12 h-12 rounded-lg border border-gray-200 bg-white shadow-sm shrink-0 group-hover:border-indigo-300 transition">
                            <span class="text-[9px] text-red-500 font-bold uppercase leading-none mt-1">${item.date.toLocaleString('en-us', { month: 'short' })}</span>
                            <span class="text-lg font-black text-gray-800 leading-none my-0.5">${item.date.getDate()}</span>
                            <span class="text-[9px] text-gray-400 font-bold uppercase leading-none mb-1">${item.date.toLocaleString('en-us', { weekday: 'short' })}</span>
                        </div>
                        <div class="min-w-0">
                            <div class="text-sm font-bold text-gray-800 truncate group-hover:text-indigo-700 transition">${title}</div>
                            <div class="text-xs text-gray-500 truncate" title="${item.details}">${item.details}</div>
                        </div>
                    </div>
                    
                    <div class="flex flex-col items-end gap-1">
                        <div class="text-[10px] font-bold px-2 py-1 rounded border ${item.style} shrink-0 whitespace-nowrap shadow-sm">
                            ${item.label}
                        </div>
                        <div class="text-[9px] text-gray-400 opacity-0 group-hover:opacity-100 transition">
                            ${item.label.includes('Posted') ? 'Withdraw' : (item.action.includes('postForExchange') ? 'Exchange ➝' : 'Details ➝')}
                        </div>
                    </div>
                </div>
            `;
        });
        htmlContent += `</div>`;
    }

    htmlContent += `</div>`;
    container.innerHTML = htmlContent;
}


// --- STAFF PAGINATION LISTENERS ---
const btnStaffPrev = document.getElementById('btn-staff-prev');
const btnStaffNext = document.getElementById('btn-staff-next');

if (btnStaffPrev) {
    btnStaffPrev.addEventListener('click', () => {
        if (currentStaffPage > 1) {
            currentStaffPage--;
            renderStaffTable();
        }
    });
}

if (btnStaffNext) {
    btnStaffNext.addEventListener('click', () => {
        // Logic to check max page is inside renderStaffTable, 
        // but we simply re-render and let it handle boundaries or just increment here
        // To be safe, we increment and render, the function handles bounds.
        currentStaffPage++;
        renderStaffTable();
    });
}

// --- INSTANT SEARCH LISTENER ---
const staffSearchInput = document.getElementById('staff-search');
if (staffSearchInput) {
    staffSearchInput.addEventListener('input', () => {
        currentStaffPage = 1; // Always reset to Page 1 on new search
        renderStaffTable();
    });
}

// --- HoD MONITORING LOGIC (Day & Session Wise) ---
window.openHodMonitorModal = function () {
    const me = staffData.find(s => s.email.toLowerCase() === currentUser.email.toLowerCase());
    if (!me) return;

    const dept = me.dept;
    document.getElementById('hod-dept-name').textContent = `${dept} Department Schedule (Upcoming)`;

    const list = document.getElementById('hod-monitor-list');
    list.innerHTML = '<div class="text-center py-10"><span class="animate-spin text-2xl inline-block">⏳</span> <span class="block mt-2 text-sm text-gray-500">Processing schedule...</span></div>';

    window.openModal('hod-monitor-modal');

    setTimeout(() => {
        const today = new Date();
        today.setHours(0, 0, 0, 0);

        // 1. Identify Dept Staff Emails
        const deptStaffEmails = new Set(
            staffData.filter(s => s.dept === dept && s.status !== 'archived').map(s => s.email)
        );

        if (deptStaffEmails.size === 0) {
            list.innerHTML = '<div class="text-center text-gray-400 py-8 italic">No staff found in this department.</div>';
            return;
        }

        // 2. Aggregate Data by Day & Session
        const schedule = {};

        const getDayEntry = (dateObj, dateStr) => {
            // Safety Check: Ensure dateObj is valid before calling toISOString
            if (isNaN(dateObj.getTime())) return null;

            const key = getIsoDateLocal(dateObj);
            if (!schedule[key]) {
                schedule[key] = {
                    dateObj: dateObj,
                    dateStr: dateStr,
                    FN: { assigned: [], posted: [], unavailable: [] },
                    AN: { assigned: [], posted: [], unavailable: [] }
                };
            }
            return schedule[key];
        };

        // A. Process Invigilation Slots
        Object.keys(invigilationSlots).forEach(key => {
            // Safety: Ensure key has date part
            if (!key.includes(' | ')) return;

            const date = parseDate(key);
            if (isNaN(date.getTime()) || date < today) return; // Skip Invalid/Past

            const [dStr, tStr] = key.split(' | ');
            const isAN = (tStr.includes("PM") || tStr.startsWith("12:") || tStr.startsWith("12."));
            const sess = isAN ? "AN" : "FN";

            const dayEntry = getDayEntry(date, dStr);
            if (!dayEntry) return;

            const slot = invigilationSlots[key];

            // Assigned & Posted
            slot.assigned.forEach(email => {
                if (deptStaffEmails.has(email)) {
                    dayEntry[sess].assigned.push(email);
                    if (slot.exchangeRequests && slot.exchangeRequests.includes(email)) {
                        dayEntry[sess].posted.push(email);
                    }
                }
            });

            // Slot Unavailable
            if (slot.unavailable) {
                slot.unavailable.forEach(u => {
                    const email = (typeof u === 'string' ? u : u.email);
                    const reason = (typeof u === 'object' ? u.reason : "Unspecified");
                    if (deptStaffEmails.has(email)) {
                        dayEntry[sess].unavailable.push({ email, reason });
                    }
                });
            }
        });

        // B. Process Advance Unavailability (The Fix is Here)
        Object.keys(advanceUnavailability).forEach(dateStr => {
            // 1. Validate Format (Must have dots)
            if (!dateStr || !dateStr.includes('.')) return;

            const [d, m, y] = dateStr.split('.');
            const date = new Date(y, m - 1, d);

            // 2. Validate Date Object
            if (isNaN(date.getTime())) return; 
            if (date < today) return;

            const dayEntry = getDayEntry(date, dateStr);
            if (!dayEntry) return;

            ['FN', 'AN'].forEach(sess => {
                if (advanceUnavailability[dateStr][sess]) {
                    advanceUnavailability[dateStr][sess].forEach(u => {
                        // Handle legacy string vs new object format
                        const email = (typeof u === 'string' ? u : u.email);
                        const reason = (typeof u === 'object' ? u.reason : "OD/Leave");

                        if (deptStaffEmails.has(email)) {
                            // Avoid duplicates
                            const exists = dayEntry[sess].unavailable.some(x => x.email === email);
                            if (!exists) {
                                dayEntry[sess].unavailable.push({ email: email, reason: reason });
                            }
                        }
                    });
                }
            });
        });

        // 3. Sort & Render
        const sortedKeys = Object.keys(schedule).sort();
        let html = "";

        sortedKeys.forEach(dateKey => {
            const dayData = schedule[dateKey];
            const dayName = dayData.dateObj.toLocaleString('en-us', { weekday: 'long' });

            const hasFN = dayData.FN.assigned.length > 0 || dayData.FN.unavailable.length > 0;
            const hasAN = dayData.AN.assigned.length > 0 || dayData.AN.unavailable.length > 0;

            if (!hasFN && !hasAN) return;

            const renderSession = (sessName, data) => {
                if (data.assigned.length === 0 && data.unavailable.length === 0) return "";

                let assignedHtml = "";
                if (data.assigned.length > 0) {
                    assignedHtml = `<div class="mb-2"><span class="text-[10px] font-bold text-gray-400 uppercase tracking-wider">Assigned / Posted</span><div class="flex flex-wrap gap-1 mt-1">`;
                    data.assigned.forEach(email => {
                        const name = getNameFromEmail(email);
                        const isPosted = data.posted.includes(email);
                        const style = isPosted ? "bg-orange-100 text-orange-700 border-orange-200" : "bg-green-50 text-green-700 border-green-200";
                        const icon = isPosted ? "⏳" : "✅";
                        assignedHtml += `<span class="px-2 py-1 rounded border ${style} text-xs font-bold flex items-center gap-1">${icon} ${name}</span>`;
                    });
                    assignedHtml += `</div></div>`;
                }

                let unavHtml = "";
                if (data.unavailable.length > 0) {
                    unavHtml = `<div><span class="text-[10px] font-bold text-gray-400 uppercase tracking-wider">Unavailable</span><div class="flex flex-wrap gap-1 mt-1">`;
                    data.unavailable.forEach(u => {
                        const name = getNameFromEmail(u.email);
                        unavHtml += `<span class="px-2 py-1 rounded border bg-red-50 text-red-700 border-red-100 text-xs flex items-center gap-1" title="${u.reason}">⛔ ${name} <span class="text-[9px] opacity-75">(${u.reason})</span></span>`;
                    });
                    unavHtml += `</div></div>`;
                }

                return `
                    <div class="flex-1 min-w-[250px] border-l-4 ${sessName.includes('Forenoon') ? 'border-indigo-400' : 'border-purple-400'} bg-white p-3 rounded shadow-sm border border-gray-100">
                        <h5 class="font-bold text-gray-800 text-sm mb-2 border-b border-gray-100 pb-1">${sessName}</h5>
                        ${assignedHtml}
                        ${unavHtml}
                    </div>
                `;
            };

            html += `
                <div class="mb-6 bg-gray-50/50 p-2 rounded-xl">
                    <div class="flex items-center gap-2 mb-2 ml-1">
                        <div class="bg-gray-800 text-white font-bold px-3 py-1 rounded text-xs uppercase tracking-wide shadow-sm">
                            ${dayData.dateStr}
                        </div>
                        <span class="text-xs font-bold text-gray-500 uppercase">${dayName}</span>
                    </div>
                    <div class="flex flex-wrap gap-3">
                        ${renderSession("Forenoon (FN)", dayData.FN)}
                        ${renderSession("Afternoon (AN)", dayData.AN)}
                    </div>
                </div>
            `;
        });

        list.innerHTML = html || '<div class="text-center text-gray-400 py-8 italic border-2 border-dashed border-gray-200 rounded-lg">No upcoming duties or leaves found for this department.</div>';

    }, 50);
}



// --- PRINCIPAL & EXECUTIVE MONITORING LOGIC (All Faculty & Departments) ---
let _principalActiveTab = 'schedule';

function escapeHtml(str) {
    if (!str) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function isPrincipalUser(userStaff = null) {
    if (isAdmin || (currentUser && currentUser.email === SUPER_ADMIN_EMAIL)) {
        return true;
    }
    const staff = userStaff || (staffData && staffData.find(s => s.email.toLowerCase() === (currentUser?.email || '').toLowerCase()));
    if (!staff) return false;

    // Check designation
    const desig = (staff.designation || '').toUpperCase().trim();
    if (desig === 'PRINCIPAL' || desig.includes('PRINCIPAL')) return true;

    // Check role history
    if (staff.roleHistory && staff.roleHistory.length > 0) {
        const today = new Date();
        today.setHours(0, 0, 0, 0);

        return staff.roleHistory.some(r => {
            const start = new Date(r.start);
            start.setHours(0, 0, 0, 0);
            let end = r.end ? new Date(r.end) : new Date("9999-12-31");
            end.setHours(23, 59, 59, 999);

            const roleEndObj = r.end ? new Date(r.end) : null;
            const isEndOfYear = roleEndObj && roleEndObj.getMonth() === 4 && roleEndObj.getDate() === 31;
            if (isEndOfYear) {
                const hasNewerRole = staff.roleHistory.some(nr => new Date(nr.start) > new Date(r.start));
                if (!hasNewerRole) end = new Date("9999-12-31");
            }

            const roleName = (r.role || '').toUpperCase().trim();
            const isPrincRole = roleName === 'PRINCIPAL' || roleName.includes('PRINCIPAL');
            return isPrincRole && (today >= start && today <= end);
        });
    }
    return false;
}

window.openPrincipalMonitorModal = function () {
    if (!isPrincipalUser()) {
        UiModal.alert("Access Restricted: This executive monitor is reserved for the Principal, Admin, and Super Admin.");
        return;
    }

    // Populate Department Filter options
    const deptSelect = document.getElementById('principal-dept-filter');
    if (deptSelect) {
        const currentVal = deptSelect.value || 'ALL';
        const distinctDepts = Array.from(new Set(
            (staffData || [])
                .filter(s => s.status !== 'archived' && s.dept && s.dept.trim() !== '')
                .map(s => s.dept.trim())
        )).sort((a, b) => a.localeCompare(b));

        let optHtml = `<option value="ALL">All Depts (${distinctDepts.length})</option>`;
        distinctDepts.forEach(d => {
            optHtml += `<option value="${escapeHtml(d)}">${escapeHtml(d)}</option>`;
        });
        deptSelect.innerHTML = optHtml;
        deptSelect.value = distinctDepts.includes(currentVal) ? currentVal : 'ALL';
    }

    // Reset status and time filters if needed
    const statusSelect = document.getElementById('principal-status-filter');
    if (statusSelect && !statusSelect.value) statusSelect.value = 'ALL';

    const timeSelect = document.getElementById('principal-time-filter');
    if (timeSelect && !timeSelect.value) timeSelect.value = 'UPCOMING';

    // Open modal
    window.openModal('principal-monitor-modal');

    // Reset tab to schedule
    window.switchPrincipalMonitorTab('schedule');

    // Process & Render
    window.filterPrincipalMonitor();
};

window.switchPrincipalMonitorTab = function (tab) {
    _principalActiveTab = tab;
    const scheduleView = document.getElementById('principal-monitor-schedule-view');
    const deptView = document.getElementById('principal-monitor-dept-view');
    const btnSchedule = document.getElementById('btn-principal-tab-schedule');
    const btnDept = document.getElementById('btn-principal-tab-dept');

    if (tab === 'dept') {
        if (scheduleView) scheduleView.classList.add('hidden');
        if (deptView) deptView.classList.remove('hidden');
        if (btnSchedule) {
            btnSchedule.className = "px-2.5 py-1 text-xs font-bold rounded-md text-gray-600 hover:text-gray-900 transition";
        }
        if (btnDept) {
            btnDept.className = "px-2.5 py-1 text-xs font-bold rounded-md bg-emerald-600 text-white transition";
        }
    } else {
        if (scheduleView) scheduleView.classList.remove('hidden');
        if (deptView) deptView.classList.add('hidden');
        if (btnSchedule) {
            btnSchedule.className = "px-2.5 py-1 text-xs font-bold rounded-md bg-emerald-600 text-white transition";
        }
        if (btnDept) {
            btnDept.className = "px-2.5 py-1 text-xs font-bold rounded-md text-gray-600 hover:text-gray-900 transition";
        }
    }
};

window.selectPrincipalMonitorDept = function (deptName) {
    const deptSelect = document.getElementById('principal-dept-filter');
    if (deptSelect) {
        deptSelect.value = deptName;
    }
    window.switchPrincipalMonitorTab('schedule');
    window.filterPrincipalMonitor();
};

window.filterPrincipalMonitor = function () {
    const scheduleView = document.getElementById('principal-monitor-schedule-view');
    const deptContainer = document.getElementById('principal-monitor-dept-table-container');

    if (scheduleView) {
        scheduleView.innerHTML = '<div class="text-center py-10"><span class="animate-spin text-2xl inline-block">⏳</span> <span class="block mt-2 text-sm text-gray-500">Processing institutional schedule...</span></div>';
    }

    setTimeout(() => {
        const deptFilter = document.getElementById('principal-dept-filter')?.value || 'ALL';
        const statusFilter = document.getElementById('principal-status-filter')?.value || 'ALL';
        const timeFilter = document.getElementById('principal-time-filter')?.value || 'UPCOMING';
        const searchFilter = (document.getElementById('principal-search-filter')?.value || '').trim().toLowerCase();

        const today = new Date();
        today.setHours(0, 0, 0, 0);

        // 1. Identify Target Staff
        const activeStaff = (staffData || []).filter(s => s.status !== 'archived');
        const targetStaffList = deptFilter === 'ALL'
            ? activeStaff
            : activeStaff.filter(s => s.dept === deptFilter);

        const targetEmails = new Set(targetStaffList.map(s => s.email.toLowerCase()));

        // Fast lookup map: email -> staff
        const staffLookup = new Map();
        activeStaff.forEach(s => staffLookup.set(s.email.toLowerCase(), s));

        // 2. Build Day & Session Aggregation
        const schedule = {};
        const getDayEntry = (dateObj, dateStr) => {
            if (!dateObj || isNaN(dateObj.getTime())) return null;
            const key = `${dateObj.getFullYear()}-${String(dateObj.getMonth() + 1).padStart(2, '0')}-${String(dateObj.getDate()).padStart(2, '0')}`;
            if (!schedule[key]) {
                schedule[key] = {
                    dateObj: dateObj,
                    dateStr: dateStr,
                    FN: { assigned: [], posted: [], unavailable: [] },
                    AN: { assigned: [], posted: [], unavailable: [] }
                };
            }
            return schedule[key];
        };

        // Time Window Bounds Check
        const isDateInWindow = (date) => {
            if (isNaN(date.getTime())) return false;
            if (timeFilter === 'UPCOMING') {
                return date >= today;
            } else if (timeFilter === 'WEEK') {
                const weekEnd = new Date(today.getTime() + 7 * 86400000);
                weekEnd.setHours(23, 59, 59, 999);
                return date >= today && date <= weekEnd;
            } else if (timeFilter === 'MONTH') {
                const monthEnd = new Date(today.getTime() + 30 * 86400000);
                monthEnd.setHours(23, 59, 59, 999);
                return date >= today && date <= monthEnd;
            }
            return true; // 'ALL'
        };

        // A. Process Invigilation Slots
        Object.keys(invigilationSlots || {}).forEach(key => {
            if (!key.includes(' | ')) return;
            const date = parseDate(key);
            if (!isDateInWindow(date)) return;

            const [dStr, tStr] = key.split(' | ');
            const isAN = (tStr.includes("PM") || tStr.startsWith("12:") || tStr.startsWith("12."));
            const sess = isAN ? "AN" : "FN";

            const dayEntry = getDayEntry(date, dStr);
            if (!dayEntry) return;

            const slot = invigilationSlots[key];

            // Assigned & Posted
            (slot.assigned || []).forEach(email => {
                const eLower = email.toLowerCase();
                if (targetEmails.has(eLower)) {
                    if (!dayEntry[sess].assigned.includes(eLower)) {
                        dayEntry[sess].assigned.push(eLower);
                    }
                    if (slot.exchangeRequests && slot.exchangeRequests.some(x => x.toLowerCase() === eLower)) {
                        if (!dayEntry[sess].posted.includes(eLower)) {
                            dayEntry[sess].posted.push(eLower);
                        }
                    }
                }
            });

            // Slot Unavailable
            if (slot.unavailable) {
                slot.unavailable.forEach(u => {
                    const eLower = (typeof u === 'string' ? u : u.email).toLowerCase();
                    const reason = (typeof u === 'object' ? u.reason : "Unspecified");
                    if (targetEmails.has(eLower)) {
                        if (!dayEntry[sess].unavailable.some(x => x.email === eLower)) {
                            dayEntry[sess].unavailable.push({ email: eLower, reason });
                        }
                    }
                });
            }
        });

        // B. Process Advance Unavailability
        Object.keys(advanceUnavailability || {}).forEach(dateStr => {
            if (!dateStr || (!dateStr.includes('.') && !dateStr.includes('-'))) return;
            const cleanStr = dateStr.replace(/-/g, '.');
            const parts = cleanStr.split('.');
            if (parts.length !== 3) return;

            const date = new Date(parts[2], parts[1] - 1, parts[0]);
            if (!isDateInWindow(date)) return;

            const dayEntry = getDayEntry(date, cleanStr);
            if (!dayEntry) return;

            ['FN', 'AN'].forEach(sess => {
                if (advanceUnavailability[dateStr][sess]) {
                    advanceUnavailability[dateStr][sess].forEach(u => {
                        const eLower = (typeof u === 'string' ? u : u.email).toLowerCase();
                        const reason = (typeof u === 'object' ? u.reason : "OD/Leave");
                        if (targetEmails.has(eLower)) {
                            if (!dayEntry[sess].unavailable.some(x => x.email === eLower)) {
                                dayEntry[sess].unavailable.push({ email: eLower, reason });
                            }
                        }
                    });
                }
            });
        });

        // 3. Compute Metrics & Department Breakdown
        let totalDutyCount = 0;
        let totalReliefCount = 0;
        let totalLeavesCount = 0;
        const facultyInvolvedSet = new Set();
        let activeDaysCount = 0;

        // Department breakdown accumulator
        const deptStats = {};
        targetStaffList.forEach(s => {
            const d = s.dept || 'Unassigned';
            if (!deptStats[d]) {
                deptStats[d] = {
                    dept: d,
                    facultyCount: 0,
                    duties: 0,
                    relief: 0,
                    leaves: 0
                };
            }
            deptStats[d].facultyCount++;
        });

        const sortedKeys = Object.keys(schedule).sort();

        sortedKeys.forEach(dateKey => {
            const dayData = schedule[dateKey];
            ['FN', 'AN'].forEach(sess => {
                dayData[sess].assigned.forEach(e => {
                    totalDutyCount++;
                    facultyInvolvedSet.add(e);
                    const s = staffLookup.get(e);
                    const d = s?.dept || 'Unassigned';
                    if (deptStats[d]) deptStats[d].duties++;
                });
                dayData[sess].posted.forEach(e => {
                    totalReliefCount++;
                    const s = staffLookup.get(e);
                    const d = s?.dept || 'Unassigned';
                    if (deptStats[d]) deptStats[d].relief++;
                });
                dayData[sess].unavailable.forEach(u => {
                    totalLeavesCount++;
                    facultyInvolvedSet.add(u.email);
                    const s = staffLookup.get(u.email);
                    const d = s?.dept || 'Unassigned';
                    if (deptStats[d]) deptStats[d].leaves++;
                });
            });

            const hasEntries = dayData.FN.assigned.length > 0 || dayData.FN.unavailable.length > 0 ||
                               dayData.AN.assigned.length > 0 || dayData.AN.unavailable.length > 0;
            if (hasEntries) activeDaysCount++;
        });

        // Update KPI Counters
        const kpiFaculty = document.getElementById('kpi-principal-faculty');
        if (kpiFaculty) kpiFaculty.textContent = targetStaffList.length;

        const kpiDays = document.getElementById('kpi-principal-days');
        if (kpiDays) kpiDays.textContent = activeDaysCount;

        const kpiDuties = document.getElementById('kpi-principal-duties');
        if (kpiDuties) kpiDuties.textContent = totalDutyCount;

        const kpiRelief = document.getElementById('kpi-principal-relief');
        if (kpiRelief) kpiRelief.textContent = totalReliefCount;

        const kpiLeaves = document.getElementById('kpi-principal-leaves');
        if (kpiLeaves) kpiLeaves.textContent = totalLeavesCount;

        const subtitleEl = document.getElementById('principal-monitor-subtitle');
        if (subtitleEl) {
            subtitleEl.textContent = deptFilter === 'ALL'
                ? `Consolidated Overview for All Faculty (${targetStaffList.length} staff across ${Object.keys(deptStats).length} departments)`
                : `Filtered Department: ${deptFilter} (${targetStaffList.length} staff)`;
        }

        const footerSummary = document.getElementById('principal-monitor-footer-summary');
        if (footerSummary) {
            footerSummary.textContent = `Showing ${activeDaysCount} exam days | ${totalDutyCount} total duties | ${totalReliefCount} relief requests | ${totalLeavesCount} leaves/OD`;
        }

        // 4. Render Tab 1: Schedule View
        let scheduleHtml = "";

        sortedKeys.forEach(dateKey => {
            const dayData = schedule[dateKey];
            const dayName = dayData.dateObj.toLocaleString('en-us', { weekday: 'long' });

            const filterItems = (items, isUnav = false) => {
                return items.filter(item => {
                    const eLower = isUnav ? item.email : item;
                    const staff = staffLookup.get(eLower);
                    const name = staff ? staff.name : getNameFromEmail(eLower);
                    const dept = staff ? staff.dept : 'Unassigned';
                    const reason = isUnav ? (item.reason || '') : '';

                    if (searchFilter) {
                        const match = name.toLowerCase().includes(searchFilter) ||
                                      dept.toLowerCase().includes(searchFilter) ||
                                      eLower.includes(searchFilter) ||
                                      reason.toLowerCase().includes(searchFilter);
                        if (!match) return false;
                    }

                    if (statusFilter === 'RELIEF') {
                        return (!isUnav && (dayData.FN.posted.includes(eLower) || dayData.AN.posted.includes(eLower)));
                    }
                    return true;
                });
            };

            const fnAssigned = (statusFilter === 'UNAVAILABLE') ? [] : filterItems(dayData.FN.assigned);
            const fnPosted = dayData.FN.posted;
            const fnUnavailable = (statusFilter === 'DUTIES' || statusFilter === 'RELIEF') ? [] : filterItems(dayData.FN.unavailable, true);

            const anAssigned = (statusFilter === 'UNAVAILABLE') ? [] : filterItems(dayData.AN.assigned);
            const anPosted = dayData.AN.posted;
            const anUnavailable = (statusFilter === 'DUTIES' || statusFilter === 'RELIEF') ? [] : filterItems(dayData.AN.unavailable, true);

            const hasFN = fnAssigned.length > 0 || fnUnavailable.length > 0;
            const hasAN = anAssigned.length > 0 || anUnavailable.length > 0;

            if (!hasFN && !hasAN) return;

            const renderSessionColumn = (sessName, assigned, posted, unavailable, borderColor) => {
                let assignedContent = "";
                if (assigned.length > 0) {
                    assignedContent = `
                        <div class="mb-2">
                            <span class="text-[9px] sm:text-[10px] font-bold text-gray-400 uppercase tracking-wider block mb-1">
                                Assigned Faculty (${assigned.length})
                            </span>
                            <div class="flex flex-wrap gap-1 sm:gap-1.5">
                    `;
                    assigned.forEach(eLower => {
                        const staff = staffLookup.get(eLower);
                        const name = staff ? staff.name : getNameFromEmail(eLower);
                        const dept = staff?.dept || 'Unassigned';
                        const isPosted = posted.includes(eLower);

                        if (isPosted) {
                            assignedContent += `
                                <span class="px-1.5 py-0.5 rounded-md border bg-amber-50 text-amber-950 border-amber-200 text-[10px] sm:text-[11px] font-semibold inline-flex items-center gap-1 shadow-2xs max-w-full overflow-hidden"
                                    title="Relief Requested by ${escapeHtml(name)} (${escapeHtml(dept)})">
                                    <span class="text-amber-600 text-[10px] shrink-0">⏳</span>
                                    <span class="truncate max-w-[110px] sm:max-w-[180px] font-medium">${escapeHtml(name)}</span>
                                    <span class="text-[8px] sm:text-[9px] bg-amber-100 text-amber-800 px-1 py-0.2 rounded font-bold truncate max-w-[65px] sm:max-w-[100px] shrink-0">${escapeHtml(dept)}</span>
                                    <span class="text-[7px] sm:text-[8px] bg-red-100 text-red-700 px-1 py-0.2 rounded uppercase font-extrabold shrink-0">Relief</span>
                                </span>
                            `;
                        } else {
                            assignedContent += `
                                <span class="px-1.5 py-0.5 rounded-md border bg-emerald-50 text-emerald-950 border-emerald-200 text-[10px] sm:text-[11px] font-medium inline-flex items-center gap-1 shadow-2xs max-w-full overflow-hidden"
                                    title="Assigned: ${escapeHtml(name)} (${escapeHtml(dept)})">
                                    <span class="text-emerald-600 text-[10px] shrink-0">✅</span>
                                    <span class="truncate max-w-[110px] sm:max-w-[180px] font-medium">${escapeHtml(name)}</span>
                                    <span class="text-[8px] sm:text-[9px] bg-emerald-100/70 text-emerald-800 px-1 py-0.2 rounded font-semibold truncate max-w-[65px] sm:max-w-[100px] shrink-0">${escapeHtml(dept)}</span>
                                </span>
                            `;
                        }
                    });
                    assignedContent += `</div></div>`;
                }

                let unavContent = "";
                if (unavailable.length > 0) {
                    unavContent = `
                        <div>
                            <span class="text-[9px] sm:text-[10px] font-bold text-gray-400 uppercase tracking-wider block mb-1">
                                Unavailable / Leaves / OD (${unavailable.length})
                            </span>
                            <div class="flex flex-wrap gap-1 sm:gap-1.5">
                    `;
                    unavailable.forEach(u => {
                        const staff = staffLookup.get(u.email);
                        const name = staff ? staff.name : getNameFromEmail(u.email);
                        const dept = staff?.dept || 'Unassigned';
                        unavContent += `
                            <span class="px-1.5 py-0.5 rounded-md border bg-rose-50 text-rose-950 border-rose-200 text-[10px] sm:text-[11px] font-medium inline-flex items-center gap-1 shadow-2xs max-w-full overflow-hidden"
                                title="${escapeHtml(u.reason)} - ${escapeHtml(name)} (${escapeHtml(dept)})">
                                <span class="text-rose-600 text-[10px] shrink-0">⛔</span>
                                <span class="truncate max-w-[100px] sm:max-w-[160px] font-medium">${escapeHtml(name)}</span>
                                <span class="text-[8px] sm:text-[9px] bg-rose-100 text-rose-800 px-1 py-0.2 rounded font-semibold truncate max-w-[60px] sm:max-w-[90px] shrink-0">${escapeHtml(dept)}</span>
                                <span class="text-[8px] text-rose-600 italic truncate max-w-[70px] sm:max-w-[120px] shrink-0">(${escapeHtml(u.reason)})</span>
                            </span>
                        `;
                    });
                    unavContent += `</div></div>`;
                }

                const emptyNotice = (!assignedContent && !unavContent)
                    ? `<div class="text-[11px] text-gray-400 italic py-1.5">No duties or leaves recorded</div>`
                    : "";

                return `
                    <div class="w-full sm:flex-1 sm:min-w-0 bg-white p-2 sm:p-2.5 rounded-xl border-l-4 ${borderColor} border border-gray-100 shadow-2xs overflow-hidden">
                        <div class="flex items-center justify-between pb-1.5 mb-1.5 border-b border-gray-100">
                            <h5 class="font-bold text-gray-800 text-[11px] sm:text-xs tracking-wide uppercase flex items-center gap-1 truncate">
                                <span>${sessName.includes('Forenoon') ? '🌅' : '🌇'}</span>
                                <span>${sessName}</span>
                            </h5>
                            <span class="text-[9px] sm:text-[10px] font-bold text-gray-400 shrink-0">
                                ${(assigned.length + unavailable.length)} records
                            </span>
                        </div>
                        ${assignedContent}
                        ${unavContent}
                        ${emptyNotice}
                    </div>
                `;
            };

            const dayDutiesCount = fnAssigned.length + anAssigned.length;
            const dayReliefCount = fnPosted.length + anPosted.length;
            const dayLeavesCount = fnUnavailable.length + anUnavailable.length;

            scheduleHtml += `
                <div class="bg-white border border-gray-200/80 rounded-xl sm:rounded-2xl p-2.5 sm:p-3 shadow-2xs hover:border-gray-300 transition overflow-hidden">
                    <div class="flex items-center justify-between gap-1 mb-2 flex-wrap">
                        <div class="flex items-center gap-1.5 min-w-0">
                            <span class="bg-gray-800 text-white font-bold px-2 py-0.5 rounded text-[10px] sm:text-[11px] uppercase tracking-wide shadow-2xs shrink-0">
                                ${dayData.dateStr}
                            </span>
                            <span class="text-[10px] sm:text-xs font-bold text-gray-500 uppercase tracking-wide truncate">${dayName}</span>
                        </div>
                        <div class="flex items-center gap-1 text-[9px] sm:text-[10px] shrink-0">
                            <span class="bg-emerald-50 text-emerald-700 border border-emerald-200 px-1.5 py-0.5 rounded font-bold">
                                ✅ ${dayDutiesCount} Duties
                            </span>
                            ${dayReliefCount > 0 ? `
                                <span class="bg-amber-50 text-amber-700 border border-amber-200 px-1.5 py-0.5 rounded font-bold">
                                    ⏳ ${dayReliefCount} Relief
                                </span>
                            ` : ''}
                            ${dayLeavesCount > 0 ? `
                                <span class="bg-rose-50 text-rose-700 border border-rose-200 px-1.5 py-0.5 rounded font-bold">
                                    ⛔ ${dayLeavesCount} Leaves
                                </span>
                            ` : ''}
                        </div>
                    </div>
                    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 sm:gap-2.5">
                        ${renderSessionColumn("Forenoon (FN)", fnAssigned, fnPosted, fnUnavailable, "border-indigo-500")}
                        ${renderSessionColumn("Afternoon (AN)", anAssigned, anPosted, anUnavailable, "border-teal-500")}
                    </div>
                </div>
            `;
        });

        scheduleView.innerHTML = scheduleHtml || `
            <div class="text-center text-gray-400 py-10 italic border-2 border-dashed border-gray-200 rounded-xl bg-white">
                <div class="text-2xl mb-1.5">📋</div>
                <div class="font-bold text-gray-600 text-xs mb-0.5">No Matching Schedule Records</div>
                <p class="text-[11px] text-gray-400">No invigilation duties, relief requests, or leaves match your current filter selections.</p>
            </div>
        `;

        // 5. Render Tab 2: Department Breakdown View
        const sortedDepts = Object.values(deptStats).sort((a, b) => {
            if (b.duties !== a.duties) return b.duties - a.duties;
            return a.dept.localeCompare(b.dept);
        });

        let sumFaculty = 0;
        let sumDuties = 0;
        let sumRelief = 0;
        let sumLeaves = 0;

        let mobileCardsHtml = '<div class="space-y-1.5 block sm:hidden w-full">';
        let desktopTableRows = '';

        sortedDepts.forEach((d, idx) => {
            sumFaculty += d.facultyCount;
            sumDuties += d.duties;
            sumRelief += d.relief;
            sumLeaves += d.leaves;

            // Mobile cute compact card (Zero horizontal scroll)
            mobileCardsHtml += `
                <div class="bg-white border border-gray-200 rounded-xl p-2 shadow-2xs space-y-1 overflow-hidden">
                    <div class="flex items-center justify-between gap-1.5">
                        <div class="flex items-center gap-1.5 min-w-0 flex-1">
                            <span class="w-4 h-4 rounded bg-gray-100 text-gray-500 text-[9px] font-mono font-bold flex items-center justify-center shrink-0">
                                ${idx + 1}
                            </span>
                            <h6 class="font-bold text-gray-900 text-[11px] truncate" title="${escapeHtml(d.dept)}">
                                ${escapeHtml(d.dept)}
                            </h6>
                        </div>
                        <button onclick="selectPrincipalMonitorDept('${escapeHtml(d.dept)}')"
                            class="text-emerald-700 hover:text-emerald-900 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 px-2 py-0.5 rounded-md text-[10px] font-bold transition shrink-0">
                            Roster ›
                        </button>
                    </div>
                    <div class="grid grid-cols-4 gap-1 text-center pt-1 border-t border-gray-100">
                        <div class="bg-gray-50 rounded px-1 py-0.5">
                            <span class="block text-[7px] text-gray-400 font-bold uppercase tracking-tight">Staff</span>
                            <span class="block text-[10px] font-extrabold text-gray-700">${d.facultyCount}</span>
                        </div>
                        <div class="bg-emerald-50/70 rounded px-1 py-0.5">
                            <span class="block text-[7px] text-emerald-600 font-bold uppercase tracking-tight">Duties</span>
                            <span class="block text-[10px] font-black text-emerald-800">${d.duties}</span>
                        </div>
                        <div class="${d.relief > 0 ? 'bg-amber-50' : 'bg-gray-50'} rounded px-1 py-0.5">
                            <span class="block text-[7px] ${d.relief > 0 ? 'text-amber-600 font-bold' : 'text-gray-400 font-bold'} uppercase tracking-tight">Relief</span>
                            <span class="block text-[10px] font-black ${d.relief > 0 ? 'text-amber-800' : 'text-gray-400'}">${d.relief}</span>
                        </div>
                        <div class="${d.leaves > 0 ? 'bg-rose-50' : 'bg-gray-50'} rounded px-1 py-0.5">
                            <span class="block text-[7px] ${d.leaves > 0 ? 'text-rose-600 font-bold' : 'text-gray-400 font-bold'} uppercase tracking-tight">Leaves</span>
                            <span class="block text-[10px] font-black ${d.leaves > 0 ? 'text-rose-800' : 'text-gray-400'}">${d.leaves}</span>
                        </div>
                    </div>
                </div>
            `;

            // Desktop Table Row
            desktopTableRows += `
                <tr class="hover:bg-emerald-50/40 transition">
                    <td class="py-2.5 px-4 text-gray-400 font-mono">${idx + 1}</td>
                    <td class="py-2.5 px-4 font-bold text-gray-800">${escapeHtml(d.dept)}</td>
                    <td class="py-2.5 px-4 text-center font-semibold text-gray-600">${d.facultyCount}</td>
                    <td class="py-2.5 px-4 text-center">
                        <span class="inline-block bg-emerald-50 text-emerald-700 px-2 py-0.5 rounded font-bold border border-emerald-200">
                            ${d.duties}
                        </span>
                    </td>
                    <td class="py-2.5 px-4 text-center">
                        <span class="inline-block ${d.relief > 0 ? 'bg-amber-50 text-amber-700 border border-amber-200 font-bold' : 'text-gray-400'} px-2 py-0.5 rounded">
                            ${d.relief}
                        </span>
                    </td>
                    <td class="py-2.5 px-4 text-center">
                        <span class="inline-block ${d.leaves > 0 ? 'bg-rose-50 text-rose-700 border border-rose-200 font-bold' : 'text-gray-400'} px-2 py-0.5 rounded">
                            ${d.leaves}
                        </span>
                    </td>
                    <td class="py-2.5 px-4 text-right">
                        <button onclick="selectPrincipalMonitorDept('${escapeHtml(d.dept)}')"
                            class="text-emerald-700 hover:text-emerald-900 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 px-2.5 py-1 rounded text-[11px] font-bold transition">
                            View Roster
                        </button>
                    </td>
                </tr>
            `;
        });

        // Mobile Summary Card
        mobileCardsHtml += `
            <div class="bg-gray-100 border border-gray-200 rounded-xl p-2 shadow-2xs space-y-1 mt-2">
                <div class="flex items-center justify-between gap-1.5">
                    <h6 class="font-extrabold text-gray-800 text-[11px] uppercase tracking-wider">
                        Total Institutional
                    </h6>
                    <button onclick="selectPrincipalMonitorDept('ALL')"
                        class="text-gray-700 hover:text-gray-900 bg-white border border-gray-300 px-2 py-0.5 rounded-md text-[10px] font-bold transition shrink-0">
                        Show All
                    </button>
                </div>
                <div class="grid grid-cols-4 gap-1 text-center pt-1 border-t border-gray-200">
                    <div class="bg-white rounded px-1 py-0.5">
                        <span class="block text-[7px] text-gray-500 font-bold uppercase tracking-tight">Staff</span>
                        <span class="block text-[10px] font-black text-gray-800">${sumFaculty}</span>
                    </div>
                    <div class="bg-emerald-50 rounded px-1 py-0.5">
                        <span class="block text-[7px] text-emerald-700 font-bold uppercase tracking-tight">Duties</span>
                        <span class="block text-[10px] font-black text-emerald-800">${sumDuties}</span>
                    </div>
                    <div class="bg-amber-50 rounded px-1 py-0.5">
                        <span class="block text-[7px] text-amber-700 font-bold uppercase tracking-tight">Relief</span>
                        <span class="block text-[10px] font-black text-amber-800">${sumRelief}</span>
                    </div>
                    <div class="bg-rose-50 rounded px-1 py-0.5">
                        <span class="block text-[7px] text-rose-700 font-bold uppercase tracking-tight">Leaves</span>
                        <span class="block text-[10px] font-black text-rose-800">${sumLeaves}</span>
                    </div>
                </div>
            </div>
        </div>`;

        // Desktop Table Container
        let desktopTableHtml = `
            <div class="hidden sm:block bg-white rounded-xl border border-gray-200 overflow-x-auto custom-scroll shadow-xs w-full max-h-[550px] relative" style="-webkit-overflow-scrolling: touch;">
                <table class="w-full text-left text-xs border-collapse">
                    <thead class="bg-gray-50 border-b border-gray-200 text-gray-600 font-bold uppercase tracking-wider text-[11px] sticky top-0 z-10 shadow-2xs">
                        <tr>
                            <th class="py-2.5 px-4 bg-gray-50">#</th>
                            <th class="py-2.5 px-4 bg-gray-50">Department</th>
                            <th class="py-2.5 px-4 text-center bg-gray-50">Faculty</th>
                            <th class="py-2.5 px-4 text-center bg-gray-50">Duties Assigned</th>
                            <th class="py-2.5 px-4 text-center bg-gray-50">Relief Requests</th>
                            <th class="py-2.5 px-4 text-center bg-gray-50">Leaves / OD</th>
                            <th class="py-2.5 px-4 text-right bg-gray-50">Action</th>
                        </tr>
                    </thead>
                    <tbody class="divide-y divide-gray-100">
                        ${desktopTableRows}
                    </tbody>
                    <tfoot class="bg-gray-50 border-t-2 border-gray-300 font-bold text-gray-800 sticky bottom-0 z-10 shadow-xs">
                        <tr>
                            <td class="py-2.5 px-4 bg-gray-50" colspan="2">TOTAL (INSTITUTION-WIDE)</td>
                            <td class="py-2.5 px-4 text-center bg-gray-50">${sumFaculty}</td>
                            <td class="py-2.5 px-4 text-center text-emerald-700 bg-gray-50">${sumDuties}</td>
                            <td class="py-2.5 px-4 text-center text-amber-700 bg-gray-50">${sumRelief}</td>
                            <td class="py-2.5 px-4 text-center text-rose-700 bg-gray-50">${sumLeaves}</td>
                            <td class="py-2.5 px-4 text-right bg-gray-50">
                                <button onclick="selectPrincipalMonitorDept('ALL')"
                                    class="text-gray-700 hover:text-gray-900 bg-gray-200 px-2.5 py-1 rounded text-[11px] font-bold transition">
                                    Show All
                                </button>
                            </td>
                        </tr>
                    </tfoot>
                </table>
            </div>
        `;

        let deptTableHtml = mobileCardsHtml + desktopTableHtml;

        if (deptContainer) {
            deptContainer.innerHTML = deptTableHtml;
        }

    }, 40);
};

// --- PRINT CONCISE PRINCIPAL REPORT ---
window.printPrincipalMonitorReport = function () {
    const deptFilter = document.getElementById('principal-dept-filter')?.value || 'ALL';
    const timeFilter = document.getElementById('principal-time-filter')?.value || 'UPCOMING';

    const collegeName = collegeData?.examCollegeName || "Institutional Examination Authority";
    const acYear = (typeof getAcademicYearForDate === 'function') ? getAcademicYearForDate(new Date()) : { label: "Current Academic Session" };
    const dateFormatted = new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
    const timeFormatted = new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true });

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const activeStaff = (staffData || []).filter(s => s.status !== 'archived');
    const targetStaffList = deptFilter === 'ALL'
        ? activeStaff
        : activeStaff.filter(s => s.dept === deptFilter);

    const targetEmails = new Set(targetStaffList.map(s => s.email.toLowerCase()));
    const staffLookup = new Map();
    activeStaff.forEach(s => staffLookup.set(s.email.toLowerCase(), s));

    const schedule = {};
    const getDayEntry = (dateObj, dateStr) => {
        if (!dateObj || isNaN(dateObj.getTime())) return null;
        const key = `${dateObj.getFullYear()}-${String(dateObj.getMonth() + 1).padStart(2, '0')}-${String(dateObj.getDate()).padStart(2, '0')}`;
        if (!schedule[key]) {
            schedule[key] = {
                dateObj: dateObj,
                dateStr: dateStr,
                FN: { assigned: [], posted: [], unavailable: [] },
                AN: { assigned: [], posted: [], unavailable: [] }
            };
        }
        return schedule[key];
    };

    const isDateInWindow = (date) => {
        if (isNaN(date.getTime())) return false;
        if (timeFilter === 'UPCOMING') return date >= today;
        if (timeFilter === 'WEEK') {
            const weekEnd = new Date(today.getTime() + 7 * 86400000);
            weekEnd.setHours(23, 59, 59, 999);
            return date >= today && date <= weekEnd;
        }
        if (timeFilter === 'MONTH') {
            const monthEnd = new Date(today.getTime() + 30 * 86400000);
            monthEnd.setHours(23, 59, 59, 999);
            return date >= today && date <= monthEnd;
        }
        return true;
    };

    // Gather Slots
    Object.keys(invigilationSlots || {}).forEach(key => {
        if (!key.includes(' | ')) return;
        const date = parseDate(key);
        if (!isDateInWindow(date)) return;

        const [dStr, tStr] = key.split(' | ');
        const isAN = (tStr.includes("PM") || tStr.startsWith("12:") || tStr.startsWith("12."));
        const sess = isAN ? "AN" : "FN";

        const dayEntry = getDayEntry(date, dStr);
        if (!dayEntry) return;

        const slot = invigilationSlots[key];
        (slot.assigned || []).forEach(email => {
            const eLower = email.toLowerCase();
            if (targetEmails.has(eLower)) {
                if (!dayEntry[sess].assigned.includes(eLower)) dayEntry[sess].assigned.push(eLower);
                if (slot.exchangeRequests && slot.exchangeRequests.some(x => x.toLowerCase() === eLower)) {
                    if (!dayEntry[sess].posted.includes(eLower)) dayEntry[sess].posted.push(eLower);
                }
            }
        });

        if (slot.unavailable) {
            slot.unavailable.forEach(u => {
                const eLower = (typeof u === 'string' ? u : u.email).toLowerCase();
                const reason = (typeof u === 'object' ? u.reason : "Unspecified");
                if (targetEmails.has(eLower)) {
                    if (!dayEntry[sess].unavailable.some(x => x.email === eLower)) {
                        dayEntry[sess].unavailable.push({ email: eLower, reason });
                    }
                }
            });
        }
    });

    // Gather Advance Unavailability
    Object.keys(advanceUnavailability || {}).forEach(dateStr => {
        if (!dateStr || (!dateStr.includes('.') && !dateStr.includes('-'))) return;
        const cleanStr = dateStr.replace(/-/g, '.');
        const parts = cleanStr.split('.');
        if (parts.length !== 3) return;

        const date = new Date(parts[2], parts[1] - 1, parts[0]);
        if (!isDateInWindow(date)) return;

        const dayEntry = getDayEntry(date, cleanStr);
        if (!dayEntry) return;

        ['FN', 'AN'].forEach(sess => {
            if (advanceUnavailability[dateStr][sess]) {
                advanceUnavailability[dateStr][sess].forEach(u => {
                    const eLower = (typeof u === 'string' ? u : u.email).toLowerCase();
                    const reason = (typeof u === 'object' ? u.reason : "OD/Leave");
                    if (targetEmails.has(eLower)) {
                        if (!dayEntry[sess].unavailable.some(x => x.email === eLower)) {
                            dayEntry[sess].unavailable.push({ email: eLower, reason });
                        }
                    }
                });
            }
        });
    });

    const sortedKeys = Object.keys(schedule).sort();

    let tableRows = "";
    let totalDuties = 0;
    let totalRelief = 0;
    let totalLeaves = 0;

    sortedKeys.forEach(dateKey => {
        const dayData = schedule[dateKey];
        const dayName = dayData.dateObj.toLocaleString('en-us', { weekday: 'short' });

        ['FN', 'AN'].forEach(sess => {
            const assigned = dayData[sess].assigned;
            const posted = dayData[sess].posted;
            const unavailable = dayData[sess].unavailable;

            if (assigned.length === 0 && unavailable.length === 0) return;

            totalDuties += assigned.length;
            totalRelief += posted.length;
            totalLeaves += unavailable.length;

            const assignedFormatted = assigned.map(e => {
                const s = staffLookup.get(e);
                const name = s ? s.name : getNameFromEmail(e);
                const dept = s?.dept || 'Unassigned';
                const isRelief = posted.includes(e);
                return `<span class="badge ${isRelief ? 'badge-amber' : 'badge-green'}">${escapeHtml(name)} (${escapeHtml(dept)})${isRelief ? ' [Relief]' : ''}</span>`;
            }).join(' ');

            const unavFormatted = unavailable.map(u => {
                const s = staffLookup.get(u.email);
                const name = s ? s.name : getNameFromEmail(u.email);
                const dept = s?.dept || 'Unassigned';
                return `<span class="badge badge-red">${escapeHtml(name)} (${escapeHtml(dept)}) [${escapeHtml(u.reason)}]</span>`;
            }).join(' ') || '<span class="text-muted">None</span>';

            const sessLabel = sess === 'FN' ? 'Forenoon (FN)' : 'Afternoon (AN)';

            tableRows += `
                <tr>
                    <td style="white-space:nowrap;font-weight:bold;">${dayData.dateStr}<br><small style="color:#6b7280;text-transform:uppercase;">${dayName}</small></td>
                    <td style="font-weight:600;white-space:nowrap;">${sessLabel}</td>
                    <td>${assignedFormatted || '<span class="text-muted">No invigilators assigned</span>'}</td>
                    <td>${unavFormatted}</td>
                </tr>
            `;
        });
    });

    if (!tableRows) {
        tableRows = `<tr><td colspan="4" style="text-align:center;padding:20px;color:#9ca3af;font-style:italic;">No duties or leaves found for the selected scope.</td></tr>`;
    }

    const printHtml = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <title>Executive Principal Monitor Report - ${escapeHtml(collegeName)}</title>
    <style>
        * { margin: 0; padding: 0; box-sizing: border-box; }
        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; padding: 25px; background: #f8fafc; color: #1e293b; font-size: 12px; }
        .control-bar { max-width: 1050px; margin: 0 auto 20px auto; display: flex; justify-content: space-between; align-items: center; background: white; padding: 12px 20px; border-radius: 8px; box-shadow: 0 2px 6px rgba(0,0,0,0.06); }
        .btn-print { background: #059669; color: white; border: none; padding: 8px 18px; border-radius: 6px; font-weight: 700; cursor: pointer; font-size: 13px; display: inline-flex; align-items: center; gap: 6px; }
        .btn-print:hover { background: #047857; }
        .report-page { max-width: 1050px; margin: 0 auto; background: white; padding: 30px; border-radius: 8px; box-shadow: 0 2px 10px rgba(0,0,0,0.05); }
        .header { text-align: center; border-bottom: 2px solid #059669; padding-bottom: 15px; margin-bottom: 20px; }
        .college-title { font-size: 20px; font-weight: 800; color: #0f172a; text-transform: uppercase; letter-spacing: 0.5px; }
        .office-title { font-size: 14px; font-weight: 700; color: #059669; margin-top: 4px; text-transform: uppercase; }
        .report-title { font-size: 16px; font-weight: 700; color: #334155; margin-top: 6px; }
        .meta-strip { display: flex; justify-content: space-between; font-size: 11px; color: #64748b; background: #f1f5f9; padding: 8px 14px; border-radius: 6px; margin-bottom: 20px; font-weight: 600; }
        .kpi-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-bottom: 25px; }
        .kpi-card { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 10px 14px; text-align: center; }
        .kpi-label { font-size: 10px; color: #64748b; text-transform: uppercase; font-weight: 700; letter-spacing: 0.5px; }
        .kpi-val { font-size: 18px; font-weight: 800; margin-top: 3px; color: #0f172a; }
        .kpi-card.green .kpi-val { color: #059669; }
        .kpi-card.amber .kpi-val { color: #d97706; }
        .kpi-card.red .kpi-val { color: #e11d48; }
        table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 11px; }
        th { background: #f1f5f9; color: #334155; padding: 8px 10px; text-align: left; font-weight: 700; border: 1px solid #cbd5e1; }
        td { padding: 8px 10px; border: 1px solid #e2e8f0; vertical-align: top; }
        tr:nth-child(even) { background: #f8fafc; }
        .badge { display: inline-block; padding: 2px 6px; border-radius: 4px; font-size: 10px; font-weight: 600; margin: 2px 2px 2px 0; border: 1px solid transparent; }
        .badge-green { background: #ecfdf5; color: #065f46; border-color: #a7f3d0; }
        .badge-amber { background: #fffbeb; color: #92400e; border-color: #fde68a; }
        .badge-red { background: #fff1f2; color: #9f1239; border-color: #fecdd3; }
        .text-muted { color: #94a3b8; font-style: italic; }
        .sig-block { margin-top: 50px; display: flex; justify-content: space-between; padding: 0 30px; }
        .sig-box { text-align: center; min-width: 220px; border-top: 1px solid #64748b; padding-top: 8px; font-weight: 700; font-size: 12px; color: #1e293b; }
        .footer-note { margin-top: 30px; text-align: center; font-size: 10px; color: #94a3b8; border-top: 1px solid #e2e8f0; padding-top: 10px; }
        @media print {
            body { padding: 0; background: white; font-size: 10px; }
            .control-bar { display: none !important; }
            .report-page { box-shadow: none; padding: 0; width: 100%; max-width: 100%; }
            .badge { font-size: 9px; padding: 1px 4px; }
            table { page-break-inside: auto; }
            tr { page-break-inside: avoid; page-break-after: auto; }
            thead { display: table-header-group; }
            @page { margin: 15mm; size: A4 portrait; }
        }
    </style>
</head>
<body>
    <div class="control-bar">
        <div><strong>Executive Principal Monitor</strong> • Printable Official Summary</div>
        <button onclick="window.print()" class="btn-print">🖨️ Print / Save as PDF</button>
    </div>
    <div class="report-page">
        <div class="header">
            <div class="college-title">${escapeHtml(collegeName)}</div>
            <div class="office-title">Office of the Principal & Chief Superintendent of Examinations</div>
            <div class="report-title">CONSOLIDATED FACULTY INVIGILATION & LEAVE MONITORING REPORT</div>
        </div>
        <div class="meta-strip">
            <span>Academic Session: ${escapeHtml(acYear.label)}</span>
            <span>Department Scope: ${escapeHtml(deptFilter === 'ALL' ? 'All Departments' : deptFilter)}</span>
            <span>Generated: ${dateFormatted} at ${timeFormatted}</span>
        </div>
        <div class="kpi-grid">
            <div class="kpi-card">
                <div class="kpi-label">Target Faculty</div>
                <div class="kpi-val">${targetStaffList.length}</div>
            </div>
            <div class="kpi-card green">
                <div class="kpi-label">Total Duties</div>
                <div class="kpi-val">${totalDuties}</div>
            </div>
            <div class="kpi-card amber">
                <div class="kpi-label">Relief Requests</div>
                <div class="kpi-val">${totalRelief}</div>
            </div>
            <div class="kpi-card red">
                <div class="kpi-label">Leaves / OD</div>
                <div class="kpi-val">${totalLeaves}</div>
            </div>
        </div>
        <table>
            <thead>
                <tr>
                    <th style="width:15%;">Date & Day</th>
                    <th style="width:15%;">Session</th>
                    <th style="width:45%;">Assigned Faculty & Department</th>
                    <th style="width:25%;">Leaves / Inconveniences</th>
                </tr>
            </thead>
            <tbody>
                ${tableRows}
            </tbody>
        </table>
        <div class="sig-block">
            <div class="sig-box">Chief Superintendent / Exam Convener</div>
            <div class="sig-box">Principal</div>
        </div>
        <div class="footer-note">
            Confidential Examination Record • Generated by Automated Invigilation Monitoring System • ${escapeHtml(collegeName)}
        </div>
    </div>
</body>
</html>`;

    const printWin = window.open('', '_blank');
    if (!printWin) {
        UiModal.alert("Please allow popups to view and print the Principal Monitor Report.");
        return;
    }
    printWin.document.open();
    printWin.document.write(printHtml);
    printWin.document.close();
};



// --- NEW: Open Dashboard Modal (Admin Side - With God Mode) ---
window.openDashboardInvigModal = function (sessionKey) {
    const slot = invigilationSlots[sessionKey];
    if (!slot) return;

    const [datePart, timePart] = sessionKey.split(' | ');
    document.getElementById('dash-modal-title').textContent = timePart;
    document.getElementById('dash-modal-subtitle').textContent = `${datePart} • ${slot.assigned.length} Staff Assigned`;

    const listContainer = document.getElementById('dash-invig-list');
    listContainer.innerHTML = '';

    if (!slot.assigned || slot.assigned.length === 0) {
        listContainer.innerHTML = `
            <div class="flex flex-col items-center justify-center py-8 text-gray-400">
                <svg class="w-12 h-12 mb-2 opacity-50" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M20 13V6a2 2 0 00-2-2H6a2 2 0 00-2 2v7m16 0v5a2 2 0 01-2 2H6a2 2 0 01-2-2v-5m16 0h-2.586a1 1 0 00-.707.293l-2.414 2.414a1 1 0 01-.707.293h-3.172a1 1 0 01-.707-.293l-2.414-2.414A1 1 0 006.586 13H4"/></svg>
                <p class="text-sm">No invigilators assigned yet.</p>
            </div>`;
    } else {
        const sortedEmails = [...slot.assigned].sort((a, b) => {
            const nameA = (staffData.find(s => s.email === a) || {}).name || a;
            const nameB = (staffData.find(s => s.email === b) || {}).name || b;
            return nameA.localeCompare(nameB);
        });

        sortedEmails.forEach(email => {
            const staff = staffData.find(s => s.email === email) || { name: email.split('@')[0], dept: "Unknown", phone: "" };
            
            // GOD MODE: Get Badge
            const meta = slot.assignmentMeta ? slot.assignmentMeta[email] : null;
            const sourceBadge = meta ? getSourceBadge(meta.source) : '';

            // Phone Logic
            let waLink = "#";
            let waClass = "opacity-50 cursor-not-allowed grayscale";
            if (staff.phone) {
                let cleanNum = staff.phone.replace(/\D/g, '');
                if (cleanNum.length === 10) cleanNum = '91' + cleanNum;
                if (cleanNum.length >= 10) {
                    waLink = `https://wa.me/${cleanNum}`;
                    waClass = "hover:bg-green-600 hover:text-white text-green-600 bg-green-50 border-green-200";
                }
            }

            const card = document.createElement('div');
            card.className = "bg-white p-3 rounded-xl border border-gray-100 shadow-sm flex items-center justify-between group hover:shadow-md transition";

            card.innerHTML = `
                <div class="flex items-center gap-3 min-w-0">
                    <div class="h-10 w-10 rounded-full bg-gradient-to-br from-indigo-50 to-white border border-indigo-100 flex items-center justify-center text-indigo-600 font-bold text-sm shrink-0">
                        ${staff.name.charAt(0)}
                    </div>
                    <div class="min-w-0">
                        <div class="flex items-center gap-2">
                            <h4 class="font-bold text-gray-800 text-sm truncate">${staff.name}</h4>
                            ${sourceBadge}
                        </div>
                        <p class="text-xs text-gray-500 truncate">${staff.dept}</p>
                    </div>
                </div>
                
                <div class="flex items-center gap-2 pl-2">
                    ${staff.phone ? `<a href="tel:${staff.phone}" class="p-2 rounded-full bg-gray-50 text-gray-500 hover:bg-blue-50 hover:text-blue-600 border border-gray-100 transition"><svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 5a2 2 0 012-2h3.28a1 1 0 01.948.684l1.498 4.493a1 1 0 01-.502 1.21l-2.257 1.13a11.042 11.042 0 005.516 5.516l1.13-2.257a1 1 0 011.21-.502l4.493 1.498a1 1 0 01.684.949V19a2 2 0 01-2 2h-1C9.716 21 3 14.284 3 6V5z" /></svg></a>` : ''}
                    <a href="${waLink}" target="_blank" class="p-2 rounded-full border transition flex items-center justify-center ${waClass}">
                        <svg class="w-4 h-4" fill="currentColor" viewBox="0 0 24 24"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.008-.57-.008-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z"/></svg>
                    </a>
                </div>
            `;
            listContainer.appendChild(card);
        });
    }

    document.getElementById('dashboard-invig-modal').classList.remove('hidden');
}




// Initialize Listeners
setupSearchHandler('att-cs-search', 'att-cs-results', 'att-cs-email', false);
setupSearchHandler('att-sas-search', 'att-sas-results', 'att-sas-email', false);
setupSearchHandler('att-substitute-search', 'att-substitute-results', null, true);

window.filterStaffTable = function () {
    currentStaffPage = 1; // Reset to first page on search
    renderStaffTable();
}
window.switchAdminTab = function (tabName) {
    // 1. Hide All Content
    ['staff', 'slots', 'attendance'].forEach(t => {
        document.getElementById(`tab-content-${t}`).classList.add('hidden');
    });

    // 2. Manage Button Styles
    const tabs = ['staff', 'slots', 'attendance'];
    const activeClasses = ['bg-white', 'text-indigo-600', 'shadow'];
    const inactiveClasses = ['text-gray-500', 'hover:bg-gray-200'];

    tabs.forEach(t => {
        const btn = document.getElementById(`tab-btn-${t}`);
        if (t === tabName) {
            // activate
            btn.classList.add(...activeClasses);
            btn.classList.remove(...inactiveClasses);
        } else {
            // deactivate
            btn.classList.remove(...activeClasses);
            btn.classList.add(...inactiveClasses);
        }
    });

    // 3. Show Target Content
    document.getElementById(`tab-content-${tabName}`).classList.remove('hidden');
}



function showView(viewName) {
    Object.values(views).forEach(el => el.classList.add('hidden'));
    views[viewName].classList.remove('hidden');
}

// --- VALIDATION HELPER ---
function isActionAllowed(dateInput) {
    let d;
    // Parse DD.MM.YYYY string
    if (typeof dateInput === 'string') {
        const [dd, mm, yyyy] = dateInput.split('.');
        d = new Date(yyyy, mm - 1, dd);
    } else {
        d = dateInput;
    }

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const checkDate = new Date(d);
    checkDate.setHours(0, 0, 0, 0);

    const maxDate = new Date(today);
    maxDate.setDate(1);
    maxDate.setMonth(today.getMonth() + 3);
    // Set to end of month
    maxDate.setMonth(maxDate.getMonth() + 1, 0);

    // 1. Block Past Dates
    if (checkDate < today) {
        UiModal.alert("🚫 Action Denied: Cannot modify records for past dates.");
        return false;
    }
    // 2. Block Dates > 3 Months in Future
    if (checkDate > maxDate) {
        UiModal.alert("🚫 Action Denied: You can only manage availability up to 3 months in advance.");
        return false;
    }
    return true;
}

// ==========================================
// 🏖️ VACATION DUTY & SURRENDER REPORT LOGIC (Cloud Sync)
// ==========================================

// NOTE: 'vacationExtraHolidays', 'vacationStart', 'vacationEnd' are defined in Global State at top.

window.openVacationReportModal = function() {
    try {
        const today = new Date();
        const year = today.getFullYear();
        
        const startVal = vacationStart || `${year}-04-01`;
        const endVal = vacationEnd || `${year}-05-31`;

        const startInput = document.getElementById('vac-start');
        const endInput = document.getElementById('vac-end');

        if (!startInput || !endInput) return UiModal.alert("Missing vac-start or vac-end in HTML");

        startInput.value = startVal;
        endInput.value = endVal;

        startInput.onchange = saveVacationConfig;
        endInput.onchange = saveVacationConfig;
        
        const holidayInput = document.getElementById('vac-holiday-input');
        if (holidayInput) holidayInput.value = "";
        
        renderVacationHolidays();
        
        // --- THE FIX: Yank the modal to the body root and force visibility ---
        const modal = document.getElementById('vacation-report-modal');
        if (modal) {
            // Move it out of any hidden containers
            if (modal.parentElement !== document.body) {
                document.body.appendChild(modal); 
            }
            modal.classList.remove('hidden');
            // Force styles just in case Tailwind is overriding it
            modal.style.display = 'flex';
            modal.style.zIndex = '999999';
            modal.style.visibility = 'visible';
            modal.style.opacity = '1';
        }

    } catch (e) {
        console.error("Crash inside openVacationReportModal:", e);
        UiModal.alert("Error: " + e.message);
    }
}


// Add this anywhere in invigilation.js to ensure the Cancel button works
const originalCloseModal = window.closeModal;
window.closeModal = function(id) {
    if (id === 'vacation-report-modal') {
        const modal = document.getElementById(id);
        if (modal) {
            modal.style.display = 'none';
            modal.classList.add('hidden');
        }
    } else {
        originalCloseModal(id);
    }
}



// --- CLOUD SAVING FUNCTION ---
async function saveVacationConfig() {
    const s = document.getElementById('vac-start').value;
    const e = document.getElementById('vac-end').value;
    
    // Update Global State
    vacationStart = s;
    vacationEnd = e;

    const config = {
        start: s,
        end: e,
        holidays: Array.from(vacationExtraHolidays)
    };

    try {
        const ref = doc(db, "colleges", currentCollegeId);
        await updateDoc(ref, { invigVacationConfig: JSON.stringify(config) });
        updateSyncStatus("Synced", "success");
        if (typeof window.triggerReactiveDriveSync === 'function') window.triggerReactiveDriveSync();
    } catch(err) {
        console.error("Failed to save vacation config", err);
    }
}

window.addVacationHoliday = async function() {
    const input = document.getElementById('vac-holiday-input');
    const dateVal = input.value; // YYYY-MM-DD
    
    if (!dateVal) return;

    if (vacationExtraHolidays.has(dateVal)) {
        await UiModal.alert("This date is already in the list.");
        return;
    }

    vacationExtraHolidays.add(dateVal);
    renderVacationHolidays();
    input.value = ""; // Clear input
    
    await saveVacationConfig(); // Save to Cloud
}

window.removeVacationHoliday = async function(dateStr) {
    vacationExtraHolidays.delete(dateStr);
    renderVacationHolidays();
    await saveVacationConfig(); // Save to Cloud
}

function renderVacationHolidays() {
    const list = document.getElementById('vac-holiday-list');
    list.innerHTML = '';

    if (vacationExtraHolidays.size === 0) {
        list.innerHTML = '<span class="text-xs text-gray-400 italic self-center pl-1">No additional holidays added.</span>';
        return;
    }

    // Sort dates for display
    const sortedDates = Array.from(vacationExtraHolidays).sort();

    sortedDates.forEach(dateStr => {
        // Format YYYY-MM-DD -> DD.MM.YYYY
        const [y, m, d] = dateStr.split('-');
        const displayDate = `${d}.${m}.${y}`;

        const item = document.createElement('div');
        item.className = "inline-flex items-center gap-2 bg-white border border-indigo-200 text-indigo-700 px-3 py-1 rounded-full shadow-sm text-xs font-bold";
        item.innerHTML = `
            <span>${displayDate}</span>
            <button onclick="removeVacationHoliday('${dateStr}')" class="text-indigo-400 hover:text-red-500 font-black leading-none transition text-sm focus:outline-none">&times;</button>
        `;
        list.appendChild(item);
    });
}

window.generateVacationReport = function() {
    const startStr = document.getElementById('vac-start').value;
    const endStr = document.getElementById('vac-end').value;

    if (!startStr || !endStr) return UiModal.alert("Please select start and end dates.");

    const startDate = new Date(startStr);
    const endDate = new Date(endStr);
    const totalVacationDays = Math.floor((endDate - startDate) / (1000 * 60 * 60 * 24)) + 1;
    
    // Helper: Check if date is Holiday
    const isHoliday = (d) => {
        const day = d.getDay();
        const yyyy = d.getFullYear();
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        const dateString = `${yyyy}-${mm}-${dd}`; // Check against YYYY-MM-DD format in Set

        // Saturday (6) or Sunday (0) OR in Extra List
        return (day === 0 || day === 6 || vacationExtraHolidays.has(dateString));
    };

    const reportData = [];

    // 1. ITERATE ALL STAFF
    staffData.forEach(staff => {
        if (staff.status === 'archived') return;

        // 2. FIND DUTIES IN RANGE
        const dutyDates = []; // Stores Date objects (Unique Days)
        const rawSessions = []; // Stores objects for sorting

        Object.keys(invigilationSlots).forEach(key => {
            const slot = invigilationSlots[key];
            const dateObj = parseDate(key);
            
            // Check Range & Attendance
            if (dateObj >= startDate && dateObj <= endDate && slot.attendance && slot.attendance.includes(staff.email)) {
                // Determine Session
                const [dStr, tStr] = key.split(' | ');
                const isAN = (tStr.includes("PM") || tStr.startsWith("12:") || tStr.startsWith("12."));
                const sessCode = isAN ? "AN" : "FN";
                
                // Store raw data for sorting
                rawSessions.push({
                    dateObj: dateObj,
                    isAN: isAN,
                    str: `${dStr} (${sessCode})`
                });

                // Add to unique date list
                const pureDate = new Date(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate());
                const dateKey = pureDate.toDateString();
                if (!dutyDates.some(d => d.toDateString() === dateKey)) {
                    dutyDates.push(pureDate);
                }
            }
        });

        if (dutyDates.length === 0) return; // Skip if no duty

        // 3. SORT DATES & SESSIONS
        dutyDates.sort((a, b) => a - b);
        
        // Sort sessions: Date ASC, then FN before AN
        rawSessions.sort((a, b) => {
            const timeDiff = a.dateObj - b.dateObj;
            if (timeDiff !== 0) return timeDiff;
            return a.isAN ? 1 : -1;
        });

        // 4. CALCULATE INTERVENING HOLIDAYS
        const interveningDates = [];
        
        for (let i = 0; i < dutyDates.length - 1; i++) {
            const current = dutyDates[i];
            const next = dutyDates[i+1];

            // Get dates between (Pure Calendar Days)
            let temp = new Date(current.getFullYear(), current.getMonth(), current.getDate());
            temp.setDate(temp.getDate() + 1);

            const gapDates = [];
            let isGapValid = true;

            const nextDateOnly = new Date(next.getFullYear(), next.getMonth(), next.getDate());

            while (temp < nextDateOnly) {
                if (!isHoliday(temp)) {
                    isGapValid = false; // Gap broken by a working day
                    break; 
                }
                gapDates.push(new Date(temp));
                temp.setDate(temp.getDate() + 1);
            }

            // If gap contains ONLY holidays, add them
            if (isGapValid && gapDates.length > 0) {
                gapDates.forEach(gd => interveningDates.push(gd));
            }
        }

        // 5. PREPARE ROW DATA
        const dutyDaysCount = dutyDates.length;
        const interveningCount = interveningDates.length;
        const totalEligible = dutyDaysCount + interveningCount;
        
        // Formats
        const dutyDatesStr = dutyDates.map(d => d.toLocaleDateString('en-GB')).join(', ');
        const sessionsStr = rawSessions.map(s => s.str).join(', ');
        const interveningStr = interveningDates.map(d => d.toLocaleDateString('en-GB')).join(', ');

        const eligibleEarnedLeaves = Math.floor((totalEligible / totalVacationDays) * 30);

        reportData.push({
            name: staff.name,
            desig: staff.designation,
            dept: staff.dept,
            phone: staff.phone || "-",
            sessions: sessionsStr,
            dutyDates: dutyDatesStr,
            interveningDates: interveningStr,
            interveningCount: interveningCount,
            totalEligible: totalEligible,
            eligibleEarnedLeaves: eligibleEarnedLeaves
        });
    });

    if (reportData.length === 0) return UiModal.alert("No duty records found for the selected period.");

    // --- SORT REPORT DATA BY DEPARTMENT THEN NAME ---
    reportData.sort((a, b) => {
        const deptA = (a.dept || "").toLowerCase();
        const deptB = (b.dept || "").toLowerCase();
        
        // Primary Sort: Department
        if (deptA < deptB) return -1;
        if (deptA > deptB) return 1;
        
        // Secondary Sort: Name
        return a.name.localeCompare(b.name);
    });

    printVacationReport(reportData, startStr, endStr);
    window.closeModal('vacation-report-modal');
}


function printVacationReport(data, start, end) {
    const collegeName = collegeData.examCollegeName || "_______________ College";
    const [y1, m1, d1] = start.split('-');
    const [y2, m2, d2] = end.split('-');
    const rangeStr = `${d1}.${m1}.${y1} to ${d2}.${m2}.${y2}`;

    const startDate = new Date(start);
    const endDate = new Date(end);
    const totalVacationDays = Math.floor((endDate - startDate) / (1000 * 60 * 60 * 24)) + 1;

    let rowsHtml = "";
    data.forEach((row, i) => {
        rowsHtml += `
            <tr>
                <td style="text-align:center;">${i+1}</td>
                <td>
                    <b>${row.name}</b><br>
                    ${row.desig}<br>
                    ${row.dept}<br>
                    <span style="font-size:8pt">Ph: ${row.phone}</span>
                </td>
                <td>${row.sessions}</td>
                <td>${row.dutyDates}</td>
                <td>${row.interveningDates || "-"}</td>
                <td style="text-align:center;">${row.interveningCount}</td>
                <td style="text-align:center; font-weight:bold; font-size:11pt;">${row.totalEligible}</td>
                <td style="text-align:center; font-weight:bold; font-size:11pt; color: #1e40af;">${row.eligibleEarnedLeaves}</td>
            </tr>
        `;
    });

    const w = window.open('', '_blank');
    w.document.write(`
        <html>
        <head>
            <title>Vacation_Duty_Report</title>
            <style>
                @page { size: A4 landscape; margin: 10mm; }
                body { font-family: 'Times New Roman', serif; padding: 20px; }
                h1, h2, h3 { text-align: center; margin: 5px; }
                table { width: 100%; border-collapse: collapse; margin-top: 20px; font-size: 10pt; }
                th, td { border: 1px solid black; padding: 6px; vertical-align: top; }
                th { background-color: #f0f0f0; }
                
                .no-print {
                    text-align: center;
                    margin-bottom: 20px;
                }
                .btn-print {
                    background-color: #4F46E5; 
                    color: white; 
                    border: none; 
                    padding: 10px 20px; 
                    border-radius: 5px; 
                    font-weight: bold; 
                    cursor: pointer;
                    font-size: 14px;
                }
                .btn-print:hover { background-color: #4338CA; }

                @media print {
                    .no-print { display: none; }
                }
            </style>
        </head>
        <body>
            <div class="no-print">
                <button onclick="window.print()" class="btn-print">🖨️ Print Report</button>
            </div>

            <h1>${collegeName}</h1>
            <h2>Vacation Duty & Earned Leave Report</h2>
            <h3>Period: ${rangeStr}</h3>
            
            <table>
                <thead>
                    <tr>
                        <th width="3%">#</th>
                        <th width="18%">Staff Details</th>
                        <th width="30%">Sessions Attended</th>
                        <th width="18%">Duty Dates (Unique)</th>
                        <th width="18%">Intervening Holidays (Claimable)</th>
                        <th width="5%">Hol. Count</th>
                        <th width="7%">Total</th>
                        <th width="10%">Eligible Earned Leaves<br><small style="font-weight:normal;">(Duty / ${totalVacationDays} * 30)</small></th>
                    </tr>
                </thead>
                <tbody>
                    ${rowsHtml}
                </tbody>
            </table>
            
            <div style="margin-top:50px; display:flex; justify-content:flex-end; padding-right: 50px;">
                <div><b>Chief Superintendent</b></div>
            </div>
        </body>
        </html>
    `);
    w.document.close();
}

// ==========================================
// 🎓 NEW ACADEMIC YEAR LOGIC
// ==========================================

window.startNewAcademicYear = async function() {
    await window.ensureAllHistoricalSlotsLoaded();
    // 1. Discover all Academic Years present in the data
    const discoveredYears = new Set();
    Object.keys(invigilationSlots).forEach(key => {
        const d = parseDate(key);
        const ay = getAcademicYearForDate(d);
        discoveredYears.add(ay.label);
    });

    // Add current year if not discovered
    discoveredYears.add(getCurrentAcademicYear().label);

    const yearList = Array.from(discoveredYears).sort().reverse();
    
    // 2. Select Year (Using a numbered list for precision in prompt)
    let message = "⚠️ SURGICAL DATA CLEARANCE ⚠️\n\nSelect the Academic Year to DELETE:\n\n";
    yearList.forEach((y, i) => { message += `${i + 1}. ${y}\n`; });
    message += "\nEnter the NUMBER of the year to clear:";

    const selection = await UiModal.prompt("⚠️ Surgical Data Clearance", message, "1");
    if (!selection) return;
    const index = parseInt(selection) - 1;

    if (isNaN(index) || !yearList[index]) {
        return await UiModal.alert("❌ Invalid selection.");
    }

    const targetAYLabel = yearList[index];

    // 3. Calculate Boundaries
    const parts = targetAYLabel.split('-');
    const startYear = parseInt(parts[0]);
    const ayStart = new Date(startYear, 5, 1);
    const ayEnd = new Date(startYear + 1, 4, 31);

    // 4. Initial Warning
    if(!await UiModal.confirm(`⚠️ CONFIRM CLEARANCE FOR AY ${targetAYLabel} ⚠️\n\nThis will surgically DELETE:\n- ALL Exam Slots in this period\n- ALL Attendance for this period\n- ALL Unavailability blocks in this period\n\nProceed?`)) {
        return;
    }

    // 5. Trigger Backup
    await downloadMasterBackup();

    // 6. Final Security Check
    const check = await UiModal.prompt(
        "🔴 FINAL SECURITY CHECK",
        `To permanently DELETE data for ${targetAYLabel}, type 'DELETE' below:`,
        "DELETE"
    );
    if (check !== "DELETE") {
        return await UiModal.alert("❌ Action Cancelled. Incorrect confirmation code.");
    }

    const btn = document.querySelector('button[onclick="startNewAcademicYear()"]');
    if(btn) {
        btn.disabled = true;
        btn.innerHTML = "♻️ Resetting System...";
    }
    
    updateSyncStatus("Wiping Session Data...", "neutral");

    try {
        // 4. Reset Local State (Preserving Profiles & Configs)
        
        // A. Calculate New Start Date (June 1st of Current Cycle)
        const acYear = getCurrentAcademicYear();
        const y = acYear.start.getFullYear();
        const m = String(acYear.start.getMonth() + 1).padStart(2, '0');
        const d = String(acYear.start.getDate()).padStart(2, '0');
        const newJoinDate = `${y}-${m}-${d}`; // YYYY-MM-DD format

        // B. Surgical Slot Removal
        const slotKeys = Object.keys(invigilationSlots);
        slotKeys.forEach(key => {
            const d = parseDate(key);
            if (d >= ayStart && d <= ayEnd) {
                delete invigilationSlots[key];
            }
        });

        // C. Surgical Unavailability Removal (Advance)
        const unavKeys = Object.keys(advanceUnavailability);
        unavKeys.forEach(dateStr => {
            const d = new Date(dateStr);
            if (d >= ayStart && d <= ayEnd) {
                delete advanceUnavailability[dateStr];
            }
        });

        // D. Reset Staff Duty Counters (Recalculate based on current year)
        staffData = staffData.map(s => {
            const currentYearDone = getDutiesDoneCount(s.email);
            return {
                ...s,
                dutiesDone: currentYearDone,
                dutiesAssigned: currentYearDone
            };
        });

        // Optional: Clear vacation range if it falls within the target year
        const vStart = vacationStart ? new Date(vacationStart) : null;
        if (vStart && vStart >= ayStart && vStart <= ayEnd) {
            vacationStart = "";
            vacationEnd = "";
            vacationExtraHolidays.clear();
        }

        // 5. Update Main Cloud Document & Sub-Collections
          const collegeRef = doc(db, "colleges", currentCollegeId);
          const slotsRef = doc(db, "colleges", currentCollegeId, "system_data", "slots");
          const staffRef = doc(db, "colleges", currentCollegeId, "system_data", "staff");

          // A. Update Root Document (Save surgically filtered data)
          await updateDoc(collegeRef, {
              examStaffData: JSON.stringify(staffData),
              invigAdvanceUnavailability: JSON.stringify(advanceUnavailability),
              invigVacationConfig: JSON.stringify({
                  start: vacationStart,
                  end: vacationEnd,
                  extra: Array.from(vacationExtraHolidays)
              }),
              autoAssignLogs: []
          });

          // B. Update Sub-Collections (New Sharded Logic)
          await setDoc(slotsRef, {
              invigAdvanceUnavailability: JSON.stringify(advanceUnavailability)
          }, { merge: true });

          await syncSlotsToCloud("FORCE_OVERWRITE");

          await setDoc(staffRef, {
              examStaffData: JSON.stringify(staffData)
          }, { merge: true });

          if (typeof window.triggerReactiveDriveSync === 'function') window.triggerReactiveDriveSync();
        
// 6. Clear Activity Log (Sub-collection - Iterative Delete)
        if (btn) btn.innerHTML = "🧹 Wiping Old Logs...";
        const logsColRef = collection(db, "colleges", currentCollegeId, "logs");
        const allLogsSnapshot = await getDocs(logsColRef);

        // Execute deletions in parallel for speed
        const deletePromises = [];
        allLogsSnapshot.forEach(logDoc => {
            deletePromises.push(deleteDoc(doc(db, "colleges", currentCollegeId, "logs", logDoc.id)));
        });
        await Promise.all(deletePromises);

        // 7. Log the Fresh Start (New Log Item)
        await logActivity("System Reset", `Started New Academic Year. Reset duty counts and set all staff joining dates to ${newJoinDate}.`);

        updateSyncStatus("Year Started", "success");
        await UiModal.alert(`✅ Surgical Clearance Complete for AY ${targetAYLabel}.\n\n- Data for ${targetAYLabel} removed successfully.`);
        
        window.location.reload();

    } catch (e) {
        console.error(e);
        await UiModal.alert("Error resetting system: " + e.message);
        updateSyncStatus("Reset Failed", "error");
        if(btn) {
            btn.disabled = false;
            btn.innerHTML = "⚠️ Start New Academic Year";
        }
    }
}


// ==========================================
// 🟢 LIVE STAFF PRESENCE SYSTEM (Final Corrected Version)
// ==========================================
let globalLiveUsers = {}; 
let presenceUnsubscribe = null;

// OPTIMIZED: Only fetches users active in the last 24 hours
window.initLivePresence = function(myEmail, myName, isAdmin) {
    if (!currentCollegeId || !myEmail) return;

    const myRef = doc(db, "colleges", currentCollegeId, "live_presence", myEmail);
    const platform = window.innerWidth < 768 ? "Mobile" : "Desktop";
    
    // ⚡ [COST]: Presence writes are debounced so quick app switches on phones do not
    // write twice each time. Admin view rules are unchanged: 'online' shows for 6 min
    // after the last write, so a repeat 'online' within 5 min carries no new information.
    const PRESENCE_IDLE_DELAY_MS = 30 * 1000;
    const PRESENCE_ONLINE_REFRESH_MS = 5 * 60 * 1000;
    let lastPresenceStatus = null;
    let lastPresenceWriteAt = 0;
    let pendingIdleTimer = null;

    const sendHeartbeat = (statusOverride) => {
        const status = statusOverride || 'online';
        lastPresenceStatus = status;
        lastPresenceWriteAt = Date.now();
        setDoc(myRef, {
            name: myName,
            email: myEmail,
            lastSeen: serverTimestamp(), // Server-side time
            device: platform,
            status: status
        }, { merge: true });
    };


    sendHeartbeat('online');
    // Removed setInterval to prevent endless background Firestore writes

    window.addEventListener('beforeunload', () => {
        if (pendingIdleTimer) { clearTimeout(pendingIdleTimer); pendingIdleTimer = null; }
        sendHeartbeat('offline');
    });
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
            if (pendingIdleTimer) return;
            pendingIdleTimer = setTimeout(() => {
                pendingIdleTimer = null;
                if (document.visibilityState === 'hidden') sendHeartbeat('idle');
            }, PRESENCE_IDLE_DELAY_MS);
        } else {
            if (pendingIdleTimer) { clearTimeout(pendingIdleTimer); pendingIdleTimer = null; }
            const stillFreshOnline = lastPresenceStatus === 'online' && (Date.now() - lastPresenceWriteAt) < PRESENCE_ONLINE_REFRESH_MS;
            if (!stillFreshOnline) sendHeartbeat('online');
        }
    });

    // --- ADMIN LISTENER OPTIMIZATION ---
    const startPresenceAdminListener = () => {
        if (!currentCollegeId || !isAdmin) return;
        console.log("🟢 Live Presence: Admin Mode (Optimized Listener)");
        
        // 1. Calculate Timestamp for "24 Hours Ago"
        // We only want to download docs of people who have been active recently.
        const yesterday = new Date();
        yesterday.setHours(yesterday.getHours() - 24);

        const presenceCol = collection(db, "colleges", currentCollegeId, "live_presence");
        
        // 2. Create Query: lastSeen > yesterday
        const q = query(presenceCol, where("lastSeen", ">", yesterday));

        if (presenceUnsubscribe) presenceUnsubscribe();
        
        // 🚫 FIXED COST LEAK: Replaced expensive 60s polling with efficient onSnapshot.
        // onSnapshot only downloads data when someone's status ACTUALLY changes.
        presenceUnsubscribe = onSnapshot(q, (snapshot) => {
            const now = Date.now();
            globalLiveUsers = {}; 
            let onlineCount = 0;

            snapshot.forEach(doc => {
                const data = doc.data();
                if (!data.lastSeen) return;

                // Handle Firestore Timestamp vs Date
                const lastSeenTime = data.lastSeen.toMillis ? data.lastSeen.toMillis() : new Date(data.lastSeen).getTime();
                const diffMinutes = (now - lastSeenTime) / 1000 / 60;

                if (data.status === 'offline') {
                     globalLiveUsers[data.email] = { status: 'offline', device: data.device || 'Desktop' };
                } else if (diffMinutes < 6) { 
                    globalLiveUsers[data.email] = { status: data.status || 'online', device: data.device || 'Desktop' };
                    if (data.status !== 'idle') onlineCount++;
                } else if (diffMinutes < 30) {
                    globalLiveUsers[data.email] = { status: 'idle', device: data.device || 'Desktop' };
                } else {
                    globalLiveUsers[data.email] = { status: 'offline', device: data.device || 'Desktop' };
                }
            });

            updateLiveStaffWidget(onlineCount);
            
            // Debounced Render (prevent spam updates)
            if (window.renderTimeout) clearTimeout(window.renderTimeout);
            window.renderTimeout = setTimeout(() => {
                if (typeof renderSlotsGridAdmin === 'function') renderSlotsGridAdmin();
                if (typeof renderStaffTable === 'function') renderStaffTable(); 
            }, 500);
        }); // Close onSnapshot listener
    };
    window.resumeLivePresenceListener = startPresenceAdminListener;

    if (isAdmin) {
        startPresenceAdminListener();
    } else {
        console.log("🟢 Live Presence: Staff Mode (Broadcasting only)");
    }
};

// 2. HELPER: Get Status Dot
window.getLiveStatusIcon = function(email) {
    const user = globalLiveUsers[email];
    if (!user) return `<span class="text-gray-300 opacity-20" title="Offline">⚪</span>`;

    if (user.status === 'online') {
        const icon = user.device === 'Mobile' ? '📱' : '🟢';
        return `<span class="animate-pulse text-green-500 font-bold" title="Online now">${icon}</span>`;
    } 
    if (user.status === 'idle') {
        return `<span class="text-yellow-500" title="Idle">🟡</span>`;
    }
    return `<span class="text-gray-300 opacity-20" title="Offline">⚪</span>`;
};

// 3. UI: Floating Widget
function updateLiveStaffWidget(count) {
    let widget = document.getElementById('live-staff-widget');
    
    if (!widget) {
        widget = document.createElement('div');
        widget.id = 'live-staff-widget';
        widget.className = "fixed bottom-3 left-3 sm:bottom-4 sm:left-4 bg-white/95 backdrop-blur border border-green-200 shadow-md rounded-full px-2.5 py-1 sm:px-4 sm:py-2 flex items-center gap-1.5 sm:gap-2 z-40 cursor-pointer hover:scale-105 transition-transform group text-xs";
        widget.onclick = showLiveStaffModal;
        document.body.appendChild(widget);
    }

    if (count > 0) {
        widget.innerHTML = `
            <span class="relative flex h-3 w-3">
              <span class="animate-ping absolute inline-flex h-full w-full rounded-full bg-green-400 opacity-75"></span>
              <span class="relative inline-flex rounded-full h-3 w-3 bg-green-500"></span>
            </span>
            <span class="text-xs font-bold text-green-800">${count} Staff Online</span>
        `;
        widget.classList.remove('hidden');
    } else {
        widget.classList.add('hidden');
    }
}

// 4. UI: Show List Modal
window.showLiveStaffModal = function() {
    const online = [];
    Object.keys(globalLiveUsers).forEach(email => {
        const u = globalLiveUsers[email];
        const staffRec = staffData.find(s => s.email === email);
        const name = staffRec ? staffRec.name : (u.name || email.split('@')[0]);
        if (u.status === 'online') online.push({name, device: u.device});
    });

    let html = `
        <div class="space-y-2">
            <h4 class="font-bold text-green-700 border-b pb-1 mb-2">Active Staff (${online.length})</h4>
            <div class="grid grid-cols-1 gap-2 max-h-60 overflow-y-auto">
                ${online.map(u => `
                    <div class="flex items-center gap-2 text-sm p-1 hover:bg-gray-50 rounded">
                        <span>${u.device === 'Mobile' ? '📱' : '💻'}</span>
                        <span class="font-medium">${u.name}</span>
                    </div>
                `).join('')}
                ${online.length === 0 ? '<div class="text-gray-400 italic text-xs">No active staff.</div>' : ''}
            </div>
        </div>
    `;

    if(typeof UiModal !== 'undefined') UiModal.alert("Live Status", html);
    else UiModal.alert(online.map(o => o.name).join('\n'));
};
// ==========================================
// 📄 PDF GENERATION LOGIC (Added V25)
// ==========================================

// 1. ATTENDANCE REGISTER PDF
window.downloadAttendancePDF = async function () {
    if (!await UiModal.confirm("Download Attendance Register PDF?")) return;

    const { jsPDF } = window.jspdf;
    const doc = new jsPDF();
    const acYear = getCurrentAcademicYear();
    const collegeName = collegeData.examCollegeName || "Government Victoria College";
    
    // --- Data Gathering (Same as Print) ---
    const facultyMap = new Map();
    const sortedKeys = Object.keys(invigilationSlots).sort((a, b) => parseDate(a) - parseDate(b));

    sortedKeys.forEach(key => {
        const slot = invigilationSlots[key];
        const dateObj = parseDate(key);
        if (dateObj < acYear.start || dateObj > acYear.end) return;
        if (!slot.attendance || slot.attendance.length === 0) return;

        const [dateStr, timeStr] = key.split(' | ');
        const sessionType = (timeStr.includes("PM") || timeStr.startsWith("12")) ? "AN" : "FN";

        slot.attendance.forEach(email => {
            if (!facultyMap.has(email)) {
                const staff = staffData.find(s => s.email === email);
                facultyMap.set(email, {
                    name: staff ? staff.name : getNameFromEmail(email),
                    dept: staff ? staff.dept : "N/A",
                    designation: staff ? staff.designation : "N/A",
                    sessions: []
                });
            }
            facultyMap.get(email).sessions.push(`${dateStr} (${sessionType})`);
        });
    });

    const facultyData = Array.from(facultyMap.values()).sort((a, b) => {
        if (a.dept !== b.dept) return a.dept.localeCompare(b.dept);
        return a.name.localeCompare(b.name);
    });

    if (facultyData.length === 0) return await UiModal.alert("No attendance records found.");

    // --- Table Body ---
    const tableData = facultyData.map((f, index) => [
        index + 1,
        f.name,
        f.dept,
        f.designation,
        f.sessions.length,
        f.sessions.join(', ')
    ]);

    // --- Generate PDF ---
    // Header
    doc.setFillColor(30, 41, 59); // Dark Blue Header
    doc.rect(0, 0, 210, 25, 'F');
    
    doc.setTextColor(255, 255, 255);
    doc.setFontSize(14);
    doc.text(collegeName.toUpperCase(), 14, 10);
    
    doc.setFontSize(10);
    doc.text(`Faculty Attendance Register: AY ${acYear.label}`, 14, 18);
    
    // Table
    doc.autoTable({
        head: [['#', 'Name', 'Dept', 'Desig', 'Count', 'Sessions Attended']],
        body: tableData,
        startY: 30,
        theme: 'grid',
        headStyles: { fillColor: [30, 41, 59], textColor: 255, fontStyle: 'bold' },
        styles: { fontSize: 8, cellPadding: 2, valign: 'middle' },
        columnStyles: {
            0: { cellWidth: 10, halign: 'center' },
            1: { cellWidth: 40 },
            4: { cellWidth: 15, halign: 'center', fontStyle: 'bold' },
            5: { cellWidth: 'auto' }
        }
    });

    // Footer
    const finalY = doc.lastAutoTable.finalY + 15;
    doc.setTextColor(0, 0, 0);
    doc.setFontSize(10);
    doc.text("Senior Asst. Superintendent", 14, finalY);
    doc.text("Chief Superintendent", 150, finalY);

    doc.save(`Attendance_Register_${acYear.label}.pdf`);
};


// 2. VACATION REPORT PDF (Corrected: 8 Columns)
window.downloadVacationPDF = function() {
    const startStr = document.getElementById('vac-start').value;
    const endStr = document.getElementById('vac-end').value;

    if (!startStr || !endStr) return UiModal.alert("Please select start and end dates.");
    
    const startDate = new Date(startStr);
    const endDate = new Date(endStr);
    const totalVacationDays = Math.floor((endDate - startDate) / (1000 * 60 * 60 * 24)) + 1;

    // Helper: Check for Holidays (Sundays, Saturdays, Extra Holidays)
    const isHoliday = (d) => {
        const day = d.getDay();
        const yyyy = d.getFullYear();
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        const dateString = `${yyyy}-${mm}-${dd}`;
        return (day === 0 || day === 6 || vacationExtraHolidays.has(dateString));
    };

    const reportData = [];

    // --- 1. GATHER DATA (Exact match to Print Logic) ---
    staffData.forEach(staff => {
        if (staff.status === 'archived') return;

        const dutyDates = [];   // For unique dates count
        const rawSessions = []; // For displaying FN/AN details

        Object.keys(invigilationSlots).forEach(key => {
            const slot = invigilationSlots[key];
            const dateObj = parseDate(key);
            
            // Check Range & Attendance
            if (dateObj >= startDate && dateObj <= endDate && slot.attendance && slot.attendance.includes(staff.email)) {
                const [dStr, tStr] = key.split(' | ');
                const isAN = (tStr.includes("PM") || tStr.startsWith("12:") || tStr.startsWith("12."));
                const sessCode = isAN ? "AN" : "FN";
                
                // Add Session Detail
                rawSessions.push({
                    dateObj: dateObj,
                    isAN: isAN,
                    str: `${dStr} (${sessCode})`
                });

                // Add to Unique Dates
                const pureDate = new Date(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate());
                const dateKey = pureDate.toDateString();
                if (!dutyDates.some(d => d.toDateString() === dateKey)) {
                    dutyDates.push(pureDate);
                }
            }
        });

        if (dutyDates.length === 0) return;

        // Sort Dates & Sessions
        dutyDates.sort((a, b) => a - b);
        rawSessions.sort((a, b) => {
            const timeDiff = a.dateObj - b.dateObj;
            if (timeDiff !== 0) return timeDiff;
            return a.isAN ? 1 : -1;
        });

        // Calculate Intervening Holidays
        const interveningDates = [];
        for (let i = 0; i < dutyDates.length - 1; i++) {
            const current = dutyDates[i];
            const next = dutyDates[i+1];
            
            // Get dates between (Pure Calendar Days)
            let temp = new Date(current.getFullYear(), current.getMonth(), current.getDate());
            temp.setDate(temp.getDate() + 1);

            const gapDates = [];
            let isGapValid = true;

            const nextDateOnly = new Date(next.getFullYear(), next.getMonth(), next.getDate());

            while (temp < nextDateOnly) {
                if (!isHoliday(temp)) { isGapValid = false; break; }
                gapDates.push(new Date(temp));
                temp.setDate(temp.getDate() + 1);
            }
            if (isGapValid && gapDates.length > 0) {
                gapDates.forEach(gd => interveningDates.push(gd));
            }
        }

        // Formats
        const sessionsStr = rawSessions.map(s => s.str).join(', ');
        const dutyDatesStr = dutyDates.map(d => d.toLocaleDateString('en-GB')).join(', ');
        const interveningStr = interveningDates.map(d => d.toLocaleDateString('en-GB')).join(', ');

        const totalEligible = dutyDates.length + interveningDates.length;
        const eligibleEarnedLeaves = Math.floor((totalEligible / totalVacationDays) * 30);

        reportData.push({
            name: staff.name,
            desig: staff.designation || "",
            dept: staff.dept || "",
            phone: staff.phone || "-",
            sessions: sessionsStr,
            dutyDates: dutyDatesStr,
            interveningDates: interveningStr || "-",
            interveningCount: interveningDates.length,
            total: totalEligible,
            eligibleEarnedLeaves: eligibleEarnedLeaves
        });
    });

    if (reportData.length === 0) return UiModal.alert("No duties found in range.");

    // Sort by Dept, then Name
    reportData.sort((a, b) => a.dept.localeCompare(b.dept) || a.name.localeCompare(b.name));

    // --- 2. GENERATE PDF ---
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ orientation: "landscape" }); 
    const collegeName = collegeData.examCollegeName || "College";

    // Header
    doc.setFillColor(30, 41, 59);
    doc.rect(0, 0, 297, 25, 'F');
    
    doc.setTextColor(255, 255, 255);
    doc.setFontSize(16);
    doc.text(collegeName.toUpperCase(), 14, 10);
    
    doc.setFontSize(12);
    doc.text(`Vacation Duty & Earned Leave Report`, 14, 18);
    doc.text(`${startStr} to ${endStr}`, 240, 18);

    // Table Body (8 Columns)
    const tableBody = reportData.map((r, i) => [
        i + 1,
        `${r.name}\n${r.desig}\n${r.dept}\nPh: ${r.phone}`, // Combined Staff Details
        r.sessions,         // Sessions Attended
        r.dutyDates,        // Unique Dates
        r.interveningDates, // Intervening Holidays
        r.interveningCount, // Hol. Count
        r.total,            // Total
        r.eligibleEarnedLeaves // Eligible EL
    ]);

    doc.autoTable({
        head: [['#', 'Staff Details', 'Sessions Attended', 'Duty Dates', 'Intervening Holidays', 'Hol.', 'Total', 'Eligible EL']],
        body: tableBody,
        startY: 30,
        theme: 'grid',
        headStyles: { 
            fillColor: [30, 41, 59], 
            textColor: 255, 
            fontStyle: 'bold',
            halign: 'center'
        },
        styles: { 
            fontSize: 8, 
            cellPadding: 2, 
            valign: 'top', // Top align for multiline text
            overflow: 'linebreak'
        },
        columnStyles: {
            0: { cellWidth: 10, halign: 'center' }, // Index
            1: { cellWidth: 45 },                   // Staff Details
            2: { cellWidth: 65 },                   // Sessions
            3: { cellWidth: 40 },                   // Duty Dates
            4: { cellWidth: 40 },                   // Intervening
            5: { cellWidth: 12, halign: 'center' }, // Count
            6: { cellWidth: 15, halign: 'center', fontStyle: 'bold' }, // Total
            7: { cellWidth: 20, halign: 'center', fontStyle: 'bold', fillColor: [239, 246, 255] } // Eligible EL
        }
    });

    // Footer
    const finalY = doc.lastAutoTable.finalY + 15;
    doc.setTextColor(0, 0, 0);
    doc.setFontSize(10);
    doc.text("Chief Superintendent", 250, finalY);

    doc.save(`Vacation_Report_${startStr}_${endStr}.pdf`);
    window.closeModal('vacation-report-modal');
};

window.downloadVacationCertificates = function() {
    const startStr = document.getElementById('vac-start').value;
    const endStr = document.getElementById('vac-end').value;

    if (!startStr || !endStr) return UiModal.alert("Please select start and end dates.");
    
    const startDate = new Date(startStr);
    const endDate = new Date(endStr);
    
    // Robust college name sourcing
    let nameFromSettings = "";
    if (collegeData && collegeData.examCollegeName) {
        nameFromSettings = collegeData.examCollegeName;
    } else if (localStorage.getItem('examCollegeName')) {
        nameFromSettings = localStorage.getItem('examCollegeName');
    } else if (typeof currentCollegeName !== 'undefined' && currentCollegeName) {
        nameFromSettings = currentCollegeName;
    }
    const collegeName = nameFromSettings || "Government Victoria College, Palakkad";

    // Format period dates for body text (DD/MM/YY)
    const formatDateShort = (d) => {
        const date = new Date(d);
        const day = String(date.getDate()).padStart(2, '0');
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const year = String(date.getFullYear()).slice(-2);
        return `${day}/${month}/${year}`;
    };
    const periodStart = formatDateShort(startDate);
    const periodEnd = formatDateShort(endDate);

    const certificatesData = [];

    staffData.forEach(staff => {
        if (staff.status === 'archived') return;

        const dutyDates = [];

        Object.keys(invigilationSlots).forEach(key => {
            const slot = invigilationSlots[key];
            const dateObj = parseDate(key);
            
            if (dateObj >= startDate && dateObj <= endDate && slot.attendance && slot.attendance.includes(staff.email)) {
                const dateKey = dateObj.toDateString();
                if (!dutyDates.some(d => d.toDateString() === dateKey)) {
                    dutyDates.push(dateObj);
                }
            }
        });

        if (dutyDates.length === 0) return;

        dutyDates.sort((a, b) => a - b);
        certificatesData.push({
            name: staff.name,
            dept: staff.dept || "",
            dates: dutyDates.map(d => d.toLocaleDateString('en-GB')).join(', ')
        });
    });

    if (certificatesData.length === 0) return UiModal.alert("No duties found in range.");

    // Sort by Dept, then Name
    certificatesData.sort((a, b) => a.dept.localeCompare(b.dept) || a.name.localeCompare(b.name));

    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });

    certificatesData.forEach((data, index) => {
        if (index > 0 && index % 2 === 0) {
            doc.addPage();
        }

        const yOffset = (index % 2) * 148.5; // Half A4 height
        
        // --- Professional Certificate Layout ---
        
        // Border
        doc.setDrawColor(0);
        doc.setLineWidth(0.5);
        doc.rect(5, yOffset + 5, 200, 138.5); // Outer

        // Logo (Professional Size)
        try {
            doc.addImage("CollegeLogo.png", "PNG", 96.5, yOffset + 10, 17, 17);
        } catch (e) { console.warn("Logo failed to load:", e); }

        doc.setFont("times", "bold");
        doc.setFontSize(15);
        doc.setTextColor(0, 0, 0);
        doc.text(collegeName.toUpperCase(), 105, yOffset + 31, { align: "center" });
        doc.setFontSize(8);
        doc.text("Kerala, India, PIN 678001 | Affiliation: University of Calicut", 105, yOffset + 35, { align: "center" });
        doc.text("Phone: 0491 2576773 | Email: victoriapkd@gmail.com", 105, yOffset + 39, { align: "center" });
        
        doc.setDrawColor(0); 
        doc.setLineWidth(0.4);
        doc.line(10, yOffset + 42, 200, yOffset + 42);

        // Certificate Title
        doc.setFontSize(16);
        doc.text("DUTY CERTIFICATE", 105, yOffset + 55, { align: "center" });

        // Divider
        doc.setDrawColor(0);
        doc.setLineWidth(0.2);
        doc.line(80, yOffset + 58, 130, yOffset + 58);

        // Body Text
        doc.setFont("times", "normal");
        doc.setFontSize(13); 
        doc.setTextColor(0, 0, 0);
        
        const bodyText = `This is to certify that ${data.name} of the Department of ${data.dept} has performed vacation duty on the following dates during the vacation period ${periodStart} to ${periodEnd}.`;
        const splitText = doc.splitTextToSize(bodyText, 170);
        doc.text(splitText, 20, yOffset + 72, { align: "justify", maxWidth: 170 });

        // Dates Section
        doc.setFont("times", "bold");
        doc.setFontSize(11);
        doc.text("Dates of Duty:", 20, yOffset + 95);
        
        doc.setFont("times", "normal");
        doc.setFontSize(10.5);
        const datesText = data.dates;
        const splitDates = doc.splitTextToSize(datesText, 170);
        doc.text(splitDates, 20, yOffset + 102);

        // Signature Area
        doc.setFontSize(11);
        doc.text("Place: Palakkad", 20, yOffset + 130);
        doc.text(`Date: ${new Date().toLocaleDateString('en-GB')}`, 20, yOffset + 136);

        doc.setFont("times", "bold");
        doc.text("PRINCIPAL", 185, yOffset + 136, { align: "right" });
        
        // Horizontal Cut Line (only for top certificate)
        if (index % 2 === 0 && (index + 1) < certificatesData.length) {
            doc.setDrawColor(200);
            doc.setLineDashPattern([2, 2], 0);
            doc.line(0, 148.5, 210, 148.5);
            doc.setLineDashPattern([], 0);
        }
    });

    doc.save(`Vacation_Certificates_${startStr}_${endStr}.pdf`);
    window.closeModal('vacation-report-modal');
};

//handles the "View List" click from the ghost card.

window.openGhostUnavailabilityModal = function(title, encodedList) {
    try {
        const list = JSON.parse(decodeURIComponent(encodedList));
        
        let htmlContent = `<div class="p-4"><h3 class="font-bold text-lg mb-3 border-b pb-2">⛔ Unavailability: ${title}</h3>`;
        
        if (list.length === 0) {
            htmlContent += `<p class="text-gray-500">No records found.</p>`;
        } else {
            htmlContent += `<div class="flex flex-col gap-2 max-h-[60vh] overflow-y-auto">`;
            list.forEach(u => {
                const email = (typeof u === 'string') ? u : u.email;
                const reason = (typeof u === 'object' && u.reason) ? u.reason : "Marked Unavailable";
                const name = getNameFromEmail(email) || email;
                
                htmlContent += `
                    <div class="flex justify-between items-center bg-red-50 p-2 rounded border border-red-100">
                        <span class="font-bold text-red-900 text-sm">${name}</span>
                        <span class="text-xs text-red-600 bg-white px-2 py-1 rounded border border-red-100 shadow-sm">${reason}</span>
                    </div>`;
            });
            htmlContent += `</div>`;
        }
        
        htmlContent += `<div class="mt-4 text-right"><button onclick="closeModal('custom-ghost-modal')" class="bg-gray-800 text-white px-4 py-2 rounded shadow hover:bg-gray-700">Close</button></div></div>`;

        // Use a generic modal container if available, or create one dynamically
        let modal = document.getElementById('custom-ghost-modal');
        if (!modal) {
            modal = document.createElement('div');
            modal.id = 'custom-ghost-modal';
            modal.className = "fixed inset-0 bg-black/50 z-50 flex items-center justify-center hidden backdrop-blur-sm";
            modal.innerHTML = `<div class="bg-white rounded-xl shadow-2xl w-full max-w-md mx-4 overflow-hidden transform transition-all" id="custom-ghost-content"></div>`;
            document.body.appendChild(modal);
        }
        
        document.getElementById('custom-ghost-content').innerHTML = htmlContent;
        modal.classList.remove('hidden');

    } catch (e) {
        UiModal.alert("Error opening list: " + e.message);
    }
};

// Helper to close modals (updated for forced display)
window.closeModal = function(id) {
    const m = document.getElementById(id);
    if(m) {
        m.classList.add('hidden');
        if (id === 'vacation-report-modal') {
            m.style.display = 'none'; // Re-hide the forced visibility
        }
    }
};


// --- EXTRA MATH DATES LOGIC ---
window.addVacationMathDate = function() {
    const input = document.getElementById('vacation-math-date-input');
    const dateVal = input.value; // YYYY-MM-DD
    
    if (!dateVal) return;
    if (!window.vacationDutyDates) window.vacationDutyDates = [];

    if (window.vacationDutyDates.includes(dateVal)) {
        UiModal.alert("This date is already in the math list.");
        return;
    }

    window.vacationDutyDates.push(dateVal);
    renderVacationMathDates();
    input.value = ""; // Clear input
}

window.removeVacationMathDate = function(dateStr) {
    if (!window.vacationDutyDates) return;
    // Remove it from the live array
    window.vacationDutyDates = window.vacationDutyDates.filter(d => d !== dateStr);
    renderVacationMathDates();
}

function renderVacationMathDates() {
    const list = document.getElementById('vacation-math-date-list');
    if (!list) return;
    list.innerHTML = '';

    if (!window.vacationDutyDates || window.vacationDutyDates.length === 0) {
        list.innerHTML = '<span class="text-xs text-indigo-400 italic self-center pl-1">No extra dates added.</span>';
        return;
    }

    const sortedDates = [...window.vacationDutyDates].sort();
    
    // Check if the add button is currently locked so we know if we can show the "X" button
    const btn = document.getElementById('vacation-math-date-btn');
    const isLocked = btn ? btn.disabled : true;

    sortedDates.forEach(dateStr => {
        const [y, m, d] = dateStr.split('-');
        const displayDate = `${d}.${m}.${y}`;

        const item = document.createElement('div');
        item.className = "inline-flex items-center gap-2 bg-white border border-indigo-200 text-indigo-700 px-3 py-1 rounded-full shadow-sm text-xs font-bold";
        
        let closeBtn = isLocked ? "" : `<button onclick="removeVacationMathDate('${dateStr}')" class="text-indigo-400 hover:text-red-500 font-black leading-none transition text-sm focus:outline-none">&times;</button>`;
        
        item.innerHTML = `<span>${displayDate}</span> ${closeBtn}`;
        list.appendChild(item);
    });
}



// ==========================================
// 📧 BULK EMAIL LOGIC HANDLERS
// ==========================================

// Global Queue
window.currentEmailQueue = [];


// --- 1. STAFF BULK MESSAGING UI (Fixed) ---
window.triggerBulkStaffEmail = function(monthStr, weekNum) {
    const list = document.getElementById('notif-list-container');
    const subtitle = document.getElementById('notif-modal-subtitle');
    
    subtitle.textContent = "Review drafts. Use 'Send All' to auto-email via System.";
    list.innerHTML = '<div class="text-center py-8"><span class="animate-spin text-2xl">⏳</span></div>';

    // 1. Gather & Group Data
    const dutiesByEmail = {};
    window.currentEmailQueue = []; // Reset Queue

    // --- FIX: Safe College Name Retrieval ---
    const collegeName = localStorage.getItem('examCollegeName') || "University of Calicut";

    const todayStart = new Date().setHours(0,0,0,0);
    Object.keys(invigilationSlots).forEach(key => {
        if (invigilationSlots[key].isHidden) return;
        const date = parseDate(key);
        
        // Match condition: Specific week OR (All Upcoming AND date >= today)
        const isUpcoming = (!monthStr && date.getTime() >= todayStart);
        const mStr = date.toLocaleString('default', { month: 'long', year: 'numeric' });
        const wNum = getWeekOfMonth(date);
        const isMatch = (mStr === monthStr && wNum === weekNum) || isUpcoming;

        if (isMatch) {

            const [dStr, tStr] = key.split(' | ');
            const isAN = (tStr.includes("PM") || tStr.startsWith("12:") || tStr.startsWith("13:") || tStr.startsWith("14:"));
            const sessionCode = isAN ? "AN" : "FN";
            const dayName = date.toLocaleString('en-us', { weekday: 'short' });
            
            invigilationSlots[key].assigned.forEach(email => {
                if (!dutiesByEmail[email]) dutiesByEmail[email] = [];
                dutiesByEmail[email].push({ date: dStr, day: dayName, session: sessionCode, time: tStr });
            });
        }
    });

    if (Object.keys(dutiesByEmail).length === 0) {
        list.innerHTML = `<div class="text-center text-gray-500 py-8">No invigilation duties found for this week.</div>`;
        return;
    }

    // 2. Prepare Data & Queue
    const sortedEmails = Object.keys(dutiesByEmail).sort((a, b) => getNameFromEmail(a).localeCompare(getNameFromEmail(b)));

    sortedEmails.forEach((email, index) => {
        const duties = dutiesByEmail[email].sort((a, b) => {
            const d1 = a.date.split('.').reverse().join('');
            const d2 = b.date.split('.').reverse().join('');
            return d1.localeCompare(d2) || a.session.localeCompare(b.session);
        });

        const staff = staffData.find(s => s.email === email);
        const name = staff ? staff.name : getNameFromEmail(email);

        // Generate Beautiful Email Body (HTML)
        const dutyLines = duties.map(d => `   • ${d.date} (${d.day}) - ${d.session} [${d.time}]`).join('<br>'); // Use <br> for HTML email
        const subject = weekNum ? `Exam Duty Assignment - Week ${weekNum}` : `Upcoming Exam Duty Schedule`;
        const btnId = `email-btn-${index}`;
        
        // Use the HTML Email Generator Helper (Defined below)
        const bodyHTML = window.generateHtmlEmailBody(name, duties);

        // Add to Queue
               // Build dutyKeys for alert tracking
        const dutyKeys = duties.map(d => `${d.date} | ${d.time}`);
        
        // Check if already mailed
        let isMailed = true;
        dutyKeys.forEach(k => {
            const as = invigilationSlots[k] && invigilationSlots[k].alertStatus && invigilationSlots[k].alertStatus[email];
            if (!as || !as.email) isMailed = false;
        });

        window.currentEmailQueue.push({
            id: index,
            email: email,
            name: name,
            subject: subject,
            body: bodyHTML,
            duties: duties,
            btnId: btnId,
            status: 'pending',
            dutyKeys: dutyKeys,
            isNew: !isMailed
        });

    });

    // 3. Render List with Bulk Button
    let html = `
    <div class="flex flex-col gap-3 mb-4 border-b border-gray-100 pb-4">
        <div class="flex items-center justify-between">
                <button onclick="${monthStr ? `openWeeklyNotificationModal('${monthStr}', ${weekNum})` : `openAllUpcomingNotificationModal()`}" class="text-xs font-bold text-gray-500 hover:text-gray-800 flex items-center gap-1">
                <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 19l-7-7 7-7"/></svg> Back
            </button>
            <span class="text-xs font-bold text-gray-500">${window.currentEmailQueue.length} Staff Members</span>
        </div>
        
<div class="flex gap-2">
    <button onclick="processBulkQueue('new')" class="flex-1 bg-blue-600 hover:bg-blue-700 text-white font-bold py-2 px-4 rounded-lg shadow-md flex items-center justify-center gap-2 transition text-sm">
        Send to NEW Only
    </button>
    <button id="btn-bulk-send" onclick="processBulkQueue('all')" class="flex-1 bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2 px-4 rounded-lg shadow-md flex items-center justify-center gap-2 transition text-sm">
        Send to ALL
    </button>
</div>

        
        <div id="bulk-progress-container" class="hidden mt-2">
            <div class="w-full bg-gray-200 rounded-full h-2.5">
                <div id="bulk-progress-fill" class="bg-indigo-600 h-2.5 rounded-full" style="width: 0%"></div>
            </div>
            <p id="bulk-status-text" class="text-xs text-center text-gray-500 mt-1">Ready</p>
        </div>
    </div>

    <div class="space-y-3 max-h-[55vh] overflow-y-auto pr-1 custom-scroll">`;

    // 4. Render Individual Items
    window.currentEmailQueue.forEach((item, index) => {
        const staff = staffData.find(s => s.email === item.email);
        const phone = staff ? (staff.phone || "") : "";
        
        // WA Logic
        let waLink = "#";
        let waClass = "opacity-30 cursor-not-allowed grayscale bg-gray-100 text-gray-400";
        
        if (phone) {
            let cleanNum = phone.replace(/\D/g, '');
            if (cleanNum.length === 10) cleanNum = '91' + cleanNum;
            if (cleanNum.length >= 10) {
                // Use the NEW generator for the link
                const waMsg = generateWeeklyWhatsApp(item.name, item.duties);
                waLink = `https://wa.me/${cleanNum}?text=${encodeURIComponent(waMsg)}`;
                waClass = "bg-[#25D366] hover:bg-[#128C7E] text-white border-transparent";
            }
        }

        const emailBtnState = item.email ? "bg-white text-indigo-600 border border-indigo-200 hover:bg-indigo-50" : "bg-gray-100 text-gray-400 cursor-not-allowed";

        // Compute alert badges
        const wkIsMailed = !item.isNew;
        let wkIsWA = true;
        (item.dutyKeys || []).forEach(k => {
            const as = invigilationSlots[k] && invigilationSlots[k].alertStatus && invigilationSlots[k].alertStatus[item.email];
            if (!as || !as.wa) wkIsWA = false;
        });
        const wkMailedBadge = wkIsMailed ? '<span class="text-[9px] bg-blue-100 text-blue-800 px-1.5 py-0.5 rounded">✉ Mailed</span>' : '';
        const wkWABadge = wkIsWA ? '<span class="text-[9px] bg-green-100 text-green-800 px-1.5 py-0.5 rounded">✔ WA Sent</span>' : '';
        const wkNewBadge = (!wkIsMailed && !wkIsWA) ? '<span class="text-[9px] bg-red-100 text-red-800 px-1.5 py-0.5 rounded">🔔 New</span>' : '';

        
        html += `
        <div class="bg-white border border-gray-200 p-3 rounded-lg shadow-sm hover:shadow-md transition flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 group">
            <div class="flex-1 min-w-0">
                <div class="flex items-center gap-2">
                    <div class="font-bold text-gray-800 text-sm truncate">${item.name} ${wkMailedBadge} ${wkWABadge} ${wkNewBadge}</div>
                    ${!phone ? '<span class="text-[9px] text-red-400 bg-red-50 px-1 rounded">No Phone</span>' : ''}
                </div>
                <div class="text-xs text-gray-500 mt-0.5">${item.duties.length} Session(s)</div>
                <div id="status-msg-${item.id}" class="text-[9px] text-gray-400 mt-1">Pending</div>
            </div>
            
            <div class="flex gap-2 w-full sm:w-auto">
            <a href="${waLink}" target="_blank" onclick="if(this.href !== '#') { markAsSent(this); window.markUserAlerted('${item.email}', ${JSON.stringify(item.dutyKeys || []).replace(/"/g, "'")}, 'wa'); }" class="${waClass} px-3 py-1.5 rounded text-xs font-bold shadow-sm flex items-center justify-center gap-1 flex-1 sm:flex-none transition border">
                
                    <svg class="w-3.5 h-3.5" fill="currentColor" viewBox="0 0 24 24"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.008-.57-.008-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z"/></path></svg>
                    WhatsApp
                </a>

                <button id="${item.btnId}" onclick="sendIndividualEmail(${index})" ${item.email ? '' : 'disabled'} class="${emailBtnState} px-3 py-1.5 rounded text-xs font-bold shadow-sm flex items-center justify-center gap-1 flex-1 sm:flex-none transition">
                    <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 00-2-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"/></svg>
                    Email
                </button>
            </div>
        </div>`;
    });

    html += `</div>`;
    list.innerHTML = html;
};


// Global Queue for Departments
window.currentDeptEmailQueue = [];

// --- CUSTOM EMAIL SYSTEM ---
window.openCustomEmailModal = function() {
    // Populate departments list as Checkboxes
    const listContainer = document.getElementById('email-specific-dept-list');
    listContainer.innerHTML = '';
    
    const sortedDepts = [...departmentsConfig].sort((a,b) => a.name.localeCompare(b.name));
    sortedDepts.forEach(d => {
        listContainer.innerHTML += `
            <label class="flex items-center gap-2 cursor-pointer p-1 hover:bg-gray-50 rounded">
                <input type="checkbox" value="${d.name}" class="dept-checkbox rounded text-indigo-600 focus:ring-indigo-500 w-3.5 h-3.5 cursor-pointer">
                <span class="text-xs text-gray-700 font-medium">${d.name} ${d.email ? `<span class="text-[9px] text-gray-400 italic">(${d.email})</span>` : ''}</span>
            </label>
        `;
    });

    // Reset UI
    document.getElementById('email-target-hods').checked = false;
    document.getElementById('email-target-faculty').checked = false;
    document.getElementById('email-target-specific-dept').checked = false;
    window.toggleSpecificDeptDropdown();
    
    document.getElementById('custom-email-subject').value = '';
    document.getElementById('custom-email-body').value = '';

    window.openModal('custom-email-modal');
};

window.toggleSpecificDeptDropdown = function() {
    const isChecked = document.getElementById('email-target-specific-dept').checked;
    const container = document.getElementById('email-specific-dept-container');
    if (isChecked) {
        container.classList.remove('hidden');
    } else {
        container.classList.add('hidden');
    }
};

window.sendCustomEmail = async function() {
    const toHods = document.getElementById('email-target-hods').checked;
    const toFaculty = document.getElementById('email-target-faculty').checked;
    const toSpecificDepts = document.getElementById('email-target-specific-dept').checked;
    
    const subject = document.getElementById('custom-email-subject').value.trim();
    const bodyText = document.getElementById('custom-email-body').value.trim();

    if (!toHods && !toFaculty && !toSpecificDepts) return await UiModal.alert("Please select at least one recipient group.");
    if (!subject || !bodyText) return await UiModal.alert("Please enter both a Subject and a Message Body.");
    if (!googleScriptUrl) return await UiModal.alert("Email sending is not configured. Please set the AppScript URL in System Integrations.");

    let recipients = new Set();
    const selectedDepts = [];

    // Gather selected specific departments via Checkboxes
    if (toSpecificDepts) {
        const checkedBoxes = document.querySelectorAll('#email-specific-dept-list .dept-checkbox:checked');
        checkedBoxes.forEach(cb => selectedDepts.push(cb.value));
        
        if (selectedDepts.length === 0) return await UiModal.alert("Please tick at least one department from the list.");
    }


    // 1. Gather HoD Emails
    if (toHods || toSpecificDepts) {
        departmentsConfig.forEach(d => {
            if (d.email && (toHods || (toSpecificDepts && selectedDepts.includes(d.name)))) {
                recipients.add(d.email);
            }
        });
    }

    // 2. Gather Faculty Emails
    if (toFaculty || toSpecificDepts) {
        staffData.forEach(s => {
            if (s.email && s.status === 'active' && (toFaculty || (toSpecificDepts && selectedDepts.includes(s.dept)))) {
                recipients.add(s.email);
            }
        });
    }

    const emailList = Array.from(recipients).filter(e => e && e.trim() !== '');

    if (emailList.length === 0) return await UiModal.alert("No valid email addresses found for the selected targets.");
    if (!await UiModal.confirm(`You are about to send this custom email to ${emailList.length} recipients.\n\nProceed?`)) return;

    // Send emails
    const btn = document.getElementById('btn-send-custom-email');
    btn.innerHTML = `<span>⏳</span> Sending... Please wait`;
    btn.disabled = true;
    updateSyncStatus("Sending Custom Emails...", "neutral");

    try {
        const htmlBody = `
            <div style="font-family: sans-serif; padding: 20px; color: #333; max-width: 600px;">
                <h3 style="color: #4F46E5; margin-top: 0;">${subject}</h3>
                <p style="font-size: 14px; line-height: 1.6;">${bodyText.replace(/\n/g, '<br>')}</p>
                <hr style="margin-top: 30px; border: none; border-top: 1px solid #eee;">
                <p style="font-size: 11px; color: #888; text-align: center;">This is an automated communication from the Exam Invigilation Portal.</p>
            </div>
        `;

        let sent = 0;
        let failed = 0;

        // Group emails into chunks of 50 to avoid Google limits, but send as a single bulk email per chunk
        const chunkSize = 50;
        for (let i = 0; i < emailList.length; i += chunkSize) {
            const chunk = emailList.slice(i, i + chunkSize);
            const combinedEmails = chunk.join(','); // Joins 8 emails into "email1,email2..."
            
            try {
                await fetch(googleScriptUrl, {
                    method: 'POST',
                    mode: 'no-cors',
                    cache: 'no-cache',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ to: combinedEmails, subject: subject, body: htmlBody })
                });
                sent += chunk.length;
            } catch (e) {
                failed += chunk.length;
            }
        }

        updateSyncStatus("Sent Custom Emails", "success");
        await UiModal.alert(`✅ Finished sending Bulk Email to ${sent} recipients.`);
        closeModal('custom-email-modal');

    } catch (err) {
        await UiModal.alert("❌ Error sending emails: " + err.message);
        updateSyncStatus("Failed to send emails", "error");
    } finally {
        btn.innerHTML = `<span>📤</span> Send Message`;
        btn.disabled = false;
    }
};


// --- 2. DEPARTMENT BULK MESSAGING UI (APPS SCRIPT) ---
window.triggerBulkDeptEmail = function(monthStr, weekNum) {
    const list = document.getElementById('notif-list-container');
    const subtitle = document.getElementById('notif-modal-subtitle');

    subtitle.textContent = "Send consolidated summaries via System (AppScript).";
    list.innerHTML = '<div class="text-center py-8"><span class="animate-spin text-2xl">⏳</span></div>';

    // 1. Gather Raw Duty Data by Dept
    const rawDeptDuties = {}; 
    window.currentDeptEmailQueue = []; // Reset Queue
    
    const todayStart = new Date().setHours(0,0,0,0);
    Object.keys(invigilationSlots).forEach(key => {
        if (invigilationSlots[key].isHidden) return;
        const date = parseDate(key);
        
        // Match condition: Specific week OR (All Upcoming AND date >= today)
        const isUpcoming = (!monthStr && date.getTime() >= todayStart);
        const mStr = date.toLocaleString('default', { month: 'long', year: 'numeric' });
        const wNum = getWeekOfMonth(date);
        const isMatch = (mStr === monthStr && wNum === weekNum) || isUpcoming;

        if (isMatch) {
            const [dStr, tStr] = key.split(' | ');
            const isAN = (tStr.includes("PM") || tStr.startsWith("12:"));
            const session = isAN ? "AN" : "FN";

            invigilationSlots[key].assigned.forEach(email => {
                const staff = staffData.find(s => s.email === email);
                const dept = staff ? (staff.dept || "Unassigned") : "Unassigned";
                const name = staff ? staff.name : getNameFromEmail(email);

                if (!rawDeptDuties[dept]) rawDeptDuties[dept] = [];
                // Store raw duty info
                rawDeptDuties[dept].push({ name, date: dStr, session, time: tStr });
            });
        }
    });

    if (Object.keys(rawDeptDuties).length === 0) {
        list.innerHTML = `<div class="text-center text-gray-500 py-8">No department data found.</div>`;
        return;
    }

    // 2. Process Departments
    const sortedDepts = Object.keys(rawDeptDuties).sort();
    
    sortedDepts.forEach((dept, index) => {
        const entries = rawDeptDuties[dept];
        
        // 2.1 GROUP BY FACULTY NAME (Crucial Step for Generator)
        // Transform [ {name:'A',...}, {name:'A',...} ]  -->  [ {name:'A', duties:[...]} ]
        const facultyMap = {};
        entries.forEach(e => {
            if (!facultyMap[e.name]) {
                facultyMap[e.name] = { name: e.name, duties: [] };
            }
            facultyMap[e.name].duties.push({ date: e.date, session: e.session, time: e.time });
        });
        const groupedFacultyList = Object.values(facultyMap); // This is what the generator expects

        // Find HOD Email
        let hodEmail = "";
        if (typeof departmentsConfig !== 'undefined') {
            const deptCfg = departmentsConfig.find(d => (typeof d === 'object' ? d.name : d) === dept);
            if (deptCfg && deptCfg.email) hodEmail = deptCfg.email;
        }

        // Generate HTML Body
        const htmlBody = generateDepartmentConsolidatedEmail(dept, groupedFacultyList, weekNum, monthStr);
        const subject = weekNum ? `Consolidated Duty List: ${dept} - Week ${weekNum}` : `Consolidated Upcoming Duty List: ${dept}`;


        // Add to Queue
        window.currentDeptEmailQueue.push({
            id: index,
            dept: dept,
            email: hodEmail,
            subject: subject,
            body: htmlBody,
            count: groupedFacultyList.length, // Count of distinct faculty
            status: 'pending',
            btnId: `btn-dept-${index}`,
            statusId: `status-dept-${index}`
        });
    });

    // 3. Render List with Bulk Button
    let html = `
    <div class="flex flex-col gap-3 mb-4 border-b border-gray-100 pb-4 sticky top-0 bg-white z-10 pt-2">
        <div class="flex items-center justify-between">
            <button onclick="${monthStr ? `openWeeklyNotificationModal('${monthStr}', ${weekNum})` : `openAllUpcomingNotificationModal()`}" class="text-xs font-bold text-gray-500 hover:text-gray-800 flex items-center gap-1">
                <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 19l-7-7 7-7"/></svg> Back
            </button>
            <span class="text-xs font-bold text-gray-500">${window.currentDeptEmailQueue.length} Departments</span>
        </div>
        
        <button id="btn-bulk-dept-send" onclick="sendBulkDeptEmails()" class="w-full bg-teal-600 hover:bg-teal-700 text-white font-bold py-3 px-4 rounded-lg shadow-md flex items-center justify-center gap-2 transition transform active:scale-95">
            <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 00-2-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"/></svg>
            Send All to Departments
        </button>
        <div id="dept-progress-bar" class="hidden mt-3 w-full bg-gray-200 rounded-full h-2.5">
            <div id="dept-progress-fill" class="bg-teal-600 h-2.5 rounded-full" style="width: 0%"></div>
        </div>
        <p id="dept-status-text" class="text-xs text-center text-gray-500 mt-2 hidden">Initializing...</p>
    </div>

    <div class="space-y-3 max-h-[55vh] overflow-y-auto pr-1 custom-scroll">`;

    // 4. Render Individual Cards
    window.currentDeptEmailQueue.forEach((item) => {
        const noEmail = !item.email;
        const btnState = noEmail ? "disabled opacity-50 bg-gray-100 text-gray-400 cursor-not-allowed" : "bg-teal-50 text-teal-700 border-teal-200 hover:bg-teal-600 hover:text-white";
        const emailLabel = noEmail ? "No Email" : "Send Mail";

        html += `
        <div class="bg-white border border-gray-200 p-3 rounded-lg shadow-sm hover:shadow-md transition flex justify-between items-center group">
            <div class="min-w-0 pr-2">
                <div class="font-bold text-gray-800 text-sm truncate">${item.dept}</div>
                <div class="text-xs text-gray-500 mt-0.5 truncate">${item.count} Faculty Involved</div>
                <div class="text-[10px] ${noEmail ? 'text-red-500 italic' : 'text-teal-600'} mt-1">
                    ${noEmail ? 'Email address not found' : item.email}
                </div>
                <div id="${item.statusId}" class="text-[10px] text-gray-400 mt-1 font-mono hidden"></div>
            </div>
            
            <button id="${item.btnId}" onclick="sendSingleDeptEmail(${item.id})" class="${btnState} px-3 py-1.5 rounded text-xs font-bold shadow-sm flex items-center gap-1 transition shrink-0 border">
                <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 00-2-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"/></svg>
                <span>${emailLabel}</span> 
            </button>
        </div>`;
    });

    html += `</div>`;
    list.innerHTML = html;
};

// --- REVISED: Trigger Completion Notification from Selected Session ---
window.triggerDeptCompletionNotification = function() {
    const sessionSelect = document.getElementById('dept-completion-session-select');
    const sessionKey = sessionSelect ? sessionSelect.value : "";
    
    if (!sessionKey) return UiModal.alert("Please select a completed session from the dropdown.");
    
    const slot = invigilationSlots[sessionKey];
    const [dateStr, timeStr] = sessionKey.split(' | ');

    const list = document.getElementById('notif-list-container');
    const subtitle = document.getElementById('notif-modal-subtitle');
    const title = document.getElementById('notif-modal-title');

    if (title) title.textContent = "HOD Completion Report";
    if (subtitle) subtitle.textContent = `Duty Completion: ${sessionKey}`;
    
    window.openModal('notification-modal');
    list.innerHTML = '<div class="text-center py-8"><span class="animate-spin text-2xl">⏳</span></div>';

    const rawDeptDuties = {}; 
    window.currentDeptEmailQueue = []; 

    if (slot.attendance && slot.attendance.length > 0) {
        const isAN = (timeStr.includes("PM") || timeStr.startsWith("12:"));
        const sessionLabel = isAN ? "AN" : "FN";

        slot.attendance.forEach(email => {
            const staff = staffData.find(s => s.email.toLowerCase() === email.toLowerCase());
            const dept = staff ? (staff.dept || "Unassigned") : "Unassigned";
            const name = staff ? staff.name : getNameFromEmail(email);
            
            if (!rawDeptDuties[dept]) rawDeptDuties[dept] = [];
            rawDeptDuties[dept].push({ name, date: dateStr, session: sessionLabel, time: timeStr });
        });
    }

    const depts = Object.keys(rawDeptDuties).sort();
    depts.forEach((dept, index) => {
        const entries = rawDeptDuties[dept];
        const facultyMap = {};
        entries.forEach(e => {
            if (!facultyMap[e.name]) facultyMap[e.name] = { name: e.name, duties: [] };
            facultyMap[e.name].duties.push({ session: e.session, time: e.time });
        });

        let hodEmail = "";
        if (typeof departmentsConfig !== 'undefined') {
            const deptCfg = departmentsConfig.find(d => (typeof d === 'object' ? d.name : d) === dept);
            if (deptCfg && deptCfg.email) hodEmail = deptCfg.email;
        }

        const htmlBody = generateDepartmentCompletionEmail(dept, Object.values(facultyMap), dateStr);
        window.currentDeptEmailQueue.push({
            id: index, dept: dept, email: hodEmail, 
            subject: `Invigilation Completion Report: ${dept} - ${dateStr}`,
            body: htmlBody, count: Object.keys(facultyMap).length,
            status: 'pending', btnId: `btn-dept-${index}`, statusId: `status-dept-${index}`
        });
    });

    renderDeptNotificationList(); 
}

// Ensure the UI renderer is accessible (Optional: paste if not already there)
function renderDeptNotificationList() {
    const list = document.getElementById('notif-list-container');
    if (!list) return;
    let html = `<div class="flex flex-col gap-3 mb-4 sticky top-0 bg-white z-10 pt-2 pb-4 border-b">
        <button id="btn-bulk-dept-send" onclick="sendBulkDeptEmails()" class="w-full bg-teal-600 hover:bg-teal-700 text-white font-bold py-3 px-4 rounded-lg shadow-md flex items-center justify-center gap-2 transition transform active:scale-95">
            🚀 Send All Reports to HODs
        </button>
    </div><div class="space-y-3">`;

    window.currentDeptEmailQueue.forEach((item) => {
        html += `<div class="bg-white border p-3 rounded-lg shadow-sm flex justify-between items-center">
            <div>
                <div class="font-bold text-gray-800 text-sm">${item.dept}</div>
                <div class="text-[10px] text-gray-500">${item.count} Faculty Completed</div>
                <div class="text-[9px] ${!item.email ? 'text-red-500' : 'text-teal-600'}">${!item.email ? 'HOD Email Missing' : item.email}</div>
            </div>
            <button id="${item.btnId}" onclick="sendSingleDeptEmail(${item.id})" ${!item.email ? 'disabled' : ''} class="bg-teal-50 text-teal-700 border px-3 py-1.5 rounded text-xs font-bold transition">Send</button>
        </div>`;
    });
    list.innerHTML = html + `</div>`;
}


// --- HELPER: Generate Weekly WhatsApp (Professional + Exchange Link) ---
window.generateWeeklyWhatsApp = function(name, duties) {
    const now = new Date();
    const hours = now.getHours();
    
    // 1. Polite Time-Based Greeting
    let greeting = "Greetings";
    if (hours < 12) greeting = "Good Morning";
    else if (hours < 16) greeting = "Good Afternoon";
    else greeting = "Good Evening";

    // 2. Get College Name
    const college = (typeof currentCollegeName !== 'undefined' ? currentCollegeName : localStorage.getItem('examCollegeName')) || "GOVERNMENT VICTORIA COLLEGE";
    
    // 3. Build Message
    let msg = `🏛️ *${college.toUpperCase()}*\n`;
    msg += `📝 *INVIGILATION DUTY INTIMATION*\n`;
    msg += `─────────────────────\n\n`;
    
    msg += `${greeting} *${name}*,\n\n`;
    msg += `This is an official intimation regarding your invigilation duties for the upcoming week. Please find the schedule below:\n\n`;

    // 4. Loop through duties
    duties.forEach(d => {
        // Calculate Reporting Time (assumed helper function exists)
        const rTime = window.calculateReportTime ? window.calculateReportTime(d.time) : d.time;

        msg += `🗓 *${d.date}* (${d.day})\n`;
        msg += `⏰ ${d.session} Session  |  ${d.time}\n`;
        msg += `↪️ Report by: *${rTime}*\n`;
        msg += `─────────────────────\n`;
    });

    // 5. General Instructions
    msg += `\n🛑 *GENERAL INSTRUCTIONS:*\n`;
    msg += `1️⃣ Please report to the Chief Superintendent's office *30 minutes prior* to the commencement of the examination.\n`;
    msg += `2️⃣ Mobile phones must be kept in *silent mode* inside the examination hall.\n`;
    msg += `3️⃣ View detailed guidelines: https://examflow-india.web.app/instructions.html\n\n`;
    
    // 6. Exchange Instructions & Link
    msg += `♻️ *DUTY EXCHANGE / ADJUSTMENTS:*\n`;
    msg += `If you are unable to attend a session, please post a request in the Exam Portal:\n`;
    msg += `🔗 *Portal Link:* https://examflow-india.web.app/invigilation.html\n\n`;
    msg += `⚠️ *Important:* Posting a request does not exempt you from duty. You remain responsible until a colleague accepts your request.\n\n`;
    
    // 7. Footer
    msg += `Thank you for your cooperation.\n\n`;
    msg += `Regards,\n`;
    msg += `*Chief Superintendent*\n`;
    msg += `Exam Cell, ${college}`;

    return msg;
};



// --- DEPARTMENT SENDING LOGIC (API) ---

// 1. Single Send
window.sendSingleDeptEmail = async function(index) {
    const item = window.currentDeptEmailQueue[index];
    if (!item || !item.email) return;

    if (!googleScriptUrl) return await UiModal.alert("⚠️ Google Apps Script URL not found in settings.");

    if (!await UiModal.confirm(`Send consolidated duty list to ${item.dept} (${item.email})?`)) return;

    const btn = document.getElementById(item.btnId);
    const status = document.getElementById(item.statusId);

    if (btn) { btn.disabled = true; btn.textContent = "..."; }
    if (status) { status.classList.remove('hidden'); status.textContent = "Sending..."; }

    try {
        await fetch(googleScriptUrl, {
            method: "POST",
            mode: "no-cors",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                to: item.email,
                subject: item.subject,
                body: item.body // HTML Body
            })
        });

        // Success Update
        item.status = 'sent';
        if (btn) { 
            btn.innerHTML = "✅ Sent"; 
            btn.classList.remove('bg-teal-50', 'text-teal-700', 'hover:bg-teal-600', 'hover:text-white');
            btn.classList.add('bg-green-100', 'text-green-800', 'border-green-200');
        }
        if (status) { status.textContent = "Sent via System"; status.classList.add('text-green-600'); }
        
        // Log it
        if (typeof logActivity === 'function') logActivity("Dept Email Sent", `Sent consolidated list to ${item.dept}`);

    } catch (e) {
        console.error(e);
        if (btn) { btn.disabled = false; btn.textContent = "Retry"; }
        if (status) { status.textContent = "Failed"; status.classList.add('text-red-500'); }
        await UiModal.alert("Failed to send email. Check internet or API URL.");
    }
};

// 2. Bulk Send
window.sendBulkDeptEmails = async function() {
    const pendingItems = window.currentDeptEmailQueue.filter(i => i.status === 'pending' && i.email);

    if (pendingItems.length === 0) return await UiModal.alert("No valid pending emails to send.");
    if (!await UiModal.confirm(`Start bulk sending to ${pendingItems.length} Departments?`)) return;

    // UI Setup
    const mainBtn = document.getElementById('btn-bulk-dept-send');
    const progressBar = document.getElementById('dept-progress-bar');
    const progressFill = document.getElementById('dept-progress-fill');
    const statusText = document.getElementById('dept-status-text');
    
    // Allow cancellation
    const isCancelled = { value: false }; 
    // You can add a cancel button UI here if desired, similar to staff bulk

    if(mainBtn) mainBtn.classList.add('hidden');
    if(progressBar) progressBar.classList.remove('hidden');
    if(statusText) { statusText.classList.remove('hidden'); statusText.textContent = "Initializing..."; }

    let successCount = 0;

    for (let i = 0; i < pendingItems.length; i++) {
        const item = pendingItems[i];
        
        // Update Status
        if(statusText) statusText.textContent = `Sending to ${item.dept} (${i+1}/${pendingItems.length})...`;
        if(progressFill) progressFill.style.width = `${Math.round(((i+1)/pendingItems.length)*100)}%`;

        // Update Row UI
        const rowBtn = document.getElementById(item.btnId);
        const rowStatus = document.getElementById(item.statusId);
        
        if(rowBtn) { rowBtn.textContent = "..."; rowBtn.disabled = true; }
        if(rowStatus) { rowStatus.classList.remove('hidden'); rowStatus.textContent = "Sending..."; }

        try {
            await fetch(googleScriptUrl, {
                method: "POST",
                mode: "no-cors",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    to: item.email,
                    subject: item.subject,
                    body: item.body
                })
            });

            successCount++;
            item.status = 'sent';
            if (item.dutyKeys) window.markUserAlerted(item.email, item.dutyKeys, 'email');
            
            if(rowBtn) { 
                rowBtn.innerHTML = "✅"; 
                rowBtn.className = "bg-green-100 text-green-800 border-green-200 px-3 py-1.5 rounded text-xs font-bold shadow-sm flex items-center gap-1 transition shrink-0 border cursor-default";
            }
            if(rowStatus) { rowStatus.textContent = "Sent"; rowStatus.className = "text-[10px] text-green-600 mt-1 font-mono font-bold"; }

        } catch (e) {
            console.error(e);
            if(rowBtn) { rowBtn.textContent = "Failed"; rowBtn.disabled = false; }
            if(rowStatus) { rowStatus.textContent = "Error"; rowStatus.className = "text-[10px] text-red-500 mt-1 font-mono"; }
        }

        // Delay to handle rate limits
        await new Promise(r => setTimeout(r, 1000));
    }

    if(statusText) statusText.textContent = "Completed.";
    await UiModal.alert(`Batch Complete.\nSent to ${successCount} departments.`);
    
    // Log Bulk Action
    if (typeof logActivity === 'function') logActivity("Bulk Dept Email", `Sent consolidated lists to ${successCount} departments.`);
    
    // Reset UI (Optional, keeping progress bar visible shows completion)
};



window.sendSingleEmailFromQueue = async function(index) {
    const item = window.currentEmailQueue[index];
    if (!item) return;
    
    // Get the button element
    const btn = document.getElementById(item.btnId);
    
    if (await UiModal.confirm(`Send email to ${item.name}?`)) {
        // Call the main send function
        // Note: 'item.body' contains HTML, so we pass it directly
        // The main function expects (btn, email, name, subject, message)
        // We can pass the HTML as 'message'. The main function might try to replace \n with <br>, 
        // but if we pass HTML, it should be fine or we adjust the main function.
        // Let's adjust the main function call to handle this.
        
        sendSingleEmail(btn, item.email, item.name, item.subject, item.body);
    }
};




// --- HELPER: Send Email via Apps Script ---
async function sendEmailViaAppsScript(to, subject, body) {
    if (!googleScriptUrl) return false;
    try {
        await fetch(googleScriptUrl, {
            method: "POST",
            mode: "no-cors",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ to, subject, body })
        });
        return true;
    } catch (e) {
        console.error(e);
        return false;
    }
}

// --- LOGIC: Send Individual Item ---
window.sendIndividualEmail = async function(index) {
    const item = window.currentEmailQueue[index];
    if (!item) return;

    if (!await UiModal.confirm(`Send official email to ${item.name}?`)) return;

    const btn = document.getElementById(item.btnId);
    const statusMsg = document.getElementById(`status-msg-${item.id}`);

    if (btn) { btn.disabled = true; btn.textContent = "..."; }
    if (statusMsg) statusMsg.textContent = "Sending...";

    const success = await sendEmailViaAppsScript(item.email, item.subject, item.body);

    // With no-cors we assume success if no network error thrown
    item.status = 'sent';
    if (item.dutyKeys) window.markUserAlerted(item.email, item.dutyKeys, 'email');  // <-- INSERT THIS LINE
    if (statusMsg) { statusMsg.textContent = "✅ Sent"; statusMsg.className = "text-[10px] text-green-600 mt-0.5 font-bold"; }
    if (btn) { btn.innerHTML = "Done"; btn.classList.add('opacity-50'); }
};

// --- LOGIC: Bulk Queue Processor ---
window.processBulkQueue = async function(mode = 'all') {
    let pendingItems = window.currentEmailQueue.filter(i => i.status === 'pending');
    if (mode === 'new') pendingItems = pendingItems.filter(i => i.isNew);
    
    if (pendingItems.length === 0) return await UiModal.alert("No pending emails to send.");
    if (!await UiModal.confirm(`Start bulk sending to ${pendingItems.length} recipients?\n\nKeep this window open until finished.`)) return;

    // UI Setup
    document.getElementById('btn-bulk-send').classList.add('hidden');
    document.getElementById('bulk-progress-container').classList.remove('hidden');
    
    window.isBulkSendingCancelled = false;
    let sentCount = 0;

    for (let i = 0; i < pendingItems.length; i++) {
        if (window.isBulkSendingCancelled) {
            await UiModal.alert(`Process Stopped.\nSent: ${sentCount}`);
            break;
        }

        const item = pendingItems[i];
        
        // Update Status UI
        document.getElementById('bulk-status-text').textContent = `Sending ${i+1}/${pendingItems.length}: ${item.name}`;
        document.getElementById('bulk-progress-fill').style.width = `${((i+1) / pendingItems.length) * 100}%`;

        // Update Row UI
        const rowStatus = document.getElementById(`status-msg-${item.id}`);
        const rowBtn = document.getElementById(item.btnId);
        if(rowStatus) rowStatus.textContent = "Sending...";
        if(rowBtn) { rowBtn.textContent = "..."; rowBtn.disabled = true; }

        await sendEmailViaAppsScript(item.email, item.subject, item.body);

        // Update Row Success
        item.status = 'sent';
        if (item.dutyKeys) window.markUserAlerted(item.email, item.dutyKeys, 'email');    
        sentCount++;
        if(rowStatus) { rowStatus.textContent = "✅ Sent"; rowStatus.className = "text-[10px] text-green-600 mt-0.5 font-bold"; }
        if(rowBtn) { rowBtn.innerHTML = "Done"; rowBtn.classList.add('opacity-50'); }      

        // 🛡️ API THROTTLE FIX: Delay 2.5s to prevent Apps Script email rate limits        
        await new Promise(r => setTimeout(r, 2500));
    }

    document.getElementById('bulk-status-text').textContent = "Process Finished.";
    if (!window.isBulkSendingCancelled) {
        await UiModal.alert(`✅ Bulk Email Complete.\nSuccessfully sent: ${sentCount} emails.`);
    }
    
    // Reset UI
    document.getElementById('btn-bulk-send').classList.remove('hidden');
    document.getElementById('bulk-progress-container').classList.add('hidden');
};

window.cancelBulkSending = function() {
    window.isBulkSendingCancelled = true;
    document.getElementById('bulk-status-text').textContent = "Stopping...";
};

// ==========================================
// 📧 EMAIL HTML GENERATORS
// ==========================================

// 1. Generate HTML for Staff Email (Individual) - Delegates to Unified Professional Template with Google Calendar Integration
window.generateHtmlEmailBody = function(name, duties) {
    return window.generateProfessionalEmail(name, duties, "Invigilation Duty Schedule");
};

// --- HELPER: Track Assignment Source (God Mode) ---
function updateAssignmentMeta(slot, email, source) {
    if (!slot.assignmentMeta) slot.assignmentMeta = {};
    
    // Only set if not already set, or if overwriting
    // We want to preserve the original source if possible, unless it's a new add
    slot.assignmentMeta[email] = {
        source: source, // 'VOLUNTEER', 'AUTO', 'ADMIN', 'EXCHANGE'
        timestamp: new Date().toISOString(),
        by: currentUser ? currentUser.email : 'System'
    };
}

// Helper to get badge based on source
function getSourceBadge(source) {
    switch (source) {
        case 'VOLUNTEER': return '<span class="bg-blue-100 text-blue-700 text-[9px] px-1.5 py-0.5 rounded border border-blue-200" title="Self Volunteered">🙋‍♂️ Vol</span>';
        case 'AUTO': return '<span class="bg-purple-100 text-purple-700 text-[9px] px-1.5 py-0.5 rounded border border-purple-200" title="AI/System Assigned">🤖 Auto</span>';
        case 'ADMIN': return '<span class="bg-amber-100 text-amber-700 text-[9px] px-1.5 py-0.5 rounded border border-amber-200" title="Manually by Admin">🛡️ Admin</span>';
        case 'EXCHANGE': return '<span class="bg-green-100 text-green-700 text-[9px] px-1.5 py-0.5 rounded border border-green-200" title="Duty Exchange">♻️ Exch</span>';
        default: return ''; // Legacy or unknown
    }
}

// --- ADMIN: Mark Someone Unavailable (From Manual Modal) ---
window.adminMarkUnavailable = function(key, email) {
    document.getElementById('unav-key').value = key;
    document.getElementById('unav-email').value = email;
    document.getElementById('unav-marked-by').value = 'Admin'; // <--- KEY CHANGE

    document.getElementById('unav-reason').value = "";
    document.getElementById('unav-details').value = "";
    document.getElementById('unav-details-container').classList.add('hidden');
    
    window.closeModal('manual-allocation-modal');
    window.openModal('unavailable-modal');
};


// --- ADMIN: God Access Unavailability Search (Quick Prompt) ---
// --- ADMIN: God Access Unavailability Search (Professional Modal) ---
window.directUnavailStaff = function(key) {
    const slot = invigilationSlots[key];
    if (!slot) return UiModal.alert("Error: Slot data not found.");

    // Initialize Modal State
    document.getElementById('direct-unavail-slot-key').innerText = key;
    document.getElementById('direct-unavail-search-input').value = "";
    document.getElementById('direct-unavail-hidden-email').value = "";
    document.getElementById('direct-unavail-dropdown').classList.add('hidden');
    
    // Save state globally for the modal
    window.directUnavailState = {
        slotKey: key,
    };

    window.openModal('direct-unavail-modal');
};


window.filterDirectUnavailStaff = function() {
    const input = document.getElementById('direct-unavail-search-input');
    const dropdown = document.getElementById('direct-unavail-dropdown');
    const hidden = document.getElementById('direct-unavail-hidden-email');
    const query = input.value.toLowerCase().trim();

    if (query.length < 2) {
        dropdown.classList.add('hidden');
        return;
    }

    // Filter ALL staff (God access)
    let matches = staffData.filter(s => 
        (s.name.toLowerCase().includes(query) || s.dept.toLowerCase().includes(query)) &&
        s.status !== 'archived'
    ).slice(0, 10);

    dropdown.innerHTML = '';
    if (matches.length === 0) {
       dropdown.innerHTML = `<div class="p-3 text-[10px] text-gray-400 italic text-center">No matching staff found.</div>`;
    } else {
       matches.forEach(s => {
           dropdown.innerHTML += `
               <div onclick="selectDirectUnavailStaff('${s.email}', '${s.name.replace(/'/g, "\\'")}')" class="p-2.5 hover:bg-red-50 border-b border-gray-50 cursor-pointer transition flex items-center justify-between group">
                   <span class="font-bold text-gray-800 text-xs group-hover:text-red-700">${s.name}</span>
                   <span class="text-[9px] uppercase font-bold text-gray-400 bg-gray-50 px-1.5 py-0.5 rounded">${s.dept}</span>
               </div>`;
       });

    }
    dropdown.classList.remove('hidden');
};

window.selectDirectUnavailStaff = function(email, name) {
    document.getElementById('direct-unavail-search-input').value = name;
    document.getElementById('direct-unavail-hidden-email').value = email;
    document.getElementById('direct-unavail-dropdown').classList.add('hidden');
};

window.confirmDirectUnavail = async function() {
    const key = window.directUnavailState.slotKey;
    const email = document.getElementById('direct-unavail-hidden-email').value;
    const name = document.getElementById('direct-unavail-search-input').value;
    
    if (!key || !email) return await UiModal.alert("Please search and select a faculty member from the autocomplete list first.");

    const slot = invigilationSlots[key];
    if (slot && slot.assigned.includes(email)) {
        if (!await UiModal.confirm("⚠️ " + name + " is CURRENTLY ASSIGNED to this session. Marking them unavailable will remove them from the roster. Proceed?")) {
            return;
        }
    }

    // Close search modal and trigger standard reason modal
    window.closeModal('direct-unavail-modal');
    window.adminMarkUnavailable(key, email);
};




// 1. Missing Generator for Department Emails
window.generateDepartmentConsolidatedEmail = function(deptName, duties, title) {
    const collegeName = (typeof currentCollegeName !== 'undefined' ? currentCollegeName : localStorage.getItem('examCollegeName')) || "Government Victoria College";

    let rows = duties.map(d => {
        const reportTime = window.calculateReportTime ? window.calculateReportTime(d.time) : d.time;
        return `
        <tr style="border-bottom: 1px solid #eee;">
            <td style="padding: 10px; border: 1px solid #e5e7eb;"><strong>${d.date}</strong> <span style="font-size: 10px; text-transform: uppercase;">${d.session}</span></td>
            <td style="padding: 10px; border: 1px solid #e5e7eb;"><b>${d.name}</b></td>
            <td style="padding: 10px; border: 1px solid #e5e7eb;">${d.time}</td>
            <td style="padding: 10px; border: 1px solid #e5e7eb; color: #c0392b; font-weight: bold;">${reportTime}</td>
        </tr>`;
    }).join('');

    return `
        <div style="background-color: #0d9488; color: white; padding: 20px; text-align: center;">
            <h2 style="margin: 0; font-size: 18px;">${collegeName}</h2>
            <p style="margin: 5px 0 0; font-size: 13px;">${title}</p>
        </div>
        <div style="padding: 25px;">
            <p>Please find below the consolidated invigilation duty schedule for <b>${deptName}</b>.</p>
            <table style="width: 100%; border-collapse: collapse; margin: 20px 0; font-size: 12px;">
                <thead>
                    <tr style="background-color: #f9fafb; text-align: left;">
                        <th style="padding: 10px; border: 1px solid #e5e7eb;">Date</th>
                        <th style="padding: 10px; border: 1px solid #e5e7eb;">Faculty</th>
                        <th style="padding: 10px; border: 1px solid #e5e7eb;">Time</th>
                        <th style="padding: 10px; border: 1px solid #e5e7eb;">Reporting</th>
                    </tr>
                </thead>
                <tbody>${rows}</tbody>
            </table>
        </div>
    `;
};



// --- ADMIN: Remove Unavailability (From Manual Modal) ---
window.adminRemoveUnavailable = async function(key, email, isAdvance) {
    if(!await UiModal.confirm(`Remove unavailability status for this staff member?`)) return;

    if (isAdvance) {
        // Handle Advance Leave (Complex because it's in a different object)
        const [dateStr, timeStr] = key.split(' | ');
        let session = "FN";
        const t = timeStr ? timeStr.toUpperCase() : "";
        if (t.includes("PM") || t.startsWith("12:") || t.startsWith("12.")) session = "AN";

        if (advanceUnavailability[dateStr] && advanceUnavailability[dateStr][session]) {
             advanceUnavailability[dateStr][session] = advanceUnavailability[dateStr][session].filter(u => 
                (typeof u === 'string' ? u !== email : u.email !== email)
             );
             await saveAdvanceUnavailability(dateStr); // FIX: Ensure admin clearance is permanent
        }
    } else {
        // Handle Slot Specific
        const slot = invigilationSlots[key];
        if (slot && slot.unavailable) {
            slot.unavailable = slot.unavailable.filter(u => 
                (typeof u === 'string' ? u !== email : u.email !== email)
            );
            await syncSlotsToCloud(key); // FIX: Ensure clear unavailability persists
        }
    }

    // Refresh the view
    // Since we are inside the manual modal, we should re-render it to show the change.
    window.openManualAllocationModal(key);
};

// ==========================================
// 🔗 MERGE INVIGILATION SLOTS LOGIC
// ==========================================

window.openMergeSlotsModal = function() {
    const srcSelect = document.getElementById('merge-source-slot');
    const tgtSelect = document.getElementById('merge-target-slot');
    
    srcSelect.innerHTML = '<option value="">-- Select Source Slot --</option>';
    tgtSelect.innerHTML = '<option value="">-- Select Target Slot --</option>';

    // Populate dropdowns with perfectly sorted dates
    const allKeys = Object.keys(invigilationSlots).sort((a, b) => {
        const dA = parseDate(a); const dB = parseDate(b);
        return dA - dB;
    });

    allKeys.forEach(key => {
        srcSelect.add(new Option(key, key));
        tgtSelect.add(new Option(key, key));
    });

    window.openModal('merge-slots-modal');
};

window.executeMergeSlots = async function() {
    const srcKey = document.getElementById('merge-source-slot').value;
    const tgtKey = document.getElementById('merge-target-slot').value;
    const btn = document.getElementById('btn-execute-merge');

    if (!srcKey || !tgtKey) return await UiModal.alert("Please select both a Source and Target slot.");
    if (srcKey === tgtKey) return await UiModal.alert("Source and Target cannot be the exact same slot.");

    const src = invigilationSlots[srcKey];
    const tgt = invigilationSlots[tgtKey];

    if (!src || !tgt) return await UiModal.alert("Invalid slot selection.");

    const confirmMsg = `⚠️ CRITICAL WARNING: MERGING SLOTS ⚠️\n\nMoving Volunteers FROM: ${srcKey}\nINTO TARGET: ${tgtKey}\n\nAfter successfully merging, the source slot (${srcKey}) will be PERMANENTLY DELETED.\n\nType 'MERGE' to proceed:`;
    const approval = await UiModal.prompt("Merge Slots Confirmation", confirmMsg, "MERGE");
    
    if (approval !== 'MERGE') return await UiModal.alert("Merge Cancelled.");

    try {
        btn.innerHTML = "Merging Data...";
        btn.disabled = true;

        // 1. Sensibly Combine Arrays avoiding duplicates
        const mergeArrays = (arr1, arr2) => [...new Set([...(arr1 || []), ...(arr2 || [])])];

        tgt.assigned = mergeArrays(tgt.assigned, src.assigned);
        tgt.unavailable = mergeArrays(tgt.unavailable, src.unavailable);
        tgt.attendance = mergeArrays(tgt.attendance, src.attendance);
        tgt.exchangeRequests = mergeArrays(tgt.exchangeRequests, src.exchangeRequests);

        // 2. Annihilate the Source Slot
        delete invigilationSlots[srcKey];

        // 3. Save Locally
        localStorage.setItem('examInvigilationSlots', JSON.stringify(invigilationSlots));
        
        // 4. Update the User Interface instantly
        window.closeModal('merge-slots-modal');
        if (typeof renderSlotsGridAdmin === 'function') renderSlotsGridAdmin();
        if (typeof updateAdminUI === 'function') updateAdminUI();

        // 5. Fire off to Firebase (Silent Syncing)
        // Ensure both the new data and the deletion register with the cloud
        btn.innerHTML = "Syncing to Cloud...";
        updateSyncStatus("Syncing Merge...", "neutral");
        await syncSlotsToCloud(srcKey); // FIX: Ensure source slot remains deleted

        
        await UiModal.alert(`✅ Successfully merged ${srcKey} volunteers into ${tgtKey}!`);


    } catch (e) {
        console.error("Merge error:", e);
        await UiModal.alert("An error occurred during merge: " + e.message);
    } finally {
        btn.innerHTML = "Merge Slots Now";
        btn.disabled = false;
        updateSyncStatus("Online & Merged", "success");
    }
};



window.markUserAlerted = function(email, dutyKeys = [], channel = 'email') {
    let changed = false;
    dutyKeys.forEach(k => {
        if (invigilationSlots[k]) {
            if (!invigilationSlots[k].alertStatus) invigilationSlots[k].alertStatus = {};
            if (!invigilationSlots[k].alertStatus[email]) invigilationSlots[k].alertStatus[email] = {};
            if (!invigilationSlots[k].alertStatus[email][channel]) {
                invigilationSlots[k].alertStatus[email][channel] = true;
                changed = true;
            }
        }
    });
    // 🛡️ BATCH SYNC FIX: Do not immediately sync to cloud to prevent Firebase exhaustion
    // Instead, just trigger the debounced reactive sync to save everything in one batch later.
    if (changed && typeof window.triggerReactiveDriveSync === 'function') window.triggerReactiveDriveSync();
};




// --- ATTENDANCE REPORT - PRINTABLE/PDF ---
window.printAttendanceReport = function () {
    const acYear = getCurrentAcademicYear();
    const facultyMap = new Map();
    const sortedKeys = Object.keys(invigilationSlots).sort((a, b) => parseDate(a) - parseDate(b));

    sortedKeys.forEach(key => {
        const slot = invigilationSlots[key];
        const dateObj = parseDate(key);
        if (dateObj < acYear.start || dateObj > acYear.end) return;
        if (!slot.attendance || slot.attendance.length === 0) return;

        const [dateStr, timeStr] = key.split(' | ');
        const sessionType = (timeStr.includes("PM") || timeStr.startsWith("12")) ? "AN" : "FN";

        slot.attendance.forEach(email => {
            if (!facultyMap.has(email)) {
                const staff = staffData.find(s => s.email === email);
                facultyMap.set(email, {
                    name: staff ? staff.name : getNameFromEmail(email),
                    dept: staff ? staff.dept : "N/A",
                    designation: staff ? staff.designation : "N/A",
                    sessions: []
                });
            }
            facultyMap.get(email).sessions.push({ date: dateStr, session: sessionType });
        });
    });

    const facultyData = Array.from(facultyMap.values()).sort((a, b) => {
        if (a.dept !== b.dept) return a.dept.localeCompare(b.dept);
        return a.name.localeCompare(b.name);
    });

    if (facultyData.length === 0) {
        return UiModal.alert("No attendance records found for the current Academic Year.");
    }

    const collegeName = collegeData.examCollegeName || "Government Victoria College";
    const today = new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });

    let tableRows = '';
    facultyData.forEach((faculty, index) => {
        const sessionsList = faculty.sessions.map(s => {
        const [d, m, y] = s.date.split('.');
        return `${d}.${m}.${y.slice(-2)} (${s.session})`;
    }).join(' ');
        tableRows += `<tr class="report-row"><td class="text-center">${index + 1}</td><td><div class="font-semibold">${faculty.name}</div></td><td>${faculty.dept}</td><td class="text-center">${faculty.designation}</td><td class="text-center font-bold">${faculty.sessions.length}</td><td class="text-xs sessions-cell">${sessionsList}</td></tr>`;
    });

    const html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>Faculty Attendance Report - ${acYear.label}</title><style>*{margin:0;padding:0;box-sizing:border-box}body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif;padding:20px;background:#f5f5f5}.report-container{max-width:1200px;margin:0 auto;background:white;padding:30px;box-shadow:0 2px 10px rgba(0,0,0,0.1);border-radius:8px}.report-header{text-align:center;margin-bottom:30px;border-bottom:3px solid #4F46E5;padding-bottom:20px}.college-name{font-size:24px;font-weight:bold;color:#1F2937;margin-bottom:10px}.report-title{font-size:20px;font-weight:600;color:#4F46E5;margin-bottom:8px}.report-subtitle{font-size:14px;color:#6B7280}.report-table{width:100%;border-collapse:collapse;margin-top:20px}.report-table th{background:#4F46E5;color:white;padding:12px 10px;text-align:left;font-size:13px;font-weight:600;border:1px solid #4338CA}.report-table td{padding:10px;border:1px solid #E5E7EB;font-size:12px;color:#374151}.report-row:nth-child(even){background:#F9FAFB}.report-row:hover{background:#EEF2FF}.sessions-cell{line-height:1.6;color:#6B7280;white-space:normal;word-wrap:break-word}.report-footer{margin-top:30px;padding-top:20px;border-top:1px solid #E5E7EB;text-align:center;font-size:11px;color:#9CA3AF}.control-panel{position:sticky;top:10px;background:white;padding:15px;border-radius:8px;box-shadow:0 2px 8px rgba(0,0,0,0.15);margin-bottom:20px;text-align:center;z-index:1000}.print-btn{background:#4F46E5;color:white;border:none;padding:12px 24px;border-radius:6px;font-weight:600;cursor:pointer;font-size:14px;box-shadow:0 2px 4px rgba(79,70,229,0.3)}.print-btn:hover{background:#4338CA}@media print{body{background:white;padding:0}.control-panel{display:none!important}.report-container{box-shadow:none;border-radius:0;padding:10mm;max-width:100%}.report-table{page-break-inside:auto}.report-table td{font-size:10px}.sessions-cell{font-size:9px;line-height:1.4}.report-row{page-break-inside:avoid;page-break-after:auto}.report-table thead{display:table-header-group}.report-table tfoot{display:table-footer-group}@page{margin:15mm;size:A4}}</style></head><body><div class="control-panel"><button onclick="window.print()" class="print-btn">🖨️ Print / Save as PDF</button></div><div class="report-container"><div class="report-header"><div class="college-name">${collegeName}</div><div class="report-title">FACULTY ATTENDANCE REPORT</div><div class="report-subtitle">Academic Year: ${acYear.label} | Generated: ${today}</div></div><table class="report-table"><thead><tr><th style="width:5%;">#</th><th style="width:25%;">Name</th><th style="width:15%;">Department</th><th style="width:15%;">Designation</th><th style="width:10%;text-align:center;">Duties</th><th style="width:30%;">Sessions</th></tr></thead><tbody>${tableRows}</tbody></table><div class="report-footer"><div>Total Faculty: ${facultyData.length} | Total Duty Records: ${facultyData.reduce((sum, f) => sum + f.sessions.length, 0)}</div><div>Generated by Invigilation Management System | ${collegeName}</div></div></div></body></html>`;

    const printWindow = window.open('', '_blank');
    printWindow.document.write(html);
    printWindow.document.close();
};

// ==========================================
// FATIGUE RELAXATION HELPER (PREVIOUS WEEK 3+ DUTIES)
// ==========================================
function getPreviousWeekInfo(monthStr, weekNum, earliestDate) {
    if (weekNum > 1) {
        return {
            weekKey: `${monthStr}-${weekNum - 1}`,
            label: `${monthStr}, Week ${weekNum - 1}`
        };
    }
    const refDate = earliestDate ? new Date(earliestDate) : new Date(`${monthStr} 01`);
    refDate.setDate(refDate.getDate() - 7);
    const prevMonthStr = refDate.toLocaleString('default', { month: 'long', year: 'numeric' });
    const prevWeekNum = (typeof getWeekOfMonth === 'function') ? getWeekOfMonth(refDate) : 1;
    return {
        weekKey: `${prevMonthStr}-${prevWeekNum}`,
        label: `${prevMonthStr}, Week ${prevWeekNum}`
    };
}

window.promptFatigueRelaxationModal = function promptFatigueRelaxationModal(fatiguedStaffList, currentWeekLabel, prevWeekLabel) {
    return new Promise((resolve) => {
        const existing = document.getElementById('fatigue-relaxation-modal');
        if (existing) existing.remove();

        const overlay = document.createElement('div');
        overlay.id = 'fatigue-relaxation-modal';
        overlay.className = 'fixed inset-0 flex items-center justify-center p-3 sm:p-5';
        overlay.style.cssText = 'position: fixed; inset: 0; z-index: 2147483640 !important; background-color: rgba(0, 0, 0, 0.75); backdrop-filter: blur(4px);';

        const rowsHtml = fatiguedStaffList.map((item, idx) => {
            return `
                <tr class="hover:bg-amber-50/50 transition-colors border-b border-gray-100">
                    <td class="w-12 px-3 py-3 text-center">
                        <input type="checkbox" id="fatigue-chk-${idx}" class="fatigue-staff-chk rounded border-gray-300 text-indigo-600 focus:ring-indigo-500 w-4 h-4 cursor-pointer" data-email="${item.email}" checked onchange="window.updateFatigueModalRowStatus(${idx})">
                    </td>
                    <td class="px-3 py-3 font-bold text-gray-800">
                        <div class="text-xs font-bold text-gray-900">${item.name}</div>
                        <div class="text-[10px] text-gray-500 font-normal">${item.dept || 'General'} ${item.designation ? '• ' + item.designation : ''}</div>
                    </td>
                    <td class="px-3 py-3 text-center">
                        <span class="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 text-amber-900 border border-amber-300">
                            ${item.prevDuties} duties
                        </span>
                    </td>
                    <td class="px-3 py-3 text-center">
                        <span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-indigo-100 text-indigo-900 border border-indigo-200">
                            +${item.proposedThisWeek} proposed
                        </span>
                    </td>
                    <td class="px-3 py-3 text-right" id="fatigue-status-${idx}">
                        <span class="inline-flex items-center gap-1 text-[11px] font-bold text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded border border-indigo-200">
                            ⚡ Allow Allotment
                        </span>
                    </td>
                </tr>
            `;
        }).join('');

        overlay.innerHTML = `
            <div class="bg-white rounded-2xl shadow-2xl w-full max-w-2xl overflow-hidden flex flex-col max-h-[85vh] animate-slide-up border border-gray-200">
                <!-- Header -->
                <div class="bg-gradient-to-r from-amber-600 via-amber-500 to-yellow-600 p-4 shrink-0 flex justify-between items-center text-white">
                    <div class="flex items-center gap-2.5">
                        <span class="bg-white/20 p-2 rounded-xl text-lg">⚠️</span>
                        <div>
                            <h3 class="text-base font-bold leading-tight">Previous Week Fatigue Alert &amp; Relaxation</h3>
                            <p class="text-amber-100 text-xs">${currentWeekLabel} • Staff Workload Governance</p>
                        </div>
                    </div>
                    <button id="btn-fatigue-close" class="text-white/80 hover:text-white hover:bg-white/20 p-1.5 rounded-full transition cursor-pointer">
                        <svg xmlns="http://www.w3.org/2000/svg" class="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
                        </svg>
                    </button>
                </div>

                <!-- Banner Explanation -->
                <div class="bg-amber-50 border-b border-amber-200 px-5 py-3 text-xs text-amber-900 leading-relaxed shrink-0">
                    <p class="font-bold text-amber-950 mb-1">
                        Heavy Workload Detected:
                    </p>
                    <p>
                        The following faculty completed <strong>3+ duties in the previous week</strong> (${prevWeekLabel}), and the system is proposing to allot additional duties to them in ${currentWeekLabel}.
                    </p>
                    <p class="mt-1.5 text-[11px] text-amber-800">
                        • <strong>Uncheck</strong> any faculty to <strong>relax / rest</strong> them this week (system will re-route their duties to other eligible colleagues).<br>
                        • <strong>Leave checked</strong> to allow further duties for them.
                    </p>
                </div>

                <!-- Controls Bar -->
                <div class="px-5 py-2.5 bg-gray-50 border-b border-gray-200 flex items-center justify-between gap-2 shrink-0">
                    <div class="flex items-center gap-2">
                        <button type="button" id="btn-fatigue-relax-all" class="text-xs font-bold px-2.5 py-1 rounded bg-amber-100 text-amber-900 hover:bg-amber-200 transition border border-amber-300 cursor-pointer">
                            🌿 Relax All (${fatiguedStaffList.length})
                        </button>
                        <button type="button" id="btn-fatigue-allow-all" class="text-xs font-medium px-2.5 py-1 rounded bg-gray-200 text-gray-700 hover:bg-gray-300 transition cursor-pointer">
                            ⚡ Allow All
                        </button>
                    </div>
                    <div id="fatigue-summary-count" class="text-xs font-semibold text-gray-600">
                        0 of ${fatiguedStaffList.length} relaxed
                    </div>
                </div>

                <!-- Table Container -->
                <div class="overflow-y-auto custom-scroll flex-1 p-5">
                    <table class="min-w-full divide-y divide-gray-200 text-xs">
                        <thead class="bg-gray-50 text-gray-600 font-bold uppercase tracking-wider">
                            <tr>
                                <th class="w-12 px-3 py-2 text-center">Allow?</th>
                                <th class="px-3 py-2 text-left">Faculty Member</th>
                                <th class="px-3 py-2 text-center">Prev Week</th>
                                <th class="px-3 py-2 text-center">This Week</th>
                                <th class="px-3 py-2 text-right">Status</th>
                            </tr>
                        </thead>
                        <tbody class="divide-y divide-gray-100 bg-white">
                            ${rowsHtml}
                        </tbody>
                    </table>
                </div>

                <!-- Footer Actions -->
                <div class="bg-gray-50 border-t border-gray-200 px-5 py-3.5 flex items-center justify-between gap-2 shrink-0">
                    <button type="button" id="btn-fatigue-cancel" class="bg-gray-200 hover:bg-gray-300 text-gray-700 px-4 py-2 rounded-lg text-xs font-bold transition cursor-pointer">
                        Cancel
                    </button>
                    <button type="button" id="btn-fatigue-proceed" class="bg-indigo-600 hover:bg-indigo-700 text-white px-5 py-2 rounded-lg text-xs font-bold transition shadow-sm cursor-pointer flex items-center gap-1.5">
                        <span>⚡</span> Apply &amp; Run Auto-Assign
                    </button>
                </div>
            </div>
        `;

        document.body.appendChild(overlay);

        window.updateFatigueModalRowStatus = function(idx) {
            const chk = document.getElementById(`fatigue-chk-${idx}`);
            const statusCell = document.getElementById(`fatigue-status-${idx}`);
            if (!chk || !statusCell) return;
            if (chk.checked) {
                statusCell.innerHTML = `<span class="inline-flex items-center gap-1 text-[11px] font-bold text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded border border-indigo-200">⚡ Allow Allotment</span>`;
            } else {
                statusCell.innerHTML = `<span class="inline-flex items-center gap-1 text-[11px] font-bold text-amber-800 bg-amber-100 px-2 py-0.5 rounded border border-amber-300">🌿 Relax (Exempt)</span>`;
            }

            const allChks = Array.from(document.querySelectorAll('.fatigue-staff-chk'));
            const relaxedCount = allChks.filter(c => !c.checked).length;
            const summary = document.getElementById('fatigue-summary-count');
            if (summary) {
                summary.textContent = `${relaxedCount} of ${allChks.length} relaxed`;
            }
        };

        const cleanup = () => {
            if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
        };

        document.getElementById('btn-fatigue-relax-all').onclick = () => {
            document.querySelectorAll('.fatigue-staff-chk').forEach((c, idx) => {
                c.checked = false;
                window.updateFatigueModalRowStatus(idx);
            });
        };

        document.getElementById('btn-fatigue-allow-all').onclick = () => {
            document.querySelectorAll('.fatigue-staff-chk').forEach((c, idx) => {
                c.checked = true;
                window.updateFatigueModalRowStatus(idx);
            });
        };

        document.getElementById('btn-fatigue-close').onclick = () => {
            cleanup();
            resolve(null);
        };

        document.getElementById('btn-fatigue-cancel').onclick = () => {
            cleanup();
            resolve(null);
        };

        document.getElementById('btn-fatigue-proceed').onclick = () => {
            const relaxedEmails = new Set();
            document.querySelectorAll('.fatigue-staff-chk').forEach(c => {
                if (!c.checked) {
                    relaxedEmails.add(c.getAttribute('data-email'));
                }
            });
            cleanup();
            resolve({ relaxedEmails });
        };
    });
}

// ==========================================
// RESTORED: WEEKLY AUTO-ASSIGN & LOGS (WITH FATIGUE COOLDOWN)
// ==========================================
window.runWeeklyAutoAssign = async function (monthStr, weekNum) {
    if (!await UiModal.confirm(`⚡ Run Auto-Assignment for ${monthStr}, Week ${weekNum}?\n\nIMPORTANT: This will only fill LOCKED slots (Admin Mode).\n\nRules Applied:\n1. Max 3 duties/week\n2. Avoid Same Day & Adjacent Days\n3. Dept Cap: Max 60% of a dept per session\n4. Fatigue Cooldown: Alert on staff with 3+ duties last week\n5. "Show Must Go On" - Rules break if necessary.`)) return;

    // --- V2.0 ENGINE CONFIGURATION ---
    const AUTO_ASSIGN_WEIGHTS = {
        WEEKLY_LIMIT: 5000,
        SAME_DAY: 5000,
        ADJACENT_DAY: 2000,
        DEPT_SATURATION: 4000,
        BASE_MULTIPLIER: 1000
    };

    // --- 1. CREATE SIMULATION SANDBOX ---
    // Deep clone to prevent mutating the UI until we are happy with the result
    const trialSlots = JSON.parse(JSON.stringify(invigilationSlots));

    const targetSlots = [];
    Object.keys(trialSlots).forEach(key => {
        const date = parseDate(key);
        const mStr = date.toLocaleString('default', { month: 'long', year: 'numeric' });
        const wNum = getWeekOfMonth(date);
        const slot = trialSlots[key];
        if (mStr === monthStr && wNum === weekNum && slot.isLocked) {
            targetSlots.push({ key, date, slot });
        }
    });

    if (targetSlots.length === 0) return await UiModal.alert(`⚠️ No LOCKED slots found in Week ${weekNum}.\n\nPlease click "🔒 Lock Week" first to enable Admin Auto-Assignment.`);

    targetSlots.sort((a, b) => a.date - b.date);

    const deptCounts = {};
    
    // --- 1.5 PRE-CALCULATE VOLUNTEERED DUTIES ---
    const vacationVolunteeredCount = {};
    const regularVolunteeredCount = {};
    staffData.forEach(s => {
        vacationVolunteeredCount[s.email] = 0;
        regularVolunteeredCount[s.email] = 0;
    });

    Object.keys(invigilationSlots).forEach(k => {
        const slotObj = invigilationSlots[k];
        const dObj = parseDate(k);
        const isoD = `${dObj.getFullYear()}-${String(dObj.getMonth() + 1).padStart(2, '0')}-${String(dObj.getDate()).padStart(2, '0')}`;
        const isVacSlot = isDateInVacation(dObj) || (window.vacationDutyDates && window.vacationDutyDates.includes(isoD));
        const mStr = dObj.toLocaleString('default', { month: 'long', year: 'numeric' });

        if (slotObj.volunteers) {
            slotObj.volunteers.forEach(email => {
                if (!(slotObj.assigned && slotObj.assigned.includes(email))) {
                    if (isVacSlot) {
                        if (vacationVolunteeredCount[email] !== undefined) vacationVolunteeredCount[email]++;
                    } else if (mStr === monthStr) {
                        if (regularVolunteeredCount[email] !== undefined) regularVolunteeredCount[email]++;
                    }
                }
            });
        }
    });

    let eligibleStaff = staffData.map(s => {
        if (s.status !== 'archived') deptCounts[s.dept] = (deptCounts[s.dept] || 0) + 1;
        
        const dummyDate = new Date(`${monthStr} 15`);
        const doneReg = getDutiesDoneCount(s.email, dummyDate) + (regularVolunteeredCount[s.email] || 0);
        const targetReg = calculateStaffTarget(s, dummyDate);
        const doneVac = getVacationDutiesDoneCount(s.email) + (vacationVolunteeredCount[s.email] || 0);

        return {
            ...s,
            regularDone: doneReg,
            vacationDone: doneVac,
            totalDone: doneReg + doneVac,
            regularPending: targetReg - doneReg,
            vacationPending: (vacationDutyTarget || 0) - doneVac,
            weeklyLoad: {}
        };
    });

    Object.keys(invigilationSlots).forEach(k => {
        const d = parseDate(k);
        const mStr = d.toLocaleString('default', { month: 'long', year: 'numeric' });
        const wNum = getWeekOfMonth(d);
        const weekKey = `${mStr}-${wNum}`;
        invigilationSlots[k].assigned.forEach(email => {
            const s = eligibleStaff.find(st => st.email === email);
            if (s) {
                if (!s.weeklyLoad[weekKey]) s.weeklyLoad[weekKey] = 0;
                s.weeklyLoad[weekKey]++;
            }
        });
    });

    // --- PREVIOUS WEEK FATIGUE AUDIT ---
    const prevWeek = getPreviousWeekInfo(monthStr, weekNum, targetSlots[0].date);
    const earliestDate = targetSlots[0].date;
    const sevenDaysAgo = new Date(earliestDate);
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
    sevenDaysAgo.setHours(0, 0, 0, 0);

    eligibleStaff.forEach(s => {
        const pKeyDuties = s.weeklyLoad[prevWeek.weekKey] || 0;
        let trailingDuties = 0;
        Object.keys(invigilationSlots).forEach(k => {
            const slotD = parseDate(k);
            if (slotD >= sevenDaysAgo && slotD < earliestDate) {
                if (invigilationSlots[k].assigned && invigilationSlots[k].assigned.includes(s.email)) {
                    trailingDuties++;
                }
            }
        });
        s.prevWeekTotalDuties = Math.max(pKeyDuties, trailingDuties);
    });

    const timestamp = new Date().toLocaleString();

    // CORE SIMULATION ENGINE FUNCTION
    const executeAssignmentEngine = (relaxedEmailSet = new Set()) => {
        const runTrialSlots = JSON.parse(JSON.stringify(trialSlots));
        const runModifiedKeys = new Set();
        const runLogEntries = [];
        let runAssignedCount = 0;
        const staffWeeklyAllotted = {};

        const runStaff = eligibleStaff.map(s => ({
            ...s,
            regularDone: s.regularDone,
            vacationDone: s.vacationDone,
            totalDone: s.totalDone,
            regularPending: s.regularPending,
            vacationPending: s.vacationPending,
            weeklyLoad: { ...s.weeklyLoad }
        }));

        for (const target of targetSlots) {
            const { key, date } = target;
            const slot = runTrialSlots[key];
            const needed = slot.required - slot.assigned.length;
            if (needed <= 0) continue;

            const mStr = date.toLocaleString('default', { month: 'long', year: 'numeric' });
            const wNum = getWeekOfMonth(date);
            const currentWeekKey = `${mStr}-${wNum}`;
            const prevDate = new Date(date); prevDate.setDate(date.getDate() - 1);
            const nextDate = new Date(date); nextDate.setDate(date.getDate() + 1);

            const slotDeptCounts = {};
            slot.assigned.forEach(email => {
                const s = staffData.find(st => st.email === email);
                if (s && s.dept) slotDeptCounts[s.dept] = (slotDeptCounts[s.dept] || 0) + 1;
            });

            // Check if this specific slot is considered a Vacation duty
            const slotIso = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
            const isVacDate = isDateInVacation(date) || (window.vacationDutyDates && window.vacationDutyDates.includes(slotIso));

            for (let i = 0; i < needed; i++) {
                const candidates = runStaff.map(s => {
                    let activePending = isVacDate ? s.vacationPending : s.regularPending;
                    let baseScore = Math.max(0, activePending) * AUTO_ASSIGN_WEIGHTS.BASE_MULTIPLIER;
                    let score = baseScore;
                    let warnings = [];
                    let reasoning = { base: baseScore, penalties: {} };

                    if (slot.assigned.includes(s.email) || isUserUnavailable(slot, s.email, key) || s.status === 'archived') return null;

                    // --- FATIGUE RELAXATION PENALTY ---
                    // If relaxed by admin, apply a massive penalty so all other eligible colleagues are chosen first!
                    if (relaxedEmailSet.has(s.email)) {
                        score -= 500000;
                        warnings.push("Relaxed (Fatigue Cooldown)");
                        reasoning.penalties.relaxed = -500000;
                    }

                    // --- 1. Weekly Soft Limit ---
                    const dutiesThisWeek = s.weeklyLoad[currentWeekKey] || 0;
                    if (dutiesThisWeek >= 3) { 
                        score -= AUTO_ASSIGN_WEIGHTS.WEEKLY_LIMIT; 
                        warnings.push("Max 3/wk"); 
                        reasoning.penalties.weekly = -AUTO_ASSIGN_WEIGHTS.WEEKLY_LIMIT;
                    }

                    // --- 2. Same Day Rule ---
                    const sameDayKeys = targetSlots.filter(t => t.date.toDateString() === date.toDateString() && t.key !== key).map(t => t.key);
                    if (sameDayKeys.some(sdk => runTrialSlots[sdk].assigned.includes(s.email))) { 
                        score -= AUTO_ASSIGN_WEIGHTS.SAME_DAY; 
                        warnings.push("Same Day"); 
                        reasoning.penalties.sameDay = -AUTO_ASSIGN_WEIGHTS.SAME_DAY;
                    }

                    // --- 3. Dept Saturation (Dynamic Check) ---
                    const dTotal = deptCounts[s.dept] || 0;
                    if (dTotal > 1 && (slotDeptCounts[s.dept] || 0) >= Math.ceil(dTotal * 0.6)) { 
                        score -= AUTO_ASSIGN_WEIGHTS.DEPT_SATURATION; 
                        warnings.push("Dept Saturation"); 
                        reasoning.penalties.dept = -AUTO_ASSIGN_WEIGHTS.DEPT_SATURATION;
                    }

                    // --- 4. Adjacent Day Rule ---
                    let hasAdjacent = false;
                    targetSlots.forEach(t => {
                        if ((t.date.toDateString() === prevDate.toDateString() || t.date.toDateString() === nextDate.toDateString()) && t.slot.assigned.includes(s.email)) {
                            hasAdjacent = true;
                        }
                    });
                    if (hasAdjacent) { 
                        score -= AUTO_ASSIGN_WEIGHTS.ADJACENT_DAY; 
                        warnings.push("Adjacent"); 
                        reasoning.penalties.adjacent = -AUTO_ASSIGN_WEIGHTS.ADJACENT_DAY;
                    }

                    return { staff: s, score, warnings, reasoning };
                }).filter(c => c !== null);

                candidates.sort((a, b) => {
                    if (b.score !== a.score) return b.score - a.score;
                    // Tie-breaker 1: Least duties done on top (lowest done first)
                    const doneA = isVacDate ? (a.staff.vacationDone ?? 0) : (a.staff.regularDone ?? 0);
                    const doneB = isVacDate ? (b.staff.vacationDone ?? 0) : (b.staff.regularDone ?? 0);
                    if (doneA !== doneB) return doneA - doneB;
                    // Tie-breaker 2: Alphabetical by Name
                    return a.staff.name.localeCompare(b.staff.name);
                });

                if (candidates.length > 0) {
                    const choice = candidates[0];
                    slot.assigned.push(choice.staff.email);
                    if (isVacDate) {
                        choice.staff.vacationPending--;
                        choice.staff.vacationDone = (choice.staff.vacationDone || 0) + 1;
                    } else {
                        choice.staff.regularPending--;
                        choice.staff.regularDone = (choice.staff.regularDone || 0) + 1;
                    }
                    choice.staff.totalDone = (choice.staff.totalDone || 0) + 1;

                    if (!choice.staff.weeklyLoad[currentWeekKey]) choice.staff.weeklyLoad[currentWeekKey] = 0;
                    choice.staff.weeklyLoad[currentWeekKey]++;
                    slotDeptCounts[choice.staff.dept] = (slotDeptCounts[choice.staff.dept] || 0) + 1;
                    runAssignedCount++;
                    runModifiedKeys.add(key);

                    staffWeeklyAllotted[choice.staff.email] = (staffWeeklyAllotted[choice.staff.email] || 0) + 1;

                    // Generate Traceable Log
                    const penaltyStr = Object.entries(choice.reasoning.penalties).map(([k,v]) => `${k}:${v}`).join(', ');
                    const debugInfo = penaltyStr ? `(Base: ${choice.reasoning.base} | ${penaltyStr})` : `(Base: ${choice.reasoning.base})`;

                    let logEntry = `<div class="text-xs border-b border-gray-100 pb-1 mb-1">
                        <span class="text-green-700 font-bold">Auto-Assigned:</span> <b>${choice.staff.name}</b> 
                        <span class="text-gray-500 font-mono text-[9px] ml-1">${debugInfo}</span>
                        ${choice.warnings.length > 0 ? `<span class="text-red-500 text-[10px] ml-1 font-bold">[BREACH: ${choice.warnings.join(', ')}]</span>` : ""}
                    </div>`;
                    
                    const skipped = candidates.slice(1, 4);
                    if (skipped.length > 0) {
                        logEntry += `<div class="text-[10px] text-gray-500 ml-2 mb-2 leading-tight"><b>Skipped:</b> ` + skipped.map(s => `${s.staff.name} (${s.score})`).join(', ') + `</div>`;
                    }

                    if (!slot.allocationLog) slot.allocationLog = `<div class="mb-2 pb-2 border-b"><div class="font-bold text-indigo-700">⚙️ Auto-Assign V2 (${timestamp})</div></div>`;
                    slot.allocationLog += logEntry;

                    if (choice.warnings.length > 0) runLogEntries.push({ type: "WARN", msg: `Assigned ${choice.staff.name} to ${key}. Breached: ${choice.warnings.join(", ")}` });
                }
            }
        }

        return {
            trialSlots: runTrialSlots,
            modifiedKeys: runModifiedKeys,
            logEntries: runLogEntries,
            assignedCount: runAssignedCount,
            staffWeeklyAllotted
        };
    };

    // Step 1: Run unconstrained trial simulation pass
    const initialRun = executeAssignmentEngine(new Set());

    // Step 2: Check for fatigued staff who are slated to receive duties
    const fatiguedStaffToAlert = [];
    eligibleStaff.forEach(s => {
        if (s.prevWeekTotalDuties >= 3) {
            const proposed = initialRun.staffWeeklyAllotted[s.email] || 0;
            if (proposed > 0) {
                fatiguedStaffToAlert.push({
                    name: s.name,
                    dept: s.dept || 'General',
                    designation: s.designation || '',
                    email: s.email,
                    prevDuties: s.prevWeekTotalDuties,
                    proposedThisWeek: proposed
                });
            }
        }
    });

    let finalRun = initialRun;
    let relaxedStaffCount = 0;

    // Step 3: If fatigued staff are slated for duties, alert admin with interactive modal
    if (fatiguedStaffToAlert.length > 0) {
        const decision = await promptFatigueRelaxationModal(
            fatiguedStaffToAlert,
            `${monthStr}, Week ${weekNum}`,
            prevWeek.label
        );

        // If admin clicked Cancel on the modal, abort cleanly!
        if (!decision) {
            console.log("⚡ Auto-Assign cancelled by admin during Fatigue Review.");
            return;
        }

        // If admin chose to relax any staff, re-run allocation with relaxed staff excluded
        if (decision.relaxedEmails && decision.relaxedEmails.size > 0) {
            relaxedStaffCount = decision.relaxedEmails.size;
            finalRun = executeAssignmentEngine(decision.relaxedEmails);
        }
    }

    // --- FINAL VERIFICATION & COMMIT ---
    if (finalRun.assignedCount === 0) {
        return await UiModal.alert("⚠️ Auto-Assign Finished, but no positions could be filled (or all targets were already met).");
    }

    // Merge Sandbox Back to Reality
    finalRun.modifiedKeys.forEach(k => {
        invigilationSlots[k] = finalRun.trialSlots[k];
    });

    if (finalRun.logEntries.length > 0) {
        const logRef = doc(db, "colleges", currentCollegeId);
        const newLogs = finalRun.logEntries.map(e => `[${timestamp}] ${e.type}: ${e.msg}`);
        try { await updateDoc(logRef, { autoAssignLogs: arrayUnion(...newLogs) }); } catch (e) { }
    }

    if (typeof logActivity === 'function') logActivity("Auto-Assign Week", `V2 Run for ${monthStr} Week ${weekNum}. Filled ${finalRun.assignedCount} slots.`);
    
    // SURGICAL SYNC: Instead of FORCE_OVERWRITE, we rely on the standard sync function
    // which intelligently merges local changes with the cloud.
    await syncSlotsToCloud(); 
    renderSlotsGridAdmin();

    let alertMsg = `✅ Auto-Assign V2 Complete!\nFilled ${finalRun.assignedCount} positions across ${finalRun.modifiedKeys.size} sessions.`;
    if (relaxedStaffCount > 0) {
        alertMsg += `\n\n🌿 ${relaxedStaffCount} faculty member(s) with 3+ duties in the previous week were relaxed and rested for this week.`;
    }
    if (finalRun.logEntries.length > 0) alertMsg += `\n\n⚠️ ${finalRun.logEntries.length} constraint warnings generated. Check Admin Logs.`;
    await UiModal.alert(alertMsg);
};

window.viewAutoAssignLogs = async function () {
    const ref = doc(db, "colleges", currentCollegeId);
    const snap = await getDoc(ref);
    if (snap.exists()) {
        const logs = snap.data().autoAssignLogs || [];
        if (logs.length === 0) return await UiModal.alert("No logs found.");
        const list = document.getElementById('inconvenience-list');
        const title = document.getElementById('inconvenience-modal-subtitle');
        document.querySelector('#inconvenience-modal h3').textContent = "📜 Auto-Assign Logs";
        title.textContent = "History of automated decisions & overrides.";
        list.innerHTML = logs.reverse().map(l => {
            const isWarn = l.includes("WARN");
            const isErr = l.includes("ERROR");
            const color = isErr ? "text-red-600 bg-red-50" : (isWarn ? "text-orange-600 bg-orange-50" : "text-gray-600");
            return `<div class="text-xs p-2 border-b border-gray-100 ${color} font-mono">${l}</div>`;
        }).join('');
        window.openModal('inconvenience-modal');
    }
};


// ==========================================
// RESTORED: SAVE MANUAL ALLOCATION 
// ==========================================
window.saveManualAllocation = async function () {
    const state = window.manualState;
    if (!state || !state.key) return;

        const key = state.key;
    const newAssigned = state.rankedStaff.filter(s => s.isChecked).map(s => s.email);

    if (!invigilationSlots[key]) return;

    // --- BUG FIX: Clean up exchange requests for removed invigilators ---
    const oldAssigned = invigilationSlots[key].assigned || [];
    const removedEmails = oldAssigned.filter(e => !newAssigned.includes(e));

    // --- NEW: Tag newly added staff as ADMIN ---
    const addedEmails = newAssigned.filter(e => !oldAssigned.includes(e));
    addedEmails.forEach(email => {
        updateAssignmentMeta(invigilationSlots[key], email, 'ADMIN');
    });

    if (removedEmails.length > 0 && invigilationSlots[key].exchangeRequests) {
        invigilationSlots[key].exchangeRequests = invigilationSlots[key].exchangeRequests
            .filter(e => !removedEmails.includes(e));
        if (removedEmails.length > 0) {
            logActivity("Admin Removed (Exchange Cleared)", `Exchange request(s) auto-cleared for ${removedEmails.map(e => getNameFromEmail(e)).join(', ')} in slot ${key}.`);
        }
    }
    // -----------------------------------------------------------------

    invigilationSlots[key].assigned = newAssigned;


    try {
        await syncSlotsToCloud(key); // FIX: Ensure manual removals persist
        await UiModal.alert('✅ Assignments Saved successfully!');
        window.closeModal('manual-allocation-modal');

        if (window.currentUser && typeof window.logActivity === 'function') {
            window.logActivity("Manual Update", `Updated assignments for ${key}. Count: ${newAssigned.length}`);
        }
        
        if (typeof renderSlotsGridAdmin === 'function') renderSlotsGridAdmin();
        else renderSlotsGridAdmin();
    } catch (e) {
        console.error("Save failed:", e);
        await UiModal.alert('Error saving. Check console.');
    }
};

// --- EMERGENCY / ADMIN DIRECT ADD FUNCTIONS (Searchable) ---

// Setup a mini-scope to hold the current session's safe faculty list
window.directAddState = {
    availableStaff: [],
    slotKey: ""
};

window.directAddStaff = function(key) {
    const slot = invigilationSlots[key];
    if (!slot) return UiModal.alert("Error: Slot data not found.");

    document.getElementById('direct-add-slot-key').textContent = key;
    window.directAddState.slotKey = key;

    // Reset Form safely 
    const searchInput = document.getElementById('direct-add-search-input');
    const hiddenInput = document.getElementById('direct-add-hidden-email');
    searchInput.value = '';
    searchInput.dataset.selectedName = '';
    hiddenInput.value = '';
    document.getElementById('direct-add-dropdown').classList.add('hidden');

    // Scope rules for this exact Day
    const targetDateObj = parseDate(key);
    const slotTargetDateStr = `${targetDateObj.getFullYear()}-${String(targetDateObj.getMonth() + 1).padStart(2, '0')}-${String(targetDateObj.getDate()).padStart(2, '0')}`;
    
    // Compile permitted invigilators cache quickly
    window.directAddState.availableStaff = [...staffData]
        .filter(s => {
            if (s.status === 'archived') return false; 
            if (slot.assigned && slot.assigned.includes(s.email)) return false; 
            
            // Check active EXCL roles
                        // Check active administrative roles (EXCL, CS, SAS, Principal, etc.)
            if (s.roleHistory && Array.isArray(s.roleHistory)) {
                const exemptRoles = [
                    'EXCL', 
                    'Principal',  
                    'Chief Superintendent', 
                    'Chief Supt', 
                    'CS', 
                    'Senior Asst. Superintendent', 
                    'Senior Assistant Supt', 
                    'SAS', 
                    'Exam Chief'
                ];
                const targetStamp = new Date(slotTargetDateStr).getTime();
                if (s.roleHistory.some(r => {
                    const startStamp = new Date(r.start).getTime();
                    let endStamp = r.end ? new Date(r.end).setHours(23, 59, 59, 999) : Infinity;

                    // 🛡️ [PERPETUAL ROLE]: Carry forward roles that end on the last day of ANY academic year
                    const roleEnd = r.end ? new Date(r.end) : null;
                    const isEndOfYear = roleEnd && roleEnd.getMonth() === 4 && roleEnd.getDate() === 31;
                    if (isEndOfYear && targetStamp > endStamp) {
                        const hasNewerRole = s.roleHistory.some(nr => new Date(nr.start) > new Date(r.start));
                        if (!hasNewerRole) endStamp = Infinity;
                    }

                    return exemptRoles.includes(r.role) && targetStamp >= startStamp && targetStamp <= endStamp;
                })) {

                    return false; // Skip rendering this user in the dropdown results
                }
            }

            if (typeof isUserUnavailable === 'function' && isUserUnavailable(slot, s.email, key)) return false;

            return true;
        })
        .map(s => {
            const dateObj = parseDate(key);
            const target = calculateStaffTarget(s, dateObj);
            const done = getDutiesDoneCount(s.email, dateObj);
            const pending = target - done;
            return { ...s, done, pending };
        })
        .sort((a, b) => {
            if (b.pending !== a.pending) return b.pending - a.pending;
            if (a.done !== b.done) return a.done - b.done; // Least duties done on top
            return a.name.localeCompare(b.name);
        });

    // Reset Submit Button
    const btn = document.getElementById('direct-add-confirm-btn');
    if(btn) { btn.innerText = "Add Faculty"; btn.disabled = false; }

    window.openModal('direct-add-modal');
};

window.filterDirectAddStaff = function() {
    const input = document.getElementById('direct-add-search-input');
    const dropdown = document.getElementById('direct-add-dropdown');
    const hidden = document.getElementById('direct-add-hidden-email');
    const query = input.value.toLowerCase().trim();

    // If typing doesn't match the strictly clicked selection, revoke their selected email
    if (query !== (input.dataset.selectedName || "").toLowerCase()) {
        hidden.value = ''; 
    }

    if (query.length < 2) {
        dropdown.classList.add('hidden');
        return;
    }

    let matches = window.directAddState.availableStaff.filter(s => 
        s.name.toLowerCase().includes(query) || s.dept.toLowerCase().includes(query)
    );

    dropdown.innerHTML = '';
    if (matches.length === 0) {
       dropdown.innerHTML = `<div class="p-3 text-xs text-gray-400 italic text-center">No matching staff available.</div>`;
    } else {
       matches.forEach(s => {
           dropdown.innerHTML += `
               <div onclick="selectDirectAddStaff('${s.email}', '${s.name.replace(/'/g, "\\'")}')" class="p-2.5 hover:bg-indigo-50 border-b border-gray-100 cursor-pointer transition flex items-center justify-between group">
                   <div class="flex flex-col min-w-0">
                       <span class="font-bold text-gray-800 text-xs group-hover:text-indigo-700 truncate">${s.name}</span>
                       <span class="text-[9px] text-gray-400">Pending: <b class="text-indigo-600">${s.pending ?? 0}</b> • Done: <b class="text-green-600">${s.done ?? 0}</b></span>
                   </div>
                   <span class="text-[9px] uppercase font-bold text-gray-500 bg-gray-100 px-1.5 py-0.5 rounded shrink-0">${s.dept}</span>
               </div>`;
       });
    }
    dropdown.classList.remove('hidden');
};

window.selectDirectAddStaff = function(email, name) {
    const input = document.getElementById('direct-add-search-input');
    const hidden = document.getElementById('direct-add-hidden-email');
    const dropdown = document.getElementById('direct-add-dropdown');

    input.value = name;
    input.dataset.selectedName = name; // Safety check
    hidden.value = email;
    dropdown.classList.add('hidden'); // Close results safely
};

// Global Listener: Automatically close the floating dropdown if clicked anywhere outside of it
document.addEventListener('click', function(e) {
    const container = document.getElementById('direct-add-search-input')?.parentElement;
    const dropdown = document.getElementById('direct-add-dropdown');
    if (container && dropdown && !container.contains(e.target)) {
        dropdown.classList.add('hidden');
    }
});

window.confirmDirectAdd = async function() {
    const key = window.directAddState.slotKey;
    const email = document.getElementById('direct-add-hidden-email').value;
    
    if (!key || !email) return await UiModal.alert("Please search and select a faculty member from the autocomplete list first.");

    const slot = invigilationSlots[key];
    const staff = staffData.find(s => s.email === email);
    if (!slot || !staff) return;

    // Loading State
    const btn = document.getElementById('direct-add-confirm-btn');
    if(btn) { btn.innerText = "Saving..."; btn.disabled = true; }

    if(!slot.assigned) slot.assigned = [];
    slot.assigned.push(staff.email);
    
    // Core Objective > Tag them securely 
    updateAssignmentMeta(slot, staff.email, 'ADMIN');
    
    if (typeof logActivity === 'function') {
        logActivity("Admin Override Add", `Admin explicitly assigned ${staff.name} to ${key}.`);
    }
    
    if (typeof syncSlotsToCloud === 'function') 
        await syncSlotsToCloud(key); // FIX: Direct add should stick
    if (typeof renderSlotsGridAdmin === 'function') 
        renderSlotsGridAdmin();
    
    window.closeModal('direct-add-modal');
    await UiModal.alert(`✅ ${staff.name} has been successfully assigned to ${key} manually.`);
};

// ============================================================================
// 🎓 PROFESSIONAL PDF CERTIFICATE GENERATOR (A4 PORTRAIT)
// ============================================================================
/**
 * NEW: Multi-Year Certificate Selection Logic (v12.8.9)
 * Detects all academic years where the user has completed duties and presents a choice.
 */
window.downloadInvigilationCertificate = async function() {
    if (!currentUser) return await UiModal.alert("Please log in to download your certificate.");
    if (typeof jspdf === 'undefined') return await UiModal.alert("PDF library not loaded.");

    const me = staffData.find(s => s.email.toLowerCase() === currentUser.email.toLowerCase());
    if (!me) return await UiModal.alert("Staff record not found.");

    // 1. Detect All Years with Attendance
    const yearsMap = {}; // label -> { acYear, sessionCount }
    
    Object.keys(invigilationSlots).forEach(key => {
        const slot = invigilationSlots[key];
        if (slot.attendance && slot.attendance.includes(me.email)) {
            const dateObj = parseDate(key);
            const acYear = getAcademicYearForDate(dateObj);
            if (!yearsMap[acYear.label]) {
                yearsMap[acYear.label] = { acYear, sessionCount: 0 };
            }
            yearsMap[acYear.label].sessionCount++;
        }
    });

    const activeYears = Object.keys(yearsMap).sort().reverse();

    if (activeYears.length === 0) {
        return await UiModal.alert("No completed duties found in your record for any Academic Year.");
    }

    // 2. Selection Logic
    if (activeYears.length === 1) {
        // Only one year found, generate it immediately
        await window.generateCertificateForAY(yearsMap[activeYears[0]].acYear);
    } else {
        // Multiple years found, show a clean selection modal
        const modal = document.getElementById('completed-duties-modal');
        const list = document.getElementById('completed-duties-list');
        if (!modal || !list) return await window.generateCertificateForAY(getCurrentAcademicYear());

        const headerTitle = document.querySelector('#completed-duties-modal h3');
        const headerSub = document.querySelector('#completed-duties-modal p');
        if (headerTitle) headerTitle.innerText = "Download Certificate";
        if (headerSub) headerSub.innerText = "Select the Academic Year for your certificate:";

        list.innerHTML = activeYears.map(label => {
            const data = yearsMap[label];
            return `
                <div class="bg-indigo-50 border border-indigo-100 p-4 rounded-xl flex items-center justify-between gap-4 hover:bg-indigo-100 transition mb-2">
                    <div>
                        <p class="text-sm font-black text-indigo-900">AY ${label}</p>
                        <p class="text-[10px] text-indigo-600 font-bold">${data.sessionCount} Sessions Completed</p>
                    </div>
                    <button onclick="window.generateCertificateForAYById('${label}')" 
                        class="bg-indigo-600 text-white px-3 py-1.5 rounded-lg text-[10px] font-black uppercase tracking-wider shadow-sm">
                        Generate
                    </button>
                </div>`;
        }).join('');

        // Store active map globally for the callback
        window._tempCertificateYearsMap = yearsMap;
        window.openModal('completed-duties-modal');
    }
};

window.generateCertificateForAYById = async function(label) {
    if (window._tempCertificateYearsMap && window._tempCertificateYearsMap[label]) {
        window.closeModal('completed-duties-modal');
        await window.generateCertificateForAY(window._tempCertificateYearsMap[label].acYear);
    }
};

window.generateCertificateForAY = async function(acYear) {
    const me = staffData.find(s => s.email.toLowerCase() === currentUser.email.toLowerCase());
    const collName = (collegeData && collegeData.examCollegeName) || "Government Victoria College, Palakkad";
    let completedSessions = [];

    Object.keys(invigilationSlots).forEach(key => {
        const slot = invigilationSlots[key];
        const dateObj = parseDate(key);
        if (dateObj >= acYear.start && dateObj <= acYear.end) {
            if (slot.attendance && slot.attendance.includes(me.email)) {
                const [d, t] = key.split(' | ');
                const session = (t.includes('PM') || t.startsWith('12:')) ? 'AN' : 'FN';
                completedSessions.push({
                    date: dateObj,
                    label: `${d.split('.').slice(0, 2).join('.')}.${d.split('.')[2].slice(-2)} (${session})`
                });
            }
        }
    });

    if (completedSessions.length === 0) return await UiModal.alert("No completed duties found for this period.");

    // Sort ascending by date
    completedSessions.sort((a, b) => a.date - b.date);
    const sessionLabels = completedSessions.map(s => s.label);

    const { jsPDF } = window.jspdf;
    const doc = new jsPDF('p', 'mm', 'a4');
    const pageWidth = doc.internal.pageSize.getWidth();
    const pageHeight = doc.internal.pageSize.getHeight();

    // --- Helper: Load Image ---
    const loadImage = (src) => new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = src;
    });

    try {
        // 1. Draw Borders
        doc.setDrawColor(30, 58, 138); doc.setLineWidth(1.5);
        doc.rect(5, 5, pageWidth - 10, pageHeight - 10);
        doc.setDrawColor(180, 83, 9); doc.setLineWidth(0.5);
        doc.rect(7, 7, pageWidth - 14, pageHeight - 14);

        // 2. Add Logo & Watermark
        try {
            const logo = await loadImage('CollegeLogo.png');
            doc.setGState(new doc.GState({ opacity: 0.04 }));
            doc.addImage(logo, 'PNG', pageWidth/2 - 45, pageHeight/2 - 45, 90, 90);
            doc.setGState(new doc.GState({ opacity: 1.0 }));
            doc.addImage(logo, 'PNG', pageWidth/2 - 15, 12, 30, 30);
        } catch(e) { console.warn("Logo load failed", e); }

        // 3. Header Text
        let currentY = 52;
        doc.setTextColor(30, 58, 138); doc.setFont("times", "bold"); doc.setFontSize(22);
        doc.text(collName.toUpperCase(), pageWidth / 2, currentY, { align: "center" });
        
        currentY += 12;
        doc.setFontSize(32);
        doc.text("CERTIFICATE", pageWidth / 2, currentY, { align: "center" });
        
        currentY += 8;
        doc.setFontSize(14); doc.setFont("times", "italic"); doc.setTextColor(100);
        doc.text(`Academic Year ${acYear.label}`, pageWidth / 2, currentY, { align: "center" });

        // 4. Official Certification Statement
        currentY += 18;
        doc.setTextColor(40); doc.setFont("times", "normal"); doc.setFontSize(18);
        const bodyText = `This is to certify that ${me.name}, of the Department of ${me.dept}, has successfully completed ${sessionLabels.length} invigilation duties for the academic year ${acYear.label} as per the records.`;
        const splitText = doc.splitTextToSize(bodyText, pageWidth - 50);
        doc.text(splitText, pageWidth / 2, currentY, { align: "center", lineHeightFactor: 1.6 });

        // 5. Sessions Table
        const textHeight = (splitText.length * 18 * 1.6 * 0.3527); // approx mm
        const tableStartY = Math.max(currentY + textHeight + 10, 115);

        doc.autoTable({
            startY: tableStartY,
            margin: { left: 20, right: 20 },
            head: [['Staff Details', 'Sessions Completed']],
            body: [[
                { content: `${me.name}\n${me.dept}`, styles: { fontStyle: 'bold', valign: 'middle' } },
                { content: sessionLabels.join(", "), styles: { fontSize: 9, cellPadding: 8, textAlign: 'left' } }
            ]],
            theme: 'grid',
            headStyles: { fillColor: [30, 58, 138], textColor: 255, fontSize: 11, halign: 'center' },
            styles: { font: "times", cellPadding: 5, overflow: 'linebreak' },
            columnStyles: { 0: { cellWidth: 50 }, 1: { cellWidth: 'auto' } }
        });

        // 6. Footer
        const finalY = doc.lastAutoTable.finalY + 30;
        const safeFooterY = finalY > pageHeight - 40 ? pageHeight - 45 : finalY;
        doc.setFontSize(12); doc.setTextColor(40);
        doc.text(`Date: ${new Date().toLocaleDateString('en-GB', { day: '2-digit', month: 'long', year: 'numeric' })}`, 25, safeFooterY + 15);
        doc.setDrawColor(0);
        doc.line(pageWidth - 85, safeFooterY + 10, pageWidth - 25, safeFooterY + 10);
        doc.setFont("times", "bold");
        doc.text("Chief Superintendent", pageWidth - 55, safeFooterY + 17, { align: "center" });

        doc.save(`Certificate_${me.name.split(' ')[0]}_${acYear.label.replace('-', '_')}.pdf`);
    } catch (err) {
        console.error("PDF Generation Error:", err);
        await UiModal.alert("Failed to generate PDF. Check console for details.");
    }
};

// ==========================================
// 👑 SUPER ADMIN COLLEGE SWITCHER (INVIGILATION)
// ==========================================
window.openSuperAdminCollegeModal = async function() {
    const modal = document.getElementById('super-admin-college-modal');
    const select = document.getElementById('super-admin-college-select');
    if (!modal || !select) return;

    modal.classList.remove('hidden');
    select.innerHTML = '<option value="">Loading colleges...</option>';

    try {
        const colRef = collection(db, "colleges");
        const snap = await getDocs(colRef);
        
        if (snap.empty) {
            select.innerHTML = '<option value="">No colleges found</option>';
            return;
        }

        select.innerHTML = '<option value="">-- Choose a College --</option>';
        snap.forEach(docSnap => {
            const d = docSnap.data();
            const name = d.examCollegeName || "Unnamed College";
            const opt = document.createElement('option');
            opt.value = docSnap.id;
            opt.textContent = `${name} (${docSnap.id})`;
            if (docSnap.id === currentCollegeId) opt.selected = true;
            select.appendChild(opt);
        });
    } catch(err) {
        console.error("Error loading colleges for Super Admin:", err);
        select.innerHTML = '<option value="">Error loading colleges</option>';
    }
};

window.switchSuperAdminCollege = async function() {
    const select = document.getElementById('super-admin-college-select');
    const targetId = select ? select.value : null;
    if (!targetId) {
        await UiModal.alert("Please select a college from the list.");
        return;
    }
    const modal = document.getElementById('super-admin-college-modal');
    if (modal) modal.classList.add('hidden');

    console.log("👑 Super Admin switching to college:", targetId);
    localStorage.setItem('my_college_id', targetId);
    
    // Stop previous listeners
    if (typeof stopAllInvigilationListeners === 'function') {
        stopAllInvigilationListeners();
    }

    // Reset views to loading state
    const adminView = document.getElementById('view-admin');
    const staffView = document.getElementById('view-staff');
    if (adminView) adminView.classList.add('hidden');
    if (staffView) staffView.classList.add('hidden');

    // Relaunch with full Admin permissions
    await verifyAndLaunch(targetId, currentUser);
};

// Wire up Super Admin modal controls
const closeSuperModalBtn = document.getElementById('close-super-college-modal');
if (closeSuperModalBtn) {
    closeSuperModalBtn.addEventListener('click', () => {
        const modal = document.getElementById('super-admin-college-modal');
        if (modal) modal.classList.add('hidden');
    });
}

const confirmSuperCollegeBtn = document.getElementById('btn-confirm-super-college');
if (confirmSuperCollegeBtn) {
    confirmSuperCollegeBtn.addEventListener('click', () => {
        window.switchSuperAdminCollege();
    });
}

const btnSuperAdminSwitch = document.getElementById('btn-super-admin-switch');
if (btnSuperAdminSwitch) {
    btnSuperAdminSwitch.addEventListener('click', () => {
        window.openSuperAdminCollegeModal();
    });
}


