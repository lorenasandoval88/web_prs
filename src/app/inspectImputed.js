// Inspect tab view for FastImpute results: where one genome's score comes from, variant by
// variant, for the model picked in the scoring-method control. Reads the results left on
// window.prsImputedResults by the Calculate step; each result's `dosages` and `observed`
// arrays follow the model's target order.
import { getImputedModel, loadFastImputeModel } from "./scoringMethod.js";
import { ancestryFor, ancestryText } from "./ancestry.js";

const FONT = "'Helvetica Neue', Helvetica, Arial, sans-serif";
const TOP_VARIANTS = 20;

const esc = (s) => String(s ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const help = (text) => ` <span class="col-help" tabindex="0" role="button" aria-haspopup="true" aria-expanded="false" aria-label="Column help" data-help="${esc(text)}">?</span>`;
/** "PGS#4" for PGS000004, as in the raw-score plots. */
const pgsTag = (m) => `PGS#${Number(m.pgsId.replace(/\D/g, ""))}`;

/** One row per scoring variant for a scored result. */
function variantRows(model, result) {
	const positionCount = new Map();
	for (const t of model.targets) {
		const key = `${t.chrom}.${t.pos}`;
		positionCount.set(key, (positionCount.get(key) ?? 0) + 1);
	}
	return model.targets.map((t, k) => {
		const key = `${t.chrom}.${t.pos}`;
		return {
			// Alleles are added only where two targets share a position, to keep labels unique.
			label: positionCount.get(key) > 1 ? `Chr${key} ${t.other}>${t.effect}` : `Chr${key}`,
			chrom: t.chrom,
			pos: t.pos,
			effect: t.effect,
			other: t.other,
			weight: t.weight,
			dosage: result.dosages[k],
			observed: result.observed[k],
			contribution: t.weight * result.dosages[k],
		};
	});
}

function summaryHtml(m, result, rows) {
	const observed = rows.filter((r) => r.observed);
	const imputed = rows.filter((r) => !r.observed);
	const sum = (list, get) => list.reduce((s, r) => s + get(r), 0);
	const absAll = sum(rows, (r) => Math.abs(r.weight));
	const observedShare = absAll > 0 ? sum(observed, (r) => Math.abs(r.weight)) / absAll : 0;
	const cell = (label, value, title) => `
		<div class="col-6 col-md-4 col-lg-2">
			<div class="border rounded p-2 h-100">
				<div class="text-muted text-uppercase" style="font-size:0.7rem;" title="${esc(title)}">${label}</div>
				<div class="fw-bold" style="font-size:1.1rem;">${value}</div>
			</div>
		</div>`;

	const facts = [`Ancestry: ${esc(ancestryText(ancestryFor(result.user)) || "not inferred")}`, `Predictors found: ${(result.predictorCallRate * 100).toFixed(1)}%`];
	if (Number.isFinite(result.savedCloudScore)) facts.push(`Cloud run: ${result.savedCloudScore.toFixed(4)}`);
	if (Number.isFinite(result.savedMichiganScore)) facts.push(`Michigan: ${result.savedMichiganScore.toFixed(4)}`);

	return `
		<p class="small text-muted mb-2">${facts.join(" · ")}</p>
		<div class="row g-2 mb-2">
			${cell(`FastImpute ${m.label}`, result.score.toFixed(4), `Sum of effect weight x dosage over all ${rows.length} variants.`)}
			${cell("Observed variants", `${observed.length} of ${rows.length}`, "Variants scored from a genotype call in the file.")}
			${cell("Imputed variants", `${imputed.length} of ${rows.length}`, "Variants scored from a dosage predicted by FastImpute.")}
			${cell("Observed share of &Sigma;|w|", `${(observedShare * 100).toFixed(1)}%`, `Sum of |effect weight| over observed variants divided by the same sum over all ${rows.length}.`)}
			${cell("Score from observed", sum(observed, (r) => r.contribution).toFixed(4), "Sum of weight x dosage over the observed variants.")}
			${cell("Score from imputed", sum(imputed, (r) => r.contribution).toFixed(4), "Sum of weight x dosage over the imputed variants.")}
		</div>
		<p class="text-muted small mb-3">The two partial sums add up to the score. Observed variants use the genotype call in the file (dosage 0, 1 or 2). Imputed variants use the dosage FastImpute predicts from nearby variants on the chip (any value from 0 to 2).</p>`;
}

function topVariantsHtml(m, result, rows) {
	const top = rows.filter((r) => r.contribution !== 0)
		.sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution))
		.slice(0, TOP_VARIANTS);
	const body = top.map((r, i) => {
		const name = `Chr${r.chrom}.${r.pos}:g.${r.other}>${r.effect}`;
		// myvariant.info resolves single-base substitutions in this form; indels are shown as text.
		const variant = (r.effect.length === 1 && r.other.length === 1)
			? `<a href="https://myvariant.info/v1/variant/chr${r.chrom}:g.${r.pos}${esc(r.other)}>${esc(r.effect)}" target="_blank" rel="noopener">${esc(name)}</a>`
			: esc(name);
		return `<tr>
			<td>${i + 1})</td>
			<td class="num-cell">${r.weight.toFixed(4)}</td>
			<td class="num-cell">${r.observed ? r.dosage : r.dosage.toFixed(3)}</td>
			<td class="num-cell">${r.contribution.toFixed(4)}</td>
			<td>${r.observed ? '<span class="badge bg-success">observed</span>' : '<span class="badge bg-primary">imputed</span>'}</td>
			<td style="font-size:small;">${variant}</td>
		</tr>`;
	}).join("");
	return `
		<div style="font-size:x-large">PRS = &Sigma;<sub>j</sub> (w<sub>j</sub> &middot; d<sub>j</sub>) = ${result.score.toFixed(3)}</div>
		<div class="text-muted small mt-1">
			where <strong>w<sub>j</sub></strong> = PGS Catalog <code>effect_weight</code> of variant <em>j</em> in ${m.pgsId}<br>
			and <strong>d<sub>j</sub></strong> = effect-allele dosage of variant <em>j</em>: the observed count, or the imputed dosage<br>
			summed over all ${rows.length} variants, on the scale of the original model (not adjusted for ancestry).
		</div>
		<hr><div>Top ${top.length} contributing variants, by |w &middot; d|</div><hr>
		<table class="table table-sm" style="width:auto;">
			<thead><tr>
				<th>#</th>
				<th>w${help(`effect_weight of the variant in the ${m.pgsId} scoring file`)}</th>
				<th>d${help("Effect-allele dosage used in the score: 0, 1 or 2 for an observed call, or the dosage predicted by FastImpute")}</th>
				<th>w*d${help("Contribution of this variant to the score (weight x dosage)")}</th>
				<th>source${help("Observed: taken from a genotype call in the file. Imputed: predicted by FastImpute from nearby variants on the chip.")}</th>
				<th>variant${help("Variant as chromosome:position and other>effect alleles, on the GRCh37 assembly")}</th>
			</tr></thead>
			<tbody>${body}</tbody>
		</table>`;
}

