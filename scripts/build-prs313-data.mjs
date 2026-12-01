// Build the two PRS313 data files the web app loads, from the cloud run outputs:
//
//   data/fastimpute_prs313_pooled.json  pooled FastImpute models, reduced to what scoring needs
//   data/pgp_v5_prs313_saved.json       saved ancestry assignments and scores for the PGP participants
//
// usage:
//   node scripts/build-prs313-data.mjs --pooled <dir> --predictions <dir> [--paired <csv>]
//
//   --pooled       gs://ref1000g/new_fastImpute/pooled/ (needs models/chr1..22.json, status.json)
//   --predictions  gs://ref1000g/new_fastImpute/pgp/predictions/
//                  (samples.csv, dosages.csv.gz, score_definitions.csv, metadata.json)
//   --paired       tables/paired_scores_full_313.csv from the Michigan comparison run (optional;
//                  adds the Michigan score for the matched participants)
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const argv = process.argv.slice(2);
const args = {};
for (let i = 0; i < argv.length; i += 2) args[argv[i].replace(/^--/, "")] = argv[i + 1];
if (!args.pooled || !args.predictions) {
	console.error("usage: node scripts/build-prs313-data.mjs --pooled <dir> --predictions <dir> [--paired <csv>]");
	process.exit(1);
}

const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));

/** Minimal RFC 4180 reader: returns an array of row objects keyed by the header. */
function readCsv(text) {
	const rows = [];
	let field = "", row = [], quoted = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (quoted) {
			if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
			else if (ch === '"') quoted = false;
			else field += ch;
		} else if (ch === '"') quoted = true;
		else if (ch === ",") { row.push(field); field = ""; }
		else if (ch === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
		else if (ch !== "\r") field += ch;
	}
	if (field !== "" || row.length) { row.push(field); rows.push(row); }
	const header = rows.shift();
	return rows.filter((r) => r.length === header.length).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]])));
}

// ---- Pooled FastImpute models -------------------------------------------------------------
// Each chromosome file holds one Lasso model per scoring target over that chromosome's
// predictors. A prediction is
//     clip( intercept + sum_j coef_j * (x_j - imputation_mean_j) / scale_j , 0, 2 )
// where x_j is the ALT-allele count of predictor j, and a missing predictor contributes 0.
// The source files do not name the counted predictor allele; ALT was confirmed by reproducing
// the saved cloud predictions (REF counts do not). Only predictors with a non-zero coefficient
// are kept, which leaves every prediction unchanged.
const status = readJson(path.join(args.pooled, "status.json"));
const definitions = readCsv(fs.readFileSync(path.join(args.predictions, "score_definitions.csv"), "utf8"));
const definitionByRow = new Map(definitions.map((d) => [Number(d.score_row), d]));

const predictors = { chrom: [], pos: [], ref: [], alt: [], mean: [], scale: [] };
const targets = [];
let sourcePredictors = 0;
let implementation = null;
for (let chr = 1; chr <= 22; chr++) {
	const model = readJson(path.join(args.pooled, "models", `chr${chr}.json`));
	if (model.model_set !== "POOLED") throw new Error(`chr${chr}: expected the POOLED model set, found ${model.model_set}`);
	if (model.prediction_postprocess !== "clip_0_2") throw new Error(`chr${chr}: unexpected postprocess ${model.prediction_postprocess}`);
	if (model.prediction_allele !== "target_effect_allele") throw new Error(`chr${chr}: unexpected prediction allele ${model.prediction_allele}`);
	implementation = model.implementation;
	sourcePredictors += model.predictors.length;

	const keptIndex = new Map();
	model.targets.forEach((t, k) => {
		const def = definitionByRow.get(t.score_row);
		const sameTarget = def
			&& Number(def.chromosome) === t.chromosome && Number(def.position) === t.position
			&& def.effect_allele === t.effect_allele && def.other_allele === t.other_allele
			&& Number(def.effect_weight) === t.effect_weight
			&& (def.input_status === "available_prepared_chip_target") === (t.source === "prepared");
		if (!sameTarget) throw new Error(`score row ${t.score_row}: model target and score_definitions.csv disagree`);

		const idx = [], coef = [];
		model.coefficients[k].forEach((c, j) => {
			if (c === 0) return;
			if (!keptIndex.has(j)) {
				const p = model.predictors[j];
				keptIndex.set(j, predictors.pos.length);
				predictors.chrom.push(p.chromosome);
				predictors.pos.push(p.position);
				predictors.ref.push(p.ref);
				predictors.alt.push(p.alt);
				predictors.mean.push(model.imputation_mean[j]);
				predictors.scale.push(model.scale[j]);
			}
			idx.push(keptIndex.get(j));
			coef.push(c);
		});
		targets.push({
			row: t.score_row,
			chrom: t.chromosome,
			pos: t.position,
			effect: t.effect_allele,
			other: t.other_allele,
			weight: t.effect_weight,
			// Only "prepared" chip targets keep a call from the file; the rest are always imputed.
			observable: t.source === "prepared",
			intercept: model.intercept[k],
			idx,
			coef,
		});
	});
}
targets.sort((a, b) => a.row - b.row);
if (targets.length !== definitions.length) throw new Error(`models hold ${targets.length} targets, score_definitions.csv has ${definitions.length}`);

