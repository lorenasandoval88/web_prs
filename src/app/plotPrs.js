/**
 * PRS Visualization Functions
 * Plotly-based visualizations for PRS calculation results
 */
import localforage from "localforage";
import { getScoringMethod } from "./scoringMethod.js";
import { renderImputedInspect } from "./inspectImputed.js";

/**
 * Clear genome/23andMe cache (Genome:23andMe-txt-* keys only, not metadata)
 */
async function clearGenomeCache() {
    const keys = await localforage.keys();
    // Clear parsed genome data keys only ("Genome:23andMe-txt-*"), not profile metadata
    const genomeKeys = keys.filter(k => k.startsWith('Genome:23andMe-txt-'));
    for (const key of genomeKeys) {
        await localforage.removeItem(key);
    }
    // console.log(`Genome cache cleared: removed ${genomeKeys.length} item(s)`);
    return genomeKeys.length;
}
window.clearGenomeCache = clearGenomeCache;

/**
 * Display file inspection links for the selected result
 * @param {Object} result - The PRS result object
 */
function inspectFiles(result) {
    const div = document.getElementById('inspectFilesDiv');
    if (!div) return;
    
    const userId = result.userId ?? 'Unknown';
    const userName = result.userName ? ` (${result.userName})` : '';
    const pgsId = result.pgsId ?? 'Unknown';
    const pgsNum = pgsId.replace(/^PGS0*/, '');
    
    // Store PGS data for inspect modal (SDK caches in separate instance, so we store from result)
    const defaultCols = ['rsID', 'hm_chr', 'hm_pos', 'effect_allele', 'effect_weight', 'other_allele', 'hm_inferOtherAllele'];
    window._inspectPGSData = window._inspectPGSData || {};
    window._inspectPGSData[pgsId] = {
        cols: result.pgs?.cols ?? defaultCols,
        dt: result.organized?.all?.dt ?? result.pgs?.dt ?? [],
        meta: result.pgs?.meta ?? { pgs_id: pgsId }
    };
    
    // Build PGS Catalog link
    const pgsCatalogUrl = `https://www.pgscatalog.org/score/${pgsId}/`;
    const pgsDownloadUrl = `https://ftp.ebi.ac.uk/pub/databases/spot/pgs/scores/${pgsId}/ScoringFiles/Harmonized/${pgsId}_hmPOS_GRCh37.txt.gz`;
    
    div.style.display = '';
    div.innerHTML = `
        <div class="card">
            <div class="card-body py-2">
                <div class="row">
                    <div class="col-md-6">
                        <strong>23andMe Genome:</strong> ${userId}${userName}<br>
                        <button class="btn btn-sm btn-outline-primary mt-1" onclick="window.inspect23File('${userId}')">
                            <i class="bi bi-file-text"></i> Inspect Genome
                        </button>
                    </div>
                    <div class="col-md-6">
                        <strong>PGS File:</strong> <a href="${pgsCatalogUrl}" target="_blank">${pgsId}</a><br>
                        <button class="btn btn-sm btn-outline-primary mt-1" onclick="window.inspectPGSFile('${pgsId}')">
                            <i class="bi bi-file-text"></i> Inspect PGS
                        </button>
                        <button class="btn btn-sm btn-outline-primary mt-1" onclick="window.inspectEffectWeights('${pgsId}')">
                            <i class="bi bi-graph-up"></i> Inspect Effect Weights
                        </button>
                        <a href="${pgsDownloadUrl}" target="_blank" class="btn btn-sm btn-outline-secondary mt-1">
                            <i class="bi bi-download"></i> Download
                        </a>
                    </div>
                </div>
            </div>
        </div>
    `;
}

/**
 * Inspect 23andMe genome file from cache - raw text with pagination
 */
window.inspect23File = async function(userId) {
    const modal = createInspectModal();
    modal.title.textContent = `23andMe Genome: ${userId}`;
    modal.body.innerHTML = '<div class="text-center"><div class="spinner-border" role="status"></div><br>Loading...</div>';
    modal.show();
    
    try {
        // Genomes are cached by get23Txt / the upload handler under this key.
        const cacheKey = `Genome:23andMe-txt-${userId}`;
        const cached = await localforage.getItem(cacheKey);

        // SDK caches under .data, local caching uses .dt
        let genomeData = cached?.data ?? cached;

        // Fall back to already-parsed data held in memory (e.g. an uploaded file
        // that was parsed this session).
        if (!genomeData?.dt) {
            const sameId = (id) => id === userId;
            const loadedEntry = (window.loadedUsers ?? []).find(d => sameId(d?.user?.id ?? d?.user?.participant_id));
            const selectedUser = (window.getSelectedUsers?.() ?? []).find(u => sameId(u?.id ?? u?.participant_id));
            genomeData = loadedEntry?.parsed ?? selectedUser?._parsed ?? genomeData;
        }

        if (genomeData && genomeData.dt) {
            window._inspectData = { data: genomeData, type: '23andMe', id: userId };
            renderInspectPage(0);
        } else {
            modal.body.innerHTML = `<div class="alert alert-warning">
                <strong>Genome data not found in cache.</strong><br>
                This can happen if PRS was calculated before genome caching was enabled.<br><br>
                <strong>To fix:</strong>
                <ol>
                    <li>Go to the <strong>Calculate PRS</strong> tab</li>
                    <li>Click <strong>Clear PRS Cache</strong></li>
                    <li>Recalculate PRS</li>
                </ol>
            </div>`;
        }
    } catch (err) {
        modal.body.innerHTML = `<div class="alert alert-danger">Error loading genome: ${err.message}</div>`;
    }
};

/**
 * Inspect PGS scoring file from cache - raw text with pagination
 */
window.inspectPGSFile = async function(pgsId) {
    const modal = createInspectModal();
    modal.title.textContent = `PGS Scoring File: ${pgsId}`;
    modal.body.innerHTML = '<div class="text-center"><div class="spinner-border" role="status"></div><br>Loading...</div>';
    modal.show();
    
    try {
        // Use stored data from inspectFiles (SDK caches in separate localforage instance)
        const storedData = window._inspectPGSData?.[pgsId];
        
        if (storedData && storedData.dt && storedData.dt.length > 0) {
            window._inspectData = { data: storedData, type: 'PGS', id: pgsId };
            renderInspectPage(0);
        } else {
            modal.body.innerHTML = '<div class="alert alert-warning">PGS data not available. Please select a different result from the dropdown.</div>';
        }
    } catch (err) {
        modal.body.innerHTML = `<div class="alert alert-danger">Error loading PGS: ${err.message}</div>`;
    }
};

// GRCh37 chromosome lengths, used only to lay chromosomes out end-to-end on the x axis
// so the spacing reflects genomic size rather than how many model variants happen to
// fall on each chromosome. Harmonized scoring files are fetched as hmPOS_GRCh37.
const CHR_LENGTHS_GRCH37 = {
    '1': 249250621, '2': 243199373, '3': 198022430, '4': 191154276, '5': 180915260,
    '6': 171115067, '7': 159138663, '8': 146364022, '9': 141213431, '10': 135534747,
    '11': 135006516, '12': 133851895, '13': 115169878, '14': 107349540, '15': 102531392,
    '16': 90354753, '17': 81195210, '18': 78077248, '19': 59128983, '20': 63025520,
    '21': 48129895, '22': 51304566, 'X': 155270560, 'Y': 59373566, 'MT': 16569
};
const CHR_ORDER = Object.keys(CHR_LENGTHS_GRCH37);
// Repeating qualitative palette so neighbouring chromosomes are always distinguishable.
const CHR_COLORS = [
    '#7f7f7f', '#000000', '#f7b6d2', '#1f77b4', '#d62728', '#ff7f0e',
    '#2ca02c', '#e377c2', '#9467bd', '#17becf'
];

