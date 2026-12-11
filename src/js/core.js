/* Shared application state, DOM references, caches, and network helpers.
   These are kept in one file so the other scripts can depend on a single
   source of truth for app configuration and mutable state. */

var STRUCTURE_CATEGORY_ID = 65;
var DEPLOYABLE_CATEGORY_ID = 22;
var ESI_IDS_URL = 'https://esi.evetech.net/latest/universe/ids/';
var ESI_NAMES_URL = 'https://esi.evetech.net/latest/universe/names/';
var ESI_CHARACTER_URL = 'https://esi.evetech.net/latest/characters/';
var ESI_AFFILIATION_URL = 'https://esi.evetech.net/latest/characters/affiliation/';
// ESI per-request limits for the bulk POST endpoints.
var ESI_IDS_CHUNK_SIZE = 500;
var ESI_BULK_ID_CHUNK_SIZE = 1000;
var ZKILL_API_BASE = 'https://zkillboard.com/api';
// zKillboard only allows GET (OPTIONS returns 405), so requests must not trigger a
// CORS preflight. Only send CORS-safelisted headers: browsers set User-Agent and
// handle gzip themselves, and a custom User-Agent forces a preflight.
var ZKILL_REQUEST_HEADERS = { 'Accept': 'application/json' };
var ENTITY_TYPE_CONFIG = {
  corporation: { apiModifier: 'corporationID', zkillPath: 'corporation' },
  alliance: { apiModifier: 'allianceID', zkillPath: 'alliance' }
};

var ZKILL_REQUESTS_PER_MINUTE = 50;
var ESI_REQUESTS_PER_MINUTE = 90;
var REQUEST_INTERVALS_MS = {
  zkill: Math.ceil(60000 / ZKILL_REQUESTS_PER_MINUTE),
  esi: Math.ceil(60000 / ESI_REQUESTS_PER_MINUTE)
};
// Current-month kills and corp/alliance intel go stale after this long.
var CACHE_TTL_MS = 60 * 60 * 1000;
// Past months rarely change (only late-posted killmails), so they are kept
// longer. Within this window zKill's stats counts are used to confirm a cached
// past month is unchanged instead of downloading it again.
var PAST_MONTH_TTL_MS = 24 * 60 * 60 * 1000;
// How many pilots are scanned at once. The rate limiter still spaces out each
// request, so this only overlaps slow responses with the wait between requests.
var ZKILL_PARALLEL_PILOTS = 3;
// zKill's stats counts can lag behind newly posted kills. A month that ended
// less than this long ago is treated like the current month and always
// downloaded, so the last kills of a month are never missed at a month change.
var STATS_LAG_GUARD_MS = 48 * 60 * 60 * 1000;
// Corp/alliance intel is one zKill request covering this window.
var ENTITY_WINDOW_SECONDS = 7 * 24 * 60 * 60;
var ENTITY_WINDOW_LABEL = 'last 7 days';
var ZKILL_PAGE_SIZE = 200;
var ZKILL_UNAVAILABLE_RETRIES = 3;
// After a failed corp/alliance lookup, wait this long before trying it again.
var ENTITY_RETRY_COOLDOWN_MS = 60 * 1000;
var CACHE_MAX_ENTRIES = 300;
var LOCAL_STORAGE_CACHE_KEY = 'eveThreatCache';
var LOCAL_STORAGE_UI_KEY = 'eveThreatUiState';

var SPACE_ORDER = [
  ['a', 'all'],
  ['h', 'highsec'],
  ['l', 'lowsec'],
  ['n', 'nullsec'],
  ['w', 'wormhole']
];

var reqPerMinEl = document.getElementById('reqPerMin');
if (reqPerMinEl) reqPerMinEl.textContent = `${ZKILL_REQUESTS_PER_MINUTE} zKill / ${ESI_REQUESTS_PER_MINUTE} ESI`;

var systemThreatGaugeEl = document.getElementById('systemThreatGauge');
var systemThreatPercentEl = document.getElementById('systemThreatPercent');
var systemThreatTextEl = document.getElementById('systemThreatText');
var systemThreatArrowEl = document.getElementById('systemThreatArrow');
var namesEl = document.getElementById('names');
var monthsBackEl = document.getElementById('monthsBack');
var highThreatKillsEl = document.getElementById('highThreatKills');
var highThreatGanksEl = document.getElementById('highThreatGanks');
var spaceFilterEl = document.getElementById('spaceFilter');
var autoScanOnPasteEl = document.getElementById('autoScanOnPaste');
var includeStructuresEl = document.getElementById('includeStructures');
var includeDeployablesEl = document.getElementById('includeDeployables');
var includePaddingEl = document.getElementById('includePadding');
var analyzeBtn = document.getElementById('analyzeBtn');
var shareBtn = document.getElementById('shareBtn');
var clearBtn = document.getElementById('clearBtn');
var statusEl = document.getElementById('status');
var shareStatusEl = document.getElementById('shareStatus');
var resultsBody = document.getElementById('resultsBody');
var scanStatusToastEl = document.getElementById('scanStatusToast');
var scanStatusToastMessageEl = document.getElementById('scanStatusToastMessage');

var sumPilots = document.getElementById('sumPilots');
var sumThreats = document.getElementById('sumThreats');
var sumKills = document.getElementById('sumKills');
var sumGanks = document.getElementById('sumGanks');
var intelSummaryEl = document.getElementById('intelSummary');
var globalRowHoverCardEl = document.getElementById('globalRowHoverCard');
var controlColumnEl = document.getElementById('controlColumn');
var controlDrawerToggleEl = document.getElementById('controlDrawerToggle');
var controlDrawerMetaEl = document.getElementById('controlDrawerMeta');
var controlDrawerBackdropEl = document.getElementById('controlDrawerBackdrop');

var typeCache = new Map();
var pilotSummaryCache = new Map();
var entitySummaryCache = new Map();
var characterInfoCache = new Map();
var requestQueueState = {
  zkill: { nextAvailableAt: 0 },
  esi: { nextAvailableAt: 0 }
};
var entityScanQueue = Promise.resolve();
var currentAnalysisToken = 0;
var hoveredRowEl = null;
var statusToastMode = 'idle';
var statusToastHideTimer = 0;
var SHARE_TOAST_DURATION_MS = 2200;

/* Basic UI messaging and persistence helpers. */


function setStatus(message) {
  statusEl.textContent = message;
  syncStatusToast(message);
}


function clearStatusToastHideTimer() {
  if (!statusToastHideTimer) return;
  window.clearTimeout(statusToastHideTimer);
  statusToastHideTimer = 0;
}


function syncStatusToast(message) {
  if (!scanStatusToastEl || !scanStatusToastMessageEl) return;
  scanStatusToastMessageEl.textContent = message || '';
  if (!message) {
    scanStatusToastEl.classList.remove('status-toast--visible', 'status-toast--active');
    scanStatusToastEl.setAttribute('aria-hidden', 'true');
    return;
  }

  if (statusToastMode === 'idle' && !scanStatusToastEl.classList.contains('status-toast--visible')) {
    scanStatusToastEl.setAttribute('aria-hidden', 'true');
    return;
  }

  scanStatusToastEl.classList.add('status-toast--visible');
  scanStatusToastEl.classList.toggle('status-toast--active', statusToastMode === 'scan');
  scanStatusToastEl.setAttribute('aria-hidden', 'false');
}