function plotShare(div, m, rows) {
	const observed = rows.filter((r) => r.observed);
	const imputed = rows.filter((r) => !r.observed);
	const sumAbs = (list) => list.reduce((s, r) => s + Math.abs(r.weight), 0);
	const signed = (list) => list.reduce((s, r) => s + r.weight, 0);
	div.style.height = "19em";
	Plotly.newPlot(div, [{
		type: "pie",
		values: [sumAbs(observed), sumAbs(imputed)],
		labels: [`Observed (${observed.length})`, `Imputed (${imputed.length})`],
		customdata: [signed(observed), signed(imputed)],
		sort: false,
		textinfo: "percent",
		textposition: "outside",
		marker: { colors: ["#2ca02c", "#1f6aa5"], line: { color: "white", width: 1.5 } },
		textfont: { family: FONT, color: "#222", size: 13 },
		hovertemplate: "%{label}<br>sum of |effect weight| = %{value:.3f}<br>signed total = %{customdata:.3f}<br>share of \u03a3|w| = %{percent}<extra></extra>",
	}], {
		font: { family: FONT },
		title: { text: `${pgsTag(m)}: effect-weight share, observed vs. imputed`, font: { family: FONT, size: 16, color: "#333" } },
		legend: { xanchor: "right", font: { family: FONT, size: 13 } },
	}, { responsive: true });
}