/**
 * Inspect the effect weights of a scoring file as a Manhattan-style scatter:
 * effect weight on the y axis, chromosome position on the x axis.
 * @param {string} pgsId - PGS ID whose parsed scoring file is in window._inspectPGSData
 */
window.inspectEffectWeights = function (pgsId) {
    const modal = createInspectModal('modal-xl');
    modal.title.textContent = `Effect weights: ${pgsId}`;

    const stored = window._inspectPGSData?.[pgsId];
    if (!stored?.dt?.length) {
        modal.body.innerHTML = '<div class="alert alert-warning">PGS data not available. Please select a different result from the dropdown.</div>';
        modal.show();
        return;
    }

    const cols = stored.cols ?? [];
    const indChr = cols.indexOf('hm_chr');
    const indPos = cols.indexOf('hm_pos');
    const indWeight = cols.indexOf('effect_weight');
    if (indChr === -1 || indPos === -1 || indWeight === -1) {
        modal.body.innerHTML = '<div class="alert alert-warning">This scoring file has no harmonized position columns (<code>hm_chr</code>, <code>hm_pos</code>) or no <code>effect_weight</code>, so it cannot be plotted by position.</div>';
        modal.show();
        return;
    }
    const indRsid = ['rsID', 'rsid', 'hm_rsID'].map(c => cols.indexOf(c)).find(i => i !== -1) ?? -1;
    const indEffectAllele = cols.indexOf('effect_allele');

    const weightType = stored.meta?.weight_type ?? 'NR';
    modal.body.innerHTML = `
        <p class="text-muted small">
            Every variant in the scoring file, plotted at its harmonized position.
            The y axis is the reported <code>effect_weight</code>
            (<code>weight_type</code>: <code>${weightType}</code>) &mdash; positive weights
            increase the score, negative weights decrease it. This is the model itself, not
            this participant's genotypes.
        </p>
        <div id="effectWeightPlotDiv" style="width:100%;height:460px;"></div>
        <div id="effectWeightPlotSummary" class="text-muted small mt-2"></div>`;

    const draw = () => renderEffectWeightPlot(stored, { indChr, indPos, indWeight, indRsid, indEffectAllele }, pgsId);

    // Plotly needs the container to have its final width, which only happens once the
    // modal has finished animating in. If it is already open (repeat click), draw now.
    if (modal.element.classList.contains('show')) {
        draw();
    } else {
        modal.element.addEventListener('shown.bs.modal', draw, { once: true });
    }
    modal.show();
};

/**
 * Draw the effect-weight-by-position scatter into #effectWeightPlotDiv.
 * @param {Object} pgs - Parsed scoring file { cols, dt, meta }
 * @param {Object} idx - Resolved column indexes
 * @param {string} pgsId - PGS ID, used in the title
 */
function renderEffectWeightPlot(pgs, idx, pgsId) {
    const div = document.getElementById('effectWeightPlotDiv');
    if (!div) return;

    // Group variants by chromosome, dropping rows without a usable position or weight.
    const byChr = new Map();
    let skipped = 0;
    for (const row of pgs.dt) {
        const chr = String(row[idx.indChr] ?? '').replace(/^chr/i, '').toUpperCase();
        const pos = Number(row[idx.indPos]);
        const w = Number(row[idx.indWeight]);
        if (!chr || !Number.isFinite(pos) || !Number.isFinite(w)) { skipped++; continue; }
        if (!byChr.has(chr)) byChr.set(chr, { pos: [], w: [], label: [] });
        const g = byChr.get(chr);
        g.pos.push(pos);
        g.w.push(w);
        const rsid = idx.indRsid !== -1 ? row[idx.indRsid] : '';
        const allele = idx.indEffectAllele !== -1 ? row[idx.indEffectAllele] : '';
        g.label.push(`${rsid || `chr${chr}:${pos}`}${allele ? ` (${allele})` : ''}`);
    }

    // Known chromosomes first in genomic order, then anything unexpected.
    const present = [...byChr.keys()];
    const ordered = CHR_ORDER.filter(c => byChr.has(c))
        .concat(present.filter(c => !CHR_ORDER.includes(c)).sort());

    const traces = [];
    const tickVals = [];
    const tickText = [];
    let offset = 0;
    ordered.forEach((chr, i) => {
        const g = byChr.get(chr);
        const length = CHR_LENGTHS_GRCH37[chr] ?? (Math.max(...g.pos) || 1);
        traces.push({
            x: g.pos.map(p => p + offset),
            y: g.w,
            text: g.label,
            customdata: g.pos,
            name: `chr${chr}`,
            mode: 'markers',
            type: 'scattergl',
            marker: { size: 4, color: CHR_COLORS[i % CHR_COLORS.length], opacity: 0.8 },
            hovertemplate: `%{text}<br>chr${chr}:%{customdata}<br>effect weight = %{y:.4f}<extra></extra>`
        });
        tickVals.push(offset + length / 2);
        tickText.push(`chr${chr}`);
        offset += length;
    });

    const layout = {
        title: {
            text: `${pgsId}: effect weight by genomic position`,
            font: { size: 16, color: '#333' }
        },
        margin: { l: 60, r: 20, t: 50, b: 60 },
        xaxis: {
            title: 'SNPs over the chromosome',
            tickmode: 'array',
            tickvals: tickVals,
            ticktext: tickText,
            tickangle: -45,
            tickfont: { size: 9 },
            range: [0, offset],
            showgrid: false,
            zeroline: false,
            showline: true,
            mirror: true
        },
        yaxis: {
            title: 'Effect weight (w)',
            zeroline: true,
            zerolinecolor: '#999',
            gridcolor: '#e9ecef',
            showline: true,
            mirror: true
        },
        showlegend: false,
        plot_bgcolor: '#fff'
    };

    Plotly.newPlot(div, traces, layout, { responsive: true, displaylogo: false });

    const summary = document.getElementById('effectWeightPlotSummary');
    if (summary) {
        const all = traces.flatMap(t => t.y);
        const pos = all.filter(w => w > 0).length;
        const neg = all.filter(w => w < 0).length;
        const absMax = all.reduce((m, w) => Math.max(m, Math.abs(w)), 0);
        summary.innerHTML = `${all.length.toLocaleString()} variants plotted across ${ordered.length} chromosomes`
            + ` &mdash; ${pos.toLocaleString()} positive, ${neg.toLocaleString()} negative,`
            + ` largest magnitude ${absMax.toPrecision(3)}.`
            + (skipped > 0 ? ` ${skipped.toLocaleString()} variant(s) skipped for missing position or weight.` : '');
    }
}

