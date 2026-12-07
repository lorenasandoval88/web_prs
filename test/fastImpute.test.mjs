// FastImpute scoring must reproduce each model's saved cloud run for bundled genomes that are
// the exact files those runs scored, and must refuse files that lack most of the predictors.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { parse23Txt } from "../src/sdk/pgp_node.js";
import { scoreFastImpute } from "../src/sdk/fastImpute.js";

const readJson = (file) => JSON.parse(fs.readFileSync(`data/${file}`, "utf8"));
const prs313Saved = readJson("pgp_v5_prs313_saved.json").participants;
const MODELS = [
	{ label: "PRS313", targets: 313, model: readJson("fastimpute_prs313_pooled.json"), saved: prs313Saved },
	{ label: "GRS50", targets: 50, model: readJson("fastimpute_grs50_pooled.json"), saved: readJson("pgp_v5_grs50_saved.json").participants },
];

// Each genome is parsed once and scored with every model.
const genomes = new Map();
const parse = (file) => {
	if (!genomes.has(file)) genomes.set(file, parse23Txt(fs.readFileSync(`data/${file}`, "utf8"), file));
	return genomes.get(file);
};

const SAME_FILE_AS_CLOUD_RUN = [
	["hu0B4CF6", "genome_Angela_Prochazka_v5_Full_20180216181631.txt"],
	["huA2D79E", "genome_LW_v5_Full_20170924182428.txt"],
	["hu0F2E0D", "PGP_hu0F2E0D_genome_Cajun_v5_Full_20231121192441.txt"],
	["huBE0518", "PGP_huBE0518_genome_Christopher_Smith_v5_Full_20230926164611.txt"],
];

for (const { label, targets, model, saved } of MODELS) {
	for (const [id, file] of SAME_FILE_AS_CLOUD_RUN) {
		test(`${label}: reproduces the saved cloud score for ${id} (${prs313Saved[id].ancestry.group})`, async () => {
			const result = scoreFastImpute(model, await parse(file));
			assert.equal(result.status, "scored");
			assert.equal(result.observedTargets, saved[id].observed_targets);
			assert.equal(result.observedTargets + result.imputedTargets, targets);
			assert.ok(Math.abs(result.score - saved[id].fastimpute_pooled) < 1e-9, `score ${result.score} vs saved ${saved[id].fastimpute_pooled}`);
		});
	}
}

test("does not score a file that lacks most of the predictors", async () => {
	// Keeping one genotype row in five leaves about 20% of the predictors, well under the
	// 90% the models need, which is how a different chip version looks to the scorer.
	const genome = await parse("genome_LW_v5_Full_20170924182428.txt");
	const sparse = { ...genome, dt: genome.dt.filter((_, i) => i % 5 === 0) };
	const result = scoreFastImpute(MODELS[0].model, sparse);
	assert.equal(result.status, "skipped");
	assert.equal(result.score, undefined);
	assert.ok(result.predictorCallRate < 0.3, `call rate ${result.predictorCallRate}`);
	assert.match(result.reason, /imputation predictors/);
});
