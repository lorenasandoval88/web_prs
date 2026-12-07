// Scoring method for the Calculate PRS step:
//   "raw"        direct match of any PGS Catalog model to the genotype calls in each file
//   "fastimpute" one FastImpute model, with the variants missing from the chip imputed
//
// Buttons carrying data-scoring-method switch the method, and buttons carrying
// data-imputed-model pick the FastImpute model. Elements carrying data-method-only or
// data-imputed-only are shown only while that method or that model is active; an element
// carries one of the two, never both.

/**
 * FastImpute models, in picker order. `modelUrl` holds the pooled Lasso models and `savedUrl`
 * the results the model's cloud run saved for the PGP participants.
 */
const FASTIMPUTE_MODELS = {
	prs313: {
		id: "prs313",
		label: "PRS313",
		pgsId: "PGS000004",
		trait: "breast cancer",
		variants: 313,
		observedHelp: "Only the 70 variants on the model's v5 chip target list can be observed.",
		modelUrl: "data/fastimpute_prs313_pooled.json",
		savedUrl: "data/pgp_v5_prs313_saved.json",
	},
	grs50: {
		id: "grs50",
		label: "GRS50",
		pgsId: "PGS000011",
		trait: "coronary artery disease",
		variants: 50,
		observedHelp: "A 23andMe v5 file carries about 40 of the 50 variants.",
		modelUrl: "data/fastimpute_grs50_pooled.json",
		savedUrl: "data/pgp_v5_grs50_saved.json",
	},
};

let method = "raw";
let imputedModelId = "prs313";
const modelPromises = new Map();

function getScoringMethod() {
	return method;
}

/** The FastImpute model picked for the "fastimpute" method (an entry of FASTIMPUTE_MODELS). */
function getImputedModel() {
	return FASTIMPUTE_MODELS[imputedModelId];
}

function applyMethodToPage() {
	const setPressed = (btn, active) => {
		btn.classList.toggle("active", active);
		btn.setAttribute("aria-pressed", String(active));
	};
	document.querySelectorAll("[data-scoring-method]").forEach((btn) => setPressed(btn, btn.dataset.scoringMethod === method));
	document.querySelectorAll("[data-imputed-model]").forEach((btn) => setPressed(btn, btn.dataset.imputedModel === imputedModelId));
	document.querySelectorAll("[data-method-only]").forEach((el) => {
		el.classList.toggle("wp-method-hidden", el.dataset.methodOnly !== method);
	});
	document.querySelectorAll("[data-imputed-only]").forEach((el) => {
		el.classList.toggle("wp-method-hidden", el.dataset.imputedOnly !== imputedModelId);
	});
}

/** Update the page and tell the rest of the app that the method or the model changed. */
function announceChange() {
	applyMethodToPage();
	document.dispatchEvent(new CustomEvent("scoringmethodchange", { detail: { method, imputedModel: imputedModelId } }));
}

function setScoringMethod(next) {
	if (next !== "raw" && next !== "fastimpute") return;
	if (next === method) return;
	method = next;
	window.scoringMethod = method;
	announceChange();
}

function setImputedModel(next) {
	if (!Object.hasOwn(FASTIMPUTE_MODELS, next) || next === imputedModelId) return;
	imputedModelId = next;
	announceChange();
}

/** Load a FastImpute model's exported Lasso models once; a failed download can be retried. */
function loadFastImputeModel(id = imputedModelId) {
	if (!modelPromises.has(id)) {
		modelPromises.set(id, fetch(FASTIMPUTE_MODELS[id].modelUrl)
			.then((res) => {
				if (!res.ok) throw new Error(`FastImpute ${FASTIMPUTE_MODELS[id].label} models could not be loaded (HTTP ${res.status}).`);
				return res.json();
			})
			.catch((err) => {
				modelPromises.delete(id);
				throw err;
			}));
	}
	return modelPromises.get(id);
}

document.querySelectorAll("[data-scoring-method]").forEach((btn) => {
	btn.addEventListener("click", () => setScoringMethod(btn.dataset.scoringMethod));
});
document.querySelectorAll("[data-imputed-model]").forEach((btn) => {
	btn.addEventListener("click", () => setImputedModel(btn.dataset.imputedModel));
});
window.scoringMethod = method;
applyMethodToPage();

export { FASTIMPUTE_MODELS, getScoringMethod, setScoringMethod, getImputedModel, setImputedModel, loadFastImputeModel };
