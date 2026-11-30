import { fetchAllScores, fetchSomeScores, getScoresPerTrait, getScoresPerCategory, fetchTraits, getPgsTxt } from "../sdk/pgsSdk.js";
import localforage from "localforage";
import { NOTEBOOKS } from "./notebookLinks.js";

// Persistent reference to the PGS selection status bar so it can be relocated
// below the search box on every re-render (innerHTML resets would detach it).
let _pgsStickyBar = null;
// Same for the PGS cache tools, which sit in the table's button row.
let _pgsCacheControls = null;
let _pgsCacheInfo = null;

/*
 Module: displayScores.js
 Purpose: fetch PGS Catalog scores (prefer per-trait), normalize common
					SDK shapes, and render a paginated table of score entries.

 Data shapes handled:
 - `data.scoresPerTrait` may be an object-of-objects whose values are:
	 - arrays (direct lists),
	 - objects with `.scores` or `.items` arrays,
	 - wrapper objects with `.score` containing a single score or array.

 The code below builds a `traitScoresMap` keyed by trait name where each
 value is an array of plain score objects, then flattens and filters by
 `variants_number` before rendering.
*/

const pgsLoadingStatusEl = document.getElementById("pgsLoadingStatus");
const pgsProgressBar = document.getElementById("pgsProgressBar");

function setPgsLoadingStatus(message, isError = false, progress = 0) {
	if (pgsLoadingStatusEl) {
		pgsLoadingStatusEl.textContent = message;
		pgsLoadingStatusEl.classList.toggle("text-danger", isError);
		pgsLoadingStatusEl.classList.toggle("text-muted", !isError);
	}
	if (pgsProgressBar) {
		pgsProgressBar.style.width = `${progress}%`;
	}
	// The status now lives inside the #scoresDiv spinner block: stop the
	// spinner on failure so the error message isn't shown under an
	// endlessly animating loader.
	if (isError) {
		document.querySelector("#scoresDiv .spinner-border")?.classList.add("d-none");
	}
}

let data = { scoresPerTrait: {} };
let data2 = { scoresPerCategory: {} };

// Total distinct scoring files available in the PGS Catalog. Sourced from the
// cached all-score summary ("PGS_Catalog:all-score-summary") via fetchAllScores();
// falls back to the trait+category union count below if the summary is unavailable.
let totalAvailableScores = 0;


/**
 * Describe where an SDK loader sourced its data based on its `source` field.
 * @param {string|undefined} source - "cache", "cache-example", or "live".
 * @returns {string} Human-readable source description.
 */
function describePgsSource(source) {
	switch (source) {
		case "cache":
			return "from cache";
		case "cache-example":
			return "from cache (API unavailable)";
		case "live":
			return "from API and stored";
		default:
			return source ? `(${source})` : "";
	}
}

// TODO combine all 3 steps below in pgs sdk!
try {
	// fetchTraits() must run first — it populates the pgs:trait-summary cache
	// that getScoresPerTrait() and getScoresPerCategory() depend on.
	setPgsLoadingStatus("Step 1/3 - Loading trait summary cache...", false, 10);
	const traitsResult = await fetchTraits();

	// fetchAllScores() must run second — it populates pgs:all-score-summary cache.
	setPgsLoadingStatus("Step 2/3 - Loading all-score summary cache...", false, 40);
	const allScoresResult = await fetchAllScores();

	setPgsLoadingStatus("Step 3/3 - Loading scores per trait and category...", false, 70);
	const [scoresPerTrait, scoresPerCategory] = await Promise.all([
		getScoresPerTrait(),
		getScoresPerCategory(),
	]);

	data = scoresPerTrait ?? { scoresPerTrait: {} };
	data2 = scoresPerCategory ?? { scoresPerCategory: {} };

	// Total scores available comes from the cached all-score summary.
	totalAvailableScores = allScoresResult?.summary?.totalScores ?? allScoresResult?.scores?.length ?? 0;

	const traitsSrc = describePgsSource(traitsResult?.source);
	const scoresSrc = describePgsSource(allScoresResult?.source);
	console.log(`displayScores.js: PGS data loaded — traits ${traitsSrc}, scores ${scoresSrc}`);
	setPgsLoadingStatus(
		`PGS data loaded successfully. Traits ${traitsSrc}; scores ${scoresSrc}.`,
		false,
		100
	);
} catch (error) {
	console.error("displayScores.js: failed to load/cache PGS scores", error);
	setPgsLoadingStatus(`Failed to load PGS scores: ${error.message}`, true, 0);
}

// --- PGS scoring file cache tools -------------------------------------------
// Scoring .txt files fetched via getPgsTxt() are cached in LocalForage under the
// "PGS_Catalog:id-" prefix (older builds used "pgs:id-PGS"). These helpers report
// how many scoring files are cached and how much space they use, and clear them.
const PGS_TXT_KEY_PREFIXES = ["PGS_Catalog:id-", "pgs:id-PGS"];