/**
 * Render a page of raw text data with pagination
 */function renderInspectPage(page) {
    const body = document.getElementById('inspectModalBody');
    const { data, type, id } = window._inspectData;
    const pageSize = 100;
    const totalRows = data.dt.length;
    const totalPages = Math.ceil(totalRows / pageSize);
    const start = page * pageSize;
    const end = Math.min(start + pageSize, totalRows);
    const cols = data.cols || (type === '23andMe' ? ['rsid', 'chromosome', 'position', 'genotype'] : ['rsID', 'hm_chr', 'hm_pos', 'effect_allele', 'effect_weight']);
    
    // Build header info
    let html = '<div class="mb-2">';
    html += `<strong>Total rows:</strong> ${totalRows} | `;
    html += `<strong>Showing:</strong> ${start + 1} - ${end} | `;
    html += `<strong>Page:</strong> ${page + 1} of ${totalPages}`;
    html += '</div>';
    
    // Show metadata for PGS files (only on first page)
    // PGS files store meta.txt as array of raw header lines
    if (type === 'PGS' && data.meta && page === 0) {
        let metaText = '';
        if (data.meta.txt && Array.isArray(data.meta.txt)) {
            // Display raw header lines from the file
            metaText = data.meta.txt.join('\n');
        } else {
            // Fallback: build from key=value pairs
            metaText = '###PGS CATALOG SCORING FILE\n##METADATA\n';
            for (const [key, value] of Object.entries(data.meta)) {
                if (key !== 'txt' && value !== null && value !== undefined && value !== '') {
                    metaText += `#${key}=${value}\n`;
                }
            }
        }
        html += '<details open class="mb-2"><summary><strong>File Metadata</strong></summary>';
        html += `<pre style="max-height:200px; overflow-y:auto; background:#e9ecef; padding:10px; font-size:11px; white-space:pre; overflow-x:auto; margin-top:5px;">${metaText}</pre>`;
        html += '</details>';
    }
    
    // Show metadata for 23andMe files (only on first page)
    // SDK stores meta as a raw string of all comment lines joined by \r\n
    if (type === '23andMe' && page === 0) {
        let metaText = '';
        if (data.meta && typeof data.meta === 'string') {
            // Raw header lines from the file
            metaText = data.meta;
        } else if (data.meta && typeof data.meta === 'object') {
            // Fallback if meta is an object
            for (const [key, value] of Object.entries(data.meta)) {
                if (value !== null && value !== undefined && value !== '') {
                    metaText += `# ${key}: ${value}\n`;
                }
            }
        }
        metaText += `\n# Total variants: ${totalRows}`;
        metaText += `\n# Columns: ${cols.join(', ')}`;
        html += '<details open class="mb-2"><summary><strong>File Metadata</strong></summary>';
        html += `<pre style="max-height:200px; overflow-y:auto; background:#e9ecef; padding:10px; font-size:11px; white-space:pre; overflow-x:auto; margin-top:5px;">${metaText}</pre>`;
        html += '</details>';
    }
    
    // Pagination controls
    html += '<div class="btn-group mb-2">';
    html += `<button class="btn btn-sm btn-outline-primary" ${page === 0 ? 'disabled' : ''} onclick="renderInspectPage(0)">First</button>`;
    html += `<button class="btn btn-sm btn-outline-primary" ${page === 0 ? 'disabled' : ''} onclick="renderInspectPage(${page - 1})">Previous 100</button>`;
    html += `<button class="btn btn-sm btn-outline-primary" ${page >= totalPages - 1 ? 'disabled' : ''} onclick="renderInspectPage(${page + 1})">Next 100</button>`;
    html += `<button class="btn btn-sm btn-outline-primary" ${page >= totalPages - 1 ? 'disabled' : ''} onclick="renderInspectPage(${totalPages - 1})">Last</button>`;
    html += '</div>';
    
    // Raw text content
    const rows = data.dt.slice(start, end);
    const header = cols.join('\t');
    const text = rows.map(row => row.join('\t')).join('\n');
    
    html += `<pre style="max-height:400px; overflow-y:auto; background:#f8f9fa; padding:10px; font-size:11px; white-space:pre; overflow-x:auto;">${header}\n${text}</pre>`;
    
    // Bottom pagination
    html += '<div class="btn-group mt-2">';
    html += `<button class="btn btn-sm btn-outline-primary" ${page === 0 ? 'disabled' : ''} onclick="renderInspectPage(${page - 1})">Previous 100</button>`;
    html += `<button class="btn btn-sm btn-outline-primary" ${page >= totalPages - 1 ? 'disabled' : ''} onclick="renderInspectPage(${page + 1})">Next 100</button>`;
    html += '</div>';
    
    body.innerHTML = html;
}
window.renderInspectPage = renderInspectPage;

/**
 * Create or get the inspect modal
 * @param {string} [sizeClass='modal-lg'] - Bootstrap modal size class for the dialog
 */
function createInspectModal(sizeClass = 'modal-lg') {
    let modal = document.getElementById('inspectModal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'inspectModal';
        modal.className = 'modal fade';
        modal.tabIndex = -1;
        modal.innerHTML = `
            <div class="modal-dialog modal-lg modal-dialog-scrollable">
                <div class="modal-content">
                    <div class="modal-header">
                        <h5 class="modal-title" id="inspectModalTitle">Inspect File</h5>
                        <button type="button" class="btn-close" data-bs-dismiss="modal"></button>
                    </div>
                    <div class="modal-body" id="inspectModalBody"></div>
                    <div class="modal-footer">
                        <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">Close</button>
                    </div>
                </div>
            </div>
        `;
        document.body.appendChild(modal);
    }

    // The modal is reused across inspectors, so reset the width every time.
    const dialog = modal.querySelector('.modal-dialog');
    if (dialog) dialog.className = `modal-dialog ${sizeClass} modal-dialog-scrollable`;

    const bsModal = bootstrap.Modal.getOrCreateInstance(modal);
    return {
        title: document.getElementById('inspectModalTitle'),
        body: document.getElementById('inspectModalBody'),
        element: modal,
        show: () => bsModal.show()
    };
}

/**
 * Summarise how much of a score's effect weight is retained by the matched
 * (directly observable) variants. Variant-count overlap alone hides the case
 * where the retained subset preferentially keeps one sign of effect weight.
 * @param {number[]} matchedRisk - effect weights of matched variants
 * @param {number[]} allRisk - effect weights of every variant in the score
 * @returns {{variant:number|null, absolute:number|null, positive:number|null, negative:number|null}}
 *   coverage fractions in 0..1, or null where the denominator is zero
 */
function effectWeightCoverage(matchedRisk, allRisk) {
    const finite = (arr) => arr.filter(w => Number.isFinite(w));
    const m = finite(matchedRisk);
    const a = finite(allRisk);
    const sumAbs = (arr) => arr.reduce((s, w) => s + Math.abs(w), 0);
    const sumPos = (arr) => arr.reduce((s, w) => s + (w > 0 ? w : 0), 0);
    const sumNegAbs = (arr) => arr.reduce((s, w) => s + (w < 0 ? -w : 0), 0);
    const ratio = (num, den) => (den > 0 ? num / den : null);
    return {
        variant: ratio(m.length, a.length),
        absolute: ratio(sumAbs(m), sumAbs(a)),
        positive: ratio(sumPos(m), sumPos(a)),
        negative: ratio(sumNegAbs(m), sumNegAbs(a)),
    };
}

/**
 * Render the effect-weight coverage metrics above the pie chart.
 * @param {Object} data - PGS23.data object containing pgs and 23andMe match data
 */