function plotVariants(div, m, result, rows) {
	const sorted = rows.slice().sort((a, b) => a.weight - b.weight);
	// Same marker styles as the raw-score plot for 0, 1 and 2 effect alleles.
	const groups = [
		{ name: "imputed", pick: (r) => !r.observed, marker: { color: "#1f6aa5", symbol: "circle-open", size: 9 }, dosage: "%{customdata[0]:.3f}" },
		{ name: "observed, zero alleles", pick: (r) => r.observed && r.dosage === 0, marker: { color: "#17becf", symbol: "circle", size: 8 }, dosage: "%{customdata[0]}" },
		{ name: "observed, one allele", pick: (r) => r.observed && r.dosage === 1, marker: { color: "navy", symbol: "diamond", size: 8 }, dosage: "%{customdata[0]}" },
		{ name: "observed, two alleles", pick: (r) => r.observed && r.dosage === 2, marker: { color: "#d62728", symbol: "square", size: 10 }, dosage: "%{customdata[0]}" },
	];
	const traces = groups.map((g) => {
		const members = sorted.filter(g.pick);
		return {
			type: "scatter",
			mode: "markers",
			name: `${members.length} ${g.name}`,
			x: members.map((r) => r.weight),
			y: members.map((r) => r.label),
			customdata: members.map((r) => [r.dosage, r.contribution]),
			marker: g.marker,
			hovertemplate: `%{y}<br>w = %{x:.4f}<br>dosage = ${g.dosage}<br>w*d = %{customdata[1]:.4f}<extra></extra>`,
		};
	}).filter((t) => t.x.length);

	// A model of up to 100 variants gets a row tall enough to label every variant. Larger
	// models are packed tighter and Plotly labels as many rows as fit.
	const labelEveryRow = rows.length <= 100;
	Plotly.newPlot(div, traces, {
		title: { text: `${pgsTag(m)}: effect weights for ${rows.length} ${m.trait} variants, FastImpute ${m.label} ${result.score.toFixed(3)}`, font: { size: 19 } },
		height: Math.max(400, 50 + rows.length * (labelEveryRow ? 18 : 8)),
		margin: { l: 140 },
		showlegend: true,
		legend: { orientation: "v", font: { size: 16 } },
		yaxis: {
			categoryorder: "array",
			categoryarray: sorted.map((r) => r.label),
			range: [-1, rows.length],
			...(labelEveryRow ? { tickmode: "linear", tick0: 0, dtick: 1 } : {}),
			showgrid: true,
			showline: true,
			mirror: "ticks",
			gridcolor: "#bdbdbd",
			gridwidth: 1,
			linecolor: "#636363",
			title: { text: '<span style="font-size:large">Chromosome and Position</span>', font: { size: 24 }, standoff: 10 },
			tickfont: { size: 10.5 },
		},
		xaxis: {
			tickfont: { size: 16 },
			title: '<span style="font-size:large">effect weight (w)</span>',
			linewidth: 1,
			mirror: true,
		},
	}, { responsive: true });
}

function renderResult(body, m, model, result) {
	const rows = variantRows(model, result);
	body.innerHTML = `
		${summaryHtml(m, result, rows)}
		<h5>Effect-Weight Share: Observed vs. Imputed</h5>
		<p class="text-muted small">Slices are sized by the <strong>sum of the absolute effect weights</strong> (&Sigma;|w|) of the variants in each group, not by the number of variants. The observed slice equals the <strong>Observed share of &Sigma;|w|</strong> above. Hover a slice for its signed total.</p>
		<div id="imputedInspectPie" style="width:100%;"></div>
		${topVariantsHtml(m, result, rows)}
		<hr />
		<div id="imputedInspectPlot" style="width:100%;"></div>`;
	plotShare(body.querySelector("#imputedInspectPie"), m, rows);
	plotVariants(body.querySelector("#imputedInspectPlot"), m, result, rows);
}

/** Render the Inspect view for the picked FastImpute model's results into `container`. */
async function renderImputedInspect(container) {
	if (!container) return;
	const m = getImputedModel();
	const all = Array.isArray(window.prsImputedResults) ? window.prsImputedResults : [];
	const results = all.filter((r) => r.status === "scored");
	const note = `<p class="small text-muted">Showing <strong>FastImpute ${m.label}</strong> results. To inspect raw-score results or the other FastImpute model, change the scoring method in Select Risk Models.</p>`;
	if (!results.length) {
		container.innerHTML = `${note}
			<div class="alert alert-info">
				<strong>No FastImpute ${m.label} results available.</strong><br>
				${all.length ? "None of the files in the last calculation could be scored." : "Please go to the <strong>Calculate PRS</strong> tab first and run a calculation."}
				<a href="#" onclick="document.querySelector('.tablinks[onclick*=PRS]').click(); return false;">Go to Calculate PRS →</a>
			</div>`;
		return;
	}

	const model = await loadFastImputeModel(m.id);
	const options = results.map((r, i) => {
		const name = r.userName && r.userName !== r.userId ? ` (${r.userName})` : "";
		return `<option value="${i}">${esc(r.participantId ?? r.userId)}${esc(name)} - FastImpute ${m.label} | PRS: ${r.score.toFixed(4)}</option>`;
	}).join("");
	const skipped = all.length - results.length;
	container.innerHTML = `${note}
		<div class="mb-3">
			<label for="imputedInspectSelect" class="form-label"><strong>Select Result:</strong></label>
			<select id="imputedInspectSelect" class="form-select form-select-sm" style="max-width: 520px;">${options}</select>
			${skipped ? `<div class="small text-muted mt-1">${skipped} file${skipped === 1 ? " was" : "s were"} not scored and ${skipped === 1 ? "is" : "are"} not listed.</div>` : ""}
		</div>
		<div id="imputedInspectBody"></div>`;
	const body = container.querySelector("#imputedInspectBody");
	const select = container.querySelector("#imputedInspectSelect");
	select.onchange = () => renderResult(body, m, model, results[Number(select.value)]);
	renderResult(body, m, model, results[0]);
}

export { renderImputedInspect };