const runMeta = readJson(path.join(args.predictions, "metadata.json"));
const modelOut = {
	schema_version: 1,
	name: "FastImpute PRS313 (pooled)",
	pgs_id: "PGS000004",
	model_set: "POOLED",
	run_id: status.run_id,
	genome_build: runMeta.genome_build,
	implementation,
	predictor_allele: "alt",
	target_allele: "effect",
	source_predictors: sourcePredictors,
	predictors,
	targets,
};
fs.writeFileSync("data/fastimpute_prs313_pooled.json", JSON.stringify(modelOut) + "\n");
console.log(`model: ${targets.length} targets (${targets.filter((t) => t.observable).length} observable), ${predictors.pos.length} of ${sourcePredictors} predictors kept`);

// ---- Saved results for the PGP participants ----------------------------------------------
const weightByRow = new Map(targets.map((t) => [t.row, t.weight]));
const pooledScore = new Map();
const observedCount = new Map();
const dosageLines = zlib.gunzipSync(fs.readFileSync(path.join(args.predictions, "dosages.csv.gz"))).toString("utf8").split(/\r?\n/);
const dosageCols = dosageLines[0].split(",");
const col = (name) => dosageCols.indexOf(name);
for (const line of dosageLines.slice(1)) {
	if (!line) continue;
	const f = line.split(",");
	if (f[col("model_set")] !== "POOLED") continue;
	const id = f[col("sample_id")];
	const observed = f[col("observed_dosage")];
	const dosage = observed !== "" ? Number(observed) : Number(f[col("predicted_dosage")]);
	pooledScore.set(id, (pooledScore.get(id) ?? 0) + weightByRow.get(Number(f[col("score_row")])) * dosage);
	if (observed !== "") observedCount.set(id, (observedCount.get(id) ?? 0) + 1);
}

const michigan = new Map();
if (args.paired) {
	for (const r of readCsv(fs.readFileSync(args.paired, "utf8"))) {
		if (r.model_set !== "POOLED" || r.score_mode !== "observed_plus_imputed_dosage" || r.adjustment !== "PGS_raw") continue;
		const diff = Math.abs(Number(r.FastImpute_score) - pooledScore.get(r.sample_id));
		if (!(diff < 1e-9)) throw new Error(`${r.sample_id}: score rebuilt from saved dosages differs from the comparison table by ${diff}`);
		michigan.set(r.sample_id, Number(r.Michigan_score));
	}
}

const CLASSES = ["AFR", "AMR", "EAS", "EUR", "SAS"];
const participants = {};
for (const s of readCsv(fs.readFileSync(path.join(args.predictions, "samples.csv"), "utf8"))) {
	participants[s.sample_id] = {
		source_file: s.source_file_name,
		ancestry: {
			group: s.inferred_group,
			called_fraction: Number(s.ancestry_called_fraction),
			probabilities: Object.fromEntries(CLASSES.map((c) => [c, Number(s[`classifier_probability_${c}`])])),
			pcs: Array.from({ length: 10 }, (_, i) => Number(s[`PC${i + 1}`])),
		},
		observed_targets: observedCount.get(s.sample_id) ?? 0,
		fastimpute_pooled: pooledScore.get(s.sample_id),
		michigan: michigan.get(s.sample_id) ?? null,
	};
}
const savedOut = {
	schema_version: 1,
	pgs_id: "PGS000004",
	fastimpute_run_id: runMeta.model_execution_id,
	genome_build: runMeta.genome_build,
	ancestry_model_sha256: runMeta.frozen_ancestry_model_sha256,
	score_rule: "sum of effect weight x dosage over 313 targets; observed chip call where kept, pooled FastImpute dosage otherwise; no adjustment",
	michigan_rule: "same observed calls, Michigan Imputation Server dosage otherwise; null when the participant has no Michigan comparison",
	participants,
};
fs.writeFileSync("data/pgp_v5_prs313_saved.json", JSON.stringify(savedOut, null, 1) + "\n");
console.log(`saved results: ${Object.keys(participants).length} participants, ${michigan.size} with a Michigan score`);
