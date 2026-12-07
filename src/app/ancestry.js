// Reference-group ancestry (AFR, AMR, EAS, EUR, SAS) for the genomes shown in the app, and the
// results the FastImpute cloud runs saved for the PGP participants.
//
// PGP participants use the assignment saved by the PRS313 cloud run
// (data/pgp_v5_prs313_saved.json). The GRS50 run reused those participants, files and
// assignments, so its saved file holds scores only. Any other genome is classified in this
// browser by the frozen classifier published by the ancestry project; its SDK, model and
// marker list load from that project's site the first time they are needed.
import { FASTIMPUTE_MODELS } from "./scoringMethod.js";

const ANCESTRY_SITE = "https://lorenasandoval88.github.io/ancestry_classification_for_v5_23andme_files/";
// The model whose saved results carry the ancestry assignments.
const ANCESTRY_MODEL_ID = "prs313";

// Saved results by FastImpute model id: { promise, json, byFile }.
const savedByModel = new Map();
let classifierPromise = null;
// Ancestry inferred in this session, by user id (an upload's id is its file name).
const inferredById = new Map();
// Classifications run one at a time, even when uploads overlap.
let classificationQueue = Promise.resolve();

/** Load one model's saved PGP results once. Resolves to null when the file cannot be read. */
function loadSavedResults(modelId) {
	let entry = savedByModel.get(modelId);
	if (!entry) {
		entry = { json: null, byFile: null };
		entry.promise = fetch(FASTIMPUTE_MODELS[modelId].savedUrl)
			.then((res) => {
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
				return res.json();
			})
			.then((json) => {
				entry.byFile = new Map(Object.values(json.participants)
					.map((p) => [genomeFileKey(p.source_file), p])
					.filter(([key]) => key));
				entry.json = json;
				return json;
			})
			.catch((err) => {
				console.warn(`Saved ${FASTIMPUTE_MODELS[modelId].label} results could not be loaded:`, err);
				return null;
			});
		savedByModel.set(modelId, entry);
	}
	return entry.promise;
}

/** Load the saved PRS313 results, which carry the ancestry assignments. */
function loadSavedPrs313() {
	return loadSavedResults(ANCESTRY_MODEL_ID);
}

/**
 * Key that identifies a 23andMe export regardless of how the file was renamed on the way:
 * the name from "genome_" onward, without extension or a browser "(1)" suffix.
 */
