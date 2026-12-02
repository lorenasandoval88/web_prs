// FastImpute PRS313 scoring must reproduce the saved cloud run for bundled genomes that are
// the exact files that run scored, and must refuse files that lack most of the predictors.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { parse23Txt } from "../src/sdk/pgp_node.js";
import { scoreFastImputePrs313 } from "../src/sdk/fastImpute.js";

const model = JSON.parse(fs.readFileSync("data/fastimpute_prs313_pooled.json", "utf8"));
const saved = JSON.parse(fs.readFileSync("data/pgp_v5_prs313_saved.json", "utf8")).participants;

const parse = (file) => parse23Txt(fs.readFileSync(`data/${file}`, "utf8"), file);

const SAME_FILE_AS_CLOUD_RUN = [
	["hu0B4CF6", "genome_Angela_Prochazka_v5_Full_20180216181631.txt"],
	["huA2D79E", "genome_LW_v5_Full_20170924182428.txt"],
	["hu0F2E0D", "PGP_hu0F2E0D_genome_Cajun_v5_Full_20231121192441.txt"],
	["huBE0518", "PGP_huBE0518_genome_Christopher_Smith_v5_Full_20230926164611.txt"],
];

for (const [id, file] of SAME_FILE_AS_CLOUD_RUN) {
	test(`reproduces the saved cloud score for ${id} (${saved[id].ancestry.group})`, async () => {
		const result = scoreFastImputePrs313(model, await parse(file));
		assert.equal(result.status, "scored");
		assert.equal(result.observedTargets, saved[id].observed_targets);
		assert.equal(result.observedTargets + result.imputedTargets, 313);
		assert.ok(Math.abs(result.score - saved[id].fastimpute_pooled) < 1e-9, `score ${result.score} vs saved ${saved[id].fastimpute_pooled}`);
	});
}

test("does not score a file that lacks most of the predictors", async () => {
	// Keeping one genotype row in five leaves about 20% of the predictors, well under the
	// 90% the models need, which is how a different chip version looks to the scorer.
	const genome = await parse("genome_LW_v5_Full_20170924182428.txt");
	const sparse = { ...genome, dt: genome.dt.filter((_, i) => i % 5 === 0) };
	const result = scoreFastImputePrs313(model, sparse);
	assert.equal(result.status, "skipped");
	assert.equal(result.score, undefined);
	assert.ok(result.predictorCallRate < 0.3, `call rate ${result.predictorCallRate}`);
	assert.match(result.reason, /imputation predictors/);
});
