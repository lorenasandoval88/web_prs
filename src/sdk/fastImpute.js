// FastImpute scoring: impute the scoring variants a 23andMe v5 file does not carry with a
// model's exported pooled Lasso models, then sum effect weight x dosage over all its targets.
// Pure functions (no DOM, no network) so the same code runs in the browser and in Node.
//
// `model` is data/fastimpute_prs313_pooled.json or data/fastimpute_grs50_pooled.json (see
// scripts/build-prs313-data.mjs and scripts/build-grs50-data.mjs).
// `genome` is a parsed 23andMe file as returned by parse23Txt: { cols, dt }.

/** Below this share of predictors with a usable call the file is not scored. */
const MIN_PREDICTOR_CALL_RATE = 0.9;

const neededKeysByModel = new WeakMap();

/** "chrom:pos" keys of every predictor and target, computed once per model. */
function neededKeys(model) {
	let keys = neededKeysByModel.get(model);
	if (!keys) {
		keys = new Set();
		const { chrom, pos } = model.predictors;
		for (let j = 0; j < pos.length; j++) keys.add(`${chrom[j]}:${pos[j]}`);
		for (const t of model.targets) keys.add(`${t.chrom}:${t.pos}`);
		neededKeysByModel.set(model, keys);
	}
	return keys;
}

/** Copies of `counted` in a diploid genotype; NaN for no-calls and alleles outside the pair. */
function alleleCount(genotype, counted, other) {
	if (!genotype || genotype.length !== 2) return NaN;
	const a = genotype[0], b = genotype[1];
	if ((a !== counted && a !== other) || (b !== counted && b !== other)) return NaN;
	return (a === counted ? 1 : 0) + (b === counted ? 1 : 0);
}

/**
 * Score one genome with a FastImpute model.
 * @param {Object} model - Exported model bundle
 * @param {{cols: string[], dt: Array[]}} genome - Parsed 23andMe file
 * @param {{minPredictorCallRate?: number}} [options]
 * @returns {Object} status "scored" with score, dosages and counts, or status "skipped" with a reason
 */
function scoreFastImpute(model, genome, { minPredictorCallRate = MIN_PREDICTOR_CALL_RATE } = {}) {
	if (!model?.predictors || !Array.isArray(model.targets)) throw new Error("FastImpute model is not loaded.");
	if (!Array.isArray(genome?.cols) || !Array.isArray(genome?.dt)) throw new Error("Genome is not a parsed 23andMe file.");
	const iChr = genome.cols.indexOf("chromosome");
	const iPos = genome.cols.indexOf("position");
	const iGenotype = genome.cols.indexOf("genotype");
	if (iChr < 0 || iPos < 0 || iGenotype < 0) throw new Error("Genome is missing chromosome, position or genotype columns.");

	const needed = neededKeys(model);
	const calls = new Map();
	for (const row of genome.dt) {
		const key = `${row[iChr]}:${row[iPos]}`;
		if (!needed.has(key)) continue;
		const genotype = String(row[iGenotype] ?? "").trim();
		// Two rows at one coordinate that disagree are treated as a no-call.
		calls.set(key, calls.has(key) && calls.get(key) !== genotype ? "--" : genotype);
	}

	const p = model.predictors;
	const predictorsTotal = p.pos.length;
	const z = new Float64Array(predictorsTotal);
	let predictorsCalled = 0;
	for (let j = 0; j < predictorsTotal; j++) {
		const x = alleleCount(calls.get(`${p.chrom[j]}:${p.pos[j]}`), p.alt[j], p.ref[j]);
		if (Number.isNaN(x)) continue;
		z[j] = (x - p.mean[j]) / p.scale[j];
		predictorsCalled++;
	}
	const predictorCallRate = predictorsTotal ? predictorsCalled / predictorsTotal : 0;
	const coverage = { predictorsCalled, predictorsTotal, predictorCallRate, targetsTotal: model.targets.length };
	if (predictorCallRate < minPredictorCallRate) {
		return {
			status: "skipped",
			reason: `only ${(predictorCallRate * 100).toFixed(1)}% of the imputation predictors have a usable call (minimum ${(minPredictorCallRate * 100).toFixed(0)}%); the model needs a 23andMe v5 file on ${model.genome_build}`,
			...coverage,
		};
	}

	const dosages = new Array(model.targets.length);
	const observed = new Array(model.targets.length);
	let score = 0, observedTargets = 0;
	model.targets.forEach((t, k) => {
		const call = t.observable ? alleleCount(calls.get(`${t.chrom}:${t.pos}`), t.effect, t.other) : NaN;
		let dosage;
		if (!Number.isNaN(call)) {
			dosage = call;
			observed[k] = true;
			observedTargets++;
		} else {
			dosage = t.intercept;
			for (let i = 0; i < t.idx.length; i++) dosage += t.coef[i] * z[t.idx[i]];
			dosage = Math.min(2, Math.max(0, dosage));
			observed[k] = false;
		}
		dosages[k] = dosage;
		score += t.weight * dosage;
	});

	return {
		status: "scored",
		score,
		observedTargets,
		imputedTargets: model.targets.length - observedTargets,
		dosages,
		observed,
		...coverage,
	};
}

export { scoreFastImpute, MIN_PREDICTOR_CALL_RATE };