function genomeFileKey(name) {
	const base = String(name ?? "").replace(/.*\//, "").toLowerCase();
	const start = base.indexOf("genome_");
	if (start < 0) return "";
	return base.slice(start).replace(/\.(txt|zip|csv)$/, "").replace(/_\(\d+\)$/, "");
}

/**
 * Saved cloud-run entry of one model for a user: matched by PGP participant id, or by genome
 * file name for bundled copies of PGP files. Uploads never match; they are classified from
 * their own data. Returns null until loadSavedResults() for that model has resolved.
 */
function savedResultFor(user, modelId = ANCESTRY_MODEL_ID) {
	const saved = savedByModel.get(modelId);
	if (!saved?.json || !user || user.dataSource === "file Upload") return null;
	const byId = saved.json.participants[user.participant_id] ?? saved.json.participants[user.id];
	if (byId) return byId;
	const file = user.fileName ?? user.filename ?? user.genotypes?.[0]?.filename ?? user.finalUrl ?? "";
	const key = genomeFileKey(file);
	return (key && saved.byFile.get(key)) || null;
}

/** Ancestry to show for a user: one inferred in this session, else the saved assignment. */
function ancestryFor(user) {
	const inferred = inferredById.get(user?.id);
	if (inferred) return inferred;
	const entry = savedResultFor(user);
	if (!entry) return null;
	const a = entry.ancestry;
	return {
		source: "saved",
		status: "classified",
		group: a.group,
		probability: a.probabilities[a.group],
		probabilities: a.probabilities,
		pcs: a.pcs,
		calledFraction: a.called_fraction,
	};
}

function loadClassifier() {
	if (!classifierPromise) {
		classifierPromise = import(`${ANCESTRY_SITE}src/sdk/index.js`)
			.then((sdk) => {
				sdk.configure({ modelBase: `${ANCESTRY_SITE}model/` });
				return sdk;
			})
			.catch((err) => {
				classifierPromise = null; // allow a retry once the connection is back
				throw err;
			});
	}
	return classifierPromise;
}

/**
 * Classify a parsed 23andMe file ({ cols, dt, meta }) with the frozen ancestry model.
 * Always resolves: failures come back as { status: "error", reason }.
 */
async function classifyGenome(genome) {
	try {
		const iChr = genome.cols.indexOf("chromosome");
		const iPos = genome.cols.indexOf("position");
		const iGenotype = genome.cols.indexOf("genotype");
		const n = genome.dt.length;
		const chrom = new Array(n), pos = new Array(n), genotype = new Array(n);
		for (let i = 0; i < n; i++) {
			const row = genome.dt[i];
			chrom[i] = String(row[iChr]);
			pos[i] = Number(row[iPos]);
			genotype[i] = String(row[iGenotype] ?? "").trim();
		}
		const build = String(genome.meta ?? "").match(/build\s*(\d{2})/i);

		const sdk = await loadClassifier();
		const out = await sdk.classifyParsed({ nSnps: n, chrom, pos, genotype, build: build ? `GRCh${build[1]}` : "Unknown" });
		if (!out.available) return { source: "inferred", status: "error", reason: "the ancestry model is not available" };
		if (out.status !== "classified") {
			return { source: "inferred", status: "skipped", reason: out.reason, calledFraction: out.coverage };
		}
		return {
			source: "inferred",
			status: "classified",
			group: out.group,
			probability: out.scores[out.group],
			probabilities: out.scores,
			pcs: out.pcScores,
			calledFraction: out.coverage,
		};
	} catch (err) {
		console.error("Ancestry inference failed:", err);
		return { source: "inferred", status: "error", reason: err?.message || String(err) };
	}
}

/**
 * Infer and remember the ancestry of one loaded genome. Fires "ancestrychange" on the
 * document when the inference starts and when it finishes so tables can refresh.
 */
async function inferAncestry(userId, genome) {
	const announce = () => document.dispatchEvent(new CustomEvent("ancestrychange", { detail: { userId } }));
	inferredById.set(userId, { source: "inferred", status: "running" });
	announce();
	const turn = classificationQueue.then(() => classifyGenome(genome));
	classificationQueue = turn;
	const result = await turn;
	inferredById.set(userId, result);
	announce();
	return result;
}

const escapeAttr = (s) => String(s ?? "").replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Probability as a percentage that never rounds a near-certain call up to "100%". */
function formatProbability(p) {
	if (!Number.isFinite(p)) return "";
	return p > 0.999 ? ">99.9%" : `${(p * 100).toFixed(1)}%`;
}

/** Table-cell HTML for an ancestry value (see ancestryFor / inferAncestry). */
function ancestryCellHtml(ancestry) {
	if (!ancestry) return "-";
	if (ancestry.status === "running") return '<span class="text-muted fst-italic">inferring…</span>';
	if (ancestry.status !== "classified") {
		return `<span class="text-muted" title="${escapeAttr(ancestry.reason)}">not classified</span>`;
	}
	const origin = ancestry.source === "saved" ? "Saved assignment from the FastImpute cloud run" : "Classified in this browser";
	return `<span title="${origin}"><strong>${escapeAttr(ancestry.group)}</strong> <span class="text-muted small">${formatProbability(ancestry.probability)}</span></span>`;
}

/** One-line plain-text summary, for status messages and CSV cells. */
function ancestryText(ancestry) {
	if (!ancestry) return "";
	if (ancestry.status === "classified") return `${ancestry.group} (${formatProbability(ancestry.probability)})`;
	if (ancestry.status === "running") return "inferring";
	return `not classified: ${ancestry.reason ?? "unknown reason"}`;
}

const ANCESTRY_HELP = "Reference group (AFR, AMR, EAS, EUR or SAS) assigned by a classifier trained on 1000 Genomes samples, with the classifier's probability for that group. It is a broad reference-group label, not an ancestry percentage. PGP participants show the assignment saved by the cloud run; other files are classified in this browser.";

export { loadSavedResults, loadSavedPrs313, savedResultFor, ancestryFor, inferAncestry, ancestryCellHtml, ancestryText, ANCESTRY_HELP };