function renderCoverageMetrics(data) {
    const div = document.getElementById('coverageMetricsDiv');
    if (!div) return;

    const matchedRisk = data.plot?.matched?.risk ?? [];
    const allRisk = data.plot?.all?.risk
        ?? [...matchedRisk, ...(data.plot?.not_matched?.risk ?? [])];
    const cov = effectWeightCoverage(matchedRisk, allRisk);

    const pct = (v) => (v == null ? 'n/a' : `${(v * 100).toFixed(1)}%`);
    const cell = (label, value, help) => `
        <div class="col-6 col-md-3">
          <div class="border rounded p-2 h-100">
            <div class="text-muted text-uppercase" style="font-size:0.7rem;" title="${help}">${label}</div>
            <div class="fw-bold" style="font-size:1.1rem;">${pct(value)}</div>
          </div>
        </div>`;

    div.innerHTML = `
      <div class="row g-2 mb-3">
        ${cell('Variant coverage', cov.variant, 'Matched variants divided by all variants in the score.')}
        ${cell('Absolute weight coverage', cov.absolute, 'Sum of |effect weight| over matched variants divided by the same sum over all variants.')}
        ${cell('Positive weight coverage', cov.positive, 'Sum of positive effect weights over matched variants divided by the same sum over all variants.')}
        ${cell('Negative weight coverage', cov.negative, 'Sum of |effect weight| over matched variants with negative weights, divided by the same sum over all variants.')}
      </div>
      <p class="text-muted small mb-3">
        Coverage compares the directly observable (matched) variants against the full score.
        A large gap between positive and negative weight coverage means the matched subset
        disproportionately retains one direction of effect, which biases the score beyond
        what variant-count overlap alone would suggest.
      </p>`;
    div.style.display = '';
}

/**
 * Plot pie chart showing total effect-weight contribution for matched vs unmatched variants
 * @param {Object} data - PGS23.data object containing pgs and 23andMe match data
 */
function pieChart(data = PGS23.data) {
    const pieChartDiv = document.getElementById('pieChartDiv');
    if (!pieChartDiv) {
        console.warn('pieChartDiv not found');
        return;
    }
    pieChartDiv.style.height = 19 + 'em';

    // Show the heading when results are available
    const heading = document.getElementById('pieChartHeading');
    if (heading) heading.style.display = '';
    const caption = document.getElementById('pieChartCaption');
    if (caption) caption.style.display = '';

    renderCoverageMetrics(data);

    /* Plot percent of matched and not matched effect weights */
    // Consistent typography for the whole figure.
    const fontFamily = "'Helvetica Neue', Helvetica, Arial, sans-serif";
    const pgsId = data.pgs.meta.pgs_id.replace(/^.*0+/, '');

    const risk1 = data.plot.matched.risk.reduce((partialSum, a) => partialSum + a, 0);
    const risk2 = data.plot.not_matched.risk.reduce((partialSum, a) => partialSum + a, 0);
    // Effect weights are signed. Sizing slices by |sum of weights| lets positive and
    // negative weights cancel inside a group before the percentages are computed, which
    // is not the "absolute summed effect weight" the caption promises and does not match
    // the Absolute weight coverage metric above. Size slices by the sum of |weight|
    // instead — the same quantity effectWeightCoverage() reports — and keep the signed
    // total on hover.
    const sumAbs = (arr) => arr.reduce((s, w) => s + (Number.isFinite(w) ? Math.abs(w) : 0), 0);
    const labels = [
        `Matched (${data.plot.matched.risk.length})`,
        `Unmatched (${data.plot.not_matched.risk.length})`
    ];
    const signedTotals = [risk1, risk2];
    var y = [sumAbs(data.plot.matched.risk), sumAbs(data.plot.not_matched.risk)];
    var x = labels;
    var piePlotData = [{
        values: y,
        labels: x,
        customdata: signedTotals,
        sort: false,
        insidetextorientation: "horizontal",
        textinfo: "percent",
        textposition: "outside",
        type: 'pie',
        marker: {
            colors: ["#2ca02c", "#bdbdbd"],
            line: {
                color: 'white',
                width: 1.5
            }
        },
        textfont: {
            family: fontFamily,
            color: '#222',
            size: 13
        },
        hovertemplate: '%{label}<br>sum of |effect weight| = %{value:.3f}<br>signed total = %{customdata:.3f}<br>share of \u03a3|w| = %{percent}<extra></extra>',
        hoverlabel: {
            bgcolor: 'black',
            bordercolor: 'black',
            font: {
                family: fontFamily,
                color: 'white',
                size: 13
            }
        }
    }];
    var layout = {
        font: { family: fontFamily },
        title: {
            text: `PGS#${pgsId}: effect-weight contribution by match status`,
            font: {
                family: fontFamily,
                size: 16,
                color: '#333'
            }
        },
        width: '20em',
        legend: {
            xanchor: "right",
            font: {
                family: fontFamily,
                size: 13
            }
        },
    };
    var config = {
        responsive: true
    };

    Plotly.newPlot('pieChartDiv', piePlotData, layout, config);
}

/**
 * Build matched data object from PGS/23andMe data without plotting.
 * Extracts the data processing logic from plotAllMatchByEffect4 for reuse.
 * @param {Object} data - PGS23.data-like object containing pgs and 23andMe match data
 * @returns {Object} Matched data object with matched, not_matched, all, matched_by_alleles
 */
function buildMatchedData(data) {
    const obj = {};
    const indChr = data.pgs.cols.indexOf('hm_chr');
    const indPos = data.pgs.cols.indexOf('hm_pos');
    const indBeta = data.pgs.cols.indexOf('effect_weight');

    const matched = data.pgsMatchMy23.map(function (v) {
        if (v.length == 2) {
            return v[1];
        } else if (v.length >= 3) {
            return v[2];
        }
    });

    // Matched data
    const matched_risk = matched.map((j) => j[indBeta]);
    const matched_chrPos = matched.map(j => `Chr${j[indChr]}.${j[indPos]}`);
    obj['matched'] = {
        chrPos: matched_chrPos,
        dt: matched,
        alleles: data.alleles,
        risk: matched_risk,
        category: Array(matched.length).fill("matched")
    };

    // Not matched data
    const notMatchData = data.pgs.dt.filter(element => !matched.includes(element));
    let not_matched_idx = [...Array(notMatchData.length)]
        .map((_, i) => i).sort((a, b) => (notMatchData[a][4] - notMatchData[b][4]));
    const not_matched = not_matched_idx.map(j => notMatchData[j]);
    const not_matched_chrPos = not_matched.map(j => `Chr${j[indChr]}.${j[indPos]}`);
    const not_matched_risk = not_matched.map((yi) => yi[indBeta]);
    
    obj['not_matched'] = {
        chrPos: not_matched_chrPos,
        dt: not_matched,
        risk: not_matched_risk,
        category: Array(not_matched.length).fill(`${not_matched.length} not matched`)
    };

    // All variants
    const allData = data.pgs.dt;
    const allData_chrPos = allData.map(j => `Chr${j[indChr]}.${j[indPos]}`);
    const allData_risk = allData.map((yi) => yi[indBeta]);
    obj['all'] = {
        chrPos: allData_chrPos,
        dt: allData,
        risk: allData_risk
    };

    // Matched by alleles (zero, one, two)
    const zero_allele = matched.filter((ele, idx) => data.alleles[idx] == 0);
    const zero_allele_idx = data.alleles.map((elm, idx) => elm == 0 ? idx : '').filter(String);
    const one_allele = matched.filter((ele, idx) => data.alleles[idx] == 1);
    const one_allele_idx = data.alleles.map((elm, idx) => elm == 1 ? idx : '').filter(String);
    const two_allele = matched.filter((ele, idx) => data.alleles[idx] == 2);
    const two_allele_idx = data.alleles.map((elm, idx) => elm == 2 ? idx : '').filter(String);

    obj['matched_by_alleles'] = {
        zero_allele: {
            chrPos: zero_allele_idx.map(i => `Chr${matched[i][indChr]}.${matched[i][indPos]}`),
            dt: zero_allele,
            risk: zero_allele_idx.map(i => matched[i][indBeta]),
            count: zero_allele.length
        },
        one_allele: {
            chrPos: one_allele_idx.map(i => `Chr${matched[i][indChr]}.${matched[i][indPos]}`),
            dt: one_allele,
            risk: one_allele_idx.map(i => matched[i][indBeta]),
            count: one_allele.length
        },
        two_allele: {
            chrPos: two_allele_idx.map(i => `Chr${matched[i][indChr]}.${matched[i][indPos]}`),
            dt: two_allele,
            risk: two_allele_idx.map(i => matched[i][indBeta]),
            count: two_allele.length
        }
    };

    // Compute beta sums for AI analysis
    obj.betaSums = {
        matchedPositive: matched_risk.filter(b => b > 0).reduce((s, b) => s + b, 0),
        matchedNegative: matched_risk.filter(b => b < 0).reduce((s, b) => s + b, 0),
        unmatchedPositive: not_matched_risk.filter(b => b > 0).reduce((s, b) => s + b, 0),
        unmatchedNegative: not_matched_risk.filter(b => b < 0).reduce((s, b) => s + b, 0)
    };

    // Top contributing variants (sorted by absolute beta * allele)
    if (data.calcRiskScore) {
        const contributions = data.calcRiskScore.map((score, idx) => ({
            idx,
            score,
            chrPos: matched_chrPos[idx],
            beta: matched_risk[idx],
            allele: data.alleles[idx]
        })).filter(c => c.score !== 0).sort((a, b) => Math.abs(b.score) - Math.abs(a.score));
        obj.topContributors = contributions.slice(0, 10);
    }

    return obj;
}

