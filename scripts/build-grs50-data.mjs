// Build the two GRS50 data files the web app loads, from the CAD cloud run outputs:
//
//   data/fastimpute_grs50_pooled.json  pooled FastImpute models, reduced to what scoring needs
//   data/pgp_v5_grs50_saved.json       saved scores for the PGP participants
//
// usage:
//   node scripts/build-grs50-data.mjs --bundle <dir> --results <dir>
//
//   --bundle   browser_bundle/ of the run (cad_manifest.json, BROWSER_PARITY.json, models/POOLED/)
//   --results  GRS50_CAD_results/ of the run (provenance.json, tables/individual_scores.csv,
//              tables/PGP72_ancestry.csv, tables/score_definitions.csv)
//
// The run reused the participants, files and frozen ancestry model of the PRS313 run, so the
// ancestry assignments are not saved a second time: the app reads them from
// data/pgp_v5_prs313_saved.json. That file must exist, and the build stops if the two runs
// disagree on any participant. The bundle's ancestry/ folder is not read.
import fs from "node:fs";
import path from "node:path";
import { readCsv } from "./readCsv.mjs";

const argv = process.argv.slice(2);
const args = {};
for (let i = 0; i < argv.length; i += 2) args[argv[i].replace(/^--/, "")] = argv[i + 1];
if (!args.bundle || !args.results) {
	console.error("usage: node scripts/build-grs50-data.mjs --bundle <dir> --results <dir>");
	process.exit(1);
}

const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const readTable = (name) => readCsv(fs.readFileSync(path.join(args.results, "tables", name), "utf8"));

const manifest = readJson(path.join(args.bundle, "cad_manifest.json"));
const provenance = readJson(path.join(args.results, "provenance.json"));
if (manifest.name !== "GRS50" || manifest.pgs_id !== "PGS000011") throw new Error(`expected the GRS50 (PGS000011) bundle, found ${manifest.name} (${manifest.pgs_id})`);
if (provenance.score.pgs_id !== manifest.pgs_id) throw new Error("--bundle and --results are from different scores");
const parity = readJson(path.join(args.bundle, "BROWSER_PARITY.json"));
if (parity.status !== "PASSED") throw new Error(`the bundle's browser parity check is ${parity.status}`);
const audit = manifest.score_definition_audit;
if (audit.excluded_target_count !== 0 || !audit.published_weights_unchanged || audit.score_rescaled) {
	throw new Error("the bundle does not hold the full published score with unchanged weights");
}