function showScanStatusToast(message, active = false) {
  clearStatusToastHideTimer();
  statusToastMode = active ? 'scan' : 'share';
  syncStatusToast(message || statusEl.textContent || '');
}


function hideScanStatusToast(delayMs = 0) {
  if (statusToastMode === 'scan') {
    statusToastMode = 'idle';
  }
  hideStatusToast(delayMs);
}


function showShareStatusToast(message, delayMs = SHARE_TOAST_DURATION_MS) {
  if (statusToastMode === 'scan') return;
  clearStatusToastHideTimer();
  statusToastMode = 'share';
  syncStatusToast(message || '');
  hideStatusToast(delayMs);
}


function hideStatusToast(delayMs = 0) {
  clearStatusToastHideTimer();
  if (statusToastMode !== 'scan') {
    statusToastMode = 'idle';
  }
  if (!scanStatusToastEl) return;

  const hide = () => {
    statusToastMode = 'idle';
    scanStatusToastEl.classList.remove('status-toast--visible', 'status-toast--active');
    scanStatusToastEl.setAttribute('aria-hidden', 'true');
  };

  if (delayMs > 0) {
    statusToastHideTimer = window.setTimeout(hide, delayMs);
    return;
  }

  hide();
}


function setShareStatus(message, options = {}) {
  if (shareStatusEl) shareStatusEl.textContent = message;
  if (options.showToast === false || !message) return;
  showShareStatusToast(message, options.toastDurationMs);
}


function saveCacheToLocalStorage() {
  try {
    prunePilotCache();
    const serializedPilots = Object.fromEntries(pilotSummaryCache.entries());
    const serializedEntities = Object.fromEntries(
      [...entitySummaryCache.entries()].map(([key, entry]) => [
        key,
        {
          cachedAt: entry.cachedAt,
          entityType: entry.entityType,
          entityId: entry.entityId,
          zkillUrl: entry.zkillUrl,
          recent: entry.recent || null,
          recentCapped: Boolean(entry.recentCapped)
        }
      ])
    );
    localStorage.setItem(LOCAL_STORAGE_CACHE_KEY, JSON.stringify({
      pilots: serializedPilots,
      entities: serializedEntities
    }));
  } catch (error) {
    console.warn('Failed to save pilot cache to localStorage.', error);
  }
}


function loadCacheFromLocalStorage() {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_CACHE_KEY);
    if (!raw) return false;

    const parsed = JSON.parse(raw);
    pilotSummaryCache.clear();
    entitySummaryCache.clear();

    const pilotEntries = (parsed && typeof parsed === 'object' && parsed.pilots && typeof parsed.pilots === 'object')
      ? parsed.pilots
      : parsed;
    const entityEntries = (parsed && typeof parsed === 'object' && parsed.entities && typeof parsed.entities === 'object')
      ? parsed.entities
      : {};

    for (const [key, entry] of Object.entries(pilotEntries || {})) {
      if (!entry || typeof entry !== 'object') continue;
      pilotSummaryCache.set(key, entry);
    }

    for (const [key, entry] of Object.entries(entityEntries || {})) {
      if (!entry || typeof entry !== 'object') continue;
      entitySummaryCache.set(key, {
        cachedAt: entry.cachedAt,
        entityType: entry.entityType,
        entityId: entry.entityId,
        zkillUrl: entry.zkillUrl,
        recent: entry.recent || null,
        recentCapped: Boolean(entry.recentCapped),
        pendingPromise: null
      });
    }

    prunePilotCache();
    return pilotSummaryCache.size > 0 || entitySummaryCache.size > 0;
  } catch (error) {
    console.warn('Failed to load pilot cache from localStorage.', error);
    return false;
  }
}


function getUiState() {
  return {
    names: namesEl.value || '',
    monthsBack: monthsBackEl.value,
    spaceFilter: spaceFilterEl.value,
    highThreatKills: highThreatKillsEl.value,
    highThreatGanks: highThreatGanksEl.value,
    autoScanOnPaste: autoScanOnPasteEl ? autoScanOnPasteEl.checked : false,
    includeStructures: includeStructuresEl.checked,
    includeDeployables: includeDeployablesEl.checked,
    includePadding: includePaddingEl ? includePaddingEl.checked : true
  };
}


function saveUiStateToLocalStorage() {
  try {
    localStorage.setItem(LOCAL_STORAGE_UI_KEY, JSON.stringify(getUiState()));
  } catch (error) {
    console.warn('Failed to save UI state to localStorage.', error);
  }
}


function loadUiStateFromLocalStorage() {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_UI_KEY);
    if (!raw) return false;

    const state = JSON.parse(raw);
    if (!state || typeof state !== 'object') return false;

    if (typeof state.names === 'string') namesEl.value = state.names;
    if (state.monthsBack) monthsBackEl.value = String(state.monthsBack);
    if (state.spaceFilter) spaceFilterEl.value = String(state.spaceFilter);
    if (state.highThreatKills !== undefined) highThreatKillsEl.value = String(state.highThreatKills);
    if (state.highThreatGanks !== undefined) highThreatGanksEl.value = String(state.highThreatGanks);
    else if (state.highThreatPods !== undefined) highThreatGanksEl.value = String(state.highThreatPods);
    if (typeof state.autoScanOnPaste === 'boolean' && autoScanOnPasteEl) autoScanOnPasteEl.checked = state.autoScanOnPaste;
    if (typeof state.includeStructures === 'boolean') includeStructuresEl.checked = state.includeStructures;
    if (typeof state.includeDeployables === 'boolean') includeDeployablesEl.checked = state.includeDeployables;
    if (typeof state.includePadding === 'boolean' && includePaddingEl) includePaddingEl.checked = state.includePadding;
    return true;
  } catch (error) {
    console.warn('Failed to load UI state from localStorage.', error);
    return false;
  }
}


function clearLocalStorageState() {
  try {
    localStorage.removeItem(LOCAL_STORAGE_CACHE_KEY);
    localStorage.removeItem(LOCAL_STORAGE_UI_KEY);
  } catch (error) {
    console.warn('Failed to clear localStorage state.', error);
  }
}


function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}


function getServiceKeyForUrl(url) {
  const normalized = String(url || '').toLowerCase();
  if (normalized.includes('zkillboard.com')) return 'zkill';
  return 'esi';
}


// Reserve the slot before sleeping so concurrent callers each get their own
// slot instead of all waking up at the same time. If a 429 starts a cooldown
// while a caller is waiting, it takes a new slot after the cooldown instead.
async function waitForRequestSlot(serviceKey = 'esi') {
  const queue = requestQueueState[serviceKey] || requestQueueState.esi;
  const intervalMs = REQUEST_INTERVALS_MS[serviceKey] || REQUEST_INTERVALS_MS.esi;
  for (;;) {
    const now = Date.now();
    const slotAt = Math.max(queue.nextAvailableAt, queue.cooldownUntil || 0, now);
    queue.nextAvailableAt = slotAt + intervalMs;
    if (slotAt > now) await sleep(slotAt - now);
    if (Date.now() >= (queue.cooldownUntil || 0)) return;
  }
}