/**
 * Process all PRS results and store matched data in window.matchedResults.
 * @param {Array} validResults - Array of PRS results with plotting data
 */
function processAllResults(validResults) {
    const defaultCols = ['rsID', 'hm_chr', 'hm_pos', 'effect_allele', 'effect_weight', 'other_allele', 'hm_inferOtherAllele'];
    window.matchedResults = {};

    validResults.forEach((result) => {
        const userId = result.userId ?? 'Unknown';
        const pgsId = result.pgsId ?? 'Unknown';
        const key = `${userId}_${pgsId}`;

        // Build PGS23.data-like object
        const pgsData = {
            pgs: {
                cols: result.pgs?.cols ?? defaultCols,
                dt: result.organized?.all?.dt ?? [],
                meta: {
                    pgs_id: pgsId,
                    trait_mapped: result.organized?.summary?.trait ?? ''
                }
            },
            pgsMatchMy23: result.pgsMatchMy23,
            alleles: result.alleles,
            calcRiskScore: result.calcRiskScore,
            PRS: result.PRS
        };

        try {
            const matchedData = buildMatchedData(pgsData);
            window.matchedResults[key] = {
                userId,
                userName: result.userName ?? '',
                pgsId,
                PRS: result.PRS,
                trait: result.organized?.summary?.trait ?? '',
                matchedData,
                timestamp: new Date().toISOString()
            };
        } catch (err) {
            console.error(`Error processing result for ${key}:`, err);
        }
    });

    // console.log(`Processed ${Object.keys(window.matchedResults).length} results into matchedResults`, window.matchedResults);
}

/**
 * Plot all matched variants by effect weight (beta)
 * Creates a scatter plot showing matched and unmatched variants sorted by effect
 * @param {Object} data - PGS23.data object containing pgs and 23andMe match data
 * @param {HTMLElement} dv2 - Error/alert div element
 * @param {HTMLElement} dv - Main plot div element
 */