const runId = provenance.training_config.output_prefix.match(/\/runs\/([^/]+)\//)?.[1];
if (!runId) throw new Error("provenance.json: no run id in training_config.output_prefix");
const genomeBuild = provenance.score.scoring_uri.match(/_hmPOS_(GRCh\d+)\./)?.[1];
if (genomeBuild !== "GRCh37") throw new Error(`expected a GRCh37 scoring file, found ${provenance.score.scoring_uri}`);

// ---- Pooled FastImpute models -------------------------------------------------------------
// Each chromosome file holds one Lasso model per scoring target on that chromosome, as sparse
// coefficients over the chromosome's predictors. A prediction is
//     clip( intercept + sum_j coef_j * (x_j - mean_j) / scale_j , 0, 2 )
// where x_j is the ALT-allele count of predictor j, and a missing predictor contributes 0
// (the bundle's runtime.mjs). Only the predictors a model reads are kept, which leaves every
// prediction unchanged.
const definitions = manifest.definitions;
const definitionRows = readTable("score_definitions.csv");
if (definitionRows.length !== definitions.length) throw new Error(`cad_manifest.json has ${definitions.length} targets, score_definitions.csv has ${definitionRows.length}`);
definitions.forEach((d, i) => {
	const r = definitionRows[i];
	const same = d.score_row === i && Number(r.score_row) === i
		&& Number(r.chromosome) === d.chromosome && Number(r.position) === d.position
		&& r.effect_allele === d.effect_allele && r.other_allele === d.other_allele
		&& Number(r.effect_weight) === d.effect_weight;
	if (!same) throw new Error(`score row ${i}: cad_manifest.json and score_definitions.csv disagree`);
});

const predictors = { chrom: [], pos: [], ref: [], alt: [], mean: [], scale: [] };
const targets = [];
let sourcePredictors = 0;
for (const file of manifest.model_files.POOLED) {
	const model = readJson(path.join(args.bundle, file));
	if (model.model_set !== "POOLED") throw new Error(`${file}: expected the POOLED model set, found ${model.model_set}`);
	if (model.means.length !== model.predictors.length || model.scales.length !== model.predictors.length) {
		throw new Error(`${file}: predictors, means and scales differ in length`);
	}
	sourcePredictors += model.predictors.length;

	const keptIndex = new Map();
	for (const t of model.targets) {
		const def = definitions[t.score_row];
		if (!def || def.chromosome !== model.chromosome) throw new Error(`${file}: score row ${t.score_row} is not a chromosome ${model.chromosome} target`);
		if (t.indices.length !== t.coefficients.length) throw new Error(`${file}: score row ${t.score_row} has ${t.indices.length} indices and ${t.coefficients.length} coefficients`);
		const idx = t.indices.map((j) => {
			if (!keptIndex.has(j)) {
				const p = model.predictors[j];
				if (!p) throw new Error(`${file}: score row ${t.score_row} reads predictor ${j}, which the file does not hold`);
				keptIndex.set(j, predictors.pos.length);
				predictors.chrom.push(p.chromosome);
				predictors.pos.push(p.position);
				predictors.ref.push(p.ref);
				predictors.alt.push(p.alt);
				predictors.mean.push(model.means[j]);
				predictors.scale.push(model.scales[j]);
			}
			return keptIndex.get(j);
		});
		targets.push({
			row: def.score_row,
			chrom: def.chromosome,
			pos: def.position,
			effect: def.effect_allele,
			other: def.other_allele,
			weight: def.effect_weight,
			// The run keeps the call at every scoring coordinate the file has one for; there is
			// no separate list of chip targets as there is for PRS313.
			observable: true,
			intercept: t.intercept,
			idx,
			coef: t.coefficients,
		});
	}
}
targets.sort((a, b) => a.row - b.row);
if (targets.length !== definitions.length || targets.some((t, i) => t.row !== i)) {
	throw new Error(`the pooled models do not hold exactly one model for each of the ${definitions.length} targets`);
}

const modelOut = {
	schema_version: 1,
	name: "FastImpute GRS50 (pooled)",
	pgs_id: manifest.pgs_id,
	model_set: "POOLED",
	run_id: runId,
	genome_build: genomeBuild,
	implementation: provenance.training_config.implementation,
	predictor_allele: "alt",
	target_allele: "effect",
	source_predictors: sourcePredictors,
	predictors,
	targets,
};
fs.writeFileSync("data/fastimpute_grs50_pooled.json", JSON.stringify(modelOut) + "\n");
console.log(`model: ${targets.length} targets, ${predictors.pos.length} of ${sourcePredictors} predictors kept`);

// ---- Saved results for the PGP participants ----------------------------------------------
// individual_scores.csv holds every participant under cohort PGP72, and the participants with
// a Michigan comparison again under PGP63, where reference_score is the Michigan score.
const individualScores = readTable("individual_scores.csv");
const pooledRawRows = (cohort) => new Map(individualScores
	.filter((r) => r.cohort === cohort && r.model_set === "POOLED" && r.score_mode === "observed_plus_imputed_dosage" && r.adjustment === "PGS_raw")
	.map((r) => [r.sample_id, r]));
const scored = pooledRawRows("PGP72");
const paired = pooledRawRows("PGP63");
for (const [id, r] of paired) {
	const diff = Math.abs(Number(r.predicted_score) - Number(scored.get(id)?.predicted_score));
	if (!(diff < 1e-9)) throw new Error(`${id}: the PGP72 and PGP63 rows give different FastImpute scores (${diff})`);
}

const prs313 = readJson("data/pgp_v5_prs313_saved.json");
if (prs313.ancestry_model_sha256 !== manifest.ancestry_model_sha256) {
	throw new Error("the run used a different ancestry model than data/pgp_v5_prs313_saved.json");
}
const CLASSES = ["AFR", "AMR", "EAS", "EUR", "SAS"];
const close = (a, b) => Math.abs(a - b) < 1e-9;
const participants = {};
for (const s of readTable("PGP72_ancestry.csv")) {
	const known = prs313.participants[s.sample_id];
	const sameAsPrs313 = known
		&& known.source_file === s.source_file_name
		&& known.ancestry.group === s.inferred_group
		&& known.ancestry.pcs.every((pc, i) => close(pc, Number(s[`PC${i + 1}`])))
		&& CLASSES.every((c) => close(known.ancestry.probabilities[c], Number(s[`classifier_probability_${c}`])));
	if (!sameAsPrs313) throw new Error(`${s.sample_id}: file or ancestry differs from data/pgp_v5_prs313_saved.json`);
	const row = scored.get(s.sample_id);
	if (!row) throw new Error(`${s.sample_id}: no pooled raw score in individual_scores.csv`);
	participants[s.sample_id] = {
		source_file: s.source_file_name,
		observed_targets: Number(row.observed_targets),
		fastimpute_pooled: Number(row.predicted_score),
		michigan: paired.has(s.sample_id) ? Number(paired.get(s.sample_id).reference_score) : null,
	};
}
const participantCount = Object.keys(participants).length;
if (participantCount !== Object.keys(prs313.participants).length || participantCount !== scored.size) {
	throw new Error(`${participantCount} participants in PGP72_ancestry.csv, ${scored.size} scored, ${Object.keys(prs313.participants).length} in data/pgp_v5_prs313_saved.json`);
}

const savedOut = {
	schema_version: 1,
	pgs_id: manifest.pgs_id,
	fastimpute_run_id: runId,
	genome_build: genomeBuild,
	ancestry_model_sha256: manifest.ancestry_model_sha256,
	ancestry_source: "data/pgp_v5_prs313_saved.json; this run used the same participants, files and frozen ancestry assignments",
	score_rule: `sum of effect weight x dosage over ${targets.length} targets; observed chip call where the file has one, pooled FastImpute dosage otherwise; no adjustment`,
	michigan_rule: "same observed calls, Michigan Imputation Server dosage otherwise; null when the participant has no Michigan comparison",
	participants,
};
fs.writeFileSync("data/pgp_v5_grs50_saved.json", JSON.stringify(savedOut, null, 1) + "\n");
console.log(`saved results: ${participantCount} participants, ${paired.size} with a Michigan score`);