// Run `worker` over `items` with at most `limit` calls in flight. A failing
// item does not stop the others; the first error is rethrown once all finish.
async function runWithConcurrency(items, limit, worker) {
  let nextIndex = 0;
  let firstError = null;
  const runnerCount = Math.max(1, Math.min(limit, items.length));
  const runners = Array.from({ length: runnerCount }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      try {
        await worker(items[index], index);
      } catch (error) {
        console.error(error);
        if (!firstError) firstError = error;
      }
    }
  });
  await Promise.all(runners);
  if (firstError) throw firstError;
}


function normalizeNames(raw) {
  return [...new Set(
    raw
      .split(/\r?\n/)
      .map(v => v.trim())
      .filter(Boolean)
  )];
}



function formatUtcDateTime(value) {
  if (!value) return 'unknown';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'unknown';
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'UTC',
    timeZoneName: 'short'
  });
}


function getHoursSince(value) {
  if (!value) return Infinity;
  const ms = Date.now() - new Date(value).getTime();
  if (!Number.isFinite(ms)) return Infinity;
  return ms / (1000 * 60 * 60);
}


function formatShortDate(value) {
  if (!value) return 'Unknown';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Unknown';
  return date.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC'
  });
}


function getDaysSince(value) {
  if (!value) return Infinity;
  const ms = Date.now() - new Date(value).getTime();
  if (!Number.isFinite(ms)) return Infinity;
  return ms / (1000 * 60 * 60 * 24);
}


function getActivityBadge(lastKillAt, hasKills = false) {
  const days = getDaysSince(lastKillAt);
  if (!hasKills || !Number.isFinite(days) || days === Infinity) {
    return { label: 'No kills in window', tone: 'neutral' };
  }
  const dateLabel = `Last kill ${formatShortDate(lastKillAt)}`;
  if (days < 7) return { label: dateLabel, tone: 'danger' };
  if (days <= 14) return { label: dateLabel, tone: 'warm' };
  return { label: dateLabel, tone: 'safe' };
}


function getRecencyWeight(lastKillAt) {
  const hours = getHoursSince(lastKillAt);
  if (hours <= 48) return 3;
  if (hours <= 24 * 7) return 2;
  if (hours <= 24 * 30) return 1;
  return 0;
}


function hashString(value) {
  const input = String(value || '');
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    hash = ((hash << 5) - hash) + input.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash);
}


function getNameColorStyle(name) {
  if (!name) return '';
  const hash = hashString(name);
  const hue = hash % 360;
  const sat = 55 + (hash % 18);
  const light = 58 + (hash % 8);
  return `border-color: hsla(${hue}, ${sat}%, ${light}%, 0.45); background: hsla(${hue}, ${sat}%, ${light}%, 0.16); color: hsl(${hue}, ${Math.max(45, sat - 8)}%, 85%);`;
}


function buildThreatExplanation(entry, counts, thresholds, spaceFilter, options, activityLabel, corpName, allianceName, groupSignals = []) {
  const includeStructures = options.includeStructures !== false;
  const includeDeployables = options.includeDeployables !== false;
  const includePadding = options.includePadding !== false;
  const lines = [
    `${counts.kills} filtered kill${counts.kills === 1 ? '' : 's'} in ${spaceFilter}.`,
    `${counts.ganks} gank${counts.ganks === 1 ? '' : 's'}.`,
    `${activityLabel}`
  ];

  if (counts.lastKillAt) lines.push(`Most recent kill: ${formatUtcDateTime(counts.lastKillAt)}.`);
  if (corpName) lines.push(`Corporation: ${corpName}.`);
  if (allianceName) lines.push(`Alliance: ${allianceName}.`);
  if (!includeStructures && counts.structures > 0) lines.push(`Ignored ${counts.structures} structure kill${counts.structures === 1 ? '' : 's'}.`);
  if (!includeDeployables && counts.deployables > 0) lines.push(`Ignored ${counts.deployables} deployable kill${counts.deployables === 1 ? '' : 's'}.`);
  if (!includePadding && counts.padding > 0) lines.push(`Ignored ${counts.padding} padding kill${counts.padding === 1 ? '' : 's'}.`);
  if (!includePadding && counts.paddingGanks > 0) lines.push(`Ignored ${counts.paddingGanks} padding gank${counts.paddingGanks === 1 ? '' : 's'}.`);
  if (counts.kills >= thresholds.highThreatKills) lines.push(`Crossed kill threshold (${thresholds.highThreatKills}).`);
  if (counts.ganks >= thresholds.highThreatGanks) lines.push(`Crossed gank threshold (${thresholds.highThreatGanks}).`);
  for (const signal of groupSignals) lines.push(signal);
  return lines.join(' ');
}


function getRetryDelayMs(response, attempt) {
  const retryAfter = response.headers.get('Retry-After');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (!Number.isNaN(seconds)) return Math.max(seconds * 1000, 10000);
  }
  const jitter = Math.floor(Math.random() * 1000);
  return 10000 * Math.pow(2, attempt) + jitter;
}

// Centralized fetch wrapper with per-service pacing and 429 retry handling.

async function fetchJson(url, options = {}, attempt = 0) {
  const serviceKey = getServiceKeyForUrl(url);
  await waitForRequestSlot(serviceKey);

  const response = await fetch(url, options);
  // zKillboard answers 503 "API result unavailable, please try again later"
  // while it builds a result. Retry that request on its own short backoff
  // without pausing the rest of the queue.
  if (response.status === 503 && serviceKey === 'zkill' && attempt < ZKILL_UNAVAILABLE_RETRIES) {
    const delayMs = 3000 * Math.pow(2, attempt) + Math.floor(Math.random() * 500);
    setStatus(`zKillboard result not ready. Retrying in ${Math.ceil(delayMs / 1000)}s...`);
    await sleep(delayMs);
    return fetchJson(url, options, attempt + 1);
  }
  if (response.status === 429 && attempt < 5) {
    const delayMs = getRetryDelayMs(response, attempt);
    const queue = requestQueueState[serviceKey] || requestQueueState.esi;
    queue.cooldownUntil = Math.max(queue.cooldownUntil || 0, Date.now() + delayMs);
    queue.nextAvailableAt = Math.max(queue.nextAvailableAt, queue.cooldownUntil);
    const serviceLabel = serviceKey === 'zkill' ? 'zKillboard' : 'ESI';
    setStatus(`${serviceLabel} rate limited. Cooling down for ${Math.ceil(delayMs / 1000)}s...`);
    await sleep(delayMs);
    return fetchJson(url, options, attempt + 1);
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`${response.status} ${response.statusText} - ${text.slice(0, 180)}`);
  }
  const data = await response.json();
  // zKillboard can report errors as a JSON `error` object with a 2xx status.
  if (serviceKey === 'zkill' && data && !Array.isArray(data) && data.error) {
    throw new Error(`zKillboard error - ${String(data.error).slice(0, 180)}`);
  }
  return data;
}