/** True if a LocalForage key holds a cached PGS scoring file. */
function isPgsTxtKey(key) {
	return PGS_TXT_KEY_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** Strip the cache prefix to recover the bare PGS ID. */
function pgsIdFromKey(key) {
	return key.replace(/^(PGS_Catalog:id-|pgs:id-)/, "");
}

/** Rough byte size of a cached value (UTF-16 approximation). */
function estimateValueBytes(value) {
	try {
		if (value == null) return 0;
		const str = typeof value === "string" ? value : JSON.stringify(value);
		return str.length * 2;
	} catch {
		return 0;
	}
}

/** Human-readable byte size. */
function formatBytes(bytes) {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Count cached PGS scoring files and the space they use, and show it in #pgsCacheInfo.
 * @returns {Promise<{count:number,totalBytes:number,ids:string[]}|null>}
 */
async function showPgsCacheInfo() {
	const el = document.getElementById("pgsCacheInfo");
	try {
		const keys = await localforage.keys();
		const pgsKeys = keys.filter(isPgsTxtKey);
		let totalBytes = 0;
		const ids = [];
		for (const key of pgsKeys) {
			const value = await localforage.getItem(key);
			totalBytes += estimateValueBytes(value);
			ids.push(pgsIdFromKey(key));
		}
		ids.sort();
		const msg = pgsKeys.length === 0
			? "No PGS scoring files cached."
			: `${pgsKeys.length} PGS scoring file(s) cached · ${formatBytes(totalBytes)} · ${ids.join(", ")}`;
		if (el) el.textContent = msg;
		console.log("PGS scoring cache:", { count: pgsKeys.length, totalBytes, ids });
		return { count: pgsKeys.length, totalBytes, ids };
	} catch (err) {
		console.warn("showPgsCacheInfo error:", err);
		if (el) el.textContent = `Error reading PGS cache: ${err.message}`;
		return null;
	}
}
window.showPgsCacheInfo = showPgsCacheInfo;

/**
 * Clear all cached PGS scoring files and refresh the info line.
 * @returns {Promise<number>} Number of cache items removed.
 */
async function clearPgsTxtCache() {
	const el = document.getElementById("pgsCacheInfo");
	try {
		const keys = await localforage.keys();
		const pgsKeys = keys.filter(isPgsTxtKey);
		for (const key of pgsKeys) {
			await localforage.removeItem(key);
		}
		console.log(`Cleared ${pgsKeys.length} PGS scoring file cache item(s)`);
		if (el) el.textContent = `Cleared ${pgsKeys.length} PGS scoring file(s) from cache.`;
		return pgsKeys.length;
	} catch (err) {
		console.warn("clearPgsTxtCache error:", err);
		if (el) el.textContent = `Error clearing PGS cache: ${err.message}`;
		throw err;
	}
}
window.clearPgsTxtCache = clearPgsTxtCache;

// Dynamic variant filter state
let variantMin = 1;
let variantMax = 1000;
const ALL_VALUE = "__all_categories__";
const ROWS_PER_PAGE = 100;
const MAX_SELECTION = 10; // Max number of scores that can be selected at once for PRS calculation

// --- 23andMe chip overlap filter state (precomputed data/model_chip_overlap.csv) ---
// The report scores every candidate PGS model (≤1,000 variants) for how well its
// GRCh37 coordinates are covered by the v2–v5 23andMe core variant manifests. We map
// chip -> PGS ID -> { pct, matched, missing, weightPct } so the browse table can show
// a "chip %" column per array and filter on it.
const CHIPS = ["v2", "v3", "v4", "v5"];
const chipOverlapMaps = Object.fromEntries(CHIPS.map((c) => [c, new Map()]));
// Independent per-chip overlap filters (each optional); min is a percent (0..100).
const overlapFilters = Object.fromEntries(CHIPS.map((c) => [c, { enabled: false, min: 80 }]));

/** Parse CSV text (RFC 4180: quoted fields, "" escapes) into an array of row arrays. */
function parseCsvRows(text) {
	const rows = [];
	let row = [];
	let field = "";
	let inQuotes = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (inQuotes) {
			if (ch === '"') {
				if (text[i + 1] === '"') { field += '"'; i++; }
				else inQuotes = false;
			} else field += ch;
		} else if (ch === '"') inQuotes = true;
		else if (ch === ",") { row.push(field); field = ""; }
		else if (ch === "\n" || ch === "\r") {
			if (ch === "\r" && text[i + 1] === "\n") i++;
			row.push(field); field = "";
			if (row.length > 1 || row[0] !== "") rows.push(row);
			row = [];
		} else field += ch;
	}
	if (field !== "" || row.length) { row.push(field); rows.push(row); }
	return rows;
}

/** Number from a CSV cell, or null when blank / non-numeric. */
function csvNum(v) {
	if (v == null || String(v).trim() === "") return null;
	const n = Number(v);
	return Number.isFinite(n) ? n : null;
}

/** Fetch and index the precomputed v2–v5 chip-overlap report. */
async function loadOverlapData() {
	try {
		const res = await fetch("data/model_chip_overlap.csv");
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const [header, ...rows] = parseCsvRows(await res.text());
		const col = Object.fromEntries((header ?? []).map((h, i) => [h.trim(), i]));
		for (const r of rows) {
			const pgsId = r[col.pgsId];
			if (!pgsId) continue;
			for (const chip of CHIPS) {
				const pct = csvNum(r[col[`${chip}_overlapPercent`]]);
				if (pct == null) continue;
				chipOverlapMaps[chip].set(String(pgsId), {
					pct,
					matched: csvNum(r[col[`${chip}_matched`]]),
					missing: csvNum(r[col[`${chip}_missing`]]),
					weightPct: csvNum(r[col[`${chip}_weightCoveragePercent`]]),
				});
			}
		}
		window.chipOverlapMaps = chipOverlapMaps;
		// Re-render so the overlap columns populate now that the data is available.
		try { refreshCurrentView?.(); } catch (e) { /* view not ready yet */ }
	} catch (err) {
		console.warn("Could not load chip overlap data:", err);
	}
}
window._overlapDataReady = loadOverlapData();

// Module-level selected PGS IDs and scores (shared across renders)
const selectedPgsIds = new Set([]);
const selectedScoresMap = new Map(); // Map<id, scoreObject>

/** Get the currently selected PGS IDs. */
window.getSelectedPgsIds = () => Array.from(selectedPgsIds);

/** Get the currently selected scores with full metadata. */
window.getSelectedScores = () => Array.from(selectedScoresMap.values());

/** Clear all selected scores. */
window.clearSelectedScores = () => {
	selectedPgsIds.clear();
	selectedScoresMap.clear();
	updateGlobalSelectionCount();
	console.log("Cleared all selected scores");
	// Notify participants table of PGS selection change
	window.onPgsSelectionChange?.();
};

/** Update the global selection count display. */
function updateGlobalSelectionCount() {
	const count = selectedPgsIds.size;
	const atLimit = count >= MAX_SELECTION;

	// Prominent sticky bar: label + filled progress indicator (mirrors tab 1)
	const el = document.getElementById("globalSelectionCount");
	if (el) el.textContent = `${count} of ${MAX_SELECTION} models selected`;
	const bar = document.getElementById("pgsSelectionProgressBar");
	if (bar) {
		const pct = Math.min(100, Math.round((count / MAX_SELECTION) * 100));
		bar.style.width = `${pct}%`;
		bar.setAttribute("aria-valuenow", String(count));
		bar.classList.toggle("bg-success", !atLimit);
		bar.classList.toggle("bg-danger", atLimit);
	}
	const limitMsg = document.getElementById("pgsSelectionLimitMsg");
	if (limitMsg) limitMsg.style.display = atLimit ? "" : "none";

	// Show/hide the contextual "Fetch PGS Files" button
	const fetchPgsFilesBtn = document.getElementById("fetchPgsFilesBtn");
	if (fetchPgsFilesBtn) {
		fetchPgsFilesBtn.style.display = selectedPgsIds.size > 0 ? "" : "none";
		// Reset to the default label/colour whenever the selection changes. Skip while a
		// load is in flight so the spinner state is not clobbered (mirrors tab 1).
		if (!fetchPgsFilesBtn.disabled) {
			fetchPgsFilesBtn.classList.remove("btn-secondary", "btn-danger");
			fetchPgsFilesBtn.classList.add("btn-success");
			fetchPgsFilesBtn.innerHTML = "Fetch PGS Files";
			const fetchWrap = document.getElementById("fetchScoresProgressWrap");
			if (fetchWrap) fetchWrap.style.display = "none";
		}
	}

	// Also update PRS tab scores section (mirrors displayUsers.js behavior for prsUsersdiv/prsUsersAction)
	const prsScoresDiv = document.getElementById("prsScoresDiv");
	if (prsScoresDiv && selectedPgsIds.size > 0) {
		const scoreList = Array.from(selectedScoresMap.values())
			.map(s => s.id)
			.join(", ");
		prsScoresDiv.textContent = `${selectedPgsIds.size} model(s) selected: ${scoreList}`;
	}

	// Re-render the PRS tab's models table through its single render path, so the
	// selection here is merged with models loaded there instead of replacing them.
	window.renderPrsScoresTable?.();
}

/** Check if a score passes the current variant filter. */
function passesVariantFilter(score) {
	const v = Number(score?.variants_number ?? score?.score?.variants_number ?? 0);
	return Number.isFinite(v) && v >= variantMin && v <= variantMax;
}

/** Overlap percent (0..100) for a PGS id against a chip set, or null if unknown. */
function getOverlapPct(pgsId, chip) {
	const v = chipOverlapMaps[chip]?.get(String(pgsId ?? ""));
	return v == null ? null : v.pct;
}

/** Check if a score passes the current 23andMe chip-overlap filters (v2–v5 independent). */
function passesOverlapFilter(score) {
	const id = String(score?.id ?? score?.score?.id ?? "");
	for (const chip of CHIPS) {
		const f = overlapFilters[chip];
		if (!f.enabled) continue;
		const pct = getOverlapPct(id, chip);
		if (pct == null || pct < f.min) return false;
	}
	return true;
}

/** Combined predicate: variant range AND chip overlap. */
function passesFilters(score) {
	return passesVariantFilter(score) && passesOverlapFilter(score);
}
/**
 * Compare two score objects for stable sorting.
 * First compares the `trait_reported` string, then falls back to `id`.
 * @param {Object} a - First score object.
 * @param {Object} b - Second score object.
 * @returns {number} Negative if a < b, positive if a > b, zero if equal.
 */
function compareScores(a, b) {
	const traitA = (a?.trait_reported ?? "").toString();
	const traitB = (b?.trait_reported ?? "").toString();
	const traitCompare = traitA.localeCompare(traitB);
	if (traitCompare !== 0) return traitCompare;
	const idA = (a?.id ?? "").toString();
	const idB = (b?.id ?? "").toString();
	return idA.localeCompare(idB);
}

// CATEGORY SCORES -------------------------------------------
console.log((" CATEGORY SCORES --------------------------------"));
const categoryScoresMap = new Map(Object.entries(data2.scoresPerCategory ?? {}).map(([category, entry]) => {
	const scores = Array.isArray(entry?.scores)
		? entry.scores
		: Array.isArray(entry?.items)
		? entry.items
		: Array.isArray(entry)
		? entry
		: (entry?.score ? (Array.isArray(entry.score) ? entry.score : [entry.score]) : []);
	return [category, scores];
}));
const categories = Array.from(categoryScoresMap.keys()).sort((a, b) => a.localeCompare(b));

// Flatten values and expose category keys.
const allCategoryScoresRaw = Array.from(categoryScoresMap.values()).flat();

console.log(`displayScores.js: Loaded ${allCategoryScoresRaw.length} raw category scores across ${categoryScoresMap.size} categories`);
// Deduplicate by PGS ID (keep first occurrence)
const seenCategoryIds = new Set();
const allCategoryScores = allCategoryScoresRaw.filter((score) => {
	const id = score?.id ?? "";
	if (seenCategoryIds.has(id)) return false;
	seenCategoryIds.add(id);
	return true;
});
// console.log(`displayScores.js: Deduplicated category scores from ${allCategoryScoresRaw.length} to ${allCategoryScores.length}`,allCategoryScores.slice(0,10));
//console.log(`displayScores.js: Loaded ${allCategoryScores.length} PGS entries across ${categoryScoresMap.size} categories`,allCategoryScores);

/** Get category scores filtered by current variant range. */
function getFilteredCategoryScores() {
	return allCategoryScores.filter(passesFilters).sort(compareScores);
}

// TRAIT SCORES -------------------------------------------
console.log((" TRAIT SCORES --------------------------------"));
const traitScoresMap = new Map(Object.entries(data.scoresPerTrait ?? {}).map(([trait, entry]) => {
	const scores = Array.isArray(entry?.scores)
		? entry.scores
		: Array.isArray(entry?.items)
		? entry.items
		: Array.isArray(entry)
		? entry
		: (entry?.score ? (Array.isArray(entry.score) ? entry.score : [entry.score]) : []);
	return [trait, scores];
}));
const traits = Array.from(traitScoresMap.keys()).sort((a, b) => a.localeCompare(b));

// Flatten values and expose trait keys.
const allTraitScoresRaw = Array.from(traitScoresMap.values()).flat();

console.log(`displayScores.js: Loaded ${allTraitScoresRaw.length} raw trait scores across ${traitScoresMap.size} traits`);
// Deduplicate by PGS ID (keep first occurrence)
const seenTraitIds = new Set();
const allTraitScores = allTraitScoresRaw.filter((score) => {
	const id = score?.id ?? "";
	if (seenTraitIds.has(id)) return false;
	seenTraitIds.add(id);
	return true;
});
// console.log(`displayScores.js: Deduplicated trait scores from ${allTraitScoresRaw.length} to ${allTraitScores.length}`,allTraitScores.slice(0,10));
// console.log(`displayScores.js: Loaded ${allTraitScores.length} PGS entries across ${traits.length} traits`,allTraitScores);

// Example: if the cached all-score summary wasn't available, derive the total
// from the union of trait + category scores (deduplicated by PGS ID).
if (!totalAvailableScores) {
	const totalAvailableIds = new Set();
	[...allTraitScores, ...allCategoryScores].forEach((s) => {
		const id = s?.id ?? "";
		if (id) totalAvailableIds.add(id);
	});
	totalAvailableScores = totalAvailableIds.size;
}
console.log(`displayScores.js: ${totalAvailableScores} total scoring files available`);

/** Get trait scores filtered by current variant range. */
function getFilteredTraitScores() {
	return allTraitScores.filter(passesFilters).sort(compareScores);
}

// --- Separate Category + Trait filters --------------------------------------
// Map each category to the sorted list of distinct traits it contains, so the
// user can pick a category and then narrow to traits within that category.
const categoryTraitsMap = new Map();
for (const [cat, scores] of categoryScoresMap) {
	const set = new Set();
	(scores ?? []).forEach((s) => {
		const t = s?.trait_reported;
		if (t) set.add(String(t));
	});
	categoryTraitsMap.set(cat, Array.from(set).sort((a, b) => a.localeCompare(b)));
}

// Selection state for the category/trait filters.
const selectedCategories = new Set(); // checked category names (empty = all)
const selectedTraits = new Set(); // checked trait names within the category
let traitSearchQuery = ""; // free-text filter for the trait checkbox list

/** Base score list for the current category selection (before trait/variant filtering). */
function getCategoryBaseScores() {
	if (!selectedCategories.size) return allTraitScores;
	const seen = new Set();
	const out = [];
	for (const cat of selectedCategories) {
		for (const s of categoryScoresMap.get(cat) ?? []) {
			const id = s?.id ?? "";
			if (seen.has(id)) continue;
			seen.add(id);
			out.push(s);
		}
	}
	return out;
}

/** Compute the scores matching the current category + trait + variant selection. */
function getSelectionScores() {
	let scores = getCategoryBaseScores();
	if (selectedTraits.size) {
		scores = scores.filter((s) => selectedTraits.has(String(s?.trait_reported ?? "")));
	}
	const seen = new Set();
	return scores
		.filter(passesFilters)
		.filter((s) => {
			const id = s?.id ?? "";
			if (seen.has(id)) return false;
			seen.add(id);
			return true;
		})
		.sort(compareScores);
}

/** Render the score table for the current category/trait/variant selection. */
function renderPgsFromSelection() {
	const scores = getSelectionScores();
	const catLabel = selectedCategories.size
		? `${selectedCategories.size} categor${selectedCategories.size === 1 ? "y" : "ies"}`
		: "All categories";
	const traitLabel = selectedTraits.size ? ` · ${selectedTraits.size} trait(s)` : "";
	const title = `Model Scoring Files - ${scores.length} of ${totalAvailableScores}`;
	const key = sanitizeKey(`sel_${Array.from(selectedCategories).join("_")}_${Array.from(selectedTraits).join("_")}`) || "sel";
	renderPgsTable(scores, "scoresDiv", title, key);
	renderActiveFilterChips();
}

/** Render the category checkboxes with variant-filtered counts. */
function renderCategoryChecks() {
	const container = document.getElementById("pgsCategoryChecks");
	if (!container) return;

	if (!categories.length) {
		container.innerHTML = `<div class="small text-muted p-1">No categories found.</div>`;
		return;
	}

	container.innerHTML = categories
		.map((cat) => {
			const count = (categoryScoresMap.get(cat) ?? []).filter(passesFilters).length;
			const checked = selectedCategories.has(cat) ? "checked" : "";
			return (
				`<label class="filter-chip"><input type="checkbox" value="${escapeHtml(cat)}" ${checked}/>` +
				`<span class="filter-chip-label" title="${escapeHtml(cat)}">${escapeHtml(cat)}</span>` +
				`<span class="filter-chip-count">${count}</span></label>`
			);
		})
		.join("");

	container.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
		cb.addEventListener("change", () => {
			if (cb.checked) selectedCategories.add(cb.value);
			else selectedCategories.delete(cb.value);
			pruneSelectedTraits();
			renderTraitChecks();
			renderPgsFromSelection();
		});
	});
}