function plotAllMatchByEffect4(data = PGS23.data, dv2 = document.getElementById('errorDiv'), dv = document.getElementById('plotAllMatchByEffectDiv')) {
    //https://community.plotly.com/t/fill-shade-a-chart-above-a-specific-y-value-in-plotlyjs/5133
    // console.log("plotAllMatchByEffect4 called with data", data)
    const obj = {}
    const indChr = data.pgs.cols.indexOf('hm_chr')
    const indPos = data.pgs.cols.indexOf('hm_pos')
    const indBeta = data.pgs.cols.indexOf('effect_weight')

    // QC to check when two or more 23andMe variants mapped to pgs variant
    if (!dv2) {
        dv2 = document.createElement('div')
        document.body.appendChild(dv2)
    }
    dv2.innerHTML = ''
    let duplicate = ''
    
    const matched = data.pgsMatchMy23.map(function (v) {
        //console.log("data.pgsMatchMy23",v)
        if (v.length == 2) {
            return v[1]

        } else if (v.length == 3) {
            // console.log("two 23andme SNPS mapped to one pgs variant", v)
            duplicate += `<span style="font-size:small; color: blue">Alert : two 23andMe variants mapped to pgs variant : chr.position ${v[2][indChr] + "." + v[2][indPos]}<br>Only the first 23andMe variant is used: ${v[0]}</span><br>`
            dv2.innerHTML = duplicate
            return v[2]
        } else if (v.length > 3) {
            duplicate += `<span style="font-size:small; color: blue">Alert : more than two 23andMe variants mapped to a pgs variant<br>please check 23andMe file for duplicate chromosome.position</span><br>`
            dv2.innerHTML = duplicate
            // console.log("more than 2 23andme SNPS mapped to one pgs variant", v)
            return v[2]
        }
    })
    // console.log("matched variants", matched)
    // separate pgs.dt into 2 (matches and non matches) arrays and then sort by effect  
    // " matched" data

    const matched_risk = matched.map((j) => {
        return j[indBeta]
    })

    const matched_chrPos = matched.map(j => {
        return `Chr${j[indChr]}.${j[indPos]}`
    })
    obj['matched'] = {}
    obj.matched.chrPos = matched_chrPos
    obj.matched.dt = matched
    obj.matched.alleles = data.alleles
    obj.matched.risk = matched_risk
    obj.matched.category = Array(matched.length).fill("matched")

    //     // NON-MATCHED --------------------------------------------------------------------------------------------
    const notMatchData = data.pgs.dt.filter(element => !matched.includes(element)); // "not matched" data

    // sort by effect
    let not_matched_idx = [...Array(notMatchData.length)]
        .map((_, i) => i).sort((a, b) => (notMatchData[a][4] - notMatchData[b][4])) //match indexes
    const not_matched = not_matched_idx.map(j => {
        let xi = notMatchData[j]
        return xi
    })
    const not_matched_chrPos = not_matched.map(j => {
        return `Chr${j[indChr]}.${j[indPos]}`
    })

    const not_matched_risk = not_matched.map((yi, i) => yi[indBeta])

    obj['not_matched'] = {}
    obj.not_matched.chrPos = not_matched_chrPos
    obj.not_matched.dt = not_matched
    obj.not_matched.risk = not_matched_risk
    const fill_no_match = `${not_matched.length} not matched`
    obj.not_matched.category = Array(not_matched.length).fill(fill_no_match)
    obj.not_matched.size = Array(not_matched.length).fill("9")
    obj.not_matched.color = Array(not_matched.length).fill("rgb(140, 140, 140)")
    obj.not_matched.opacity = Array(not_matched.length).fill("0.5")
    obj.not_matched.symbol = Array(not_matched.length).fill("x")
    obj.not_matched.hoverinfo = Array(not_matched.length).fill("all")
    // ALL VARIANTS -------------------------------------------------------------------------------------
    const allData = data.pgs.dt

    let allData_idx = [...Array(allData.length)].map((_, i) => i).sort((a, b) => (allData[a][4] - allData[b][4])) //match indexes
    const allData_sorted = allData_idx.map(j => {
        let xi = allData[j]
        return xi
    })
    const allData_chrPos = allData.map(j => {
        return `Chr${j[indChr]}.${j[indPos]}`
    })

    const allData_risk = allData.map((yi, i) => yi[indBeta])

    obj['all'] = {}
    obj.all.chrPos = allData_chrPos
    obj.all.dt = allData_sorted
    obj.all.risk = allData_risk
    obj.all.category = Array(allData_sorted.length).fill(" ")
    obj.all.size = Array(allData_sorted.length).fill("10")
    obj.all.color = Array(allData_sorted.length).fill("green")
    obj.all.opacity = Array(allData_sorted.length).fill("0")
    obj.all.symbol = Array(allData_sorted.length).fill("square")
    obj.all.hoverinfo = Array(allData_sorted.length).fill("none")
    // MATCHED BY alleles---------------------------
    // separate data.pgsMatchMy23 into 3 (dosage #) arrays

    //https://stackoverflow.com/questions/40415231/how-to-get-an-array-of-values-based-on-an-array-of-indexes
    const zero_allele = matched.filter((ele, idx) => data.alleles[idx] == 0);
    const zero_allele_idx = data.alleles.map((elm, idx) => elm == 0 ? idx : '')
        .filter(String);
    const one_allele = matched.filter((ele, idx) => data.alleles[idx] == 1);
    const one_allele_idx = data.alleles.map((elm, idx) => elm == 1 ? idx : '')
        .filter(String);
    const two_allele = matched.filter((ele, idx) => data.alleles[idx] == 2);
    const two_allele_idx = data.alleles.map((elm, idx) => elm == 2 ? idx : '')
        .filter(String);

    // x (chr pos)  y (betas or betas*dosage) plot data
    const zero_allele_chrpos = zero_allele_idx.map(i => `Chr${matched[i][indChr]}.${matched[i][indPos]}`)
    const one_allele_chrpos = one_allele_idx.map(i => `Chr${matched[i][indChr]}.${matched[i][indPos]}`)
    const two_allele_chrpos = two_allele_idx.map(i => `Chr${matched[i][indChr]}.${matched[i][indPos]}`)

    obj['matched_by_alleles'] = {}
    obj.matched_by_alleles.zero_allele = {}
    obj.matched_by_alleles.one_allele = {}
    obj.matched_by_alleles.two_allele = {}

    obj.matched_by_alleles.zero_allele.chrPos = zero_allele_chrpos
    obj.matched_by_alleles.one_allele.chrPos = one_allele_chrpos
    obj.matched_by_alleles.two_allele.chrPos = two_allele_chrpos
    obj.matched_by_alleles.zero_allele.dt = zero_allele
    obj.matched_by_alleles.one_allele.dt = one_allele
    obj.matched_by_alleles.two_allele.dt = two_allele
    obj.matched_by_alleles.zero_allele.risk = zero_allele_idx.map(i => matched[i][indBeta]);
    obj.matched_by_alleles.one_allele.risk = one_allele_idx.map(i => matched[i][indBeta]);
    obj.matched_by_alleles.two_allele.risk = two_allele_idx.map(i => matched[i][indBeta]);
    obj.matched_by_alleles.zero_allele.category = Array(zero_allele.length).fill(`${zero_allele.length} matched, zero alleles`)
    obj.matched_by_alleles.one_allele.category = Array(one_allele.length).fill(`${one_allele.length} matched, one allele`)
    obj.matched_by_alleles.two_allele.category = Array(two_allele.length).fill(`${two_allele.length} matched, two alleles`)
    obj.matched_by_alleles.zero_allele.size = Array(zero_allele.length).fill("8")
    obj.matched_by_alleles.one_allele.size = Array(one_allele.length).fill("8")
    obj.matched_by_alleles.two_allele.size = Array(two_allele.length).fill("10")
    obj.matched_by_alleles.zero_allele.color = Array(zero_allele.length).fill("#17becf")
    obj.matched_by_alleles.one_allele.color = Array(one_allele.length).fill("navy")
    obj.matched_by_alleles.two_allele.color = Array(two_allele.length).fill("#d62728")
    obj.matched_by_alleles.zero_allele.opacity = Array(zero_allele.length).fill("1")
    obj.matched_by_alleles.one_allele.opacity = Array(one_allele.length).fill("1")
    obj.matched_by_alleles.two_allele.opacity = Array(two_allele.length).fill("1")
    obj.matched_by_alleles.zero_allele.symbol = Array(zero_allele.length).fill("0")
    obj.matched_by_alleles.one_allele.symbol = Array(one_allele.length).fill("diamond")
    obj.matched_by_alleles.two_allele.symbol = Array(two_allele.length).fill("square")
    obj.matched_by_alleles.zero_allele.symbol = Array(zero_allele.length).fill("0")
    obj.matched_by_alleles.one_allele.symbol = Array(one_allele.length).fill("diamond")
    obj.matched_by_alleles.two_allele.symbol = Array(two_allele.length).fill("square")
    obj.matched_by_alleles.zero_allele.hoverinfo = Array(zero_allele.length).fill("all")
    obj.matched_by_alleles.one_allele.hoverinfo = Array(one_allele.length).fill("all")
    obj.matched_by_alleles.two_allele.hoverinfo = Array(two_allele.length).fill("all")


    // add matched,all, zero, one and two allele into new array
    //https://stackoverflow.com/questions/64055094/push-multiple-arrays-with-keys-into-single-array
    function Push(data, subdata) {
        return subdata.map((_, i) => {
            return Object.entries(data).reduce((a, [k, arr]) => (a[k] = arr[i], a), {})
        })
    }
    const items = Push(obj.all, obj.all.risk).concat(
        Push(obj.not_matched, obj.not_matched.risk)).concat(
        Push(obj.matched_by_alleles.zero_allele, obj.matched_by_alleles.zero_allele.risk)).concat(
        Push(obj.matched_by_alleles.one_allele, obj.matched_by_alleles.one_allele.risk)).concat(
        Push(obj.matched_by_alleles.two_allele, obj.matched_by_alleles.two_allele.risk))

    const plotAllMatchByEffectDiv = document.getElementById('plotAllMatchByEffectDiv')
    // Height will be set in layout instead of container

    // make new objects with id, all mapped to one condition sorted by value
    const cache = []
    const chooseData = [" ", `${zero_allele.length} matched, zero alleles`, `${one_allele.length} matched, one allele`, `${two_allele.length} matched, two alleles`, `${not_matched.length} not matched`]

    const plotData = items
        .filter(function (item) {
            if (chooseData.indexOf(item.category) === -1) {
                cache.push(item);
                return false;
            } else {
                return true;
            }
        })
        .sort((a, b) => parseFloat(a.risk) - parseFloat(b.risk))

    // re-order plot legend manually, order conditions list by regex 
    const conditions_arr = Array.from(new Set(plotData.map(a => a.category)))

    var rx_not = new RegExp(/\bnot?(?!S)/);
    var rx_zero = new RegExp(/\bzero?(?!S)/);
    var rx_one = new RegExp(/\bone?(?!S)/);
    var rx_two = new RegExp(/\btwo?(?!S)/);
    function getSortingKey(value) {
        if (rx_not.test(value)) {
            return 2
        }
        if (rx_zero.test(value)) {
            return 3
        }
        if (rx_one.test(value)) {
            return 4
        }
        if (rx_two.test(value)) {
            return 5
        }
        return 1;
    }
    const conditions = conditions_arr.sort(function (x, y) {
        return getSortingKey(x) - getSortingKey(y);
    });
    const traces = [];
    conditions.forEach(function (category) {
        var newArray = plotData.filter(function (el) {
            return el.category == category;
        });
        traces.push({
            y: newArray.map(a => a.chrPos),
            x: newArray.map(a => a.risk),
            name: category,
            hoverinfo: newArray[0].hoverinfo,
            mode: 'markers',
            type: 'scatter',
            opacity: newArray[0].opacity,
            marker: {
                color: newArray[0].color,
                symbol: newArray[0].symbol,
                size: newArray[0].size,
            }
        })
    })


    var layout = {
        title: {
            text: `<span >PGS#${data.pgs.meta.pgs_id.replace(/^.*0+/, '')}: β's for ${data.pgs.dt.length} ${data.pgs.meta.trait_mapped} variants, PRS ${Math.round(data.PRS * 1000) / 1000}</span>`,
            font: {
                size: 19
            }
        },
        height: Math.max(400, 50 + data.pgs.dt.length * 8), // Dynamic height based on number of variants
        margin: {
            l: 140,
        },

        showlegend: true,
        legend: {
            orientation: 'v',
            font: {
                size: 16
            }
        },
        yaxis: {
            // remove white space at top and bottom of y axis caused by using "markers"
            range: [-1, data.pgs.dt.length],
            showgrid: true,
            showline: true,
            mirror: 'ticks',
            gridcolor: '#bdbdbd',
            gridwidth: 1,
            linecolor: '#636363',
            title: {
                text: '<span style="font-size:large">Chromosome and Position</span>',
                font: {
                    size: 24
                },
                standoff: 10
            },
            tickfont: {
                size: 10.5
            },
        },
        xaxis: {
            font: {
                size: 18
            },
            tickfont: {
                size: 16
            },
            title: '<span style="font-size:large">effect weight (w)</span>',
            linewidth: 1,
            mirror: true,
        }
    }

    dv.innerHTML = ''

    var config = {
        responsive: true
    }
    data.plot = obj
    data.plot.traces = traces

    Plotly.newPlot(dv, traces, layout, config)
    pieChart(data)
    tabulateAllMatchByEffect()
}