function touchPilotCacheEntry(cacheKey) {
  const existing = pilotSummaryCache.get(cacheKey);
  if (!existing) return;
  pilotSummaryCache.delete(cacheKey);
  pilotSummaryCache.set(cacheKey, existing);
}


function evictOldestPilotCacheEntries() {
  while (pilotSummaryCache.size > CACHE_MAX_ENTRIES) {
    const oldestKey = pilotSummaryCache.keys().next().value;
    if (oldestKey === undefined) break;
    pilotSummaryCache.delete(oldestKey);
  }
}


function prunePilotCache() {
  const now = Date.now();
  for (const [key, entry] of pilotSummaryCache.entries()) {
    if (!entry || !entry.cachedAt || (now - entry.cachedAt) > PAST_MONTH_TTL_MS) {
      pilotSummaryCache.delete(key);
    }
  }
  evictOldestPilotCacheEntries();
}


function buildPilotCacheKey(name) {
  return String(name || '').trim().toLowerCase();
}


function buildEntityCacheKey(entityType, entityId) {
  return `${String(entityType || '').toLowerCase()}:${Number(entityId) || 0}`;
}


function getEntityTypeConfig(entityType) {
  return ENTITY_TYPE_CONFIG[String(entityType || '').toLowerCase()] || null;
}


function getEntityZkillUrl(entityType, entityId) {
  const config = getEntityTypeConfig(entityType);
  const safeId = Number(entityId) || 0;
  if (!config || !safeId) return '#';
  return `https://zkillboard.com/${config.zkillPath}/${safeId}/`;
}


function makeEmptyCounts() {
  return {
    all: { kills: 0, ganks: 0, structures: 0, deployables: 0, padding: 0, paddingGanks: 0, lastKillAt: null },
    highsec: { kills: 0, ganks: 0, structures: 0, deployables: 0, padding: 0, paddingGanks: 0, lastKillAt: null },
    lowsec: { kills: 0, ganks: 0, structures: 0, deployables: 0, padding: 0, paddingGanks: 0, lastKillAt: null },
    nullsec: { kills: 0, ganks: 0, structures: 0, deployables: 0, padding: 0, paddingGanks: 0, lastKillAt: null },
    wormhole: { kills: 0, ganks: 0, structures: 0, deployables: 0, padding: 0, paddingGanks: 0, lastKillAt: null }
  };
}


function getMonthKey(year, month) {
  return `${year}-${String(month).padStart(2, '0')}`;
}


function getShortMonthKey(monthKey) {
  const [year, month] = String(monthKey).split('-');
  return `${String(year).slice(2)}-${Number(month)}`;
}


function expandShortMonthKey(shortKey) {
  const [yy, month] = String(shortKey).split('-');
  return `20${String(yy).padStart(2, '0')}-${String(month).padStart(2, '0')}`;
}


function getNeededMonths(monthsBack) {
  const requests = [];
  const now = new Date();

  for (let offset = 0; offset <= monthsBack; offset++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, 1));
    requests.push({
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      monthKey: getMonthKey(d.getUTCFullYear(), d.getUTCMonth() + 1)
    });
  }

  return requests;
}


function chunkArray(items, size) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}


async function postEsiJson(url, body) {
  return fetchJson(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    },
    body: JSON.stringify(body)
  });
}


async function resolveCharacterIds(names) {
  const byName = new Map();
  for (const chunk of chunkArray(names, ESI_IDS_CHUNK_SIZE)) {
    const data = await postEsiJson(ESI_IDS_URL, chunk);
    for (const entry of (data.characters || [])) {
      byName.set(entry.name, entry.id);
    }
  }

  return names.map(name => ({
    name,
    characterId: byName.get(name) || null
  }));
}


async function resolveCharacterNames(characterIds) {
  const uniqueIds = [...new Set(
    (characterIds || [])
      .map(value => Number(value))
      .filter(value => Number.isFinite(value) && value > 0)
  )];

  if (!uniqueIds.length) return new Map();

  const byId = new Map();
  for (const chunk of chunkArray(uniqueIds, ESI_BULK_ID_CHUNK_SIZE)) {
    const data = await postEsiJson(ESI_NAMES_URL, chunk);
    for (const entry of (Array.isArray(data) ? data : [])) {
      if (!entry || entry.category !== 'character') continue;
      if (!Number.isFinite(Number(entry.id))) continue;
      byId.set(Number(entry.id), String(entry.name || entry.id));
    }
  }

  return byId;
}



async function getCharacterInfo(characterId) {
  if (!characterId) return null;
  if (characterInfoCache.has(characterId)) return characterInfoCache.get(characterId);

  const promise = fetchJson(`${ESI_CHARACTER_URL}${characterId}/`).catch(() => null);
  characterInfoCache.set(characterId, promise);
  return promise;
}


async function resolveEntityNamesById(ids) {
  const uniqueIds = [...new Set(
    (ids || [])
      .map(value => Number(value))
      .filter(value => Number.isFinite(value) && value > 0)
  )];

  if (!uniqueIds.length) return new Map();

  const byId = new Map();
  for (const chunk of chunkArray(uniqueIds, ESI_BULK_ID_CHUNK_SIZE)) {
    const data = await postEsiJson(ESI_NAMES_URL, chunk);
    for (const entry of (Array.isArray(data) ? data : [])) {
      if (!entry || !Number.isFinite(Number(entry.id))) continue;
      byId.set(Number(entry.id), String(entry.name || entry.id));
    }
  }

  return byId;
}


// One bulk ESI call returns corp/alliance IDs for every character at once.
async function resolveAffiliations(characterIds) {
  const uniqueIds = [...new Set(
    (characterIds || [])
      .map(value => Number(value))
      .filter(value => Number.isFinite(value) && value > 0)
  )];

  const byId = new Map();
  for (const chunk of chunkArray(uniqueIds, ESI_BULK_ID_CHUNK_SIZE)) {
    const data = await postEsiJson(ESI_AFFILIATION_URL, chunk);
    for (const entry of (Array.isArray(data) ? data : [])) {
      const characterId = Number(entry?.character_id);
      if (!Number.isFinite(characterId)) continue;
      byId.set(characterId, {
        corpId: Number(entry.corporation_id) || null,
        allianceId: Number(entry.alliance_id) || null
      });
    }
  }

  return byId;
}


function getKillCategoryId(kill) {
  const labels = Array.isArray(kill?.zkb?.labels) ? kill.zkb.labels : [];
  const catLabel = labels.find(label => typeof label === 'string' && label.startsWith('cat:'));
  if (!catLabel) return null;
  const value = Number(catLabel.slice(4));
  return Number.isFinite(value) ? value : null;
}


function hasKillLabel(kill, expectedLabel) {
  const labels = Array.isArray(kill?.zkb?.labels) ? kill.zkb.labels : [];
  return labels.includes(expectedLabel);
}


function classifyKillSpace(kill) {
  const labels = Array.isArray(kill?.zkb?.labels) ? kill.zkb.labels : [];
  const flags = { all: true };

  for (const label of labels) {
    if (label === 'loc:highsec') { flags.highsec = true; return flags; }
    if (label === 'loc:lowsec') { flags.lowsec = true; return flags; }
    if (label === 'loc:nullsec') { flags.nullsec = true; return flags; }
    if (label === 'loc:w-space') { flags.wormhole = true; return flags; }
  }

  return flags;
}


