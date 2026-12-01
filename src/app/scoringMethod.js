// Scoring method for the Calculate PRS step:
//   "raw"        direct match of any PGS Catalog model to the genotype calls in each file
//   "fastimpute" PRS313 with the variants missing from the chip imputed by FastImpute
//
// Buttons carrying data-scoring-method switch the method; elements carrying
// data-method-only are shown only while that method is active.

const FASTIMPUTE_MODEL_URL = "data/fastimpute_prs313_pooled.json";

let method = "raw";
let modelPromise = null;

function getScoringMethod() {
	return method;
}

function applyMethodToPage() {
	document.querySelectorAll("[data-scoring-method]").forEach((btn) => {
		const active = btn.dataset.scoringMethod === method;
		btn.classList.toggle("active", active);
		btn.setAttribute("aria-pressed", String(active));
	});
	document.querySelectorAll("[data-method-only]").forEach((el) => {
		el.classList.toggle("wp-method-hidden", el.dataset.methodOnly !== method);
	});
}

function setScoringMethod(next) {
	if (next !== "raw" && next !== "fastimpute") return;
	if (next === method) return;
	method = next;
	window.scoringMethod = method;
	applyMethodToPage();
	document.dispatchEvent(new CustomEvent("scoringmethodchange", { detail: { method } }));
}

/** Load the exported FastImpute models once; a failed download can be retried. */
function loadFastImputeModel() {
	if (!modelPromise) {
		modelPromise = fetch(FASTIMPUTE_MODEL_URL)
			.then((res) => {
				if (!res.ok) throw new Error(`FastImpute models could not be loaded (HTTP ${res.status}).`);
				return res.json();
			})
			.catch((err) => {
				modelPromise = null;
				throw err;
			});
	}
	return modelPromise;
}

document.querySelectorAll("[data-scoring-method]").forEach((btn) => {
	btn.addEventListener("click", () => setScoringMethod(btn.dataset.scoringMethod));
});
window.scoringMethod = method;
applyMethodToPage();

export { getScoringMethod, setScoringMethod, loadFastImputeModel };