/**
 * Create a table showing matched variants with their effect weights and allele counts
 * @param {Object} data - PGS23.data object containing match data and risk scores
 * @param {HTMLElement} div - Target div element for the table
 */
function tabulateAllMatchByEffect(data = PGS23.data, div = document.getElementById('tabulateAllMatchByEffectDiv')) {

    if (!div) {
        div = document.createElement('div')
        document.body.appendChild(div)
    }
    // The score is the weighted sum on the scale of the original model. `effect_weight`
    // is not assumed to be a beta / log(OR) — the PGS Catalog reports weight_type
    // separately and it is often "NR" (not reported) — so the values are labelled as
    // effect weights. exp(PRS) is shown separately, and is only interpretable as a
    // relative risk / odds ratio when weight_type really is beta or log(OR).
    const round3 = (v) => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null);
    const prs = Number.isFinite(data.PRS) ? data.PRS : null;
    const weightType = data.pgs?.meta?.weight_type ?? 'NR';
    const expNote = weightType === 'beta' || weightType === 'log(OR)' || weightType === 'log(HR)'
        ? `interpretable as a relative risk because <code>weight_type</code> is <code>${weightType}</code>`
        : `<strong>not</strong> interpretable as a relative risk: <code>weight_type</code> is <code>${weightType}</code>, so the effect weights are not known to be on a log scale`;

    div.innerHTML = `
        <div style="font-size:x-large">PRS = &Sigma;<sub>j</sub> (w<sub>j</sub> &middot; z<sub>j</sub>) = ${prs === null ? '&ndash;' : round3(prs)}</div>
        <div class="text-muted small mt-1">
            where <strong>w<sub>j</sub></strong> = PGS Catalog <code>effect_weight</code> of variant <em>j</em>
            (<code>weight_type</code>: <code>${weightType}</code>)<br>
            and <strong>z<sub>j</sub></strong> = effect-allele dosage of variant <em>j</em>, 0, 1, or 2<br>
            summed over matched variants only, on the scale of the original model (not normalized).
        </div>
        <div class="mt-2">exp(PRS) = ${prs === null ? '&ndash;' : round3(Math.exp(prs))}
            <span class="text-muted small">&mdash; ${expNote}.</span>
        </div>
        <hr><div>Top 20 contributing variants</div><hr>`
    // sort by absolute value
    let jj = [...Array(data.calcRiskScore.length)].map((_, i) => i) // match indexes
    // remove zero effect
    jj = jj.filter(x => data.calcRiskScore[x] != 0)
    jj.sort((a, b) => (data.calcRiskScore[b] - data.calcRiskScore[a])) // indexes sorted by absolute value
    jj = jj.slice(0, 20) // Limit to top 20

    // tabulate
    let tb = document.createElement('table')
    div.appendChild(tb)
    let thead = document.createElement('thead')
    tb.appendChild(thead)
    const hHelp = (text) => ` <span class="col-help" tabindex="0" role="button" aria-haspopup="true" aria-expanded="false" aria-label="Column help" data-help="${text}">?</span>`
    thead.innerHTML = `<tr>`
        + `<th align="left">#</th>`
        + `<th>w${hHelp('effect_weight of the variant, as reported in the PGS Catalog scoring file')}</th>`
        + `<th align="left">z${hHelp('Effect-allele dosage: how many copies (0, 1, or 2) of the effect allele this genome carries')}</th>`
        + `<th align="right"> w*z${hHelp('Contribution of this variant to the total PRS (weight x dosage)')}</th>`
        + `<th align="center">variant${hHelp('Variant as chromosome:position and other>effect alleles, on the GRCh37 assembly')}</th>`
        + `<th align="center">dbSNP${hHelp('Link to this rsID in NCBI dbSNP, the reference variant database')}</th>`
        + `<th align="left">SNPedia${hHelp('Link to this rsID in SNPedia, a wiki describing the known phenotype associations of the variant')} </th>`
        + `</tr>`
    let tbody = document.createElement('tbody')
    tb.appendChild(tbody)
    const indChr = data.pgs.cols.indexOf('hm_chr')
    const indPos = data.pgs.cols.indexOf('hm_pos')

    let indOther_allele = data.pgs.cols.indexOf('other_allele')
    if (indOther_allele == -1) {
        indOther_allele = data.pgs.cols.indexOf('hm_inferOtherAllele')
    }
    const indEffect_allele = data.pgs.cols.indexOf('effect_allele')
    const indEffect_weight = data.pgs.cols.indexOf('effect_weight')

    let n = jj.length

    jj.forEach((ind, i) => {
        //let jnd=n-ind

        let row = document.createElement('tr')
        tbody.appendChild(row)

        let xi = data.pgsMatchMy23[ind]
        let my_23idx = 1
        if (xi.length > 2) { my_23idx = 2 }
        row.innerHTML = `<tr><td align="left">${i + 1})</td><td align="center">${Math.round(xi[my_23idx][indEffect_weight] * 1000) / 1000}</td><td align="center">${data.alleles[ind]}</td><td align="left">${Math.round(data.calcRiskScore[ind] * 1000) / 1000}</td><td align="left" style="font-size:small;color:darkgreen"><a href="https://myvariant.info/v1/variant/chr${xi.at(-1)[indChr]}:g.${xi.at(-1)[indPos]}${xi.at(-1)[indOther_allele]}>${xi.at(-1)[indEffect_allele]}" target="_blank">Chr${xi.at(-1)[indChr]}.${xi.at(-1)[indPos]}:g.${xi.at(-1)[indOther_allele]}>${xi.at(-1)[indEffect_allele]}</a></td><td align="left"><a href="https://www.ncbi.nlm.nih.gov/snp/${xi[0][0]}" target="_blank">${xi[0][0]}</a><td align="left"><a href="https://www.snpedia.com/index.php/${xi[0][0]}" target="_blank">  wiki   </a></td></tr>`
    })
}