async function fetchCharacterKillsForMonth(characterId, year, month, maxPages = 1) {
  const allKills = [];

  for (let page = 1; page <= maxPages; page++) {
    const url = `${ZKILL_API_BASE}/kills/characterID/${characterId}/year/${year}/month/${month}/page/${page}/`;
    const pageData = await fetchJson(url, {
      headers: ZKILL_REQUEST_HEADERS
    });

    if (!Array.isArray(pageData) || pageData.length === 0) break;
    allKills.push(...pageData);
    if (pageData.length < 200) break;
  }

  const seen = new Set();
  return allKills.filter(kill => {
    const key = String(kill.killmail_id || '') + ':' + String(kill.zkb && kill.zkb.hash ? kill.zkb.hash : '');
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}


// zKill's stats document has a per-month kill count (`months`, keyed YYYYMM).
// A month with no activity is left out, so a missing month means 0 kills.
// Returns Map(monthKey -> kill count). Throws if the response does not
// clearly belong to this character, so callers fall back to fetching months.
async function fetchCharacterMonthlyKillCounts(characterId) {
  const safeId = Number(characterId) || 0;
  // The bare /stats/characterID/{id}/ URL answers with a 302 to this URL, and
  // that redirect has no CORS headers, so request the final URL directly.
  const url = `${ZKILL_API_BASE}/stats/characterID/${safeId}/kills/`;
  const data = await fetchJson(url, { headers: ZKILL_REQUEST_HEADERS });
  const responseId = Number(data?.id ?? data?.info?.id);
  if (!data || typeof data !== 'object' || responseId !== safeId) {
    throw new Error(`zKillboard stats did not match character ${safeId}`);
  }

  const months = (data.months && typeof data.months === 'object') ? data.months : null;
  if (!months && Number(data.shipsDestroyed) > 0) {
    throw new Error(`zKillboard stats for character ${safeId} has kills but no month breakdown`);
  }

  const counts = new Map();
  for (const bucket of Object.values(months || {})) {
    const year = Number(bucket?.year);
    const month = Number(bucket?.month);
    if (!year || !month) continue;
    counts.set(getMonthKey(year, month), Number(bucket.shipsDestroyed) || 0);
  }
  return counts;
}


// One request per corp/alliance: their kills over ENTITY_WINDOW_SECONDS.
// zKill returns at most one page (200), so a full page means "200+".
async function fetchEntityRecentKills(entityType, entityId) {
  const config = getEntityTypeConfig(entityType);
  const safeId = Number(entityId) || 0;
  if (!config || !safeId) return [];

  const url = `${ZKILL_API_BASE}/kills/${config.apiModifier}/${safeId}/pastSeconds/${ENTITY_WINDOW_SECONDS}/`;
  const data = await fetchJson(url, { headers: ZKILL_REQUEST_HEADERS });
  return Array.isArray(data) ? data : [];
}

// Reduce raw zKill killmail data into counts for each supported space bucket.

async function summarizeKillsForMonth(kills) {
  const counts = makeEmptyCounts();

  for (const kill of kills) {
    const labels = Array.isArray(kill?.zkb?.labels) ? kill.zkb.labels : [];
    const isGanked = labels.includes('ganked');
    const categoryId = getKillCategoryId(kill);
    const isStructure = categoryId === STRUCTURE_CATEGORY_ID;
    const isDeployable = categoryId === DEPLOYABLE_CATEGORY_ID;
    const isPadding = hasKillLabel(kill, 'padding');
    const spaceFlags = classifyKillSpace(kill);
    const killTime = kill.killmail_time || null;

    for (const [, key] of SPACE_ORDER) {
      if (spaceFlags[key]) {
        counts[key].kills += 1;
        if (isGanked) counts[key].ganks += 1;
        if (isStructure) counts[key].structures += 1;
        if (isDeployable) counts[key].deployables += 1;
        if (isPadding) counts[key].padding += 1;
        if (isPadding && isGanked) counts[key].paddingGanks += 1;

        if (killTime) {
          const existing = counts[key].lastKillAt;
          if (!existing || new Date(killTime).getTime() > new Date(existing).getTime()) {
            counts[key].lastKillAt = killTime;
          }
        }
      }
    }
  }

  return counts;
}


function ensurePilotCacheEntry(pilot) {
  const cacheKey = buildPilotCacheKey(pilot.name);
  let entry = pilotSummaryCache.get(cacheKey);

  if (!entry) {
    entry = {
      cachedAt: Date.now(),
      name: pilot.name,
      characterId: pilot.characterId || null,
      zkillUrl: pilot.characterId ? `https://zkillboard.com/character/${pilot.characterId}/` : '#',
      corpId: null,
      corpName: '',
      allianceId: null,
      allianceName: '',
      months: {}
    };
    pilotSummaryCache.set(cacheKey, entry);
  } else {
    entry.cachedAt = Date.now();
    entry.name = pilot.name;
    entry.characterId = pilot.characterId || entry.characterId || null;
    entry.zkillUrl = entry.characterId ? `https://zkillboard.com/character/${entry.characterId}/` : '#';
    entry.corpId = entry.corpId || null;
    entry.corpName = entry.corpName || '';
    entry.allianceId = entry.allianceId || null;
    entry.allianceName = entry.allianceName || '';
  }

  touchPilotCacheEntry(cacheKey);
  evictOldestPilotCacheEntries();
  saveCacheToLocalStorage();
  return entry;
}


function ensureEntityCacheEntry(entityType, entityId) {
  const cacheKey = buildEntityCacheKey(entityType, entityId);
  let entry = entitySummaryCache.get(cacheKey);

  if (!entry) {
    entry = {
      cachedAt: Date.now(),
      entityType: String(entityType || '').toLowerCase(),
      entityId: Number(entityId) || null,
      zkillUrl: getEntityZkillUrl(entityType, entityId),
      recent: null,
      recentCapped: false,
      failedAt: null,
      pendingPromise: null
    };
    entitySummaryCache.set(cacheKey, entry);
  } else {
    entry.cachedAt = Date.now();
    entry.entityType = String(entityType || '').toLowerCase();
    entry.entityId = Number(entityId) || entry.entityId || null;
    entry.zkillUrl = getEntityZkillUrl(entityType, entityId);
  }

  return entry;
}


async function ensurePilotProfileCached(entry) {
  if (!entry?.characterId) return entry;
  if (entry.corpId || entry.corpName || entry.allianceId || entry.allianceName) return entry;

  const characterInfo = await getCharacterInfo(entry.characterId);
  if (characterInfo) {
    entry.corpId = Number(characterInfo.corporation_id) || null;
    entry.allianceId = Number(characterInfo.alliance_id) || null;
    const entityNames = await resolveEntityNamesById([entry.corpId, entry.allianceId]);
    entry.corpName = entityNames.get(entry.corpId) || '';
    entry.allianceName = entityNames.get(entry.allianceId) || '';
    entry.cachedAt = Date.now();
    saveCacheToLocalStorage();
  }

  return entry;
}


// Fill corp/alliance for every pilot up front: one affiliation call plus one
// names call, regardless of how many pilots are in local. Refreshed every scan
// because pilots change corp more often than they change names.
async function ensurePilotProfilesCached(pilots) {
  const entries = (pilots || [])
    .filter(pilot => pilot && pilot.characterId)
    .map(pilot => ensurePilotCacheEntry(pilot));
  if (!entries.length) return entries;

  const affiliations = await resolveAffiliations(entries.map(entry => entry.characterId));
  const entityIds = [];
  for (const affiliation of affiliations.values()) {
    entityIds.push(affiliation.corpId, affiliation.allianceId);
  }
  const entityNames = await resolveEntityNamesById(entityIds);

  for (const entry of entries) {
    const affiliation = affiliations.get(Number(entry.characterId));
    if (!affiliation) continue;
    entry.corpId = affiliation.corpId;
    entry.allianceId = affiliation.allianceId;
    entry.corpName = entityNames.get(affiliation.corpId) || '';
    entry.allianceName = entityNames.get(affiliation.allianceId) || '';
    entry.cachedAt = Date.now();
  }

  saveCacheToLocalStorage();
  return entries;
}


function getEntitySummaryEntry(entityType, entityId) {
  if (!entityType || !entityId) return null;
  const cacheKey = buildEntityCacheKey(entityType, entityId);
  const entry = entitySummaryCache.get(cacheKey);
  if (!entry) return null;
  const cacheExpired = !entry.cachedAt || (Date.now() - entry.cachedAt) > CACHE_TTL_MS;
  if (cacheExpired) {
    entitySummaryCache.delete(cacheKey);
    return null;
  }
  return entry;
}


function isEntitySummaryPending(entityType, entityId) {
  const entry = getEntitySummaryEntry(entityType, entityId);
  return Boolean(entry && entry.pendingPromise);
}


function entityNeedsFetch(entityType, entityId) {
  if (!entityType || !entityId) return false;
  const entry = getEntitySummaryEntry(entityType, entityId);
  if (!entry) return true;
  if (entry.pendingPromise) return true;
  if (entry.recent) return false;
  return !entry.failedAt || (Date.now() - entry.failedAt) > ENTITY_RETRY_COOLDOWN_MS;
}


async function ensureEntityRecentCached(entityType, entityId, entityLabel = '') {
  const cacheKey = buildEntityCacheKey(entityType, entityId);
  const existing = entitySummaryCache.get(cacheKey);
  const cacheExpired = !existing || !existing.cachedAt || (Date.now() - existing.cachedAt) > CACHE_TTL_MS;

  if (cacheExpired && existing) entitySummaryCache.delete(cacheKey);

  const entry = ensureEntityCacheEntry(entityType, entityId);
  if (!entry.entityId) return entry;
  if (entry.pendingPromise) {
    await entry.pendingPromise;
    return entry;
  }

  if (entry.recent) return entry;

  const queuedPromise = entityScanQueue.then(async () => {
    const label = entityLabel || `${entry.entityType} ${entry.entityId}`;
    setStatus(`Scanning ${label} on zKill (${ENTITY_WINDOW_LABEL})...`);
    try {
      const kills = await fetchEntityRecentKills(entry.entityType, entry.entityId);
      entry.recent = await summarizeKillsForMonth(kills);
      // zKill sometimes returns a few under 200 on a full page (recent kills
      // are withheld), so treat a nearly full page as capped too.
      entry.recentCapped = kills.length >= ZKILL_PAGE_SIZE - 10;
      entry.failedAt = null;
      entry.cachedAt = Date.now();
      saveCacheToLocalStorage();
    } catch (error) {
      entry.failedAt = Date.now();
      console.warn(`zKill lookup failed for ${label}.`, error);
    }
  });

  entityScanQueue = queuedPromise.catch(() => {});
  entry.pendingPromise = queuedPromise;

  try {
    await queuedPromise;
  } finally {
    if (entry.pendingPromise === queuedPromise) entry.pendingPromise = null;
  }

  return entry;
}

// Per-month fetch times live in entry.monthMeta. Entries without it (older
// caches, shared links) count as never fetched, so a scan refreshes them.
function getPilotMonthMeta(entry, monthKey) {
  return entry?.monthMeta?.[monthKey] || { fetchedAt: 0, verifiedAt: 0, statsKills: null };
}


function storePilotMonth(entry, monthKey, counts, statsKills = null) {
  const now = Date.now();
  entry.months[monthKey] = counts;
  if (!entry.monthMeta) entry.monthMeta = {};
  entry.monthMeta[monthKey] = {
    fetchedAt: now,
    verifiedAt: now,
    statsKills: Number.isFinite(statsKills) ? statsKills : null
  };
  entry.cachedAt = now;
}


// A month that failed to load is dropped, so the row reports missing data
// instead of showing an out-of-date count, and the next scan retries it.
function forgetPilotMonth(entry, monthKey) {
  delete entry.months[monthKey];
  if (entry.monthMeta) delete entry.monthMeta[monthKey];
}


// True if the cache-only view and share links may use this entry. Entries
// with a stale current month are hidden until the next scan refreshes them.
// Entries without per-month times (shared links, older caches) fall back to
// the entry's own cachedAt.
function isPilotEntryCurrent(entry) {
  if (!entry) return false;
  const currentKey = getNeededMonths(0)[0].monthKey;
  const meta = entry.monthMeta?.[currentKey];
  const fetchedAt = meta ? meta.fetchedAt : entry.cachedAt;
  return Boolean(fetchedAt) && (Date.now() - fetchedAt) <= CACHE_TTL_MS;
}


function monthEndedRecently(monthInfo, now) {
  const monthEnd = Date.UTC(monthInfo.year, monthInfo.month, 1);
  return (now - monthEnd) < STATS_LAG_GUARD_MS;
}


async function fetchAndStorePilotMonth(entry, monthInfo, statsKills = null) {
  try {
    const kills = await fetchCharacterKillsForMonth(entry.characterId, monthInfo.year, monthInfo.month, 1);
    storePilotMonth(entry, monthInfo.monthKey, await summarizeKillsForMonth(kills), statsKills);
    saveCacheToLocalStorage();
    return true;
  } catch (error) {
    forgetPilotMonth(entry, monthInfo.monthKey);
    entry.zkillUnavailable = true;
    console.warn(`zKill lookup failed for ${entry.name} (${monthInfo.monthKey}).`, error);
    return false;
  }
}


// Phase 1 of a scan: the current month, which is always downloaded once it is
// older than CACHE_TTL_MS. zKill's stats can lag behind new kills, so the
// current month never relies on them.
async function ensurePilotCurrentMonthCached(pilot, pilotCounts) {
  const entry = ensurePilotCacheEntry(pilot);
  const result = { entry, fetched: 0 };
  entry.zkillUnavailable = false;
  if (!entry.characterId) return result;

  const current = getNeededMonths(0)[0];
  const meta = getPilotMonthMeta(entry, current.monthKey);
  if (entry.months[current.monthKey] && (Date.now() - meta.fetchedAt) <= CACHE_TTL_MS) return result;

  setStatus(`Pilot ${pilotCounts} • Pulling zKill for ${entry.name} (current month)... pacing requests to about ${ZKILL_REQUESTS_PER_MINUTE} per minute.`);
  if (await fetchAndStorePilotMonth(entry, current)) result.fetched = 1;
  return result;
}


// Phase 2 of a scan: past months. One stats request tells us which past months
// have kills. Months with 0 kills are stored as empty without downloading
// them, and a cached month is downloaded again only if its kill count changed
// or it is older than PAST_MONTH_TTL_MS (unless it is still empty). A month
// that ended within STATS_LAG_GUARD_MS never relies on stats. If stats fails,
// every month that needed checking is downloaded, as before.
async function ensurePilotPastMonthsCached(entry, monthsBack, pilotCounts, isCancelled = () => false) {
  const result = { fetched: 0, skipped: 0 };
  if (!entry?.characterId) return result;

  const now = Date.now();
  const toCheck = [];
  const toFetch = [];
  for (const monthInfo of getNeededMonths(monthsBack).slice(1)) {
    const cached = entry.months[monthInfo.monthKey];
    const meta = getPilotMonthMeta(entry, monthInfo.monthKey);
    if (cached && (now - Math.max(meta.fetchedAt, meta.verifiedAt || 0)) <= CACHE_TTL_MS) continue;
    if (monthEndedRecently(monthInfo, now)) toFetch.push(monthInfo);
    else toCheck.push(monthInfo);
  }
  if (!toCheck.length && !toFetch.length) return result;

  let statsCounts = null;
  if (toCheck.length) {
    if (isCancelled()) return result;
    setStatus(`Pilot ${pilotCounts} • Checking zKill history for ${entry.name}...`);
    try {
      statsCounts = await fetchCharacterMonthlyKillCounts(entry.characterId);
    } catch (error) {
      console.warn(`zKill stats lookup failed for ${entry.name}; fetching each month instead.`, error);
    }
  }

  for (const monthInfo of toCheck) {
    if (!statsCounts) {
      toFetch.push(monthInfo);
      continue;
    }
    const statsKills = statsCounts.get(monthInfo.monthKey) || 0;
    const cached = entry.months[monthInfo.monthKey];
    const meta = getPilotMonthMeta(entry, monthInfo.monthKey);
    const cachedEmpty = Boolean(cached) && Number(cached.all?.kills || 0) === 0;
    const expired = Boolean(cached) && (now - meta.fetchedAt) > PAST_MONTH_TTL_MS;
    if (statsKills === 0 && (!cached || cachedEmpty)) {
      storePilotMonth(entry, monthInfo.monthKey, makeEmptyCounts(), 0);
      result.skipped += 1;
    } else if (cached && !expired && meta.statsKills === statsKills) {
      meta.verifiedAt = now;
      result.skipped += 1;
    } else {
      toFetch.push(monthInfo);
    }
  }
  if (result.skipped) saveCacheToLocalStorage();

  for (let i = 0; i < toFetch.length; i++) {
    if (isCancelled()) return result;
    const monthInfo = toFetch[i];
    const statsKills = statsCounts ? (statsCounts.get(monthInfo.monthKey) || 0) : null;
    setStatus(`Pilot ${pilotCounts} • Pulling zKill for ${entry.name} (${monthInfo.monthKey}, ${i + 1}/${toFetch.length} older month(s) needed)...`);
    if (await fetchAndStorePilotMonth(entry, monthInfo, statsKills)) result.fetched += 1;
  }

  touchPilotCacheEntry(buildPilotCacheKey(entry.name));
  return result;
}


function getCountsForMonths(entry, monthsBack, spaceFilter, options = {}) {
  const buckets = getNeededMonths(monthsBack).map(monthInfo => entry.months?.[monthInfo.monthKey]);
  return sumSpaceBuckets(buckets, spaceFilter, options);
}


function getEntityRecentCounts(entry, spaceFilter, options = {}) {
  if (!entry || !entry.recent) return null;
  const totals = sumSpaceBuckets([entry.recent], spaceFilter, options);
  totals.capped = Boolean(entry.recentCapped);
  return totals;
}


// zKill returns at most one 200-kill page per request, so a full page is "N+".
function formatEntityKillCount(counts) {
  return `${Number(counts?.kills || 0)}${counts?.capped ? '+' : ''}`;
}


function sumSpaceBuckets(monthCountsList, spaceFilter, options = {}) {
  const totals = { kills: 0, ganks: 0, structures: 0, deployables: 0, padding: 0, paddingGanks: 0, excludedKills: 0, lastKillAt: null };
  const includeStructures = options.includeStructures !== false;
  const includeDeployables = options.includeDeployables !== false;
  const includePadding = options.includePadding !== false;

  for (const monthCounts of monthCountsList) {
    if (!monthCounts) continue;
    const bucket = monthCounts[spaceFilter] || { kills: 0, ganks: 0, structures: 0, deployables: 0, padding: 0, paddingGanks: 0 };
    const structures = Number(bucket.structures || 0);
    const deployables = Number(bucket.deployables || 0);
    const padding = Number(bucket.padding || 0);
    const paddingGanks = Number(bucket.paddingGanks || 0);
    const excludedStructures = includeStructures ? 0 : structures;
    const excludedDeployables = includeDeployables ? 0 : deployables;
    const excludedPadding = includePadding ? 0 : padding;
    const excludedPaddingGanks = includePadding ? 0 : paddingGanks;

    totals.kills += Math.max(0, Number(bucket.kills || 0) - excludedStructures - excludedDeployables - excludedPadding);
    totals.ganks += Math.max(0, Number(bucket.ganks || 0) - excludedPaddingGanks);
    totals.structures += structures;
    totals.deployables += deployables;
    totals.padding += padding;
    totals.paddingGanks += paddingGanks;
    totals.excludedKills += excludedStructures + excludedDeployables + excludedPadding;
    if (bucket.lastKillAt) {
      if (!totals.lastKillAt || new Date(bucket.lastKillAt).getTime() > new Date(totals.lastKillAt).getTime()) {
        totals.lastKillAt = bucket.lastKillAt;
      }
    }
  }

  return totals;
}

// Convert cached raw counts into the UI-friendly row model used by rendering and sharing.

function summarizePilotFromCache(entry, monthsBack, thresholds, spaceFilter, options = {}, context = {}) {
  const counts = getCountsForMonths(entry, monthsBack, spaceFilter, options);
  const corpEntityEntry = entry.corpId ? getEntitySummaryEntry('corporation', entry.corpId) : null;
  const allianceEntityEntry = entry.allianceId ? getEntitySummaryEntry('alliance', entry.allianceId) : null;
  const corpEntityCounts = (corpEntityEntry && !corpEntityEntry.pendingPromise)
    ? getEntityRecentCounts(corpEntityEntry, spaceFilter, options)
    : null;
  const allianceEntityCounts = (allianceEntityEntry && !allianceEntityEntry.pendingPromise)
    ? getEntityRecentCounts(allianceEntityEntry, spaceFilter, options)
    : null;
  const includeStructures = options.includeStructures !== false;
  const includeDeployables = options.includeDeployables !== false;
  const includePadding = options.includePadding !== false;
  const activity = getActivityBadge(counts.lastKillAt, counts.kills > 0 || counts.ganks > 0);
  const recencyWeight = getRecencyWeight(counts.lastKillAt);
  const weightedThreatScore = (counts.kills + (counts.ganks * 2)) + recencyWeight;

  let threat = 'low';
  let notes = `No recent kill activity in selected month range (${spaceFilter}).`;

  if (counts.kills >= thresholds.highThreatKills || counts.ganks >= thresholds.highThreatGanks) {
    threat = 'high';
    notes = counts.ganks >= thresholds.highThreatGanks
      ? `Recent gank activity stands out in ${spaceFilter}.`
      : `High recent PvP kill count in ${spaceFilter}.`;
  } else if (weightedThreatScore > 0) {
    threat = 'warning';
    notes = counts.ganks > 0
      ? `Recent activity detected in ${spaceFilter}, but below the high-threat threshold.`
      : `Recent kills detected in ${spaceFilter}, but below the high-threat threshold.`;
  }

  const filteredBits = [];
  if (!includeStructures && counts.structures > 0) {
    filteredBits.push(`${counts.structures} structure kill${counts.structures === 1 ? '' : 's'}`);
  }
  if (!includeDeployables && counts.deployables > 0) {
    filteredBits.push(`${counts.deployables} deployable kill${counts.deployables === 1 ? '' : 's'}`);
  }
  if (!includePadding && counts.padding > 0) {
    filteredBits.push(`${counts.padding} padding kill${counts.padding === 1 ? '' : 's'}`);
  }
  if (filteredBits.length) {
    notes += ` Filtered out ${filteredBits.join(' and ')}.`;
  }

  const groupSignals = [];
  const corpGroupCount = entry.corpId ? Number(context.corpCounts?.get(entry.corpId) || 0) : 0;
  const allianceGroupCount = entry.allianceId ? Number(context.allianceCounts?.get(entry.allianceId) || 0) : 0;
  const fleetSignals = Array.isArray(context.fleetSignals) ? context.fleetSignals : [];
  const fleetSignal = fleetSignals.find(signal => signal.memberIds?.includes(entry.characterId));

  if (corpGroupCount >= 2 && entry.corpName) {
    groupSignals.push(`${corpGroupCount} pilots share corporation ${entry.corpName}.`);
  } else if (allianceGroupCount >= 3 && entry.allianceName) {
    groupSignals.push(`${allianceGroupCount} pilots share alliance ${entry.allianceName}.`);
  }
  if (fleetSignal) {
    groupSignals.push(fleetSignal.label);
  }
  if (corpEntityCounts && entry.corpName) {
    groupSignals.push(`Corporation zKill activity (${ENTITY_WINDOW_LABEL}): ${formatEntityKillCount(corpEntityCounts)} filtered kill${corpEntityCounts.kills === 1 ? '' : 's'} and ${corpEntityCounts.ganks} gank${corpEntityCounts.ganks === 1 ? '' : 's'} in ${spaceFilter}.`);
  }
  if (allianceEntityCounts && entry.allianceName) {
    groupSignals.push(`Alliance zKill activity (${ENTITY_WINDOW_LABEL}): ${formatEntityKillCount(allianceEntityCounts)} filtered kill${allianceEntityCounts.kills === 1 ? '' : 's'} and ${allianceEntityCounts.ganks} gank${allianceEntityCounts.ganks === 1 ? '' : 's'} in ${spaceFilter}.`);
  }

  // Convert existing threshold-based threat logic into a 0-100 score.
  // Kills = 45 points, ganks = 40 points, recency = 15 points.
  const killThreshold = Math.max(1, Number(thresholds.highThreatKills) || 1);
  const gankThreshold = Math.max(0, Number(thresholds.highThreatGanks) || 0);

  const killProgress = Math.min(counts.kills / killThreshold, 1);
  const gankProgress = gankThreshold > 0
    ? Math.min(counts.ganks / gankThreshold, 1)
    : (counts.ganks > 0 ? 1 : 0);
  const recencyProgress = Math.min(Math.max(recencyWeight / 3, 0), 1);

  const threatPercent = Math.max(0, Math.min(
    Math.round((killProgress * 45) + (gankProgress * 40) + (recencyProgress * 15)),
    100
  ));

  const threatExplanation = buildThreatExplanation(
    entry,
    counts,
    thresholds,
    spaceFilter,
    options,
    `Threat score: ${threatPercent}/100.`,
    entry.corpName,
    entry.allianceName,
    groupSignals
  );

  const externalIntelBits = [];
  if (corpEntityCounts && entry.corpName) {
    externalIntelBits.push(`Corp activity (${ENTITY_WINDOW_LABEL}) ${formatEntityKillCount(corpEntityCounts)}/${corpEntityCounts.ganks}`);
  }
  if (allianceEntityCounts && entry.allianceName) {
    externalIntelBits.push(`Alliance activity (${ENTITY_WINDOW_LABEL}) ${formatEntityKillCount(allianceEntityCounts)}/${allianceEntityCounts.ganks}`);
  }

  const entityIntelPending = (
    (entry.corpId && !corpEntityEntry) ||
    (entry.allianceId && !allianceEntityEntry) ||
    isEntitySummaryPending('corporation', entry.corpId) ||
    isEntitySummaryPending('alliance', entry.allianceId)
  );

  if (externalIntelBits.length) {
    notes += ` ${externalIntelBits.join('. ')}.`;
  }

  const zkillUnavailable = Boolean(entry.characterId && entry.zkillUnavailable);
  if (zkillUnavailable) {
    notes = 'zKillboard data was unavailable for this pilot. Scan again to retry.';
  }

  return {
    name: entry.name,
    found: Boolean(entry.characterId),
    zkillUnavailable,
    characterId: entry.characterId,
    kills: counts.kills,
    gankCount: counts.ganks,
    zkillUrl: entry.zkillUrl || '#',
    threat: (zkillUnavailable || !entry.characterId) ? 'unknown' : threat,
    threatPercent: (zkillUnavailable || !entry.characterId) ? 0 : threatPercent,
    notes: entry.characterId ? notes : 'Character name could not be resolved in ESI.',
    activityLabel: activity.label,
    activityTone: activity.tone,
    lastKillAt: counts.lastKillAt,
    corpName: entry.corpName || '',
    corpId: entry.corpId || null,
    corpZkillUrl: entry.corpId ? getEntityZkillUrl('corporation', entry.corpId) : '#',
    corpActivity: corpEntityCounts ? {
      kills: corpEntityCounts.kills,
      ganks: corpEntityCounts.ganks,
      capped: corpEntityCounts.capped
    } : null,
    allianceName: entry.allianceName || '',
    allianceId: entry.allianceId || null,
    allianceZkillUrl: entry.allianceId ? getEntityZkillUrl('alliance', entry.allianceId) : '#',
    allianceActivity: allianceEntityCounts ? {
      kills: allianceEntityCounts.kills,
      ganks: allianceEntityCounts.ganks,
      capped: allianceEntityCounts.capped
    } : null,
    corpGroupCount,
    allianceGroupCount,
    fleetSignal: fleetSignal ? fleetSignal.shortLabel : '',
    threatExplanation,
    entityIntelPending
  };
}


function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

