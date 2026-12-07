import { getPgsTxt, parseScore } from "../sdk/pgsSdk.js";
import { MatchOptimized } from "../sdk/prs.js";
import { scoreFastImpute } from "../sdk/fastImpute.js";
// import { parsePGP23, get23Txt } from "../sdk/get23me.js";
import { get23Txt } from "../sdk/pgpSdk.js";
import localforage from "localforage";
import { NOTEBOOKS } from "./notebookLinks.js";
import { getScoringMethod, getImputedModel, loadFastImputeModel } from "./scoringMethod.js";
import { loadSavedResults, loadSavedPrs313, savedResultFor, ancestryFor, inferAncestry, ancestryCellHtml, ancestryText, ANCESTRY_HELP } from "./ancestry.js";
console.log("calculatePrs.js loaded");



// Calculate PRS for a given PGS and 23andMe genome data.
//
// Workflow (driven by buttons in the PRS tab):
//   1. LOAD SCORES — fetchScores() (selected in the Select Risk Models tab) or
//      loadExampleScores() (selection + EXAMPLE_SCORES). Both call
//      loadScoresFromList(), which loads each PGS id one at a time via getPgsTxt()
//      (fetch + parse + cache). Results populate loadedScores + window.loadedPgsTxts.
//   2. LOAD USERS — fetchUsers() (selected in the 23andMe Data tab) or
//      loadExampleUsers() (EXAMPLE_USERS). Both call loadUsersFromList(), which
//      loads each genome one file at a time via get23Txt() (fetch + parse +
//      cache). Results populate loadedUsers + window.loadedUsers.
//   3. CALCULATE — calculatePRS() takes the checked users x checked scores, then for
//      each pair calls calculateAndCachePRS() → MatchOptimized() (the actual PRS math) and
//      organizeResultsByAllele() (groups matches by 0/1/2 effect alleles for plots).
//      Results are cached (getCachedPRS/setCachedPRS), exposed on window.prsResults,
//      and rendered as a table.
//
// Helpers:
//   - Caching: getCachedPRS/setCachedPRS (per user+PGS); clearPRSCache /
//     clearPGSCache / clearGenomeCache wipe each localforage namespace.
//   - Rendering: renderScoresTable, renderUsersTable, escapeHtml, getCheckedIds.
//   - User metadata: resolveUserFilePath, resolveUserName, nameFromFilename.
//   - Public API mirrored under window.sdk at the bottom of the file.
//
// Track what has been loaded
let loadedScores = []; // parsed PGS scoring files (metadata objects)
let loadedUsers = []; // parsed 23andMe genome data ({ user, parsed })
let imputedResultsByModel = {}; // FastImpute results from each model's last calculation, by model id

/** Results of the FastImpute model picked in the scoring-method control. */
function activeImputedResults() {
	return imputedResultsByModel[getImputedModel().id] ?? [];
}

const prsProgressBars = new Map();

function ensureProgressBar(key, statusEl) {
	if (!statusEl) return null;
	if (prsProgressBars.has(key)) return prsProgressBars.get(key);

	const wrap = document.createElement("div");
	wrap.className = "progress mt-2 prs-progress";
	wrap.style.height = "8px";
	// Cap the bar at ~1/3 of the section width so it reads as a compact
	// indicator rather than spanning the full page.
	wrap.style.maxWidth = "33%";

	const bar = document.createElement("div");
	bar.className = "progress-bar progress-bar-striped";
	bar.setAttribute("role", "progressbar");
	bar.setAttribute("aria-valuemin", "0");
	bar.setAttribute("aria-valuemax", "100");
	bar.setAttribute("aria-valuenow", "0");
	bar.style.width = "0%";

	wrap.appendChild(bar);
	statusEl.insertAdjacentElement("afterend", wrap);

	const entry = { wrap, bar, hideTimer: null };
	prsProgressBars.set(key, entry);
	return entry;
}

function setProgressBar(key, statusEl, percent) {
	const entry = ensureProgressBar(key, statusEl);
	if (!entry) return;
	const p = Math.max(0, Math.min(100, Math.round(percent)));
	// New activity cancels any pending fade-out and shows the bar again.
	if (entry.hideTimer) { clearTimeout(entry.hideTimer); entry.hideTimer = null; }
	entry.wrap.classList.remove("progress-done");
	entry.wrap.style.display = "";
	entry.bar.style.width = `${p}%`;
	entry.bar.setAttribute("aria-valuenow", String(p));
	if (p >= 100) {
		// Complete: show the filled bar briefly, then fade it away so it doesn't
		// linger as clutter once the load is done.
		entry.hideTimer = setTimeout(() => {
			entry.wrap.classList.add("progress-done");
			entry.hideTimer = setTimeout(() => {
				entry.wrap.style.display = "none";
				entry.wrap.classList.remove("progress-done");
				entry.hideTimer = null;
			}, 700);
		}, 900);
	}
}

/*** Get cached PRS result for a user+PGS combination.
 * @param {string} userId - User ID
 * @param {string} pgsId - PGS ID
 * @returns {Promise<Object|null>} Cached result or null if not found
 */
async function getCachedPRS(userId, pgsId) {
	try {
		const key = `PRS: ${userId}_${pgsId}`;
		const cache = await localforage.getItem(key) || {};
		const result = cache[key] ?? null;

		if (result) {
			console.log(`Cache hit for ${userId}_${pgsId}`);
		}

		return result;
	} catch (err) {
		console.warn('Failed to read PRS cache:', err);
		return null;
	}
}

/*** Store PRS result in cache.
 * @param {string} userId - User ID
 * @param {string} pgsId - PGS ID
 * @param {Object} result - PRS calculation result
 */
async function setCachedPRS(userId, pgsId, result) {
	console.log(`Caching PRS result for key ${userId}_${pgsId}`);
	try {
		const key = `PRS: ${userId}_${pgsId}`;
		const cache = await localforage.getItem(key) || {};

		cache[key] = { ...result, cachedAt: new Date().toISOString() };
		await localforage.setItem(key, cache);
	} catch (err) {
		console.warn('Failed to write PRS cache:', err);
	}
}

/*** Clear all cached PRS results (keys starting with "PRS:").
 */
async function clearPRSCache() {
	const keys = await localforage.keys();
	const prsKeys = keys.filter(k => k.startsWith('PRS:'));
	for (const key of prsKeys) {
		await localforage.removeItem(key);
	}
	console.log(`PRS cache cleared: removed ${prsKeys.length} item(s)`);

	// Reset the Calculate PRS results table and status.
	window.prsResults = [];
	if (window.sdk) window.sdk.prsResults = [];
	imputedResultsByModel = {};
	window.prsImputedResults = [];
	if (typeof window.invalidateClusterCache === "function") window.invalidateClusterCache();
	const resultsDiv = document.getElementById("prsResultsDiv");
	if (resultsDiv) resultsDiv.innerHTML = "";
	const statusEl = document.getElementById("prsResultsStatus");
	if (statusEl) statusEl.textContent = "";
}
window.clearPRSCache = clearPRSCache;

/*** Clear PGS scoring file cache (pgs:PGS* keys only, not trait/category summaries)
 */
async function clearPGSCache() {
	console.log("Clearing PGS scoring cache...");
	const keys = await localforage.keys();
	// Only clear keys like "pgs:PGS000001", not "pgs:trait-summary" or "pgs:all-score-summary"
	const pgsKeys = keys.filter(k => k.startsWith('PGS_Catalog:id-PGS'));
	for (const key of pgsKeys) {
		await localforage.removeItem(key);
	}
	console.log(`PGS scoring cache cleared: removed ${pgsKeys.length} item(s)`);

	// Reset the loaded risk models table and status.
	loadedScores = [];
	window.loadedPgsTxts = [];
	const scoresAction = document.getElementById("prsScoresAction");
	if (scoresAction) scoresAction.innerHTML = "";
	const scoresStatus = document.getElementById("prsScoresDiv");
	if (scoresStatus) scoresStatus.textContent = "Choose a risk model from the PGS Catalog, or load example scores below to get started.";

	return pgsKeys.length;
}
window.clearPGSCache = clearPGSCache;

/*** Clear genome/23andMe cache (Genome:23andMe-txt-* keys only, not metadata)
 */
async function clearGenomeCache() {
	const keys = await localforage.keys();
	// Only clear keys like "Genome:23andMe-txt-hu09B28E", not metadata keys
	const genomeKeys = keys.filter(k => k.startsWith('Genome:23andMe-txt-'));
	for (const key of genomeKeys) {
		await localforage.removeItem(key);
	}
	console.log(`Genome cache cleared: removed ${genomeKeys.length} item(s)`);

	// Reset the loaded participants table and status.
	loadedUsers = [];
	window.loadedUsers = [];
	const usersAction = document.getElementById("prsUsersAction");
	if (usersAction) usersAction.innerHTML = "";
	const usersStatus = document.getElementById("prsUsersdiv");
	if (usersStatus) usersStatus.textContent = "Choose a 23andMe file from your data, or load example users below to get started.";

	return genomeKeys.length;
}
window.clearGenomeCache = clearGenomeCache;

/*** Reset the Calculate PRS tab to its initial, empty state: clear the loaded
 * genomes, loaded risk models, and computed results shown in this tab, drop any
 * lingering progress bars, and restore each step's placeholder text.
 *
 * This does NOT delete cached data (use the per-step "Clear Cache" buttons for
 * that) and does not change the selections made in the Genomic Data / Risk
 * Models tabs — reloading examples or recalculating restores everything.
 */
function resetPrsTab() {
	if (!window.confirm("Reset the Calculate PRS tab? This clears the loaded genomes, risk models, and results shown here. Cached data is not deleted and can be reloaded.")) return;

	// In-memory state for this tab.
	loadedScores = [];
	loadedUsers = [];
	window.loadedPgsTxts = [];
	window.loadedUsers = [];
	window.prsResults = [];
	if (window.sdk) window.sdk.prsResults = [];
	imputedResultsByModel = {};
	window.prsImputedResults = [];

	// Results-table paging/sort state.
	_prsResults = [];
	_prsResultsDiv = null;
	_prsResultsPage = 1;
	_prsResultsSort = { idx: -1, dir: 1 };

	// Remove any progress bars left in the DOM and cancel their fade timers.
	for (const entry of prsProgressBars.values()) {
		if (entry?.hideTimer) clearTimeout(entry.hideTimer);
		entry?.wrap?.remove();
	}
	prsProgressBars.clear();

	// Clear the tables, results, status, and heatmap.
	const usersAction = document.getElementById("prsUsersAction");
	if (usersAction) usersAction.innerHTML = "";
	const scoresAction = document.getElementById("prsScoresAction");
	if (scoresAction) scoresAction.innerHTML = "";
	const resultsDiv = document.getElementById("prsResultsDiv");
	if (resultsDiv) resultsDiv.innerHTML = "";
	const resultsStatus = document.getElementById("prsResultsStatus");
	if (resultsStatus) resultsStatus.textContent = "";
	const heatmap = document.getElementById("container-id-1");
	if (heatmap) heatmap.innerHTML = "";

	// Restore the step-1 and step-2 placeholder prompts (matches index.html).
	const usersStatus = document.getElementById("prsUsersdiv");
	if (usersStatus) usersStatus.innerHTML = 'Upload your 23andMe file and/or choose from available 23andMe files, or load examples below to get started. <a href="#" onclick="document.querySelector(\'.tablinks[onclick*=GenomicData]\').click(); return false;">Go to 23andMe Data →</a>';
	const scoresStatus = document.getElementById("prsScoresDiv");
	if (scoresStatus) scoresStatus.innerHTML = 'Choose a risk model from the PGS Catalog, or load example models below to get started. <a href="#" onclick="document.querySelector(\'.tablinks[onclick*=PGSCatalog]\').click(); return false;">Go to Select Risk Models →</a>';

	// Clear any cluster/heatmap derived from the (now empty) results.
	if (typeof window.invalidateClusterCache === "function") window.invalidateClusterCache();
	if (typeof window.renderCluster === "function") {
		try { window.renderCluster(); } catch (e) { console.error("renderCluster error during reset:", e); }
	}

	console.log("Calculate PRS tab reset.");
}
window.resetPrsTab = resetPrsTab;

/* -------------------------------------------------------------------------- *
 * Download helpers for the PRS tab.
 *   §1 "Select Risk Models"  -> selected PGS models (window.getSelectedScores)
 *   §3 "Calculate PRS"       -> computed PRS results (window.prsResults)
 * Each is offered as JSON (full objects) and CSV (curated columns).
 * -------------------------------------------------------------------------- */

/** Trigger a browser download of `content` as a file. */
function triggerDownload(content, filename, mime) {
	const blob = new Blob([content], { type: mime });
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = filename;
	a.click();
	URL.revokeObjectURL(url);
}