/**
 * Render Plot PRS tab content.
 * Called when the PlotPRS tab is opened.
 * Uses window.prsResults from calculatePrs.js if available.
 */
/**
 * Plot a specific PRS result by index.
 * @param {number} index - Index of the result in the valid results array
 * @param {Array} validResults - Array of results with plotting data
 */
function plotResultByIndex(index, validResults) {
    const errorDiv = document.getElementById('errorDiv');
    const plotDiv = document.getElementById('plotAllMatchByEffectDiv');
    
    const resultWithData = validResults[index];
    if (!resultWithData) return;
    
    // Default cols array if not stored in result
    const defaultCols = ['rsID', 'hm_chr', 'hm_pos', 'effect_allele', 'effect_weight', 'other_allele', 'hm_inferOtherAllele'];
    
    // Build PGS23.data-like object for plotting functions
    const pgsData = {
        pgs: {
            cols: resultWithData.pgs?.cols ?? defaultCols,
            dt: resultWithData.organized?.all?.dt ?? [],
            meta: {
                pgs_id: resultWithData.pgsId,
                trait_mapped: resultWithData.organized?.summary?.trait ?? '',
                // Reported by the scoring file; drives the effect-weight labelling.
                weight_type: resultWithData.pgs?.meta?.weight_type
                    ?? resultWithData.weightType
                    ?? resultWithData.organized?.summary?.weightType
                    ?? 'NR'
            }
        },
        pgsMatchMy23: resultWithData.pgsMatchMy23,
        alleles: resultWithData.alleles,
        calcRiskScore: resultWithData.calcRiskScore,
        PRS: resultWithData.PRS
    };
    
    // Set global PGS23 for the plotting functions
    window.PGS23 = window.PGS23 || {};
    window.PGS23.data = pgsData;
    
    try {
        inspectFiles(resultWithData);
        plotAllMatchByEffect4(pgsData, errorDiv, plotDiv);
        // Show the hr separator when results are rendered
        const plotPrsHr = document.getElementById('plotPrsHr');
        if (plotPrsHr) plotPrsHr.style.display = '';
    } catch (err) {
        console.error('Error rendering PRS plot:', err);
        if (plotDiv) {
            plotDiv.innerHTML = `<div class="alert alert-danger">
                <strong>Error rendering plot:</strong> ${err.message}
            </div>`;
        }
    }
}

function renderPlotPRS() {
    // Each scoring method has its own view; show the one for the active method.
    const rawDiv = document.getElementById('rawInspectDiv');
    const imputedDiv = document.getElementById('imputedInspectDiv');
    const imputed = getScoringMethod() === 'fastimpute';
    if (rawDiv) rawDiv.style.display = imputed ? 'none' : '';
    if (imputedDiv) imputedDiv.style.display = imputed ? '' : 'none';
    if (imputed) {
        renderImputedInspect(imputedDiv).catch((err) => {
            console.error('Error rendering FastImpute inspection:', err);
            if (imputedDiv) imputedDiv.innerHTML = `<div class="alert alert-danger"><strong>Error rendering FastImpute results:</strong> ${err.message}</div>`;
        });
        return;
    }

    const errorDiv = document.getElementById('errorDiv');
    const plotDiv = document.getElementById('plotAllMatchByEffectDiv');
    const tableDiv = document.getElementById('tabulateAllMatchByEffectDiv');
    const pieChartDiv = document.getElementById('pieChartDiv');
    const pieChartHeading = document.getElementById('pieChartHeading');
    const plotPrsHr = document.getElementById('plotPrsHr');
    const inspectFilesDiv = document.getElementById('inspectFilesDiv');
    
    // Check if we have PRS results from calculatePrs.js
    const prsResults = window.prsResults ?? [];
    
    if (prsResults.length === 0) {
        if (errorDiv) {
            errorDiv.innerHTML = `<div class="alert alert-info">
                <strong>No PRS results available.</strong><br>
                Please go to the <strong>Calculate PRS</strong> tab first and run a PRS calculation. <a href="#" onclick="document.querySelector('.tablinks[onclick*=PRS]').click(); return false;">Go to Calculate PRS →</a>
            </div>`;
        }
        if (plotDiv) {
            plotDiv.innerHTML = '';
            plotDiv.style.minHeight = '0';
            plotDiv.style.height = 'auto';
        }
        if (tableDiv) tableDiv.innerHTML = '';
        if (pieChartDiv) {
            pieChartDiv.innerHTML = '';
            pieChartDiv.style.minHeight = '0';
            pieChartDiv.style.height = 'auto';
        }
        if (pieChartHeading) pieChartHeading.style.display = 'none';
        const pieChartCaption = document.getElementById('pieChartCaption');
        if (pieChartCaption) pieChartCaption.style.display = 'none';
        if (plotPrsHr) plotPrsHr.style.display = 'none';
        if (inspectFilesDiv) inspectFilesDiv.style.display = 'none';
        return;
    }
    
    // Filter to results with plotting data
    const validResults = prsResults.filter(r => r.organized && r.pgsMatchMy23);
    
    if (validResults.length === 0) {
        if (plotDiv) {
            plotDiv.innerHTML = `<div class="alert alert-warning">
                <strong>PRS results found but no detailed match data available.</strong><br>
                The results may have been loaded from cache. Try clearing the cache and recalculating.
            </div>`;
        }
        return;
    }
    
    // Store valid results globally for the dropdown handler
    window._plotPrsValidResults = validResults;
    
    // Process all results and store matched data in window.matchedResults
    processAllResults(validResults);
    
    // Create or update dropdown selector
    let selectorDiv = document.getElementById('plotPrsSelectorDiv');
    if (!selectorDiv) {
        selectorDiv = document.createElement('div');
        selectorDiv.id = 'plotPrsSelectorDiv';
        selectorDiv.className = 'mb-3';
        // Insert at top, before errorDiv (below the description paragraph)
        errorDiv?.parentNode?.insertBefore(selectorDiv, errorDiv);
    }
    
    // Build dropdown options
    const options = validResults.map((r, idx) => {
        const userId = r.userId ?? 'Unknown';
        const userName = r.userName ? ` (${r.userName})` : '';
        const pgsId = r.pgsId ?? 'Unknown';
        const prs = typeof r.PRS === 'number' ? ` | PRS: ${r.PRS.toFixed(4)}` : '';
        return `<option value="${idx}">${userId}${userName} - ${pgsId}${prs}</option>`;
    }).join('');
    
    selectorDiv.innerHTML = `
        <label for="plotPrsSelect" class="form-label"><strong>Select Result:</strong></label>
        <select id="plotPrsSelect" class="form-select form-select-sm" style="max-width: 400px;">
            ${options}
        </select>
    `;
    
    // Add change handler
    const selectEl = document.getElementById('plotPrsSelect');
    selectEl.onchange = function() {
        const idx = parseInt(this.value, 10);
        plotResultByIndex(idx, window._plotPrsValidResults);
    };
    
    // Plot the first result by default
    plotResultByIndex(0, validResults);
}

// Expose functions globally for use in HTML
window.plotAllMatchByEffect4 = plotAllMatchByEffect4;
window.tabulateAllMatchByEffect = tabulateAllMatchByEffect;
window.renderPlotPRS = renderPlotPRS;

export {
    plotAllMatchByEffect4,
    tabulateAllMatchByEffect,
    renderPlotPRS
}