/** Drop any checked traits that are no longer present in the current category base. */
function pruneSelectedTraits() {
	if (!selectedTraits.size) return;
	const available = new Set(
		getCategoryBaseScores().map((s) => String(s?.trait_reported ?? "")).filter(Boolean)
	);
	for (const t of Array.from(selectedTraits)) {
		if (!available.has(t)) selectedTraits.delete(t);
	}
}

/** Render the trait checkboxes for the current category (or all categories). */
function renderTraitChecks() {
	const container = document.getElementById("pgsTraitChecks");
	if (!container) return;

	// Count scores per trait (by trait_reported) within the current base + variant range.
	// Base is the whole catalog when no category is selected, else the category's scores.
	const counts = new Map();
	getCategoryBaseScores()
		.filter(passesFilters)
		.forEach((s) => {
			const t = String(s?.trait_reported ?? "");
			if (t) counts.set(t, (counts.get(t) ?? 0) + 1);
		});

	let universe = Array.from(counts.keys()).sort((a, b) => a.localeCompare(b));
	const total = universe.length;

	// Optional free-text search to keep the (large) trait list findable.
	const q = traitSearchQuery.trim().toLowerCase();
	if (q) universe = universe.filter((t) => t.toLowerCase().includes(q));

	if (!total) {
		container.innerHTML = `<div class="small text-muted p-1">No traits within the variant range.</div>`;
		return;
	}
	if (!universe.length) {
		container.innerHTML = `<div class="small text-muted p-1">No traits match “${escapeHtml(traitSearchQuery)}”.</div>`;
		return;
	}

	container.innerHTML = universe
		.map((t) => {
			const checked = selectedTraits.has(t) ? "checked" : "";
			return (
				`<label class="filter-chip"><input type="checkbox" value="${escapeHtml(t)}" ${checked}/>` +
				`<span class="filter-chip-label" title="${escapeHtml(t)}">${escapeHtml(t)}</span>` +
				`<span class="filter-chip-count">${counts.get(t) ?? 0}</span></label>`
			);
		})
		.join("");

	container.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
		cb.addEventListener("change", () => {
			if (cb.checked) selectedTraits.add(cb.value);
			else selectedTraits.delete(cb.value);
			renderPgsFromSelection();
		});
	});
}


/**
 * Escape a string for safe insertion into HTML.
 * Replaces special characters with their HTML entities.
 * @param {any} value - Value to escape; will be coerced to string.
 * @returns {string} Escaped string safe for HTML contexts.
 */