/** Escape a single CSV cell (quote if it contains a comma, quote, or newline). */
function csvCell(value) {
	if (value === null || value === undefined) return "";
	const s = String(value);
	return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Build a CSV string from a header array and an array of row arrays. */
function rowsToCsv(headers, rows) {
	const lines = [headers.map(csvCell).join(",")];
	for (const row of rows) lines.push(row.map(csvCell).join(","));
	return lines.join("\n");
}

/** Filesystem-safe timestamp for download filenames, e.g. 2026-07-28-14-30-05. */
function downloadTimestamp() {
	return new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
}

/** Risk models shown in the PRS tab's models table: the Select Risk Models tab's
 * selection merged with models loaded here (examples / fetched). Using the same source
 * as the table means whatever is listed can always be downloaded. */
function getSelectedRiskModels() {
	return getPrsDisplayScores();
}

/** weight_type for a model: from the parsed scoring file header when it is loaded,
 * otherwise from the catalog metadata. "NR" = not reported. */
function riskModelWeightType(score) {
	const txts = Array.isArray(window.loadedPgsTxts) ? window.loadedPgsTxts : [];
	const txt = txts.find(t => (t?.id ?? t?.meta?.pgs_id) === score?.id);
	return txt?.meta?.weight_type ?? score?.weight_type ?? "NR";
}

/** Download the models' metadata as JSON: the catalog record for each model plus the
 * full `#key=value` header block parsed from its scoring file. The header is available
 * as soon as the scoring files are loaded (step 2) — running Calculate PRS is not
 * required. The scoring-file variant rows are not included. */
function downloadRiskModelsJson() {
	const models = getSelectedRiskModels();
	if (!models.length) { alert("No risk models listed. Select models in the PGS Catalog or load the example models first."); return; }
	const txts = Array.isArray(window.loadedPgsTxts) ? window.loadedPgsTxts : [];
	const payload = models.map(m => {
		// Drop internal "_" keys (e.g. _parsed) so the file stays metadata, not a data dump.
		const record = Object.fromEntries(Object.entries(m ?? {}).filter(([k]) => !k.startsWith("_")));
		const txt = txts.find(t => (t?.id ?? t?.meta?.pgs_id) === m?.id);
		return { ...record, meta: txt?.meta ?? null };
	});
	const missing = payload.filter(p => p.meta == null).length;
	if (missing > 0) {
		console.warn(`${missing} model(s) have no parsed scoring file yet; their "meta" is null. Load the scoring files first.`);
	}
	triggerDownload(JSON.stringify(payload, null, 2), `risk_models_${downloadTimestamp()}.json`, "application/json");
}

/** Download the models table as CSV (the rows shown above). */
function downloadRiskModelsCsv() {
	const models = getSelectedRiskModels();
	if (!models.length) { alert("No risk models listed. Select models in the PGS Catalog or load the example models first."); return; }
	const headers = ["PGS ID", "Name", "Trait", "Weight Type", "Variants", "Release Date"];
	const rows = models.map(m => [
		m?.id ?? "",
		m?.name ?? "",
		m?.trait_reported ?? "",
		riskModelWeightType(m),
		m?.variants_number ?? "",
		m?.date_release ?? "",
	]);
	triggerDownload(rowsToCsv(headers, rows), `risk_models_${downloadTimestamp()}.csv`, "text/csv");
}

/** Download the computed PRS results as JSON (full result objects). */
function downloadRiskScoresJson() {
	const results = Array.isArray(window.prsResults) ? window.prsResults : [];
	if (!results.length) { alert("No PRS results yet. Click \"Calculate PRS\" first."); return; }
	triggerDownload(JSON.stringify(results, null, 2), `risk_scores_${downloadTimestamp()}.json`, "application/json");
}

/** Download the computed PRS results as CSV (matches the results table columns). */
function downloadRiskScoresCsv() {
	const results = Array.isArray(window.prsResults) ? window.prsResults : [];
	if (!results.length) { alert("No PRS results yet. Click \"Calculate PRS\" first."); return; }
	const headers = [
		"Participant ID", "Name", "PGS ID", "PRS Score", "Weight Type", "Matched Alleles",
		"Zero Allele Count", "One Allele Count", "Two Allele Count",
		"Total Variants", "Unmatched Variants", "Missing Genotypes",
		"Match Rate", "Weight Coverage", "Source",
	];
	const rows = results.map(r => {
		const org = r.organized?.summary ?? {};
		return [
			r.userId ?? "",
			r.userName ?? "",
			r.pgsId ?? "",
			typeof r.PRS === "number" ? r.PRS : (r.PRS ?? ""),
			r.weightType ?? r.pgs?.meta?.weight_type ?? "NR",
			r.alleles?.length ?? 0,
			org.zeroAlleleCount ?? "",
			org.oneAlleleCount ?? "",
			org.twoAlleleCount ?? "",
			r.totalVariants ?? "",
			r.unmatchedVariants ?? "",
			r.missingGenotypes ?? "",
			org.matchRate ?? "",
			Number.isFinite(r.weightCoverage) ? (r.weightCoverage * 100).toFixed(2) + "%" : "",
			r.fromCache ? "cached" : "calculated",
		];
	});
	triggerDownload(rowsToCsv(headers, rows), `risk_scores_${downloadTimestamp()}.csv`, "text/csv");
}

window.downloadRiskModelsJson = downloadRiskModelsJson;
window.downloadRiskModelsCsv = downloadRiskModelsCsv;
window.downloadRiskScoresJson = downloadRiskScoresJson;
window.downloadRiskScoresCsv = downloadRiskScoresCsv;


/**
 * Organize PRS match results by allele count (0, 1, or 2).
 * Returns structured data suitable for plotting or analysis.
 * @param {Object} matchResult - Result from MatchOptimized function (contains pgsMatchMy23, alleles, calcRiskScore, PRS, etc.)
 * @param {Object} pgsData - Parsed PGS scoring file (contains cols, dt, meta)
 * @returns {Object} Organized data with matched/not_matched/matched_by_alleles breakdown
 */
function organizeResultsByAllele(matchResult, pgsData) {
	const obj = {};
	const indChr = pgsData.cols.indexOf('hm_chr');
	const indPos = pgsData.cols.indexOf('hm_pos');
	const indBeta = pgsData.cols.indexOf('effect_weight');

	// Extract matched PGS variants from pgsMatchMy23
	// Each element in pgsMatchMy23 is [23andMe variant(s), ..., PGS variant]
	const matched = matchResult.pgsMatchMy23.map(v => {
		if (v.length === 2) {
			return v[1]; // [23andMe, PGS]
		} else if (v.length >= 3) {
			return v[v.length - 1]; // Last element is PGS variant
		}
		return null;
	}).filter(Boolean);

	// Helper function to combine arrays into array of objects
	function Push(data, subdata) {
		return subdata.map((_, i) => {
			return Object.entries(data).reduce((a, [k, arr]) => (a[k] = arr[i], a), {});
		});
	}

	// --- MATCHED (all) ---
	const matched_risk = matched.map(j => j[indBeta]);
	const matched_chrPos = matched.map(j => `Chr${j[indChr]}.${j[indPos]}`);

	obj.matched = {
		chrPos: matched_chrPos,
		dt: matched,
		alleles: matchResult.alleles,
		risk: matched_risk,
		allele: matchResult.alleles,
		risk_x_allele: matched_risk.map((r, i) => r * (matchResult.alleles[i] ?? 0)),
		category: Array(matched.length).fill("matched"),
		count: matched.length
	};

	// --- NOT MATCHED ---
	const notMatchData = pgsData.dt.filter(element => !matched.includes(element));
	const not_matched_chrPos = notMatchData.map(j => `Chr${j[indChr]}.${j[indPos]}`);
	const not_matched_risk = notMatchData.map(j => j[indBeta]);

	obj.not_matched = {
		chrPos: not_matched_chrPos,
		dt: notMatchData,
		risk: not_matched_risk,
		category: Array(notMatchData.length).fill(`${notMatchData.length} not matched`),
		count: notMatchData.length,
		size: Array(notMatchData.length).fill("9"),
		color: Array(notMatchData.length).fill("rgb(140, 140, 140)"),
		opacity: Array(notMatchData.length).fill("0.5"),
		symbol: Array(notMatchData.length).fill("x"),
		hoverinfo: Array(notMatchData.length).fill("all")
	};

	// --- ALL VARIANTS ---
	const allData = pgsData.dt;
	const allData_chrPos = allData.map(j => `Chr${j[indChr]}.${j[indPos]}`);
	const allData_risk = allData.map(j => j[indBeta]);

	obj.all = {
		chrPos: allData_chrPos,
		dt: allData,
		risk: allData_risk,
		category: Array(allData.length).fill(" "),
		count: allData.length,
		size: Array(allData.length).fill("10"),
		color: Array(allData.length).fill("green"),
		opacity: Array(allData.length).fill("0"),
		symbol: Array(allData.length).fill("square"),
		hoverinfo: Array(allData.length).fill("none")
	};

	// --- MATCHED BY ALLELE COUNT (0, 1, 2) ---
	const alleles = matchResult.alleles;

	// Filter indices by allele count
	const zero_allele_idx = alleles.map((elm, idx) => elm === 0 ? idx : '').filter(x => x !== '');
	const one_allele_idx = alleles.map((elm, idx) => elm === 1 ? idx : '').filter(x => x !== '');
	const two_allele_idx = alleles.map((elm, idx) => elm === 2 ? idx : '').filter(x => x !== '');

	// Filter matched variants by allele count
	const zero_allele = matched.filter((_, idx) => alleles[idx] === 0);
	const one_allele = matched.filter((_, idx) => alleles[idx] === 1);
	const two_allele = matched.filter((_, idx) => alleles[idx] === 2);

	// Build chr.pos arrays
	const zero_allele_chrpos = zero_allele_idx.map(i => `Chr${matched[i][indChr]}.${matched[i][indPos]}`);
	const one_allele_chrpos = one_allele_idx.map(i => `Chr${matched[i][indChr]}.${matched[i][indPos]}`);
	const two_allele_chrpos = two_allele_idx.map(i => `Chr${matched[i][indChr]}.${matched[i][indPos]}`);

	obj.matched_by_alleles = {
		zero_allele: {
			chrPos: zero_allele_chrpos,
			dt: zero_allele,
			risk: zero_allele_idx.map(i => matched[i][indBeta]),
			allele: Array(zero_allele.length).fill(0),
			risk_x_allele: Array(zero_allele.length).fill(0),
			riskScores: zero_allele_idx.map(i => matchResult.calcRiskScore[i]),
			category: Array(zero_allele.length).fill(`${zero_allele.length} matched, zero alleles`),
			count: zero_allele.length,
			size: Array(zero_allele.length).fill("8"),
			color: Array(zero_allele.length).fill("#17becf"),
			opacity: Array(zero_allele.length).fill("1"),
			symbol: Array(zero_allele.length).fill("circle"),
			hoverinfo: Array(zero_allele.length).fill("all")
		},
		one_allele: {
			chrPos: one_allele_chrpos,
			dt: one_allele,
			risk: one_allele_idx.map(i => matched[i][indBeta]),
			allele: Array(one_allele.length).fill(1),
			risk_x_allele: one_allele_idx.map(i => matched[i][indBeta] * 1),
			riskScores: one_allele_idx.map(i => matchResult.calcRiskScore[i]),
			category: Array(one_allele.length).fill(`${one_allele.length} matched, one allele`),
			count: one_allele.length,
			size: Array(one_allele.length).fill("8"),
			color: Array(one_allele.length).fill("navy"),
			opacity: Array(one_allele.length).fill("1"),
			symbol: Array(one_allele.length).fill("diamond"),
			hoverinfo: Array(one_allele.length).fill("all")
		},
		two_allele: {
			chrPos: two_allele_chrpos,
			dt: two_allele,
			risk: two_allele_idx.map(i => matched[i][indBeta]),
			allele: Array(two_allele.length).fill(2),
			risk_x_allele: two_allele_idx.map(i => matched[i][indBeta] * 2),
			riskScores: two_allele_idx.map(i => matchResult.calcRiskScore[i]),
			category: Array(two_allele.length).fill(`${two_allele.length} matched, two alleles`),
			count: two_allele.length,
			size: Array(two_allele.length).fill("10"),
			color: Array(two_allele.length).fill("#d62728"),
			opacity: Array(two_allele.length).fill("1"),
			symbol: Array(two_allele.length).fill("square"),
			hoverinfo: Array(two_allele.length).fill("all")
		}
	};

	// --- COMBINED ITEMS for plotting (like plotAllMatchByEffect4) ---
	const items = Push(obj.all, obj.all.risk).concat(
		Push(obj.not_matched, obj.not_matched.risk)).concat(
		Push(obj.matched_by_alleles.zero_allele, obj.matched_by_alleles.zero_allele.risk)).concat(
		Push(obj.matched_by_alleles.one_allele, obj.matched_by_alleles.one_allele.risk)).concat(
		Push(obj.matched_by_alleles.two_allele, obj.matched_by_alleles.two_allele.risk));

	obj.items = items;

	// Summary stats
	obj.summary = {
		totalPgsVariants: pgsData.dt.length,
		totalMatched: matched.length,
		totalNotMatched: notMatchData.length,
		zeroAlleleCount: zero_allele.length,
		oneAlleleCount: one_allele.length,
		twoAlleleCount: two_allele.length,
		matchRate: (matched.length / pgsData.dt.length * 100).toFixed(2) + "%",
		// Model variants whose locus was absent from the genome file or returned a no-call.
		missingGenotypes: matchResult.missingGenotypes ?? null,
		// Fraction of the model's total absolute effect weight represented by matched variants.
		weightCoverage: matchResult.weightCoverage ?? null,
		// Reported by the scoring file; not inferred from the weights.
		weightType: matchResult.weightType ?? pgsData.meta?.weight_type ?? "NR",
		PRS: matchResult.PRS,
		pgsId: matchResult.pgs_id ?? pgsData.meta?.pgs_id,
		trait: pgsData.meta?.trait_mapped ?? pgsData.meta?.trait_reported ?? ""
	};

	return obj;
}
window.organizeResultsByAllele = organizeResultsByAllele;


/** Bundled v5 example users. */
const EXAMPLE_USERS = [
	{
		id: "hu09B28E",
		name: "Joshua Yoakem",
		participant_id: "hu09B28E",
		publishedDate: "2025-01-27",
		gender: null,
		ethnicity: null,
		race: null,
		version: "v5",
		build: 37,
		genotypes: [{
			filename: "PGP_hu09B28E_genome_Joshua_Yoakem_v5_Full_20250127054538.txt",
			filetype: "23andme",
			download_url: "data/PGP_hu09B28E_genome_Joshua_Yoakem_v5_Full_20250127054538.txt"
		}]
	},
	{
		id: "hu0F2E0D",
		name: "Cajun",
		participant_id: "hu0F2E0D",
		publishedDate: "2023-11-21",
		gender: null,
		ethnicity: null,
		race: null,
		version: "v5",
		build: 37,
		genotypes: [{
			filename: "PGP_hu0F2E0D_genome_Cajun_v5_Full_20231121192441.txt",
			filetype: "23andme",
			download_url: "data/PGP_hu0F2E0D_genome_Cajun_v5_Full_20231121192441.txt"
		}]
	},
	{
		id: "hu50801B",
		name: "Melinda Chaperlo",
		participant_id: "hu50801B",
		publishedDate: "2024-07-28",
		gender: "Female",
		ethnicity: "Not Hispanic or Latino",
		race: "White",
		version: "v5",
		build: 37,
		genotypes: [{
			filename: "PGP_hu50801B_genome_Melinda_Chaperlo_v5_Full_20240728204807_(1).txt",
			filetype: "23andme",
			download_url: "data/PGP_hu50801B_genome_Melinda_Chaperlo_v5_Full_20240728204807_(1).txt"
		}]
	},
	{
		id: "huBE0518",
		name: "Christopher Smith",
		participant_id: "huBE0518",
		publishedDate: "2023-09-26",
		gender: null,
		ethnicity: null,
		race: null,
		version: "v5",
		build: 37,
		genotypes: [{
			filename: "PGP_huBE0518_genome_Christopher_Smith_v5_Full_20230926164611.txt",
			filetype: "23andme",
			download_url: "data/PGP_huBE0518_genome_Christopher_Smith_v5_Full_20230926164611.txt"
		}]
	},
	{
		id: "angela_prochazka",
		name: "Angela Prochazka",
		participant_id: "angela_prochazka",
		publishedDate: "2018-02-16",
		gender: "Female",
		ethnicity: "Hispanic or Latino",
		race: "American Indian / Alaska Native, Hispanic or Latino, White",
		version: "v5",
		build: 37,
		genotypes: [{
			filename: "genome_Angela_Prochazka_v5_Full_20180216181631.txt",
			filetype: "23andme",
			download_url: "data/genome_Angela_Prochazka_v5_Full_20180216181631.txt"
		}]
	},
	{
		id: "lw",
		name: "LW",
		participant_id: "lw",
		publishedDate: "2017-09-24",
		gender: "Female",
		ethnicity: "Other",
		race: "Black or African American",
		version: "v5",
		build: 37,
		genotypes: [{
			filename: "genome_LW_v5_Full_20170924182428.txt",
			filetype: "23andme",
			download_url: "data/genome_LW_v5_Full_20170924182428.txt"
		}]
	},
	{
		id: "ritaann_valencia",
		name: "RitaAnn Valencia",
		participant_id: "ritaann_valencia",
		publishedDate: "2017-10-11",
		gender: "Female",
		ethnicity: "Hispanic or Latino",
		race: "Hispanic or Latino",
		version: "v5",
		build: 37,
		genotypes: [{
			filename: "genome_RitaAnn_Valencia_v5_Full_20171011005432.txt",
			filetype: "23andme",
			download_url: "data/genome_RitaAnn_Valencia_v5_Full_20171011005432.txt"
		}]
	},
];

/** Example PGS scores (sample entries) */
const EXAMPLE_SCORES = [
	{
		id: "PGS000001",
		name: "PRS77_BC",
		trait_reported: "Breast cancer",
		variants_number: 77,
		date_release: "2019-10-14",
		local_file: "data/PGS000001_hmPOS_GRCh37.txt"
	},
	{
		id: "PGS000004",
		name: "PRS313_BC",
		trait_reported: "Breast carcinoma",
		variants_number: 313,
		date_release: "2019-10-14",
		local_file: "data/PGS000004_hmPOS_GRCh37.txt"
	},
	{
		id: "PGS000055",
		name: "PRS_CRC",
		trait_reported: "Colorectal cancer",
		variants_number: 76,
		date_release: "2019-07-01",
		local_file: "data/PGS000055_hmPOS_GRCh37.txt"
	},
	{
		id: "PGS000740",
		name: "PRS128_LC",
		trait_reported: "Lung cancer",
		variants_number: 128,
		date_release: "2021-01-01",
		local_file: "data/PGS000740_hmPOS_GRCh37.txt"
	},
	{
		id: "PGS001808",
		name: "portability-PLR_191.11",
		trait_reported: "Brain cancer",
		variants_number: 117,
		date_release: "2022-07-28",
		local_file: "data/PGS001808_hmPOS_GRCh37.txt"
	}
];


/** Escape HTML special characters */
function escapeHtml(str) {
	const div = document.createElement("div");
	div.textContent = str ?? "";
	return div.innerHTML;
}

/** Max characters rendered in a PRS table cell before truncation. */
const MAX_CELL_CHARS = 30;

/*** Escape a value for a table cell, truncating past MAX_CELL_CHARS with an ellipsis.
 * The untruncated value is kept in a title attribute so it stays readable on hover.
 * @param {any} value - Cell value
 * @returns {string} Escaped (and possibly truncated) HTML
 */
function truncCell(value) {
	const text = String(value ?? "");
	if (text.length <= MAX_CELL_CHARS) return escapeHtml(text);
	const safe = escapeHtml(text);
	// Clickable so the full value is reachable on touch devices too: opens the
	// same closable text box as the "?" column badges (see colHelpPopover.js).
	return `<span class="cell-more" tabindex="0" role="button" title="${safe}" data-help="${safe}">${escapeHtml(text.slice(0, MAX_CELL_CHARS))}…</span>`;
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

/** Explanations shown by the "?" badge on each Genomic Data table column. */
const USER_COL_HELP = {
	select: "Include this genome in the PRS calculation. Unchecking leaves the row in the table but skips it when scores are computed.",
	id: "Personal Genome Project (PGP) public participant identifier (e.g. hu0F2E0D), or the name of the file you uploaded. A \"file N\" badge means the participant published several genome files and this row is one of them.",
	name: "Participant name as published on their PGP profile. Many participants publish anonymously, so this is often empty.",
	ethnicity: "Self-reported ethnicity from the participant's PGP survey. Shown as \"-\" when not reported. Ancestry matters: PGS models are mostly derived from European-ancestry cohorts and transfer poorly to other groups.",
	race: "Self-reported race from the participant's PGP survey. Shown as \"-\" when not reported.",
	gender: "Self-reported gender from the participant's PGP survey. Shown as \"-\" when not reported. Some scores are sex-specific.",
	ancestry: `${ANCESTRY_HELP} "Infer" classifies a loaded file that has no assignment yet; the first use downloads the classifier (about 20 MB).`,
	version: "23andMe genotyping chip version used to produce the file (v4, v5, …). The chip determines which variants were measured, so it caps how much of a risk model can be matched. Inferred from the filename when the file does not state it.",
	build: "Reference genome assembly the variant positions are given in (e.g. 37 = GRCh37/hg19). Scoring files here are harmonized to GRCh37; a mismatched build would align positions incorrectly.",
	published: "Date the genome file was published to the PGP public data repository.",
	genotypes: "How many raw genotype files this participant has published. Uploaded files always count as 1.",
	variantsLoaded: "Number of genotype rows parsed from the file into memory (typically ~600k–1.6M). Stays 0 until the file has been downloaded and parsed.",
	download: "Direct link to the raw genotype text file on the PGP server. Opens in a new tab."
};

/** Explanations shown by the "?" badge on each Risk Models table column. */
const SCORE_COL_HELP = {
	select: "Include this risk model in the PRS calculation. Unchecking leaves the row in the table but skips it when scores are computed.",
	id: "PGS Catalog accession of the polygenic score model (e.g. PGS000004). Full details at pgscatalog.org.",
	name: "Model name given by the authors in the PGS Catalog.",
	trait: "Trait or disease the model was built to predict, as reported by the authors (trait_reported).",
	weightType: "How the effect weights were derived, as reported by the scoring file / PGS Catalog (e.g. beta, log(OR), log(HR)). NR = not reported to the catalog — the weight type may still be found in the score's original publication. Never inferred from the weights themselves.",
	variantsNumber: "Total number of variants in the model according to the PGS Catalog metadata.",
	variantsLoaded: "Number of variant rows parsed from the harmonized (GRCh37) scoring file into memory. Stays 0 until the file has been downloaded and parsed.",
	date: "Release date of the score in the PGS Catalog."
};

/*** Make an already-rendered table sortable by clicking any column header.
 * Sorts the tbody rows in place based on each cell's text: numeric when both
 * values parse as numbers, otherwise natural (locale, numeric-aware) string order.
 * Clicking the same header toggles ascending/descending.
 * @param {HTMLTableElement|null} table - The table element to enhance.
 */
function makeTableSortable(table) {
	const thead = table?.tHead;
	const tbody = table?.tBodies?.[0];
	const headRow = thead?.rows?.[0];
	if (!headRow || !tbody) return;
	const ths = Array.from(headRow.cells);
	const state = { idx: -1, dir: 1 };
	ths.forEach((th, i) => {
		if (!th.dataset.label) th.dataset.label = th.textContent.trim();
		th.style.cursor = "pointer";
		th.style.userSelect = "none";
		// Neutral sort indicator to match the other tabs' tables.
		th.textContent = th.dataset.label + " ⇅";
		th.addEventListener("click", () => {
			state.dir = state.idx === i ? -state.dir : 1;
			state.idx = i;
			const val = (row) => (row.cells[i]?.textContent ?? "").trim();
			const rows = Array.from(tbody.rows);
			rows.sort((ra, rb) => {
				const av = val(ra), bv = val(rb);
				const an = Number(av.replace(/,/g, "")), bn = Number(bv.replace(/,/g, ""));
				const numeric = av !== "" && bv !== "" && !Number.isNaN(an) && !Number.isNaN(bn);
				const c = numeric ? (an - bn) : av.localeCompare(bv, undefined, { numeric: true, sensitivity: "base" });
				return c * state.dir;
			});
			rows.forEach((r) => tbody.appendChild(r));
			ths.forEach((h) => { h.textContent = h.dataset.label + " ⇅"; });
			th.textContent = th.dataset.label + (state.dir === 1 ? " ▲" : " ▼");
		});
	});
}

// --- PRS results table: paginated (100 rows/page) + click-to-sort on any column ---
const PRS_RESULTS_PER_PAGE = 100;

/** Parse a possibly-formatted numeric cell value; non-numeric sorts last. */
function prsResultNum(v) {
	if (v == null || v === "-") return -Infinity;
	const n = Number(String(v).replace(/,/g, "").replace(/%/g, ""));
	return Number.isFinite(n) ? n : -Infinity;
}

/** Weight type reported by the scoring file for a PRS result ("NR" when not reported). */
function prsWeightType(r) {
	return String(r?.weightType ?? r?.pgs?.meta?.weight_type ?? "NR");
}

/*** Render a coverage percentage cell, flagging poorly covered scores: amber below
 * 50%, red below 25%. Low-coverage scores are computed on a small fraction of the
 * model and should not be over-interpreted.
 * @param {number} pct - Coverage percentage (0-100)
 * @param {any} display - Value to show in the cell
 * @returns {string} Cell HTML
 */
function coverageCell(pct, display) {
	const safe = escapeHtml(String(display));
	if (!Number.isFinite(pct) || pct >= 50) return safe;
	const cls = pct < 25 ? "coverage-low" : "coverage-mid";
	const note = pct < 25 ? "Very low coverage" : "Low coverage";
	return `<span class="${cls}" title="${note}: this score is computed on a small fraction of the model's variants.">${safe}</span>`;
}

/** Column definitions for the PRS results table: label, optional sort getter, cell renderer. */
const PRS_RESULT_COLUMNS = [
	{ label: "#", numeric: true, cell: (r, i) => String(i + 1) },
	{ label: "Participant ID", help: "PGP participant identifier (or uploaded filename) of the genome this score was computed for.", sort: (r) => String(r.userId ?? "").toLowerCase(), cell: (r) => truncCell(r.userId) },
	{ label: "Name", help: "Participant name from the PGP profile; often empty for anonymous participants.", sort: (r) => String(r.userName ?? "").toLowerCase(), cell: (r) => truncCell(r.userName) },
	{ label: "PGS ID", help: "PGS Catalog accession of the risk model scored in this row.", sort: (r) => String(r.pgsId ?? "").toLowerCase(), cell: (r) => escapeHtml(r.pgsId) },
	{ label: "PRS Score", numeric: true, help: "Sum of effect-allele dosage x reported effect_weight over matched variants, on the scale of the original model (not normalized).", sort: (r) => (typeof r.PRS === "number" ? r.PRS : -Infinity), cell: (r) => (typeof r.PRS === "number" ? r.PRS.toFixed(6) : (r.PRS ?? "-")) },
	{ label: "Weight Type", help: "weight_type reported by the PGS Catalog scoring file. NR = not reported to the catalog — the weight type may still be found in the score's original publication. Never inferred from the weights themselves.", sort: (r) => prsWeightType(r).toLowerCase(), cell: (r) => escapeHtml(prsWeightType(r)) },
	{ label: "Matched", numeric: true, help: "Model variants found in this genome and used in the score.", sort: (r) => (r.alleles?.length ?? 0), cell: (r) => (r.alleles?.length ?? 0) },
	{ label: "0", numeric: true, help: "Matched variants where the genome carries 0 copies of the effect allele.", sort: (r) => prsResultNum(r.organized?.summary?.zeroAlleleCount), cell: (r) => (r.organized?.summary?.zeroAlleleCount ?? "-") },
	{ label: "1", numeric: true, help: "Matched variants where the genome carries 1 copy of the effect allele.", sort: (r) => prsResultNum(r.organized?.summary?.oneAlleleCount), cell: (r) => (r.organized?.summary?.oneAlleleCount ?? "-") },
	{ label: "2", numeric: true, help: "Matched variants where the genome carries 2 copies of the effect allele.", sort: (r) => prsResultNum(r.organized?.summary?.twoAlleleCount), cell: (r) => (r.organized?.summary?.twoAlleleCount ?? "-") },
	{ label: "Total", numeric: true, help: "Total number of variants in the model's scoring file.", sort: (r) => prsResultNum(r.totalVariants), cell: (r) => (r.totalVariants ?? "-") },
	{ label: "Match %", numeric: true, help: "Matched / Total: share of the model's variants found in this genome. Amber below 50%, red below 25% — low values mean the score is computed on a small fraction of the model.", sort: (r) => prsResultNum(r.organized?.summary?.matchRate), cell: (r) => coverageCell(prsResultNum(r.organized?.summary?.matchRate), r.organized?.summary?.matchRate ?? "-") },
	{ label: "Weight %", numeric: true, help: "Fraction of the model's total absolute effect weight represented by matched variants — a weight-aware coverage measure. Amber below 50%, red below 25%.", sort: (r) => (Number.isFinite(r.weightCoverage) ? r.weightCoverage : -Infinity), cell: (r) => (Number.isFinite(r.weightCoverage) ? coverageCell(r.weightCoverage * 100, (r.weightCoverage * 100).toFixed(2) + "%") : "-") },
	{ label: "Src", help: "Where this result came from: 'cached' = restored from a previous calculation, 'new' = calculated in this session.", sort: (r) => (r.fromCache ? 1 : 0), cell: (r) => (r.fromCache ? '<span class="badge bg-secondary">cached</span>' : '<span class="badge bg-primary">new</span>') },
];

let _prsResults = [];
let _prsResultsDiv = null;
let _prsResultsSort = { idx: -1, dir: 1 };
let _prsResultsPage = 1;

/** Public entry: render the PRS results into `resultsDiv`, resetting page and sort. */
function renderPrsResultsTable(resultsDiv, prsResults) {
	_prsResultsDiv = resultsDiv;
	_prsResults = Array.isArray(prsResults) ? prsResults : [];
	_prsResultsPage = 1;
	_prsResultsSort = { idx: -1, dir: 1 };
	_renderPrsResultsPage();
}

/** Render the current page of the PRS results table, honoring the active sort. */
function _renderPrsResultsPage() {
	const resultsDiv = _prsResultsDiv;
	if (!resultsDiv) return;
	if (_prsResults.length === 0) {
		resultsDiv.innerHTML = `<p class="text-muted">PRS calculation completed. Check console for details.</p>`;
		return;
	}

	const rows = _prsResults.slice();
	const s = _prsResultsSort;
	if (s.idx >= 0 && PRS_RESULT_COLUMNS[s.idx]?.sort) {
		const get = PRS_RESULT_COLUMNS[s.idx].sort;
		rows.sort((a, b) => {
			const av = get(a), bv = get(b);
			const c = (typeof av === "number" && typeof bv === "number")
				? (av === bv ? 0 : (av < bv ? -1 : 1))
				: String(av).localeCompare(String(bv), undefined, { numeric: true, sensitivity: "base" });
			return c * s.dir;
		});
	}

	const totalPages = Math.max(1, Math.ceil(rows.length / PRS_RESULTS_PER_PAGE));
	_prsResultsPage = Math.min(Math.max(1, _prsResultsPage), totalPages);
	const startIndex = (_prsResultsPage - 1) * PRS_RESULTS_PER_PAGE;
	const pageRows = rows.slice(startIndex, startIndex + PRS_RESULTS_PER_PAGE);

	const arrow = (i) => (s.idx === i ? (s.dir === 1 ? " ▲" : " ▼") : (PRS_RESULT_COLUMNS[i].sort ? " ⇅" : ""));
	const headHtml = PRS_RESULT_COLUMNS.map((c, i) => {
		const cls = c.sort ? ` class="prs-result-sort" style="cursor:pointer;user-select:none;"` : "";
		return `<th data-idx="${i}"${cls}>${escapeHtml(c.label)}${c.help ? colHelp(c.help) : ""}${arrow(i)}</th>`;
	}).join("");

	const bodyHtml = pageRows.map((r, i) => {
		const cls = r.fromCache ? ' class="table-secondary"' : "";
		const cells = PRS_RESULT_COLUMNS.map((c) => `<td${c.numeric ? ' class="num-cell"' : ""}>${c.cell(r, startIndex + i)}</td>`).join("");
		return `<tr${cls}>${cells}</tr>`;
	}).join("");

	resultsDiv.innerHTML = `
		<div class="d-flex justify-content-end gap-2 mt-3">
			<button class="btn btn-outline-secondary btn-sm" style="font-size:0.7rem;padding:2px 6px;" title="Full result objects, including every matched variant" onclick="window.downloadRiskScoresJson && window.downloadRiskScoresJson()">⬇ Full Results (JSON)</button>
			<button class="btn btn-outline-secondary btn-sm" style="font-size:0.7rem;padding:2px 6px;" title="The rows shown in this table" onclick="window.downloadRiskScoresCsv && window.downloadRiskScoresCsv()">⬇ Results Table (CSV)</button>
		</div>
		<div class="table-responsive sticky-scroll">
			<table class="table table-striped table-sm mt-3">
				<thead class="table-dark"><tr>${headHtml}</tr></thead>
				<tbody>${bodyHtml}</tbody>
			</table>
		</div>
		<div class="d-flex justify-content-between align-items-center mt-2">
			<span class="small text-muted">${rows.length.toLocaleString()} result(s)</span>
			<div class="d-flex align-items-center gap-2">
				<button id="prsResFirst" class="btn btn-sm btn-outline-secondary" ${_prsResultsPage === 1 ? "disabled" : ""}>&laquo; First</button>
				<button id="prsResPrev" class="btn btn-sm btn-outline-secondary" ${_prsResultsPage === 1 ? "disabled" : ""}>&lsaquo; Previous</button>
				<span class="small text-muted">Page ${_prsResultsPage} of ${totalPages}</span>
				<button id="prsResNext" class="btn btn-sm btn-outline-secondary" ${_prsResultsPage >= totalPages ? "disabled" : ""}>Next &rsaquo;</button>
				<button id="prsResLast" class="btn btn-sm btn-outline-secondary" ${_prsResultsPage >= totalPages ? "disabled" : ""}>Last &raquo;</button>
			</div>
		</div>
		<details class="mt-2">
			<summary>Raw JSON</summary>
			<pre class="small">${escapeHtml(JSON.stringify(_prsResults, null, 2))}</pre>
		</details>`;

	resultsDiv.querySelectorAll("th.prs-result-sort").forEach((th) => {
		th.addEventListener("click", (e) => {
			if (e.target.closest?.(".col-help")) return; // "?" badge: opens help box, don't sort
			const i = Number(th.dataset.idx);
			if (_prsResultsSort.idx === i) _prsResultsSort.dir = -_prsResultsSort.dir;
			else { _prsResultsSort.idx = i; _prsResultsSort.dir = 1; }
			_prsResultsPage = 1;
			_renderPrsResultsPage();
		});
	});
	const byId = (id) => document.getElementById(id);
	byId("prsResFirst")?.addEventListener("click", () => { _prsResultsPage = 1; _renderPrsResultsPage(); });
	byId("prsResPrev")?.addEventListener("click", () => { _prsResultsPage -= 1; _renderPrsResultsPage(); });
	byId("prsResNext")?.addEventListener("click", () => { _prsResultsPage += 1; _renderPrsResultsPage(); });
	byId("prsResLast")?.addEventListener("click", () => { _prsResultsPage = totalPages; _renderPrsResultsPage(); });
}

/** Collect the values of all checked checkboxes matching a selector into a Set. */
function getCheckedIds(selector) {
	return new Set(Array.from(document.querySelectorAll(selector + ":checked")).map(cb => cb.value));
}

/*** Resolve the genome file path for a user, checking the various shapes a user object can take.
 * @param {Object} user - User/participant object
 * @returns {string|null} File path/URL or null if none found
 */
function resolveUserFilePath(user) {
	const genos = user?.genotypes ?? [];
	return user?.downloadUrl
		?? user?.download_url
		?? user?.url
		?? genos[0]?.download_url
		?? genos[0]?.file
		?? null;
}

/*** Build the inner HTML for the PGS scores table.
 * @param {Object[]} scores - Score metadata objects
 * @param {Object[]} [txts=[]] - Parsed PGS txt objects (used for the "Variants Loaded" column)
 * @returns {string} Table HTML
 */
function renderScoresTable(scores, txts = []) {
	const rows = scores.map((score, idx) => {
		const id = escapeHtml(score?.id ?? "");
		const name = truncCell(score?.name);
		const trait = truncCell(score?.trait_reported);
		const variants = escapeHtml(score?.variants_number ?? "");
		const date = escapeHtml(score?.date_release ?? "");
		const loadedTxt = txts.find(t => (t?.id ?? t?.meta?.pgs_id) === score.id);
		const variantsLoaded = loadedTxt?.dt?.length ?? 0;
		// Reported by the scoring file header (`#weight_type=`), or by the catalog metadata
		// before the file is loaded. "NR" = not reported; never inferred from the weights.
		const weightType = escapeHtml(loadedTxt?.meta?.weight_type ?? score?.weight_type ?? "NR");
		return `
			<tr>
				<td>${idx + 1}</td>
				<td><input type="checkbox" class="form-check-input prs-select-cb" value="${id}" checked /></td>
				<td>${id}</td>
				<td>${name}</td>
				<td>${trait}</td>
				<td>${weightType}</td>
				<td class="num-cell">${variants}</td>
				<td class="num-cell">${variantsLoaded.toLocaleString()}</td>
				<td>${date}</td>
			</tr>`;
	}).join("");

	return `
		<div class="d-flex justify-content-end gap-2 mt-3">
			<button class="btn btn-outline-secondary btn-sm" style="font-size:0.7rem;padding:2px 6px;" title="Catalog record plus the full scoring-file header (#key=value) for each model — not the variant rows" onclick="window.downloadRiskModelsJson && window.downloadRiskModelsJson()">⬇ Model Metadata (JSON)</button>
			<button class="btn btn-outline-secondary btn-sm" style="font-size:0.7rem;padding:2px 6px;" title="The rows shown in this table" onclick="window.downloadRiskModelsCsv && window.downloadRiskModelsCsv()">⬇ Models Table (CSV)</button>
		</div>
		<table class="table table-striped table-sm mt-3">
			<thead class="table-dark">
				<tr>
					<th>#</th>
					<th>Select${colHelp(SCORE_COL_HELP.select)}</th>
					<th>PGS ID${colHelp(SCORE_COL_HELP.id)}</th>
					<th>Name${colHelp(SCORE_COL_HELP.name)}</th>
					<th>Trait${colHelp(SCORE_COL_HELP.trait)}</th>
					<th>Weight Type${colHelp(SCORE_COL_HELP.weightType)}</th>
					<th>Variants #${colHelp(SCORE_COL_HELP.variantsNumber)}</th>
					<th>Variants Loaded${colHelp(SCORE_COL_HELP.variantsLoaded)}</th>
					<th>Date${colHelp(SCORE_COL_HELP.date)}</th>
				</tr>
			</thead>
			<tbody>${rows}</tbody>
		</table>`;
}

/*** Build the inner HTML for the users/participants table.
 * @param {Object[]} users - User/participant objects to display
 * @param {Object[]} loaded - Loaded { user, parsed } entries (used for "Variants Loaded")
 * @returns {string} Table HTML
 */
function renderUsersTable(users, loaded) {
	const rows = users.map((user, idx) => {
		const id = escapeHtml(user?.id ?? user?.participant_id ?? "");
		const displayId = truncCell(user?.participant_id ?? user?.id ?? "");
		const fileTag = (user?.participant_id != null && user?.id !== user?.participant_id && user?._fileIndex != null)
			? ` <span class="badge bg-secondary rounded-pill">file ${user._fileIndex + 1}</span>`
			: "";
		const name = truncCell(user?.name);
		const ethnicity = truncCell(user?.ethnicity);
		const race = truncCell(user?.race);
		const gender = truncCell(user?.gender);
		const published = escapeHtml(user?.publishedDate ?? user?.published_date ?? user?.date ?? "");
		const genos = user?.genotypes ?? [];
		const filename = user?.fileName ?? user?.filename ?? genos?.[0]?.filename ?? "";
		const inferredVersion = (() => {
			const m = String(filename).match(/_v(\d+)_/i);
			return m ? `v${m[1]}` : "";
		})();
		const resolvedVersion = /^v\d+(_v\d+)*$/i.test(String(user?.chipVersionResolved ?? ""))
			? String(user.chipVersionResolved).toLowerCase().split("_").join(",")
			: null;
		const version = escapeHtml(user?.version ?? resolvedVersion ?? genos?.[0]?.version ?? inferredVersion ?? "");
		const build = escapeHtml(user?.build ?? genos?.[0]?.build ?? "");
		const downloadUrl = resolveUserFilePath(user) ?? user?.finalUrl ?? "";
		// Uploaded files have no genotypes array; count the file itself.
		const genoCount = genos.length || (downloadUrl || filename ? 1 : 0);
		const downloadHtml = downloadUrl ? `<a href="${escapeHtml(downloadUrl)}" target="_blank" rel="noopener">Download</a>` : "-";
		const loadedData = loaded.find(d => d.user.id === user.id);
		const variantCount = loadedData?.parsed?.dt?.length ?? 0;
		const ancestry = ancestryFor(user);
		// A loaded genome with no assignment yet can be classified on request.
		const ancestryHtml = (!ancestry && variantCount > 0)
			? `<button type="button" class="btn btn-link btn-sm p-0 infer-ancestry-btn" data-user-id="${id}">Infer</button>`
			: ancestryCellHtml(ancestry);
		return `
			<tr>
				<td>${idx + 1}</td>
				<td><input type="checkbox" class="form-check-input prs-user-select-cb" value="${id}" checked /></td>
				<td>${displayId}${fileTag}</td>
				<td>${name}</td>
				<td>${ethnicity || "-"}</td>
				<td>${race || "-"}</td>
				<td>${gender || "-"}</td>
				<td>${ancestryHtml}</td>
				<td>${version || "-"}</td>
				<td>${build || "-"}</td>
				<td>${published}</td>
				<td class="num-cell">${genoCount}</td>
				<td class="num-cell">${variantCount.toLocaleString()}</td>
				<td>${downloadHtml}</td>
			</tr>`;
	}).join("");

	return `
		<table class="table table-striped table-sm mt-3">
			<thead class="table-dark">
				<tr>
					<th>#</th>
					<th>Select${colHelp(USER_COL_HELP.select)}</th>
					<th>Participant ID${colHelp(USER_COL_HELP.id)}</th>
					<th>Name${colHelp(USER_COL_HELP.name)}</th>
					<th>Ethnicity${colHelp(USER_COL_HELP.ethnicity)}</th>
					<th>Race${colHelp(USER_COL_HELP.race)}</th>
					<th>Gender${colHelp(USER_COL_HELP.gender)}</th>
					<th>Ancestry${colHelp(USER_COL_HELP.ancestry)}</th>
					<th>Version${colHelp(USER_COL_HELP.version, NOTEBOOKS.chipClassification)}</th>
					<th>Build${colHelp(USER_COL_HELP.build, NOTEBOOKS.pgpFiles)}</th>
					<th>Published Date${colHelp(USER_COL_HELP.published)}</th>
					<th>Genotypes #${colHelp(USER_COL_HELP.genotypes)}</th>
					<th>Variants Loaded${colHelp(USER_COL_HELP.variantsLoaded)}</th>
					<th>Download${colHelp(USER_COL_HELP.download)}</th>
				</tr>
			</thead>
			<tbody>${rows}</tbody>
		</table>`;
}

/*** Every user that belongs in the PRS users table: the Genomic Data tab selection
 * (uploaded files / PGP participants) merged with users loaded here (examples / fetched).
 * Deduplicated by id so neither source can drop the other.
 * @returns {Object[]} User objects
 */
function getPrsDisplayUsers() {
	const merged = [];
	const seen = new Set();
	const add = (user) => {
		const id = user?.id ?? user?.participant_id;
		if (!id || seen.has(id)) return;
		seen.add(id);
		merged.push(user);
	};
	(window.getSelectedUsers?.() ?? []).forEach(add);
	(Array.isArray(loadedUsers) ? loadedUsers : []).forEach(entry => add(entry?.user));
	return merged;
}

/*** Loaded { user, parsed } entries for every displayed user whose genome data is already
 * available — either loaded here, or pre-parsed on an uploaded file object.
 * @returns {Object[]} Array of { user, parsed }
 */
function getPrsLoadedEntries() {
	const entries = Array.isArray(loadedUsers) ? loadedUsers.slice() : [];
	const seen = new Set(entries.map(d => d?.user?.id ?? d?.user?.participant_id).filter(Boolean));
	for (const user of getPrsDisplayUsers()) {
		const id = user?.id ?? user?.participant_id;
		if (!id || seen.has(id)) continue;
		if (user?._parsed?.dt?.length > 0) {
			entries.push({ user, parsed: user._parsed });
			seen.add(id);
		}
	}
	return entries;
}

/*** Score metadata for every risk model whose scoring file is already parsed — either
 * loaded here, or fetched from the Select Risk Models tab into window.loadedPgsTxts.
 * Mirrors getPrsLoadedEntries() for users: without this, a model fetched in tab 2 is
 * absent from loadedScores and gets reported as "0 already loaded" then re-fetched.
 * @returns {Object[]} Array of score metadata objects
 */
function getPrsLoadedScores() {
	const scores = Array.isArray(loadedScores) ? loadedScores.slice() : [];
	const seen = new Set(scores.map(s => s?.id).filter(Boolean));
	const metaById = new Map(
		(window.getSelectedScores?.() ?? []).filter(s => s?.id).map(s => [s.id, s])
	);
	for (const txt of Array.isArray(window.loadedPgsTxts) ? window.loadedPgsTxts : []) {
		const id = txt?.id ?? txt?.meta?.pgs_id;
		if (!id || seen.has(id) || !(txt?.dt?.length > 0)) continue;
		scores.push(metaById.get(id) ?? { id });
		seen.add(id);
	}
	return scores;
}

/*** Every risk model that belongs in the PRS scores table: the Select Risk Models tab
 * selection merged with models loaded here (examples / fetched). Deduplicated by id so
 * neither source can drop the other.
 * @returns {Object[]} Score metadata objects
 */
function getPrsDisplayScores() {
	const merged = [];
	const seen = new Set();
	const add = (score) => {
		const id = score?.id;
		if (!id || seen.has(id)) return;
		seen.add(id);
		merged.push(score);
	};
	(window.getSelectedScores?.() ?? []).forEach(add);
	getPrsLoadedScores().forEach(add);
	return merged;
}

/*** Single render path for #prsScoresAction. Called by the Select Risk Models tab whenever
 * the selection changes, and by fetchScores / loadExampleScores, so selected models and
 * example models always appear together instead of overwriting each other. */
function renderPrsScoresTable() {
	const container = document.getElementById("prsScoresAction");
	if (!container) return;
	const scores = getPrsDisplayScores();
	if (scores.length === 0) {
		container.innerHTML = "";
		return;
	}
	container.innerHTML = renderScoresTable(scores, window.loadedPgsTxts ?? []);
}
window.renderPrsScoresTable = renderPrsScoresTable;

/*** Single render path for #prsUsersAction. Called by the Genomic Data tab whenever the
 * selection changes, and by fetchUsers / loadExampleUsers, so uploads, PGP participants
 * and example users always appear together instead of overwriting each other. */
function renderPrsUsersTable() {
	const container = document.getElementById("prsUsersAction");
	if (!container) return;
	const users = getPrsDisplayUsers();
	if (users.length === 0) {
		container.innerHTML = "";
		return;
	}
	container.innerHTML = renderUsersTable(users, getPrsLoadedEntries());
}
window.renderPrsUsersTable = renderPrsUsersTable;

/*** Drop users from the loaded set, so unselecting them in the Genomic Data tab also
 * removes them from the PRS users table and the calculation.
 * @param {string[]} ids - User ids to remove
 */
window.removeLoadedUsers = function (ids) {
	const drop = new Set(ids ?? []);
	if (drop.size === 0) return;
	loadedUsers = (Array.isArray(loadedUsers) ? loadedUsers : []).filter(d => !drop.has(d?.user?.id));
	window.loadedUsers = loadedUsers;
};

/*** Load and parse a list of PGS scoring files.
 * Reuses each score's pre-parsed data when present; the rest are fetched one id
 * at a time via getPgsTxt() (fetch + parse + cache).
 * Returns { score, parsed } entries, skipping any that fail to parse.
 * @param {Object[]} scores - Score metadata objects (each with an .id)
 * @returns {Promise<Object[]>} Array of { score, parsed }
 */
async function loadScoresFromList(scores, onProgress = null) {
	const results = [];
	const toFetch = [];
	let completed = 0;
	const total = scores.length;
	const reportProgress = () => {
		if (typeof onProgress === "function") onProgress(completed, total);
	};
	reportProgress();
	for (const score of scores) {
		// Reuse pre-parsed data if present (e.g., pre-loaded elsewhere)
		if (score?._parsed && score._parsed.dt && score._parsed.dt.length > 0) {
			console.log(`Using pre-parsed data for ${score.id}: ${score._parsed.dt.length} variants`);
			results.push({ score, parsed: score._parsed });
			completed += 1;
			reportProgress();
		} else {
			toFetch.push(score);
		}
	}

	if (toFetch.length > 0) {
		// Load one score at a time so progress can be updated per score.
		// Pass the genome build selected in the Select Risk Models tab (37/38) so
		// the fetch and its cache key match what fetchScoresTxts() used.
		const build = window.getPgsBuild?.() ?? 37;
		for (const score of toFetch) {
			let parsed = null;
			try {
				const result = await getPgsTxt(score.id, undefined, true, build);
				parsed = Array.isArray(result) ? result[0] : result;
			} catch (err) {
				console.warn(`Catalog fetch failed for ${score?.id}:`, err);
			}
			// A failed download can surface as an error string or an empty parse;
			// treat anything without variant rows as a miss.
			if (!(parsed?.dt?.length > 0)) parsed = null;
			// Fall back to the copy bundled with the app (data/PGSxxxxxx_hmPOS_GRCh37.txt)
			// so the example models still load when the PGS Catalog file server is
			// unreachable. Bundled copies are GRCh37 only.
			if (!parsed && score?.local_file && build === 37) {
				try {
					const resp = await fetch(score.local_file);
					if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
					// Normalize CRLF line endings (git checkout on Windows) so the
					// parser doesn't produce empty phantom rows that inflate totals.
					const text = (await resp.text()).replace(/\r/g, "");
					parsed = await parseScore(score.id, text);
					console.warn(`Loaded ${score.id} from bundled copy ${score.local_file} (catalog fetch failed).`);
				} catch (err) {
					console.error(`Bundled copy also failed for ${score?.id}:`, err);
				}
			}
			if (parsed?.dt?.length > 0) {
				results.push({ score, parsed });
			} else {
				console.error(`Failed to load scoring file ${score?.id}`);
			}
			completed += 1;
			reportProgress();
		}
	}

	return results;
}

/*** Fetch selected PGS scoring files, parse them, and display them in a table.
 * Called when the user clicks the "Fetch Files" button.
 * Mirrors fetchUsers(): resolves selection (or example), parses each file
 * (with caching + pre-parsed reuse), and populates loadedScores + window.loadedPgsTxts.
 * Uses example data when offline or nothing is selected. */
async function fetchScores() {
	const statusEl = document.getElementById("prsScoresDiv");
	const resultsDiv = document.getElementById("prsScoresAction");
	const loadStartMs = performance.now();
	setProgressBar("scores", statusEl, 0);


	try {
		// Get selected scores from the Select Risk Models tab (if available), defined in displayScores.js
		const selectedScores = window.getSelectedScores?.() ?? [];
		console.log(`fetchScores(): Selected scores from window.getSelectedScores():`, selectedScores);

		if (selectedScores.length === 0) {
			if (statusEl) statusEl.textContent = "Please select at least one scoring file.";
			if (resultsDiv) resultsDiv.innerHTML = "";
			setProgressBar("scores", statusEl, 0);
			return;
		}
		if (statusEl) statusEl.textContent = `Fetching and parsing ${selectedScores.length} scoring file(s)...`;
		setProgressBar("scores", statusEl, 10);

		// Parse scoring files for all selected scores (getPgsTxt handles fetch, parse, and caching)
		const added = await loadScoresFromList(selectedScores, (done, total) => {
			const pct = total > 0 ? 10 + (done / total) * 80 : 90;
			setProgressBar("scores", statusEl, pct);
		});

		// Populate loadedScores (metadata) so calculatePRS builds selectedIds correctly
		loadedScores = added.map(a => a.score);

		// Populate window.loadedPgsTxts (parsed) so calculatePRS reuses them without refetching
		window.loadedPgsTxts = added.map(a => a.parsed);

		const elapsedSec = ((performance.now() - loadStartMs) / 1000).toFixed(2);
		if (statusEl) {
			statusEl.textContent = `Loaded ${loadedScores.length} of ${selectedScores.length} scoring file(s) in ${elapsedSec}s.`;
			const failedCount = selectedScores.length - added.length;
			if (failedCount > 0) statusEl.innerHTML += ` <span class="text-danger">${failedCount} model(s) failed to load — the PGS Catalog file server may be unreachable. See the browser console for details.</span>`;
		}
		setProgressBar("scores", statusEl, 100);

		// Render table
		renderPrsScoresTable();

		console.log("fetchScores() loadedScores:", loadedScores);

		// Update cluster page
		if (typeof window.renderCluster === "function") {
			window.renderCluster();
		}
	} catch (err) {
		console.error("fetchScores error:", err);
		if (statusEl) statusEl.textContent = `Error: ${err.message}`;
		setProgressBar("scores", statusEl, 100);
	}
}
window.fetchScores = fetchScores;



/*** Load and parse a list of user genome files.
 * For each user: reuses pre-parsed data if present, otherwise resolves the file
 * path and loads it via get23Txt (which caches internally under
 * "Genome:23andMe-txt-*"). Returns { user, parsed } entries, skipping failures.
 *
 * Like loadScoresFromList, genomes are loaded one file at a time — get23Txt
 * fetches, parses, and cache-checks each file individually.
 * @param {Object[]} users - User/participant objects
 * @returns {Promise<Object[]>} Array of { user, parsed }
 */
async function loadUsersFromList(users, onProgress = null) {
	const results = [];
	let completed = 0;
	const total = users.length;
	const reportProgress = () => {
		if (typeof onProgress === "function") onProgress(completed, total);
	};
	reportProgress();

	for (const user of users) {
		// Check if user already has parsed data (e.g., from uploaded file)
		if (user?._parsed && user._parsed.dt && user._parsed.dt.length > 0) {
			console.log(`Using pre-parsed data for ${user.id}: ${user._parsed.dt.length} variants`);
			results.push({ user, parsed: user._parsed });
			completed += 1;
			reportProgress();
			continue;
		}

		const filePath = resolveUserFilePath(user);
		if (!filePath) {
			console.warn(`No file path or pre-parsed data for user ${user?.id}`);
			completed += 1;
			reportProgress();
			continue;
		}
		try {
			const parsed = await get23Txt(filePath, user.id);
			results.push({ user, parsed });
		} catch (err) {
			console.error(`Failed to load genome for ${user.id}:`, err);
		}
		completed += 1;
		reportProgress();
	}

	return results;
}

/*** Fetch selected users, display them in a table, and parse their genome files.
 * Called when the user clicks the "Fetch Users" button in the PRS tab.
 * Uses example data when offline or nothing is selected. */
async function fetchUsers() {
    console.log("fetchUsers() called");
	const statusEl = document.getElementById("prsUsersdiv");
	const resultsDiv = document.getElementById("prsUsersAction");
	const loadStartMs = performance.now();
	setProgressBar("users", statusEl, 0);

	// Tab-1 "Load File(s)" button + inline loading bar feedback.
	const btn = document.getElementById("fetchUsersBtn");
	const btnOriginalHtml = btn ? btn.innerHTML : null;
	const progressWrap = document.getElementById("fetchUsersProgressWrap");
	const progressBar = document.getElementById("fetchUsersProgressBar");
	const tab1Status = document.getElementById("fetchUsersStatus");
	const setTab1Progress = (pct) => {
		if (!progressBar) return;
		const p = Math.max(0, Math.min(100, pct));
		progressBar.style.width = `${p}%`;
		progressBar.setAttribute("aria-valuenow", String(Math.round(p)));
	};
	const setTab1Status = (msg, kind = "muted") => {
		if (!tab1Status) return;
		const cls = kind === "error" ? "text-danger" : kind === "success" ? "text-success" : "text-muted";
		tab1Status.className = `small mt-1 ${cls}`;
		tab1Status.innerHTML = msg;
	};

	// Put the button into a loading state (spinner + disabled) and reveal the bar.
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
	setTab1Progress(0);

	try {
		// Get selected users from the 23andMe Data tab
		const selectedUsers = window.getSelectedUsers?.() ?? [];
		console.log(`fetchUsers(): Selected users from window.getSelectedUsers():`, selectedUsers);

		if (selectedUsers.length === 0) {
			if (statusEl) statusEl.textContent = "Please select at least one participant in the 23andMe Data tab.";
			if (resultsDiv) resultsDiv.innerHTML = "";
			setProgressBar("users", statusEl, 0);
			setTab1Progress(0);
			setTab1Status("Please select at least one 23andMe file above before loading.", "error");
			if (btn) {
				btn.classList.remove("btn-secondary", "btn-success");
				btn.classList.add("btn-danger");
				btn.innerHTML = btnOriginalHtml ?? "Load File(s)";
			}
			return;
		}
		if (statusEl) statusEl.textContent = `Fetching and parsing ${selectedUsers.length} participant genome file(s)...`;
		setProgressBar("users", statusEl, 10);
		setTab1Progress(5);
		setTab1Status(`Loading 0 of ${selectedUsers.length} file(s)…`);

		// Parse genome files for all selected users, keeping any users already loaded
		// here (e.g. example participants) so fetching does not drop them.
		const existing = Array.isArray(loadedUsers) ? loadedUsers.slice() : [];
		const fetched = await loadUsersFromList(selectedUsers, (done, total) => {
			const pct = total > 0 ? 10 + (done / total) * 80 : 90;
			setProgressBar("users", statusEl, pct);
			setTab1Progress(pct);
			setTab1Status(`Loading ${done} of ${total} file(s)…`);
		});
		const fetchedIds = new Set(fetched.map(d => d?.user?.id).filter(Boolean));
		loadedUsers = existing.filter(d => !fetchedIds.has(d?.user?.id)).concat(fetched);
		window.loadedUsers = loadedUsers; // expose for cluster tab

		const loadedFilesCount = document.getElementById('loadedFilesCount');
		if (loadedFilesCount) {
			loadedFilesCount.textContent = `Loaded Data: ${fetched.length} / ${selectedUsers.length}`;
			loadedFilesCount.style.display = '';
		}

		const elapsedSec = ((performance.now() - loadStartMs) / 1000).toFixed(2);
		if (statusEl) statusEl.textContent = `Loaded ${fetched.length} of ${selectedUsers.length} participant(s) in ${elapsedSec}s.`;
		setProgressBar("users", statusEl, 100);

		// Tab-1 completion feedback, with error comments for any files that failed.
		setTab1Progress(100);
		if (progressBar) progressBar.classList.remove("progress-bar-animated");
		const failedCount = selectedUsers.length - fetched.length;
		if (failedCount > 0) {
			if (progressBar) progressBar.classList.replace("bg-success", "bg-danger");
			setTab1Status(`Loaded ${fetched.length} of ${selectedUsers.length} file(s) in ${elapsedSec}s. <span class="fw-semibold">${failedCount} file(s) failed to load</span> — the PGP file server may be unreachable. See the browser console for details.`, "error");
			if (btn) {
				btn.classList.remove("btn-secondary", "btn-success");
				btn.classList.add("btn-danger");
				btn.innerHTML = `<i class="fa fa-exclamation-triangle me-1"></i>Retry Load`;
			}
		} else {
			setTab1Status(`Loaded ${fetched.length} of ${selectedUsers.length} file(s) in ${elapsedSec}s.`, "success");
			if (btn) {
				btn.classList.remove("btn-danger", "btn-success");
				btn.classList.add("btn-secondary");
				btn.innerHTML = `<i class="fa fa-check me-1"></i>Loaded`;
			}
		}

		// Render table
		renderPrsUsersTable();

		console.log("fetchUsers() loadedUsers:", loadedUsers);
	} catch (err) {
		console.error("fetchUsers error:", err);
		if (statusEl) statusEl.textContent = `Error: ${err.message}`;
		setProgressBar("users", statusEl, 100);
		if (progressBar) {
			progressBar.classList.remove("progress-bar-animated");
			progressBar.classList.replace("bg-success", "bg-danger");
		}
		setTab1Progress(100);
		setTab1Status(`Error loading files: ${err.message}`, "error");
		if (btn) {
			btn.classList.remove("btn-secondary", "btn-success");
			btn.classList.add("btn-danger");
			btn.innerHTML = `<i class="fa fa-exclamation-triangle me-1"></i>Retry Load`;
		}
	} finally {
		if (btn) btn.disabled = false;
	}
}
window.fetchUsers = fetchUsers;

// Wire up the fetch users button
const fetchUsersBtn = document.getElementById("fetchUsersBtn");
if (fetchUsersBtn) {
	fetchUsersBtn.addEventListener("click", fetchUsers);
}

/** * Load example scores directly into the PRS table.
 * Appends to any already-loaded scores instead of replacing them. */
async function loadExampleScores() {
	console.log("loadExampleScores() called");
	const statusEl = document.getElementById("prsScoresDiv");
	const prsStatus = document.getElementById("prsResultsStatus");
	const loadStartMs = performance.now();
	setProgressBar("scores", statusEl, 0);

	// Preserve existing loaded scores; only add scores not already loaded (by id).
	// getPrsLoadedScores() also folds in models fetched from the Select Risk Models tab,
	// so they count as "previously loaded" instead of being reported as 0 and re-fetched.
	const existing = getPrsLoadedScores();
	const existingIds = new Set(existing.map(s => s?.id).filter(Boolean));

	// Include any risk models the user selected in the Select Risk Models tab (tab 2),
	// so a pending selection is loaded alongside the example set instead of being ignored.
	const selectedScores = (window.getSelectedScores?.() ?? []).filter(s => s?.id);
	const selectedIdSet = new Set(selectedScores.map(s => s.id));

	// Candidate list: user-selected scores first, then example scores. Dedup by id, skip already loaded.
	const candidateMap = new Map();
	for (const s of [...selectedScores, ...EXAMPLE_SCORES]) {
		if (s?.id && !existingIds.has(s.id) && !candidateMap.has(s.id)) {
			candidateMap.set(s.id, s);
		}
	}
	const toLoad = Array.from(candidateMap.values());

	if (toLoad.length === 0) {
		// Everything is already loaded, but the table may currently be showing only the
		// Select Risk Models tab's selection, so re-render it before returning.
		loadedScores = existing;
		if (statusEl) statusEl.textContent = `All ${EXAMPLE_SCORES.length} example risk model(s) are already loaded (${existing.length} risk model(s) total).`;
		renderPrsScoresTable();
		setProgressBar("scores", statusEl, 100);
		return;
	}

	// Report selected and example models separately — a pending tab 2 selection is not an
	// "example", so lumping them together mislabels what is about to be added.
	const selectedCount = toLoad.filter(s => selectedIdSet.has(s.id)).length;
	const exampleCount = toLoad.length - selectedCount;
	const addingLabel = selectedCount > 0
		? `${exampleCount} example + ${selectedCount} selected risk model(s)`
		: `${exampleCount} example risk model(s)`;
	if (statusEl) statusEl.textContent = `Adding ${addingLabel} to ${existing.length} already loaded...`;
	if (prsStatus) prsStatus.textContent = "";

	// Fetch and parse each score (getPgsTxt handles fetch, parse, and caching)
	const added = await loadScoresFromList(toLoad, (done, total) => {
		const pct = total > 0 ? 10 + (done / total) * 80 : 90;
		setProgressBar("scores", statusEl, pct);
	});

	// Append metadata to loadedScores (dedup by id) so calculatePRS builds selectedIds correctly
	loadedScores = existing.concat(added.map(a => a.score));

	// Append parsed txts to window.loadedPgsTxts (dedup by id) so calculatePRS reuses them without refetching
	const existingTxts = Array.isArray(window.loadedPgsTxts) ? window.loadedPgsTxts.slice() : [];
	const existingTxtIds = new Set(existingTxts.map(t => t?.id ?? t?.meta?.pgs_id).filter(Boolean));
	const addedTxts = added.map(a => a.parsed).filter(p => !existingTxtIds.has(p?.id ?? p?.meta?.pgs_id));
	window.loadedPgsTxts = existingTxts.concat(addedTxts);

	const elapsedSec = ((performance.now() - loadStartMs) / 1000).toFixed(2);
	if (statusEl) {
		statusEl.textContent = `Loaded ${loadedScores.length} risk model(s) total: ${existing.length} previously + ${added.length} newly loaded in ${elapsedSec}s.`;
		const failedCount = toLoad.length - added.length;
		if (failedCount > 0) statusEl.innerHTML += ` <span class="text-danger">${failedCount} model(s) failed to load — the PGS Catalog file server may be unreachable. See the browser console for details.</span>`;
	}
	setProgressBar("scores", statusEl, 100);

	renderPrsScoresTable();

	console.log("Loaded example scores with parsed data:", loadedScores);

	// Update cluster page
	if (typeof window.renderCluster === "function") {
		window.renderCluster();
	}
}

/** * Load example users directly into the users table.
 * Appends to any already-loaded users (from the Genomic Data tab selection) instead of replacing them. */
async function loadExampleUsers() {
	console.log("775 loadExampleUsers() called");
	const statusEl = document.getElementById("prsUsersdiv");
	const prsStatus = document.getElementById("prsResultsStatus");
	const loadStartMs = performance.now();
	setProgressBar("users", statusEl, 0);

	// Preserve existing loaded users; only add example users not already loaded (by id).
	// getPrsLoadedEntries() also folds in uploads (and other selections) that arrived
	// pre-parsed from the Genomic Data tab but were never pushed into loadedUsers,
	// so they are counted as "previously loaded" instead of being reported as 0.
	const existing = getPrsLoadedEntries();
	const existingIds = new Set(existing.map(entry => entry?.user?.id).filter(Boolean));
	const toLoad = EXAMPLE_USERS.filter(u => !existingIds.has(u.id));

	if (toLoad.length === 0) {
		if (statusEl) statusEl.textContent = `All ${EXAMPLE_USERS.length} example participant(s) are already loaded.`;
		setProgressBar("users", statusEl, 100);
		return;
	}

	if (statusEl) statusEl.textContent = `Adding ${toLoad.length} example participant(s) to ${existing.length} already loaded...`;
	if (prsStatus) prsStatus.textContent = "";

	// Fetch and parse each example user's genome file (get23Txt caches internally)
	const added = await loadUsersFromList(toLoad, (done, total) => {
		const pct = total > 0 ? 10 + (done / total) * 80 : 90;
		setProgressBar("users", statusEl, pct);
	});

	loadedUsers = existing.concat(added);
	window.loadedUsers = loadedUsers; // expose for cluster tab

	const elapsedSec = ((performance.now() - loadStartMs) / 1000).toFixed(2);
	if (statusEl) statusEl.textContent = `Loaded ${loadedUsers.length} participant(s) total: ${existing.length} previously + ${added.length} example in ${elapsedSec}s.`;
	setProgressBar("users", statusEl, 100);

	renderPrsUsersTable();

	console.log("Loaded example users with parsed data:", loadedUsers);

	// Update cluster page with loaded users
	if (typeof window.renderCluster === "function") {
		window.renderCluster();
	}

	// Update the PRS results section to show users are ready
	const prsResultsDiv = document.getElementById("prsResultsDiv");
	if (prsResultsDiv && loadedUsers.length > 0) {
		const userRows = loadedUsers.map((d, idx) => {
			const id = truncCell(d.user?.id ?? "");
			const name = truncCell(d.user?.name);
			const variants = d.parsed?.dt?.length ?? 0;
			return `<tr><td>${idx + 1}</td><td>${id}</td><td>${name}</td><td>${variants.toLocaleString()}</td><td><span class="text-muted">Ready</span></td></tr>`;
		}).join("");

		prsResultsDiv.innerHTML = `
			<p class="text-muted small">Users loaded and ready for PRS calculation. Click "Calculate PRS" to compute scores.</p>
			<table class="table table-striped table-sm">
				<thead class="table-dark">
					<tr>
						<th>#</th>
						<th>Participant ID${colHelp(USER_COL_HELP.id)}</th>
						<th>Name${colHelp(USER_COL_HELP.name)}</th>
						<th>Variants${colHelp(USER_COL_HELP.variantsLoaded)}</th>
						<th>Status${colHelp("Ready = the genome file is parsed in memory and available for PRS calculation.")}</th>
					</tr>
				</thead>
				<tbody>${userRows}</tbody>
			</table>`;
	}
}

function setupClickBlueButton(btn) {
	if (!btn) return;
	btn.classList.remove("btn-primary", "btn-success", "btn-info", "btn-warning", "btn-danger", "btn-dark");
	btn.classList.add("btn-secondary");
	btn.addEventListener("click", () => {
		btn.classList.remove("btn-secondary");
		btn.classList.add("btn-primary");
	});
}

// Wire up example buttons
const loadExampleScoresBtn = document.getElementById("loadExampleScoresBtn");
setupClickBlueButton(loadExampleScoresBtn);
if (loadExampleScoresBtn) {
	loadExampleScoresBtn.addEventListener("click", loadExampleScores);
}

const loadExampleUsersBtn = document.getElementById("loadExampleUsersBtn");
setupClickBlueButton(loadExampleUsersBtn);
if (loadExampleUsersBtn) {
	loadExampleUsersBtn.addEventListener("click", loadExampleUsers);
}

// Wire up the fetch scores button
const fetchScoresBtn = document.getElementById("fetchScoresBtn");
if (fetchScoresBtn) {
	fetchScoresBtn.addEventListener("click", fetchScores);
}

window.loadExampleScores = loadExampleScores;
window.loadExampleUsers = loadExampleUsers;

// Expose example data for manual use
window.EXAMPLE_USERS = EXAMPLE_USERS;
window.EXAMPLE_SCORES = EXAMPLE_SCORES;

/** Return browser storage usage statistics via the Storage Estimation API. */
async function getBrowserStorageInfo() {
	const storageEstimate = await navigator.storage.estimate();
	return {
		usageGB: (storageEstimate.usage / 1024 ** 3).toFixed(2),
		quotaGB: (storageEstimate.quota / 1024 ** 3).toFixed(2),
		percentUsed: ((storageEstimate.usage / storageEstimate.quota) * 100).toFixed(1) + "%"
	};
}
window.getBrowserStorageInfo = getBrowserStorageInfo;

/**
 * Derive a human-readable name from a 23andMe / PGP genome filename.
 * Extracts the portion between "genome_" and the version marker "_v\d+_" / "_V\d+_".
 * e.g. "genome_James_Jones_v5_full_20171221.txt" → "James Jones"
 *      "PGP_hu09B28E_genome_Joshua_Yoakem_v5_Full_20250127.txt" → "Joshua Yoakem"
 * Returns null if the pattern is not found.
 */
function nameFromFilename(filename) {
	if (!filename) return null;
	// Extract just the basename (handles full URLs like finalUrl)
	const base = String(filename).replace(/.*\//, '');
	const m = base.match(/(?:^|_)genome_(.+?)_[vV]\d+_/i);
	if (!m) return null;
	return m[1]
		.replace(/_/g, ' ')
		.replace(/\b\w/g, c => c.toUpperCase())
		.trim() || null;
}

/*** Resolve the best display name for a user (upload filename, filename-derived, or stored name).
 * @param {Object} user - User object
 * @returns {string} Display name
 */
function resolveUserName(user) {
	if (user?.dataSource === 'file Upload' && user?.fileName) {
		return user.fileName;
	}
	return nameFromFilename(
		user?.fileName ??
		user?.finalUrl ??
		user?.downloadUrl ??
		user?.genotypes?.[0]?.filename
	) || user?.name;
}

/*** Helper: Calculate PRS with automatic caching
 * Checks cache first, calculates if not found, then stores result.
 * @param {Object} mypgs - Parsed PGS data
 * @param {Object} my23 - Parsed 23andMe genome
 * @param {string} userId - User ID (for cache key)
 * @param {string} pgsId - PGS ID (for cache key)
 * @param {Object} userData - Full user data (for result enrichment)
 * @returns {Promise<Object>} PRS result with metadata { result, organized, fromCache }
 */
async function calculateAndCachePRS(mypgs, my23, userId, pgsId, userData) {
	const userName = resolveUserName(userData.user);

	// Check cache first
	const cached = await getCachedPRS(userId, pgsId);
	if (cached) {
		let organizedData = cached.organized;
		if (!organizedData && cached.pgsMatchMy23 && cached.alleles) {
			organizedData = organizeResultsByAllele(cached, mypgs);
		}
		console.log('[nameFromFilename] cache hit:', userData.user?.id, 'src:', userData.user?.fileName ?? userData.user?.finalUrl, '→', userName);
		return {
			...cached,
			userName,
			organized: organizedData,
			// Older cached entries predate weight-type reporting; fall back to the scoring file.
			weightType: cached.weightType ?? mypgs.meta?.weight_type ?? "NR",
			pgs: cached.pgs ?? { cols: mypgs.cols, dt: mypgs.dt, meta: mypgs.meta },
			fromCache: true
		};
	}

	// Calculate if not cached
	const result = MatchOptimized(mypgs, my23);
	//console.log("Calculated PRS result:", result);
	const organizedData = organizeResultsByAllele(result, mypgs);

	const prsResult = {
		userId,
		userName,
		userDate: userData.user.publishedDate ?? userData.user.published_date ?? "",
		pgsId,
		totalVariants: mypgs.dt.length,
		...result,
		organized: organizedData,
		pgs: { cols: mypgs.cols, dt: mypgs.dt, meta: mypgs.meta },
		genome: { cols: my23.cols, variantCount: my23.dt.length },
		fromCache: false
	};

	// Store in cache
	await setCachedPRS(userId, pgsId, prsResult);
	return prsResult;
}

/*** Parsed genomes for the Calculate step: everything shown in the PRS users table (Genomic
 * Data tab selection + users loaded here) whose checkbox is still checked, loading any file
 * that has not been parsed yet. Sets the status text and returns null when there is nothing
 * to score.
 * @param {HTMLElement|null} statusEl - Status line of the Calculate step
 * @returns {Promise<Object[]|null>} Array of { user, parsed }
 */
async function collectUserDataForCalc(statusEl) {
	let userDataForCalc = getPrsLoadedEntries();
	console.log("loadedUsers", userDataForCalc);

	// Filter by checkboxes in the PRS users table (if rendered)
	const checkedUserIds = getCheckedIds(".prs-user-select-cb");
	if (checkedUserIds.size > 0 && userDataForCalc.length > 0) {
		userDataForCalc = userDataForCalc.filter(d => checkedUserIds.has(d.user.id ?? d.user.participant_id));
		console.log(`Filtered to ${userDataForCalc.length} checked user(s):`, Array.from(checkedUserIds));
	}

	// Load any checked user whose genome has not been parsed yet (e.g. a participant
	// selected in the Genomic Data tab without clicking "Fetch Users").
	const haveIds = new Set(userDataForCalc.map(d => d.user?.id ?? d.user?.participant_id));
	const notLoaded = getPrsDisplayUsers().filter(u => {
		const id = u?.id ?? u?.participant_id;
		if (!id || haveIds.has(id)) return false;
		return checkedUserIds.size === 0 || checkedUserIds.has(id);
	});
	if (notLoaded.length > 0) {
		if (statusEl) statusEl.textContent = `Loading ${notLoaded.length} user genome file(s)...`;
		userDataForCalc = userDataForCalc.concat(await loadUsersFromList(notLoaded));
	}

	if (userDataForCalc.length === 0) {
		if (statusEl) statusEl.textContent = getPrsDisplayUsers().length === 0
			? "No users loaded. Use 'Fetch Users' or 'Load Example Users' in the PRS tab, or select users in the 23andMe Data tab."
			: "Failed to load user genome files.";
		return null;
	}
	console.log("userDataForCalc:", userDataForCalc);
	return userDataForCalc;
}

/*** Calculate PRS using loaded scores and users.
 * Triggered by the "Calculate PRS" button.
 */
async function calculatePRS() {
	console.log("calculatePRS()");
	if (getScoringMethod() === "fastimpute") return calculateImputedPRS();
	const timerStartMs = performance.now();
	const statusEl = document.getElementById("prsResultsStatus");
	const resultsDiv = document.getElementById("prsResultsDiv");
	if (statusEl) statusEl.textContent = "Calculating PRS...";
	setProgressBar("calculate", statusEl, 0);

	try {
		const userDataForCalc = await collectUserDataForCalc(statusEl);
		if (!userDataForCalc) return;

		//// GET SCORES: everything shown in the PRS models table (Select Risk Models tab
		//  selection + models loaded here), filtered to the rows whose checkbox is still checked.
		let selectedScoresList = getPrsDisplayScores();
		console.log("Scores available for PRS calculation:", selectedScoresList);

		// Filter by checkboxes in the PRS scores table (mirrors .prs-user-select-cb behavior for users)
		const checkedScoreIds = getCheckedIds(".prs-select-cb");
		if (checkedScoreIds.size > 0 && selectedScoresList.length > 0) {
			selectedScoresList = selectedScoresList.filter(s => checkedScoreIds.has(s.id));
			console.log(`Filtered to ${selectedScoresList.length} checked score(s):`, Array.from(checkedScoreIds));
		}

		const selectedIds = selectedScoresList.map(s => s.id);

		if (selectedIds.length === 0) {
			if (statusEl) statusEl.textContent = "No PGS scores loaded. Click 'Load Example Scores' first.";
			return;
		}

		// Status only — the models table is owned by renderPrsScoresTable() and is left as
		// rendered, so re-rendering here does not drop rows or reset the checkboxes.
		const scoresDiv = document.getElementById("prsScoresDiv");
		if (scoresDiv) scoresDiv.textContent = `Using ${selectedScoresList.length} scoring file(s).`;

		// Load PGS txt files (use pre-loaded from Select Risk Models tab, or fetch)
		if (statusEl) statusEl.textContent = `Calculating PRS....`;

		let pgsTxts = [];

		// Check if PGS files were pre-loaded in the Select Risk Models tab
		const preloadedTxts = window.loadedPgsTxts ?? [];
		if (preloadedTxts.length > 0) {
			// Filter to only selected IDs
			pgsTxts = preloadedTxts.filter(pgs => {
				const pgsId = pgs?.id ?? pgs?.meta?.pgs_id;
				return selectedIds.includes(pgsId);
			});
			console.log(`Using ${pgsTxts.length} pre-loaded PGS files from Select Risk Models tab`);
		}

		// If not enough pre-loaded files, fetch missing ones
		if (pgsTxts.length < selectedIds.length) {
			const loadedIds = new Set(pgsTxts.map(p => p?.id ?? p?.meta?.pgs_id));
			const missingScores = selectedScoresList.filter(s => !loadedIds.has(s.id));

			if (missingScores.length > 0) {
				console.log(`Fetching ${missingScores.length} missing PGS files...`);
				if (statusEl) statusEl.textContent = `Fetching ${missingScores.length} missing PGS file(s)...`;
				const added = await loadScoresFromList(missingScores);
				pgsTxts.push(...added.map(a => a.parsed));
			}
		}
		console.log("PGS txts for calculation:", pgsTxts);

		// Run PRS calculation for each user x score combination
		if (statusEl) statusEl.textContent = `Calculating PRS for ${userDataForCalc.length} user(s) x ${pgsTxts.length} model(s)...`;

		const prsResults = [];
		let cachedCount = 0;
		let calculatedCount = 0;
		const totalPairs = userDataForCalc.length * pgsTxts.length;
		let completedPairs = 0;

		for (const userData of userDataForCalc) {
			const my23 = userData.parsed;
			const userId = userData.user.id;

			for (const mypgs of pgsTxts) {
				const pgsId = mypgs.id ?? mypgs.meta?.pgs_id ?? mypgs.url;

				const prsResult = await calculateAndCachePRS(mypgs, my23, userId, pgsId, userData);
				prsResults.push(prsResult);
				completedPairs += 1;
				setProgressBar("calculate", statusEl, totalPairs > 0 ? (completedPairs / totalPairs) * 100 : 100);

				if (prsResult.fromCache) cachedCount++;
				else calculatedCount++;
			}
		}

		console.log("PRS results:", prsResults);
		window.prsResults = prsResults;  // expose for cluster tab
		if (window.sdk) window.sdk.prsResults = prsResults;  // mirror into namespace

		// Invalidate cluster cache when PRS results change
		if (typeof window.invalidateClusterCache === 'function') {
			window.invalidateClusterCache();
		}

		const elapsedSec = ((performance.now() - timerStartMs) / 1000).toFixed(2);
		if (statusEl) statusEl.textContent = `Completed! ${elapsedSec}s. ${prsResults.length} result(s) (${cachedCount} from cache, ${calculatedCount} calculated).`;
		setProgressBar("calculate", statusEl, 100);

		// Display results (paginated at 100 rows/page, click-to-sort on every column).
		if (resultsDiv) {
			renderPrsResultsTable(resultsDiv, prsResults);
		}

	} catch (err) {
		console.error("calculatePRS error:", err);
		if (statusEl) statusEl.textContent = `Error: ${err.message}`;
		setProgressBar("calculate", statusEl, 100);
	}
}

// Wire up Calculate PRS button
const calculatePrsBtn = document.getElementById("calculatePrsBtn");
setupClickBlueButton(calculatePrsBtn);
if (calculatePrsBtn) {
	calculatePrsBtn.addEventListener("click", calculatePRS);
}

/* -------------------------------------------------------------------------- *
 * FastImpute: the imputed scoring method, for the model picked in the
 * scoring-method control (see FASTIMPUTE_MODELS in scoringMethod.js).
 * Each genome is scored in the browser by scoreFastImpute(); rows for PGP
 * participants also show the score saved by the cloud run and the Michigan score.
 * -------------------------------------------------------------------------- */

/** Columns of the imputed results table for FastImpute model `m`. */
const imputedResultColumns = (m) => [
	{ label: "Participant ID", help: "PGP participant identifier (or uploaded filename) of the genome this score was computed for.", cell: (r) => truncCell(r.participantId ?? r.userId) },
	{ label: "Name", help: "Participant name from the PGP profile; often empty for anonymous participants.", cell: (r) => truncCell(r.userName) },
	{ label: "Ancestry", help: ANCESTRY_HELP, cell: (r) => ancestryCellHtml(ancestryFor(r.user)) },
	{ label: `FastImpute ${m.label}`, numeric: true, help: `Sum of effect weight x effect-allele dosage over all ${m.variants} variants of ${m.pgsId}. Variants called on the chip use the call; the rest use the dosage predicted by the pooled FastImpute models. This is the raw score on the scale of the original model: it is not adjusted for ancestry and is not a risk estimate.`, cell: (r) => (r.status === "scored" ? r.score.toFixed(6) : '<span class="text-muted">not scored</span>') },
	{ label: "Observed", numeric: true, help: `Scoring variants taken from a genotype call in the file. ${m.observedHelp}`, cell: (r) => (r.status === "scored" ? r.observedTargets : "-") },
	{ label: "Imputed", numeric: true, help: "Scoring variants whose dosage was predicted from nearby variants on the chip.", cell: (r) => (r.status === "scored" ? r.imputedTargets : "-") },
	{ label: "Predictors Found", numeric: true, help: "Share of the variants the imputation models read that have a usable call in this file. Files below 90% are not scored; 23andMe v5 files are typically above 98%.", cell: (r) => `${(r.predictorCallRate * 100).toFixed(1)}%` },
	{ label: "Cloud Run", numeric: true, help: "FastImpute score saved by the cloud run for this PGP participant, for comparison with the score computed here. It was computed on the participant's PGP file; a different export of the same person can differ slightly. Blank for files that were not part of that run.", cell: (r) => (Number.isFinite(r.savedCloudScore) ? r.savedCloudScore.toFixed(6) : "-") },
	{ label: "Michigan", numeric: true, help: "Score from Michigan Imputation Server dosages for the same participant, keeping the same observed calls. Saved for the 63 participants with a matched Michigan result. It is a second imputation method for comparison, not ground truth.", cell: (r) => (Number.isFinite(r.savedMichiganScore) ? r.savedMichiganScore.toFixed(6) : "-") },
	{ label: "Note", help: "Why a file was not scored.", cell: (r) => (r.reason ? truncCell(r.reason) : "") },
];

/**
 * Render the picked FastImpute model's results table into `resultsDiv` (empty when there
 * are no results).
 */
function renderImputedResults(resultsDiv, results) {
	if (!resultsDiv) return;
	if (!results.length) { resultsDiv.innerHTML = ""; return; }
	const m = getImputedModel();
	const columns = imputedResultColumns(m);
	const headHtml = `<th>#</th>` + columns.map((c) => `<th>${escapeHtml(c.label)}${colHelp(c.help)}</th>`).join("");
	const bodyHtml = results.map((r, i) => {
		const cells = columns.map((c) => `<td${c.numeric ? ' class="num-cell"' : ""}>${c.cell(r)}</td>`).join("");
		return `<tr><td>${i + 1}</td>${cells}</tr>`;
	}).join("");
	resultsDiv.innerHTML = `
		<div class="d-flex justify-content-end gap-2 mt-3">
			<button class="btn btn-outline-secondary btn-sm" style="font-size:0.7rem;padding:2px 6px;" title="Every result with its ${m.variants} per-variant dosages" onclick="window.downloadImputedScoresJson && window.downloadImputedScoresJson()">⬇ Full Results (JSON)</button>
			<button class="btn btn-outline-secondary btn-sm" style="font-size:0.7rem;padding:2px 6px;" title="The rows shown in this table" onclick="window.downloadImputedScoresCsv && window.downloadImputedScoresCsv()">⬇ Results Table (CSV)</button>
		</div>
		<div class="table-responsive sticky-scroll">
			<table class="table table-striped table-sm mt-3">
				<thead class="table-dark"><tr>${headHtml}</tr></thead>
				<tbody>${bodyHtml}</tbody>
			</table>
		</div>
		<p class="small text-muted mt-2 mb-0">FastImpute ${m.label} scores are raw, unadjusted reconstructions for research use. They are not clinical risk estimates.</p>`;
}

/** Let the browser repaint between genomes. A message task, unlike a timer, is not
 * slowed down when the tab is in the background. */
function yieldToBrowser() {
	return new Promise((resolve) => {
		const channel = new MessageChannel();
		channel.port1.onmessage = () => resolve();
		channel.port2.postMessage(null);
	});
}

/** Score the checked genomes with the picked FastImpute model and show the results. */
async function calculateImputedPRS() {
	const timerStartMs = performance.now();
	const statusEl = document.getElementById("prsResultsStatus");
	const resultsDiv = document.getElementById("prsResultsDiv");
	const m = getImputedModel();
	if (statusEl) statusEl.textContent = `Loading FastImpute ${m.label} models...`;
	setProgressBar("calculate", statusEl, 0);

	try {
		const userDataForCalc = await collectUserDataForCalc(statusEl);
		if (!userDataForCalc) return;
		const [model] = await Promise.all([loadFastImputeModel(m.id), loadSavedResults(m.id), loadSavedPrs313()]);

		const results = [];
		for (const [i, userData] of userDataForCalc.entries()) {
			if (statusEl) statusEl.textContent = `Imputing and scoring genome ${i + 1} of ${userDataForCalc.length}...`;
			await yieldToBrowser();
			const user = userData.user;
			const saved = savedResultFor(user, m.id);
			results.push({
				userId: user.id,
				participantId: user.participant_id ?? user.id,
				userName: resolveUserName(user),
				pgsId: model.pgs_id,
				method: "fastimpute",
				...scoreFastImpute(model, userData.parsed),
				savedCloudScore: saved?.fastimpute_pooled ?? null,
				savedMichiganScore: saved?.michigan ?? null,
				savedSourceFile: saved?.source_file ?? null,
				user,
			});
			setProgressBar("calculate", statusEl, ((i + 1) / userDataForCalc.length) * 100);
		}

		imputedResultsByModel[m.id] = results;
		window.prsImputedResults = activeImputedResults();
		const scored = results.filter((r) => r.status === "scored").length;
		const elapsedSec = ((performance.now() - timerStartMs) / 1000).toFixed(2);
		if (statusEl) statusEl.textContent = `Completed! ${elapsedSec}s. FastImpute ${m.label}: ${scored} genome(s) scored` + (scored < results.length ? `, ${results.length - scored} not scored.` : ".");
		// The table shows the picked method and model, which may have changed during the run.
		if (getScoringMethod() === "fastimpute" && getImputedModel() === m) renderImputedResults(resultsDiv, results);
	} catch (err) {
		console.error("calculateImputedPRS error:", err);
		if (statusEl) statusEl.textContent = `Error: ${err.message}`;
		setProgressBar("calculate", statusEl, 100);
	}
}

/** Imputed results as plain records (no reference to the live user object). */
function imputedResultRecords(results) {
	return results.map(({ user, ...r }) => ({ ...r, ancestry: ancestryFor(user) }));
}

/** Download the picked model's imputed results with their per-variant dosages as JSON. */
async function downloadImputedScoresJson() {
	const m = getImputedModel();
	const results = activeImputedResults();
	if (!results.length) { alert("No FastImpute results yet. Click \"Calculate PRS\" first."); return; }
	const model = await loadFastImputeModel(m.id);
	const payload = {
		method: model.name,
		pgs_id: model.pgs_id,
		model_run_id: model.run_id,
		genome_build: model.genome_build,
		// Order of the `dosages` and `observed` arrays in each result.
		targets: model.targets.map(({ row, chrom, pos, effect, other, weight, observable }) => ({ row, chrom, pos, effect, other, weight, observable })),
		results: imputedResultRecords(results),
	};
	triggerDownload(JSON.stringify(payload, null, 2), `fastimpute_${m.id}_${downloadTimestamp()}.json`, "application/json");
}

/** Download the picked model's imputed results table as CSV. */
function downloadImputedScoresCsv() {
	const m = getImputedModel();
	const results = activeImputedResults();
	if (!results.length) { alert("No FastImpute results yet. Click \"Calculate PRS\" first."); return; }
	const headers = [
		"Participant ID", "Name", "Ancestry", "PGS ID", `FastImpute ${m.label}`, "Observed Variants", "Imputed Variants",
		"Predictors Found", "Cloud Run Score", "Michigan Score", "Cloud Run Source File", "Note",
	];
	const rows = imputedResultRecords(results).map((r) => [
		r.participantId ?? r.userId ?? "",
		r.userName ?? "",
		ancestryText(r.ancestry),
		r.pgsId,
		r.status === "scored" ? r.score : "",
		r.observedTargets ?? "",
		r.imputedTargets ?? "",
		`${(r.predictorCallRate * 100).toFixed(2)}%`,
		r.savedCloudScore ?? "",
		r.savedMichiganScore ?? "",
		r.savedSourceFile ?? "",
		r.reason ?? "",
	]);
	triggerDownload(rowsToCsv(headers, rows), `fastimpute_${m.id}_${downloadTimestamp()}.csv`, "text/csv");
}

window.downloadImputedScoresJson = downloadImputedScoresJson;
window.downloadImputedScoresCsv = downloadImputedScoresCsv;

/** Re-render the users table without losing which rows the user has unchecked. */
function refreshUsersTableKeepingChecks() {
	const unchecked = new Set(Array.from(document.querySelectorAll(".prs-user-select-cb:not(:checked)")).map((cb) => cb.value));
	renderPrsUsersTable();
	document.querySelectorAll(".prs-user-select-cb").forEach((cb) => { if (unchecked.has(cb.value)) cb.checked = false; });
}

// Each scoring method, and each FastImpute model, keeps its own results; show the active one.
document.addEventListener("scoringmethodchange", () => {
	// The Inspect and Cluster tabs read the picked model's results from here.
	window.prsImputedResults = activeImputedResults();
	const resultsDiv = document.getElementById("prsResultsDiv");
	const statusEl = document.getElementById("prsResultsStatus");
	if (statusEl) statusEl.textContent = "";
	if (!resultsDiv) return;
	if (getScoringMethod() === "fastimpute") renderImputedResults(resultsDiv, activeImputedResults());
	else if (window.prsResults?.length) renderPrsResultsTable(resultsDiv, window.prsResults);
	else resultsDiv.innerHTML = "";
});

// Ancestry arrives asynchronously (saved assignments load, or a genome is classified).
document.addEventListener("ancestrychange", () => {
	refreshUsersTableKeepingChecks();
	if (getScoringMethod() === "fastimpute" && activeImputedResults().length) {
		renderImputedResults(document.getElementById("prsResultsDiv"), activeImputedResults());
	}
});
loadSavedPrs313().then(() => document.dispatchEvent(new CustomEvent("ancestrychange")));

// "Infer" in the users table classifies a loaded genome that has no assignment yet.
document.addEventListener("click", (e) => {
	const btn = e.target.closest?.(".infer-ancestry-btn");
	if (!btn) return;
	const entry = getPrsLoadedEntries().find((d) => d.user?.id === btn.dataset.userId);
	if (entry) inferAncestry(entry.user.id, entry.parsed);
});

// window.calculatePRS = calculatePRS;

// --- window.sdk namespace ---
// Collect all public functions under window.sdk so they are accessible as
// window.sdk.getBrowserStorageInfo(), window.sdk.clearPRSCache(), etc.
// Object.assign merges with any entries already added by other modules.
window.sdk = Object.assign(window.sdk ?? {}, {
	// Storage utilities
	getBrowserStorageInfo,
	clearPRSCache,
	clearPGSCache,
	clearGenomeCache,

	// PRS calculation
	calculatePRS,
	organizeResultsByAllele,

	// Score / user loading
	fetchScores,
	fetchUsers,
	loadExampleScores,
	loadExampleUsers,

	// Example data
	EXAMPLE_SCORES,
	EXAMPLE_USERS,
});