function escapeHtml(value) {
	return String(value ?? "")
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

/*** A "?" badge for a column header that explains what the column holds and where it
 * comes from. Clicking (or Enter/Space) opens a closable text box — see colHelpPopover.js.
 * @param {string} text - Explanation of the column
 * @param {{url: string, label: string}} [link] - Optional "learn more" link shown under the text
 * @returns {string} Help icon HTML
 */
function colHelp(text, link) {
	const linkAttrs = link ? ` data-help-link="${escapeHtml(link.url)}" data-help-link-label="${escapeHtml(link.label)}"` : "";
	return ` <span class="col-help" tabindex="0" role="button" aria-haspopup="true" aria-expanded="false" aria-label="Column help" data-help="${escapeHtml(text)}"${linkAttrs}>?</span>`;
}

/** Explanations shown by the "?" badge on each Select Risk Models table column. */
const PGS_COL_HELP = {
	select: "Select this risk model for PRS calculation. Selected models are loaded into the Calculate PRS tab.",
	id: "PGS Catalog accession of the polygenic score model (e.g. PGS000004). Full details at pgscatalog.org.",
	name: "Model name given by the authors in the PGS Catalog.",
	trait: "Trait or disease the model was built to predict, as reported by the authors (trait_reported).",
	weightType: "How the effect weights were derived, as reported to the PGS Catalog (e.g. beta, log(OR), log(HR)). NR = not reported to the catalog — the weight type may still be found in the score's original publication. Never inferred from the weights themselves.",
	variants: "Total number of variants in the model according to the PGS Catalog metadata.",
	...Object.fromEntries(CHIPS.map((c) => [c, `Percent of this model's scoring-file variants whose GRCh37 position is in the 23andMe ${c} core variant manifest — an upper bound on the direct match rate for ${c} genomes (not imputation or PRS accuracy). Hover a value for matched/total variants and weight coverage.`])),
	date: "Release date of the score in the PGS Catalog.",
	publication: "Paper that published the model (first author and year), as recorded in the PGS Catalog. Links to the DOI, or to PubMed when no DOI is listed."
};

/** Link to the model's source paper: DOI when available, else PubMed, else null. */
function publicationUrl(score) {
	const pub = score?.publication;
	const doi = String(pub?.doi ?? "").trim();
	if (doi) return `https://doi.org/${doi.replace(/^https?:\/\/(dx\.)?doi\.org\//i, "")}`;
	if (pub?.PMID) return `https://pubmed.ncbi.nlm.nih.gov/${pub.PMID}/`;
	return null;
}

/** Short citation label, e.g. "Mavaddat N (2015)". */
function publicationLabel(score) {
	const pub = score?.publication;
	if (!pub) return "";
	const year = String(pub.date_publication ?? "").slice(0, 4);
	return [pub.firstauthor, year && `(${year})`].filter(Boolean).join(" ") || String(pub.id ?? "");
}

/**
 * Render a paginated PGS table into the DOM.
 * Shows `ROWS_PER_PAGE` rows per page, supports select-all and per-row selection,
 * and renders pagination controls. The function mutates the `innerHTML` of
 * the element identified by `targetId`.
 * @param {Array<Object>} scores - Array of PGS score objects to display.
 * @param {string} targetId - ID of the container element for the table.
 * @param {string} title - Title text displayed above the table.
 * @param {string} key - Unique key used to build element IDs for controls.
 */
function renderPgsTable(scores, targetId, title, key) {
	const scoresDiv = document.getElementById(targetId);
	if (!scoresDiv) return;
	scoresDiv.style.display = "block";

	let currentPage = 1;
	let searchQuery = "";
	let sortState = { key: null, dir: "asc" }; // key: id|name|trait|weighttype|variants|date
	let downloadScope = "all"; // "all" = filtered list, "selected" = checked rows only
	const selectedIds = selectedPgsIds; // Use module-level set

	// Filter scores by the free-text search box (matches PGS ID, name, or trait)
	const getFilteredScores = () => {
		const q = searchQuery.trim().toLowerCase();
		if (!q) return scores;
		return scores.filter((s) => {
			const id = (s?.id ?? "").toString().toLowerCase();
			const name = (s?.name ?? "").toString().toLowerCase();
			const trait = (s?.trait_reported ?? "").toString().toLowerCase();
			return id.includes(q) || name.includes(q) || trait.includes(q);
		});
	};

	// Build a short, filter-aware filename describing the current view, e.g.
	// "PGS_Models_42of4123_bodyheight_v5ovlp80.csv".
	const scoresDownloadName = (ext) => {
		const count = getFilteredScores().length;
		const total = totalAvailableScores || scores.length;
		const tokens = [];
		if (selectedCategories.size) {
			tokens.push(selectedCategories.size <= 2
				? Array.from(selectedCategories).map(sanitizeKey).join("-")
				: `${selectedCategories.size}categories`);
		}
		if (selectedTraits.size) {
			tokens.push(selectedTraits.size <= 2
				? Array.from(selectedTraits).map(sanitizeKey).join("-")
				: `${selectedTraits.size}traits`);
		}
		if (variantMin > 1 || variantMax < 1000) tokens.push(`var${variantMin}-${variantMax}`);
		for (const chip of CHIPS) {
			if (overlapFilters[chip].enabled) tokens.push(`${chip}ovlp${overlapFilters[chip].min}`);
		}
		const q = (searchQuery ?? "").trim();
		if (q) tokens.push(`search-${sanitizeKey(q)}`);
		const desc = tokens.length ? tokens.join("_") : "all";
		return `PGS_Models_${count}of${total}_${desc}.${ext}`;
	};

	// Rows to export for the chosen scope; falls back to the filtered list when nothing is selected.
	const getDownloadRows = () => (downloadScope === "selected" && selectedScoresMap.size
		? { rows: Array.from(selectedScoresMap.values()), name: (ext) => `PGS_Models_selected_${selectedScoresMap.size}.${ext}` }
		: { rows: getFilteredScores(), name: scoresDownloadName });

	// Keep the scope dropdown's counts in sync without re-rendering the table.
	const refreshDownloadScope = () => {
		const sel = document.getElementById(`downloadScope_${key}`);
		if (!sel) return;
		const n = selectedScoresMap.size;
		if (!n) downloadScope = "all";
		sel.options[0].textContent = `All filtered (${getFilteredScores().length})`;
		sel.options[1].textContent = `Selected (${n})`;
		sel.options[1].disabled = n === 0;
		sel.value = downloadScope;
	};

	const renderPage = () => {
		const filtered = getFilteredScores();
		// Sort a copy of the filtered list based on the current sortState.
		const sortGetters = {
			id: (s) => String(s?.id ?? "").toLowerCase(),
			name: (s) => String(s?.name ?? "").toLowerCase(),
			trait: (s) => String(s?.trait_reported ?? "").toLowerCase(),
			weighttype: (s) => String(s?.weight_type ?? "NR").toLowerCase(),
			variants: (s) => {
				const n = Number(s?.variants_number);
				return Number.isFinite(n) ? n : -Infinity;
			},
			...Object.fromEntries(CHIPS.map((chip) => [`${chip}overlap`, (s) => getOverlapPct(s?.id, chip) ?? -1])),
			date: (s) => String(s?.date_release ?? ""),
			publication: (s) => publicationLabel(s).toLowerCase(),
		};
		const cmp = (av, bv) => (typeof av === "number" && typeof bv === "number")
			? (av === bv ? 0 : (av < bv ? -1 : 1))
			: String(av).localeCompare(String(bv), undefined, { numeric: true, sensitivity: "base" });
		let sorted = filtered;
		if (sortState.key && sortGetters[sortState.key]) {
			const get = sortGetters[sortState.key];
			const mult = sortState.dir === "asc" ? 1 : -1;
			sorted = [...filtered].sort((a, b) => cmp(get(a), get(b)) * mult);
		}
		const sortArrow = (k) => (sortState.key === k ? (sortState.dir === "asc" ? " ▲" : " ▼") : " ⇅");
		const sortAttrs = (k) => `class="sortable" data-sort="${k}" style="cursor:pointer;user-select:none;"`;
		const totalPages = Math.max(1, Math.ceil(sorted.length / ROWS_PER_PAGE));
		currentPage = Math.min(Math.max(1, currentPage), totalPages);
		const startIndex = (currentPage - 1) * ROWS_PER_PAGE;
		const pageScores = sorted.slice(startIndex, startIndex + ROWS_PER_PAGE);

		const rowsHtml = pageScores
			.map((score, index) => {
				const rawPgsId = (score?.id ?? "").toString();
				const pgsId = escapeHtml(rawPgsId);
				const rawName = (score?.name ?? "").toString();
				const displayNameRaw = rawName.length > 15 ? rawName.slice(0, 15) + "..." : rawName;
				const pgsName = escapeHtml(displayNameRaw);
				const pgsNameTitle = escapeHtml(rawName);
				const rawTrait = (score?.trait_reported ?? "").toString();
				const displayTraitRaw = rawTrait.length > 20 ? rawTrait.slice(0, 20) + "..." : rawTrait;
				const trait = escapeHtml(displayTraitRaw);
				const traitTitle = escapeHtml(rawTrait);
				const variants = escapeHtml(score?.variants_number ?? "");
				// Reported by the PGS Catalog (`weight_type`); "NR" = not reported. Never inferred.
				const weightType = escapeHtml(score?.weight_type ?? "NR");
				const date = escapeHtml(score?.date_release ?? "");
				const checked = selectedIds.has(rawPgsId) ? "checked" : "";
				const chipCells = CHIPS.map((chip) => {
					const o = chipOverlapMaps[chip].get(rawPgsId);
					if (!o) return `<td class="text-center"><span class="text-muted">–</span></td>`;
					const total = (o.matched ?? 0) + (o.missing ?? 0);
					const tip = `${chip}: ${o.matched ?? "?"} of ${total} variants matched` +
						(o.weightPct == null ? "" : `; ${o.weightPct.toFixed(1)}% of absolute weight covered`);
					return `<td class="text-center" title="${escapeHtml(tip)}">${o.pct.toFixed(0)}%</td>`;
				}).join("");
				const pubUrl = publicationUrl(score);
				const pubLabel = escapeHtml(publicationLabel(score));
				const pubTitle = escapeHtml(score?.publication?.title ?? "");
				const pubCell = pubUrl
					? `<a href="${escapeHtml(pubUrl)}" target="_blank" rel="noopener noreferrer" title="${pubTitle}">${pubLabel || "Paper"}</a>`
					: (pubLabel ? `<span title="${pubTitle}">${pubLabel}</span>` : `<span class="text-muted">–</span>`);

				return `
					<tr>
						<td>${startIndex + index + 1}</td>
						<td><input class="pgs-select" type="checkbox" value="${pgsId}" ${checked} /></td>
						<td>${pgsId}</td>
						<td title="${pgsNameTitle}">${pgsName}</td>
						<td title="${traitTitle}">${trait}</td>
						<td>${weightType}</td>
						<td>${variants}</td>
						${chipCells}
						<td>${date}</td>
						<td style="white-space:nowrap;">${pubCell}</td>
					</tr>
				`;
			})
			.join("");

		scoresDiv.innerHTML = `
			<div class="d-flex justify-content-between align-items-center my-2 flex-wrap gap-2">
				<h5 class="mb-0">${escapeHtml(title)}</h5>
			</div>
			<div class="mb-2">
				<input id="pgsSearch_${key}" type="search" class="form-control form-control-sm" style="max-width: 420px;" placeholder="Search by PGS ID, name, or trait…" value="${escapeHtml(searchQuery)}" />
			</div>
			<div class="d-flex justify-content-between align-items-center gap-2 flex-wrap mb-2">
				<div id="pgsStickyBarSlot_${key}" class="flex-grow-1"></div>
				<div class="d-flex align-items-center gap-2 flex-wrap">
					<label class="form-check-label me-2" for="selectAllPgs_${key}">Select all</label>
					<input class="form-check-input" id="selectAllPgs_${key}" type="checkbox" ${filtered.length > 0 && selectedIds.size === filtered.length ? "checked" : ""} />
					<button id="deselectAllPgs_${key}" class="btn btn-outline-secondary btn-sm" style="font-size:0.7rem;padding:2px 6px;">Deselect all</button>
					<select id="downloadScope_${key}" class="form-select form-select-sm" style="width:auto;font-size:0.7rem;padding:2px 24px 2px 6px;" title="Choose which rows to download" aria-label="Rows to download">
						<option value="all">All filtered</option>
						<option value="selected">Selected</option>
					</select>
					${downloadColumnsPickerHtml(key)}
					<button id="downloadJsonBtn_${key}" class="btn btn-outline-secondary btn-sm" style="font-size:0.7rem;padding:2px 6px;" title="Download the chosen rows (all filtered or selected) as JSON">Download JSON</button>
					<button id="downloadCsvBtn_${key}" class="btn btn-outline-secondary btn-sm" style="font-size:0.7rem;padding:2px 6px;" title="Download the chosen rows (all filtered or selected) as CSV">Download CSV</button>
					<span id="pgsCacheSlot_${key}" class="d-inline-flex align-items-center gap-2"></span>
				</div>
				<div id="pgsCacheInfoSlot_${key}" class="w-100"></div>
			</div>
			<div class="table-responsive sticky-scroll">
				<table class="table table-sm table-striped table-bordered align-middle">
					<thead  class="table-dark">
						<tr>
							<th>#</th>
							<th>Select${colHelp(PGS_COL_HELP.select)}</th>
							<th ${sortAttrs('id')}>PGS ID${colHelp(PGS_COL_HELP.id)}${sortArrow('id')}</th>
							<th ${sortAttrs('name')}>Name${colHelp(PGS_COL_HELP.name)}${sortArrow('name')}</th>
							<th ${sortAttrs('trait')}>Trait${colHelp(PGS_COL_HELP.trait)}${sortArrow('trait')}</th>
							<th ${sortAttrs('weighttype')}>Weight Type${colHelp(PGS_COL_HELP.weightType)}${sortArrow('weighttype')}</th>
							<th ${sortAttrs('variants')}>Variants #${colHelp(PGS_COL_HELP.variants)}${sortArrow('variants')}</th>
							${CHIPS.map((chip) => `<th ${sortAttrs(`${chip}overlap`)}>${chip} chip %${colHelp(PGS_COL_HELP[chip], NOTEBOOKS.pgsChipOverlap)}${sortArrow(`${chip}overlap`)}</th>`).join("")}
							<th ${sortAttrs('date')}>Date${colHelp(PGS_COL_HELP.date)}${sortArrow('date')}</th>
							<th ${sortAttrs('publication')}>Publication${colHelp(PGS_COL_HELP.publication)}${sortArrow('publication')}</th>
						</tr>
					</thead>
					<tbody>
						${rowsHtml}
					</tbody>
				</table>
			</div>
			<div class="d-flex justify-content-end align-items-center mt-2">
				<div class="d-flex align-items-center gap-2">
					<button id="firstPage_${key}" class="btn btn-sm btn-outline-secondary" ${currentPage === 1 ? "disabled" : ""}>&laquo; First</button>
					<button id="prevPage_${key}" class="btn btn-sm btn-outline-secondary" ${currentPage === 1 ? "disabled" : ""}>&lsaquo; Previous</button>
					<span id="pageInfo_${key}" class="small text-muted">Page ${currentPage} of ${totalPages}</span>
					<button id="nextPage_${key}" class="btn btn-sm btn-outline-secondary" ${currentPage >= totalPages ? "disabled" : ""}>Next &rsaquo;</button>
					<button id="lastPage_${key}" class="btn btn-sm btn-outline-secondary" ${currentPage >= totalPages ? "disabled" : ""}>Last &raquo;</button>
				</div>
			</div>
		`;

		// Move the PGS selection status bar to sit directly below the search box.
		const pgsStickyBarSlot = document.getElementById(`pgsStickyBarSlot_${key}`);
		if (!_pgsStickyBar) _pgsStickyBar = document.getElementById('pgsSelectionStickyBar');
		if (pgsStickyBarSlot && _pgsStickyBar) {
			_pgsStickyBar.classList.remove('sticky-top');
			_pgsStickyBar.style.top = '';
			pgsStickyBarSlot.appendChild(_pgsStickyBar);
		}

		// Move the PGS cache tools into the table's button row, with their output
		// (the cache summary line) on the line directly below it.
		const pgsCacheSlot = document.getElementById(`pgsCacheSlot_${key}`);
		if (!_pgsCacheControls) _pgsCacheControls = document.getElementById('pgsCacheControls');
		if (pgsCacheSlot && _pgsCacheControls) pgsCacheSlot.appendChild(_pgsCacheControls);
		const pgsCacheInfoSlot = document.getElementById(`pgsCacheInfoSlot_${key}`);
		if (!_pgsCacheInfo) _pgsCacheInfo = document.getElementById('pgsCacheInfo');
		if (pgsCacheInfoSlot && _pgsCacheInfo) pgsCacheInfoSlot.appendChild(_pgsCacheInfo);
		if (_pgsCacheControls && _pgsCacheInfo) {
			const emptied = document.getElementById('pgsCacheBlock');
			if (emptied) emptied.style.display = 'none';
		}

		const selectAll = document.getElementById(`selectAllPgs_${key}`);
		const deselectAllBtn = document.getElementById(`deselectAllPgs_${key}`);
		const searchInput = document.getElementById(`pgsSearch_${key}`);
		const rowCheckboxes = Array.from(scoresDiv.querySelectorAll(".pgs-select"));
		const firstPageBtn = document.getElementById(`firstPage_${key}`);
		const prevPageBtn = document.getElementById(`prevPage_${key}`);
		const nextPageBtn = document.getElementById(`nextPage_${key}`);
		const lastPageBtn = document.getElementById(`lastPage_${key}`);
		const downloadJsonBtn = document.getElementById(`downloadJsonBtn_${key}`);
		const downloadCsvBtn = document.getElementById(`downloadCsvBtn_${key}`);
		const downloadScopeSelect = document.getElementById(`downloadScope_${key}`);
		wireDownloadColumnsPicker(key, [downloadJsonBtn, downloadCsvBtn]);

		if (downloadScopeSelect) {
			refreshDownloadScope();
			downloadScopeSelect.addEventListener("change", () => { downloadScope = downloadScopeSelect.value; });
			// Selection can change outside this table (e.g. "Add by ID"), so refresh counts on open.
			downloadScopeSelect.addEventListener("focus", refreshDownloadScope);
		}
		if (downloadJsonBtn) {
			downloadJsonBtn.addEventListener("click", () => {
				const { rows, name } = getDownloadRows();
				downloadAsFile(JSON.stringify(scoresToJsonRecords(rows), null, 2), name("json"), "application/json");
			});
		}
		if (downloadCsvBtn) {
			downloadCsvBtn.addEventListener("click", () => {
				const { rows, name } = getDownloadRows();
				downloadAsFile(scoresToCsv(rows), name("csv"), "text/csv");
			});
		}

		if (searchInput) {
			searchInput.addEventListener("input", () => {
				searchQuery = searchInput.value;
				currentPage = 1;
				renderPage();
				// Restore focus/caret after the re-render replaces the input
				const again = document.getElementById(`pgsSearch_${key}`);
				if (again) { again.focus(); const v = again.value; again.value = ""; again.value = v; }
			});
		}

		// Sortable column headers
		scoresDiv.querySelectorAll("th.sortable").forEach((th) => {
			th.addEventListener("click", (e) => {
				if (e.target.closest?.(".col-help")) return; // "?" badge: opens help box, don't sort
				const k = th.dataset.sort;
				if (sortState.key === k) {
					sortState.dir = sortState.dir === "asc" ? "desc" : "asc";
				} else {
					sortState.key = k;
					sortState.dir = "asc";
				}
				currentPage = 1;
				renderPage();
			});
		});

		if (deselectAllBtn) {
			deselectAllBtn.addEventListener("click", () => {
				selectedIds.clear();
				selectedScoresMap.clear();
				if (selectAll) selectAll.checked = false;
				renderPage();
				updateGlobalSelectionCount();
				// Notify participants table of PGS selection change
				window.onPgsSelectionChange?.();
			});
		}

		if (selectAll) {
			selectAll.addEventListener("change", () => {
				if (selectAll.checked) {
					// Limit to first MAX_SELECTION items
					filtered.slice(0, MAX_SELECTION).forEach((score) => {
						const id = (score?.id ?? "").toString();
						selectedIds.add(id);
						selectedScoresMap.set(id, score);
					});
					if (filtered.length > MAX_SELECTION) {
						alert(`Selection limited to ${MAX_SELECTION} items.`);
					}
				} else {
					selectedIds.clear();
					selectedScoresMap.clear();
				}
				renderPage();
				updateGlobalSelectionCount();
				// Notify participants table of PGS selection change
				window.onPgsSelectionChange?.();
			});
		}

		rowCheckboxes.forEach((cb) => {
			const score = scores.find(s => (s?.id ?? "").toString() === cb.value);
			cb.addEventListener("change", () => {
				if (cb.checked) {
					if (selectedIds.size >= MAX_SELECTION) {
						cb.checked = false;
						alert(`Maximum ${MAX_SELECTION} selections allowed.`);
						return;
					}
					selectedIds.add(cb.value);
					if (score) selectedScoresMap.set(cb.value, score);
				} else {
					selectedIds.delete(cb.value);
					selectedScoresMap.delete(cb.value);
				}
				if (selectAll) {
					selectAll.checked = filtered.length > 0 && selectedIds.size === Math.min(filtered.length, MAX_SELECTION);
				}
				refreshDownloadScope();
				updateGlobalSelectionCount();
				// Notify participants table of PGS selection change
				window.onPgsSelectionChange?.();
			});
		});

		if (firstPageBtn) {
			firstPageBtn.addEventListener("click", () => {
				currentPage = 1;
				renderPage();
			});
		}

		if (prevPageBtn) {
			prevPageBtn.addEventListener("click", () => {
				currentPage -= 1;
				renderPage();
			});
		}

		if (nextPageBtn) {
			nextPageBtn.addEventListener("click", () => {
				currentPage += 1;
				renderPage();
			});
		}

		if (lastPageBtn) {
			lastPageBtn.addEventListener("click", () => {
				currentPage = totalPages;
				renderPage();
			});
		}
	};

	renderPage();
	updateGlobalSelectionCount();
}

/** Trigger a browser download of `content` as a file. */
function downloadAsFile(content, filename, mime = "text/plain") {
	const blob = new Blob([content], { type: `${mime};charset=utf-8` });
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = filename;
	document.body.appendChild(a);
	a.click();
	document.body.removeChild(a);
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Escape a single CSV field per RFC 4180. */
function csvEscape(value) {
	if (value == null) return "";
	const s = String(value);
	return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

/** Per-chip overlap stats for a PGS ID, keyed by chip (null when not in the overlap report). */
function chipOverlapFor(pgsId) {
	return Object.fromEntries(CHIPS.map((chip) => {
		const o = chipOverlapMaps[chip].get(String(pgsId ?? ""));
		return [chip, o ? {
			overlapPercent: o.pct,
			matched: o.matched,
			missing: o.missing,
			weightCoveragePercent: o.weightPct,
		} : null];
	}));
}

/**
 * Columns offered in the tab-2 downloads. `group` drives the column picker sections;
 * `get(score, overlap)` reads the value (overlap = chipOverlapFor(score.id)).
 */
const PGS_DOWNLOAD_COLUMNS = [
	{ key: "id", label: "PGS ID", group: "Model", get: (s) => s?.id },
	{ key: "name", label: "Name", group: "Model", get: (s) => s?.name },
	{ key: "trait_reported", label: "Trait", group: "Model", get: (s) => s?.trait_reported },
	{ key: "weight_type", label: "Weight type", group: "Model", get: (s) => s?.weight_type ?? "NR" },
	{ key: "variants_number", label: "Variants #", group: "Model", get: (s) => s?.variants_number },
	{ key: "date_release", label: "Release date", group: "Model", get: (s) => s?.date_release },
	...CHIPS.flatMap((chip) => [
		{ key: `${chip}_overlap_pct`, label: "Overlap %", field: "overlapPercent" },
		{ key: `${chip}_matched`, label: "Variants matched", field: "matched" },
		{ key: `${chip}_missing`, label: "Variants missing", field: "missing" },
		{ key: `${chip}_weight_coverage_pct`, label: "Weight coverage %", field: "weightCoveragePercent" },
	].map(({ field, ...c }) => ({ ...c, group: `${chip} chip overlap`, get: (s, overlap) => overlap?.[chip]?.[field] }))),
	{ key: "first_author", label: "First author", group: "Publication", get: (s) => s?.publication?.firstauthor },
	{ key: "publication_title", label: "Title", group: "Publication", get: (s) => s?.publication?.title },
	{ key: "journal", label: "Journal", group: "Publication", get: (s) => s?.publication?.journal },
	{ key: "publication_date", label: "Publication date", group: "Publication", get: (s) => s?.publication?.date_publication },
	{ key: "doi", label: "DOI", group: "Publication", get: (s) => s?.publication?.doi },
	{ key: "pmid", label: "PubMed ID", group: "Publication", get: (s) => s?.publication?.PMID },
	{ key: "publication_url", label: "Paper link", group: "Publication", get: (s) => publicationUrl(s) },
];

// User's column choice for tab-2 downloads, remembered across reloads.
const PGS_DOWNLOAD_PREFS_KEY = "diseasome:pgsDownloadColumns";
const pgsDownloadPrefs = (() => {
	const all = PGS_DOWNLOAD_COLUMNS.map((c) => c.key);
	try {
		const saved = JSON.parse(localStorage.getItem(PGS_DOWNLOAD_PREFS_KEY) ?? "null");
		if (saved && Array.isArray(saved.columns)) {
			return { columns: new Set(saved.columns.filter((k) => all.includes(k))), fullRecord: saved.fullRecord !== false };
		}
	} catch { /* ignore corrupt prefs */ }
	return { columns: new Set(all), fullRecord: true };
})();

function savePgsDownloadPrefs() {
	try {
		localStorage.setItem(PGS_DOWNLOAD_PREFS_KEY, JSON.stringify({
			columns: Array.from(pgsDownloadPrefs.columns),
			fullRecord: pgsDownloadPrefs.fullRecord,
		}));
	} catch { /* storage unavailable */ }
}

/** Download columns currently chosen in the picker, in canonical order. */
function chosenDownloadColumns() {
	return PGS_DOWNLOAD_COLUMNS.filter((c) => pgsDownloadPrefs.columns.has(c.key));
}

/**
 * JSON download records: the chosen columns as flat fields, plus the untouched
 * PGS Catalog record under `catalog_record` when that option is on.
 */
function scoresToJsonRecords(list) {
	const cols = chosenDownloadColumns();
	return (list ?? []).map((s) => {
		const overlap = chipOverlapFor(s?.id);
		const rec = Object.fromEntries(cols.map((c) => [c.key, c.get(s, overlap) ?? null]));
		if (pgsDownloadPrefs.fullRecord) rec.catalog_record = s;
		return rec;
	});
}

/** Convert a PGS scores list to CSV using the columns chosen in the picker. */
function scoresToCsv(list) {
	const cols = chosenDownloadColumns();
	const header = cols.map((c) => c.key).join(",");
	const rows = (list ?? []).map((s) => {
		const overlap = chipOverlapFor(s?.id);
		return cols.map((c) => csvEscape(c.get(s, overlap))).join(",");
	});
	return [header, ...rows].join("\r\n");
}

/** HTML for the "Columns" dropdown that picks which fields go into tab-2 downloads. */
function downloadColumnsPickerHtml(key) {
	const groups = [...new Set(PGS_DOWNLOAD_COLUMNS.map((c) => c.group))];
	// Flex rows instead of .form-check: the app's enlarged checkboxes make Bootstrap's floats stack.
	const row = (inputAttrs, labelHtml, indent = false) => `
		<label class="d-flex align-items-center gap-2 mb-1${indent ? " ps-4" : " mt-1"}" style="cursor:pointer;">
			<input type="checkbox" class="form-check-input m-0 flex-shrink-0" ${inputAttrs} />
			<span>${labelHtml}</span>
		</label>`;
	const sections = groups.map((group, gi) => {
		const items = PGS_DOWNLOAD_COLUMNS.filter((c) => c.group === group).map((c) => row(
			`data-dl-col value="${c.key}" data-group="${gi}" ${pgsDownloadPrefs.columns.has(c.key) ? "checked" : ""}`,
			`${escapeHtml(c.label)} <span class="text-muted">(${escapeHtml(c.key)})</span>`,
			true
		)).join("");
		return row(`data-dl-col-group data-group="${gi}"`, `<span class="fw-semibold">${escapeHtml(group)}</span>`) + items;
	}).join("");
	return `
		<div class="dropdown d-inline-block">
			<button id="downloadColsBtn_${key}" type="button" class="btn btn-outline-secondary btn-sm dropdown-toggle" style="font-size:0.7rem;padding:2px 6px;" data-bs-toggle="dropdown" data-bs-auto-close="outside" aria-expanded="false" title="Choose which columns to include in downloads">Columns</button>
			<div id="downloadColsMenu_${key}" class="dropdown-menu p-2" style="font-size:0.75rem;min-width:260px;max-height:360px;overflow-y:auto;">
				<div class="d-flex gap-2 mb-1">
					<button type="button" class="btn btn-link btn-sm p-0 dl-col-all" style="font-size:0.75rem;">Select all</button>
					<button type="button" class="btn btn-link btn-sm p-0 dl-col-none" style="font-size:0.75rem;">Clear</button>
				</div>
				${sections}
				<hr class="my-2" />
				${row(`data-dl-col-full ${pgsDownloadPrefs.fullRecord ? "checked" : ""}`, `JSON only: include full PGS Catalog record <span class="text-muted">(catalog_record)</span>`)}
			</div>
		</div>`;
}

/**
 * Wire the column picker: group/all/none toggles, persistence, the "Columns (n/N)"
 * label, and disabling the download buttons when nothing would be exported.
 */
function wireDownloadColumnsPicker(key, downloadButtons) {
	const menu = document.getElementById(`downloadColsMenu_${key}`);
	const btn = document.getElementById(`downloadColsBtn_${key}`);
	if (!menu || !btn) return;
	const colBoxes = Array.from(menu.querySelectorAll("[data-dl-col]"));
	const groupBoxes = Array.from(menu.querySelectorAll("[data-dl-col-group]"));
	const fullBox = menu.querySelector("[data-dl-col-full]");

	const sync = () => {
		for (const g of groupBoxes) {
			const members = colBoxes.filter((cb) => cb.dataset.group === g.dataset.group);
			const n = members.filter((cb) => cb.checked).length;
			g.checked = n === members.length;
			g.indeterminate = n > 0 && n < members.length;
		}
		const n = pgsDownloadPrefs.columns.size;
		btn.textContent = `Columns (${n}/${PGS_DOWNLOAD_COLUMNS.length})`;
		for (const b of downloadButtons) {
			if (!b) continue;
			const isJson = b.id.startsWith("downloadJsonBtn_");
			b.disabled = n === 0 && !(isJson && pgsDownloadPrefs.fullRecord);
		}
	};
	const setCols = (boxes, on) => {
		for (const cb of boxes) {
			cb.checked = on;
			if (on) pgsDownloadPrefs.columns.add(cb.value);
			else pgsDownloadPrefs.columns.delete(cb.value);
		}
		savePgsDownloadPrefs();
		sync();
	};

	colBoxes.forEach((cb) => cb.addEventListener("change", () => setCols([cb], cb.checked)));
	groupBoxes.forEach((g) => g.addEventListener("change", () => {
		setCols(colBoxes.filter((cb) => cb.dataset.group === g.dataset.group), g.checked);
	}));
	menu.querySelector(".dl-col-all")?.addEventListener("click", () => setCols(colBoxes, true));
	menu.querySelector(".dl-col-none")?.addEventListener("click", () => setCols(colBoxes, false));
	fullBox?.addEventListener("change", () => {
		pgsDownloadPrefs.fullRecord = fullBox.checked;
		savePgsDownloadPrefs();
		sync();
	});
	sync();
}

/**
 * Sanitize an arbitrary string into a safe key suitable for IDs or storage.
 * Lowercases the string, replaces non-alphanumeric sequences with underscores,
 * and trims leading/trailing underscores.
 * @param {any} value - The value to sanitize.
 * @returns {string} Sanitized key string.
 */
function sanitizeKey(value) {
	return String(value ?? "")
		.toLowerCase()
		.replaceAll(/[^a-z0-9]+/g, "_")
		.replaceAll(/^_+|_+$/g, "");
}


/**
 * Render the table for a specific trait or category.
 * If `value` equals ALL_VALUE, all scores for that type are shown.
 * @param {string} value - Trait/category name or special value for all.
 * @param {"Trait"|"Category"} [type="Trait"] - Whether rendering traits or categories.
 */
function renderScores(value, type = "Trait") {
	const isCategory = type === "Category";
	const map = isCategory ? categoryScoresMap : traitScoresMap;
	const getFiltered = isCategory ? getFilteredCategoryScores : getFilteredTraitScores;

	//console.log(`Rendering ${type}: ${value}`);
	const isAll = value === ALL_VALUE;

	// Use filtered getter for "all", otherwise filter individual entry
	const scores = isAll
		? getFiltered()
		: (map.get(value) ?? []).filter(passesFilters).sort(compareScores);

	const key = isAll ? `all_${type}s` : (sanitizeKey(value) || type);
	//console.log(key,`Found ${scores.length} scores for ${type} "${value}" after filtering by variant count`, scores);
	const typeLabel = type === "Category" ? "categories" : "traits";
	const title = isAll
		? `All Scoring files (${scores.length} entries across ${map.size} ${typeLabel})`
		: `${type}: ${value} (${scores.length} scoring files)`;

	renderPgsTable(scores, "scoresDiv", title, key);
	renderActiveFilterChips(value, type);
}

/**
 * Render removable chips for the currently active filters (category, traits, and
 * variant-count range). Clicking a chip's ✕ clears that filter.
 */
function renderActiveFilterChips() {
	const el = document.getElementById("pgsActiveFilters");
	if (!el) return;

	const chips = [];

	Array.from(selectedCategories)
		.sort((a, b) => a.localeCompare(b))
		.forEach((c) => chips.push({ label: `Category: ${c}`, clear: `category:${c}` }));
	Array.from(selectedTraits)
		.sort((a, b) => a.localeCompare(b))
		.forEach((t) => chips.push({ label: `Trait: ${t}`, clear: `trait:${t}` }));

	if (variantMin > 1 || variantMax < 1000) {
		chips.push({ label: `Variants: ${variantMin}–${variantMax}`, clear: "variants" });
	}

	for (const chip of CHIPS) {
		if (overlapFilters[chip].enabled) {
			chips.push({ label: `${chip} chip ≥ ${overlapFilters[chip].min}%`, clear: `overlap:${chip}` });
		}
	}

	// Update the "N active" badge on the Filters toggle button.
	const badge = document.getElementById("pgsActiveFilterBadge");
	if (badge) {
		if (chips.length) {
			badge.textContent = `${chips.length} active`;
			badge.style.display = "";
		} else {
			badge.style.display = "none";
		}
	}

	if (!chips.length) {
		el.innerHTML = `<span class="small text-muted">No active filters</span>`;
		return;
	}

	el.innerHTML =
		chips
			.map(
				(c) =>
					`<span class="active-filter-chip">${escapeHtml(c.label)}` +
					`<button type="button" class="chip-remove" data-clear="${escapeHtml(c.clear)}" aria-label="Remove filter" title="Remove filter">&times;</button></span>`
			)
			.join("") +
		`<button type="button" id="clearAllPgsFilters" class="btn btn-link btn-sm p-0 ms-1" style="font-size:0.78rem;">Clear all</button>`;

	el.querySelectorAll(".chip-remove").forEach((btn) => {
		btn.addEventListener("click", () => clearPgsFilter(btn.dataset.clear));
	});
	const clearAll = el.querySelector("#clearAllPgsFilters");
	if (clearAll) clearAll.addEventListener("click", () => clearPgsFilter("all"));
}

/**
 * Clear one active filter (or all) and refresh the view.
 * @param {string} which - "variants", "all", "category:<name>", or "trait:<name>".
 */
function clearPgsFilter(which) {
	if (which === "variants" || which === "all") {
		variantMin = 1;
		variantMax = 1000;
		if (typeof updateSliderLabels === "function") updateSliderLabels();
	}
	for (const chip of CHIPS) {
		if (which === `overlap:${chip}` || which === "all") {
			overlapFilters[chip].enabled = false;
			const cb = document.getElementById(`pgsOverlap${chip.toUpperCase()}Check`);
			if (cb) cb.checked = false;
		}
	}
	if (which === "all") {
		selectedCategories.clear();
		selectedTraits.clear();
	}
	if (typeof which === "string" && which.startsWith("category:")) {
		selectedCategories.delete(which.slice("category:".length));
		pruneSelectedTraits();
	}
	if (typeof which === "string" && which.startsWith("trait:")) {
		selectedTraits.delete(which.slice("trait:".length));
	}
	refreshCurrentView();
}


/**
 * Global handler wired to the trait select control.
 * Validates the selection and triggers rendering for the chosen trait.
 * @param {string} selectedTrait - Value of the selected trait option.
 */
window.onPgsTraitChange = function onPgsTraitChange(selectedTrait) {
	if (!selectedTrait) return;

	// Special: show all scoring files
	if (selectedTrait === ALL_VALUE) {
		renderScores(ALL_VALUE, "Trait");
		return;
	}

	// If a trait name was selected, render that trait
	if (traitScoresMap.has(selectedTrait)) {
		renderScores(selectedTrait, "Trait");
		return;
	}

	// Otherwise assume the selection is a PGS id and render that single file
	const pgsId = selectedTrait;
	const match = getFilteredTraitScores().find((s) => String(s?.id ?? "") === String(pgsId));
	if (!match) return;
	const title = `${match.id} - ${match.name ?? match.trait_reported ?? "PGS"}`;
	renderPgsTable([match], "scoresDiv", title, sanitizeKey(pgsId));
};


// --- Helpers for dropdown management ---

/** Default onchange handler for trait selection. */
function setDefaultTraitOnChange(select) {
	select.onchange = (e) => {
		try { window.onPgsTraitChange(e.target.value); } catch (err) { console.error('onPgsTraitChange error', err); }
	};
}

/** Build options HTML from a Map of name → scores[]. */
function buildOptionsHtml(map, keys, allLabel, filteredCount) {
	const allOption = `<option value="${ALL_VALUE}"> ${filteredCount} scoring files for all ${map.size} ${allLabel}</option>`;
	const itemOptions = keys
		.map((key) => {
			const filtered = (map.get(key) ?? []).filter(passesFilters);
			return `<option value="${escapeHtml(key)}">${escapeHtml(key)} (${filtered.length})</option>`;
		})
		.join("");
	return allOption + itemOptions;
}

/** Populate dropdown with traits and wire default handler. */
function populateTraitDropdown(select) {
	select.innerHTML = buildOptionsHtml(traitScoresMap, traits, "traits", getFilteredTraitScores().length);
	select.value = ALL_VALUE;
	renderScores(ALL_VALUE, "Trait");
	setDefaultTraitOnChange(select);
}

/** Populate dropdown with categories and wire category handler. */
function populateCategoryDropdown(select) {
	select.innerHTML = buildOptionsHtml(categoryScoresMap, categories, "categories", getFilteredCategoryScores().length);
	select.value = ALL_VALUE;
	renderScores(ALL_VALUE, "Category");

	select.onchange = (e) => {
		const val = e.target.value;
		if (!val) return;
		if (val === ALL_VALUE) {
			setDefaultTraitOnChange(select);
			renderScores(ALL_VALUE, "Category");
			return;
		}
		renderScores(val, "Category");
	};
}

// --- Initialize category + trait filters ---

if (!traits.length && !categories.length) {
	const catBox = document.getElementById("pgsCategoryChecks");
	if (catBox) catBox.innerHTML = `<div class="small text-muted p-1">No scores found.</div>`;
} else {
	renderCategoryChecks();
	renderTraitChecks();
	renderPgsFromSelection();
}

// "Clear" link resets the category selection.
const pgsClearCategoriesBtn = document.getElementById("pgsClearCategoriesBtn");
if (pgsClearCategoriesBtn) {
	pgsClearCategoriesBtn.addEventListener("click", () => {
		selectedCategories.clear();
		pruneSelectedTraits();
		renderCategoryChecks();
		renderTraitChecks();
		renderPgsFromSelection();
	});
}

// "Clear" link resets the trait selection within the current category.
const pgsClearTraitsBtn = document.getElementById("pgsClearTraitsBtn");
if (pgsClearTraitsBtn) {
	pgsClearTraitsBtn.addEventListener("click", () => {
		selectedTraits.clear();
		renderTraitChecks();
		renderPgsFromSelection();
	});
}

// Free-text search that filters the trait checkbox list (keeps ~800 traits findable).
const pgsTraitSearch = document.getElementById("pgsTraitSearch");
if (pgsTraitSearch) {
	pgsTraitSearch.addEventListener("input", () => {
		traitSearchQuery = pgsTraitSearch.value;
		renderTraitChecks();
	});
}

// --- Variant range slider ---

const variantMinSlider = document.getElementById("variantMinSlider");
const variantMaxSlider = document.getElementById("variantMaxSlider");
const variantRangeLabel = document.getElementById("variantRangeLabel");
const variantMinInput = document.getElementById("variantMinInput");
const variantMaxInput = document.getElementById("variantMaxInput");
const variantProgressBar = document.getElementById("variantProgressBar");

/** Update the slider UI labels and progress bar. */
function updateSliderLabels() {
	if (variantRangeLabel) variantRangeLabel.textContent = `${variantMin} - ${variantMax}`;
	if (variantMinInput) variantMinInput.value = variantMin;
	if (variantMaxInput) variantMaxInput.value = variantMax;
	if (variantMinSlider) variantMinSlider.value = variantMin;
	if (variantMaxSlider) variantMaxSlider.value = variantMax;
	// Update progress bar position
	if (variantProgressBar) {
		const minPercent = ((variantMin - 1) / 999) * 100;
		const maxPercent = ((variantMax - 1) / 999) * 100;
		variantProgressBar.style.left = minPercent + "%";
		variantProgressBar.style.right = (100 - maxPercent) + "%";
	}
}

/** Refresh the whole filter UI (category boxes, trait boxes, and table). */
function refreshCurrentView() {
	renderCategoryChecks();
	renderTraitChecks();
	renderPgsFromSelection();
}

/** Debounce timer for slider input. */
let sliderDebounce = null;

/** Debounced refresh to avoid too many updates while dragging. */
function debouncedRefresh() {
	clearTimeout(sliderDebounce);
	sliderDebounce = setTimeout(refreshCurrentView, 150);
}

if (variantMinSlider) {
	variantMinSlider.addEventListener("input", () => {
		variantMin = Math.min(parseInt(variantMinSlider.value, 10), variantMax - 1);
		updateSliderLabels();
		debouncedRefresh();
	});
}

if (variantMaxSlider) {
	variantMaxSlider.addEventListener("input", () => {
		variantMax = Math.max(parseInt(variantMaxSlider.value, 10), variantMin + 1);
		updateSliderLabels();
		debouncedRefresh();
	});
}

// Number input event listeners
if (variantMinInput) {
	variantMinInput.addEventListener("input", () => {
		let val = parseInt(variantMinInput.value, 10) || 1;
		val = Math.max(1, Math.min(val, variantMax - 1));
		variantMin = val;
		updateSliderLabels();
		debouncedRefresh();
	});
}

if (variantMaxInput) {
	variantMaxInput.addEventListener("input", () => {
		let val = parseInt(variantMaxInput.value, 10) || 1000;
		val = Math.max(variantMin + 1, Math.min(val, 1000));
		variantMax = val;
		updateSliderLabels();
		debouncedRefresh();
	});
}

// Initialize progress bar on load
updateSliderLabels();

// --- 23andMe chip overlap filter controls (independent v2 / v3 / v4 / v5) ---
for (const chip of CHIPS) {
	const filter = overlapFilters[chip];
	const check = document.getElementById(`pgsOverlap${chip.toUpperCase()}Check`);
	const minInput = document.getElementById(`pgsOverlap${chip.toUpperCase()}Min`);
	if (check) {
		check.addEventListener("change", () => {
			filter.enabled = check.checked;
			refreshCurrentView();
		});
	}
	if (minInput) {
		minInput.addEventListener("input", () => {
			let val = parseFloat(minInput.value);
			if (!Number.isFinite(val)) val = 0;
			filter.min = Math.max(0, Math.min(100, val));
			if (filter.enabled) debouncedRefresh();
		});
	}
}

// --- Fetch and parse PGS scoring files (text files with variants) ---

// Store loaded PGS text files globally for PRS calculation
window.loadedPgsTxts = [];

/**
 * Fetch and parse selected PGS scoring files.
 * The parsed files are stored in window.loadedPgsTxts for use by calculatePRS.
 */
async function fetchScoresTxts() {
	const statusEl = document.getElementById("fetchScoresStatus");
	const txtsDiv = document.getElementById("scoreTxtsDiv");

	// Tab-2 "Fetch PGS Files" button + inline loading bar feedback (mirrors tab 1).
	const btn = document.getElementById("fetchPgsFilesBtn");
	const btnOriginalHtml = btn ? btn.innerHTML : null;
	const progressWrap = document.getElementById("fetchScoresProgressWrap");
	const progressBar = document.getElementById("fetchScoresProgressBar");
	const setProgress = (pct) => {
		if (!progressBar) return;
		const p = Math.max(0, Math.min(100, pct));
		progressBar.style.width = `${p}%`;
		progressBar.setAttribute("aria-valuenow", String(Math.round(p)));
	};
	const setStatus = (msg, kind = "muted") => {
		if (!statusEl) return;
		const cls = kind === "error" ? "text-danger" : kind === "success" ? "text-success" : "text-muted";
		statusEl.className = `small mt-1 ${cls}`;
		statusEl.innerHTML = msg;
	};

	// Loading state: spinner + disabled, reveal the bar.
	if (btn) {
		btn.disabled = true;
		btn.classList.remove("btn-danger", "btn-success");
		btn.classList.add("btn-secondary");
		btn.innerHTML = `<span class="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true"></span>Loading…`;
	}
	if (progressWrap) progressWrap.style.display = "";
	if (progressBar) {
		progressBar.classList.remove("bg-danger");
		progressBar.classList.add("bg-success", "progress-bar-animated");
	}
	setProgress(0);

	try {
		const selectedIds = window.getSelectedPgsIds?.() ?? [];
		const selectedScores = window.getSelectedScores?.() ?? [];

		if (selectedIds.length === 0) {
			setProgress(0);
			setStatus("Please select at least one scoring file from the table above before loading.", "error");
			if (btn) {
				btn.classList.remove("btn-secondary", "btn-danger");
				btn.classList.add("btn-success");
				btn.innerHTML = btnOriginalHtml ?? "Fetch PGS Files";
			}
			return;
		}

		const build = getPgsBuild();
		setStatus(`Loading 0 of ${selectedIds.length} model(s) for GRCh${build}…`);
		setProgress(5);
		if (txtsDiv) txtsDiv.style.display = "block";

		// Fetch PGS text files using the SDK (getPgsTxt loads one id at a time,
		// returning an array each). Track completions + per-id success as promises
		// settle so the bar advances and failures can be reported as comments.
		// The 4th arg is the genome build (37/38); GRCh37 and GRCh38 cache separately.
		let done = 0;
		let succeeded = 0;
		const total = selectedIds.length;
		const results = await Promise.all(selectedIds.map(id =>
			getPgsTxt(id, undefined, true, build)
				.then(r => { const arr = Array.isArray(r) ? r : (r ? [r] : []); if (arr.length) succeeded++; return arr; })
				.catch(err => { console.error(`Failed to load PGS ${id}:`, err); return []; })
				.finally(() => {
					done++;
					setProgress(5 + (done / total) * 90);
					setStatus(`Loading ${done} of ${total} model(s)…`);
				})
		));
		const pgsTxts = results.flat();

		// Merge into anything already loaded (e.g. example models loaded in the PRS tab)
		// instead of replacing it, so fetching here does not silently drop them and force
		// calculatePRS to re-fetch.
		const prevTxts = Array.isArray(window.loadedPgsTxts) ? window.loadedPgsTxts : [];
		const fetchedIds = new Set(pgsTxts.map(p => p?.id ?? p?.meta?.pgs_id).filter(Boolean));
		window.loadedPgsTxts = prevTxts
			.filter(p => !fetchedIds.has(p?.id ?? p?.meta?.pgs_id))
			.concat(pgsTxts);
		console.log(`\n=== Results saved to window.loadedPgsTxts ===`);

		// Completion feedback, with error comments for any models that failed.
		setProgress(100);
		if (progressBar) progressBar.classList.remove("progress-bar-animated");
		const failedCount = total - succeeded;
		if (failedCount > 0) {
			if (progressBar) progressBar.classList.replace("bg-success", "bg-danger");
			setStatus(`Loaded ${succeeded} of ${total} model(s). <span class="fw-semibold">${failedCount} model(s) failed to load</span> — the PGS Catalog file server may be unreachable. See the browser console for details.`, "error");
			if (btn) {
				btn.classList.remove("btn-secondary", "btn-success");
				btn.classList.add("btn-danger");
				btn.innerHTML = `<i class="fa fa-exclamation-triangle me-1"></i>Retry Load`;
			}
		} else {
			setStatus(`Loaded ${succeeded} of ${total} model(s).`, "success");
			if (btn) {
				btn.classList.remove("btn-danger", "btn-success");
				btn.classList.add("btn-secondary");
				btn.innerHTML = `<i class="fa fa-check me-1"></i>Loaded`;
			}
		}

		const nextToPrsBtn = document.getElementById('nextToPrsBtn');
		if (nextToPrsBtn) nextToPrsBtn.style.display = '';

		// Show summary of loaded files
		renderLoadedPgsTable(txtsDiv, pgsTxts, selectedScores);

		// Also update the Calculate PRS tab's "1.) Select Weight Files" section
		updatePrsScoresDisplay(pgsTxts, selectedScores);

		console.log("Loaded PGS files:", pgsTxts);

	} catch (err) {
		console.error("fetchScoresTxts error:", err);
		setProgress(100);
		if (progressBar) {
			progressBar.classList.remove("progress-bar-animated");
			progressBar.classList.replace("bg-success", "bg-danger");
		}
		setStatus(`Error loading models: ${err.message}`, "error");
		if (btn) {
			btn.classList.remove("btn-secondary", "btn-success");
			btn.classList.add("btn-danger");
			btn.innerHTML = `<i class="fa fa-exclamation-triangle me-1"></i>Retry Load`;
		}
	} finally {
		if (btn) btn.disabled = false;
	}
}

/**
 * Render loaded PGS table.
 */
function renderLoadedPgsTable(txtsDiv, pgsTxts, selectedScores) {
	if (!txtsDiv) return;
	
	const rows = pgsTxts.map((pgs, idx) => {
		const id = escapeHtml(pgs?.id ?? pgs?.meta?.pgs_id ?? "");
		const variantCount = pgs?.dt?.length ?? 0;
		const score = selectedScores.find(s => s.id === pgs.id);
		const trait = escapeHtml(score?.trait_reported ?? "");
		
		return `
			<tr>
				<td>${idx + 1}</td>
				<td>${id}</td>
				<td title="${escapeHtml(score?.trait_reported ?? '')}">${trait.length > 20 ? trait.slice(0,20) + '...' : trait}</td>
				<td>${variantCount.toLocaleString()}</td>
			</tr>`;
	}).join("");
	
	txtsDiv.innerHTML = `
		<h6 class="mt-3">Loaded PGS Scoring Files</h6>
		<div class="table-responsive">
			<table class="table table-sm table-striped">
				<thead class="table-dark">
					<tr>
						<th>#</th>
						<th>PGS ID${colHelp(PGS_COL_HELP.id)}</th>
						<th>Trait${colHelp(PGS_COL_HELP.trait)}</th>
						<th>Variants${colHelp("Number of variant rows parsed from the harmonized (GRCh37) scoring file into memory.")}</th>
					</tr>
				</thead>
				<tbody>${rows}</tbody>
			</table>
		</div>
		<p class="small text-muted">Files ready for PRS calculation. Go to Calculate PRS tab and click "Calculate PRS".</p>`;
}

/**
 * Update the Calculate PRS tab's weight files display.
 * @param {Array} pgsTxts - Loaded PGS text files
 * @param {Array} selectedScores - Selected score metadata
 */
function updatePrsScoresDisplay(pgsTxts, selectedScores) {
	const prsScoresDiv = document.getElementById("prsScoresDiv");

	if (prsScoresDiv) {
		prsScoresDiv.textContent = `Loaded ${pgsTxts.length} scoring file(s) from the Select Risk Models tab.`;
	}

	// The table itself is owned by calculatePrs.js so fetched and example models merge.
	window.renderPrsScoresTable?.();
}

window.updatePrsScoresDisplay = updatePrsScoresDisplay;
window.fetchScoresTxts = fetchScoresTxts;

// Genome build (37 or 38) selected in the Select Risk Models tab. Determines which
// harmonized scoring file (GRCh37 vs GRCh38) getPgsTxt() fetches; the SDK caches the
// two builds under separate keys. Defaults to 37 when the selector is absent.
function getPgsBuild() {
	const checked = document.querySelector('input[name="pgsBuild"]:checked');
	return Number(checked?.value) === 38 ? 38 : 37;
}
window.getPgsBuild = getPgsBuild;

// Wire up the Fetch Files button in the Select Risk Models tab
const fetchScoresBtn = document.getElementById("fetchScoresBtn");
if (fetchScoresBtn) {
	fetchScoresBtn.addEventListener("click", fetchScoresTxts);
}

const fetchPgsFilesBtn = document.getElementById("fetchPgsFilesBtn");
if (fetchPgsFilesBtn) {
	fetchPgsFilesBtn.addEventListener("click", fetchScoresTxts);
}

// --- Direct PGS ID entry ---

/**
 * Parse a free-text string of PGS IDs into a validated array of uppercase IDs.
 * Accepts comma, space, semicolon, or newline as delimiters.
 * Returns only strings matching the PGS + digits pattern.
 */
function parsePgsIdInput(raw) {
	return raw
		.split(/[\s,;]+/)
		.map(s => s.trim().toUpperCase())
		.filter(s => /^PGS\d+$/.test(s));
}

/**
 * Add PGS IDs typed directly into the text input to the current selection.
 * Looks up metadata from already-loaded catalog data first; falls back to
 * fetching from the PGS Catalog REST API for unknown IDs.
 */
async function addPgsByDirectInput() {
	const inputEl = document.getElementById("directPgsInput");
	const statusEl = document.getElementById("directPgsStatus");

	if (!inputEl) return;

	const ids = parsePgsIdInput(inputEl.value);
	if (ids.length === 0) {
		if (statusEl) statusEl.textContent = "No valid PGS IDs found. Use format: PGS000001";
		return;
	}

	// Enforce global selection cap
	const remaining = MAX_SELECTION - selectedPgsIds.size;
	if (remaining <= 0) {
		if (statusEl) statusEl.textContent = `Selection is already at the maximum of ${MAX_SELECTION}. Deselect some entries first.`;
		return;
	}
	const idsToAdd = ids.slice(0, remaining);
	if (ids.length > remaining) {
		if (statusEl) statusEl.textContent = `Only ${remaining} slot(s) remaining — adding first ${remaining} of ${ids.length} IDs.`;
	}

	if (statusEl) statusEl.textContent = `Looking up ${idsToAdd.length} ID(s)...`;

	// Build a lookup from already-loaded catalog entries
	const catalogLookup = new Map(
		[...allTraitScores, ...allCategoryScores].map(s => [s?.id ?? "", s])
	);

	const toFetch = [];
	for (const id of idsToAdd) {
		if (selectedPgsIds.has(id)) continue; // already selected
		const known = catalogLookup.get(id);
		if (known) {
			selectedPgsIds.add(id);
			selectedScoresMap.set(id, known);
		} else {
			toFetch.push(id);
		}
	}

	// Fetch metadata for IDs not in local cache
	if (toFetch.length > 0) {
		if (statusEl) statusEl.textContent = `Fetching metadata for ${toFetch.length} unknown ID(s)...`;
		try {
			const result = await fetchSomeScores(toFetch);
			const fetched = result?.scores ?? [];
			const fetchedMap = new Map(fetched.map(s => [s?.id ?? "", s]));
			for (const id of toFetch) {
				const score = fetchedMap.get(id) ?? { id }; // stub if not found
				selectedPgsIds.add(id);
				selectedScoresMap.set(id, score);
			}
		} catch (err) {
			console.error("addPgsByDirectInput: fetchSomeScores error", err);
			// Add stubs so the IDs are still selectable
			for (const id of toFetch) {
				selectedPgsIds.add(id);
				selectedScoresMap.set(id, { id });
			}
		}
	}

	updateGlobalSelectionCount();
	window.onPgsSelectionChange?.();

	const addedCount = idsToAdd.filter(id => selectedPgsIds.has(id)).length;
	if (statusEl) {
		statusEl.textContent = `Added ${addedCount} ID(s). Total selected: ${selectedPgsIds.size} / ${MAX_SELECTION}.`;
		statusEl.classList.remove("text-danger");
		statusEl.classList.add("text-success");
		setTimeout(() => {
			statusEl.classList.remove("text-success");
			statusEl.classList.add("text-muted");
		}, 3000);
	}
	inputEl.value = "";
}

const addPgsByIdBtn = document.getElementById("addPgsByIdBtn");
if (addPgsByIdBtn) {
	addPgsByIdBtn.addEventListener("click", addPgsByDirectInput);
}

// Also allow pressing Enter in the textarea to trigger the add
const directPgsInput = document.getElementById("directPgsInput");
if (directPgsInput) {
	directPgsInput.addEventListener("keydown", (e) => {
		if (e.key === "Enter" && !e.shiftKey) {
			e.preventDefault();
			addPgsByDirectInput();
		}
	});
}

// --- window.sdk namespace (scores/catalog) ---
window.sdk = Object.assign(window.sdk ?? {}, {
	// PGS selection
	getSelectedPgsIds: () => Array.from(selectedPgsIds),
	getSelectedScores: () => Array.from(selectedScoresMap.values()),
	clearSelectedScores: window.clearSelectedScores,

	// Catalog UI
	onPgsTraitChange: window.onPgsTraitChange,
	fetchScoresTxts,
	updatePrsScoresDisplay,
	getPgsBuild,
});