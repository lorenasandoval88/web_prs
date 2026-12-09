/* Exact exported Lasso math. No training and no genotype upload. */
export const GROUPS = ["AFR", "AMR", "EAS", "EUR", "SAS"];
const finite = x => typeof x === "number" && Number.isFinite(x);
export function predictModel(model, values) {
  if (values.length !== model.predictors.length) throw Error("Predictor count mismatch");
  const z = model.means.map((mean, i) => ((finite(values[i]) ? values[i] : mean) - mean) / model.scales[i]);
  return model.targets.map(t => {
    let result = t.intercept;
    for (let j = 0; j < t.indices.length; j++) result += z[t.indices[j]] * t.coefficients[j];
    return Math.max(0, Math.min(2, result));
  });
}
export function alleleCount(calls, r, counted = r.alt) {
  const value = calls.get(`${r.chromosome}:${r.position}`);
  if (!value || value.length !== 2 || r.ref.length !== 1 || r.alt.length !== 1 ||
      ![...value].every(x => x === r.ref || x === r.alt)) return NaN;
  return [...value].filter(x => x === counted).length;
}
export function predictCalls(model, calls) {
  return predictModel(model, model.predictors.map(r => alleleCount(calls, r)));
}
export function sumScore(definitions, prediction, observed, mode = "observed_plus_imputed_dosage") {
  if (definitions.length !== prediction.length || definitions.length !== observed.length) throw Error("Target count mismatch");
  let value = 0;
  for (let i = 0; i < definitions.length; i++) {
    const dosage = mode === "observed_plus_imputed_dosage" && finite(observed[i]) ? observed[i] : prediction[i];
    if (!finite(dosage)) return NaN;
    value += definitions[i].effect_weight * dosage;
  }
  return value;
}
export function adjustScore(raw, pcs, label, probabilities, reference) {
  if (pcs.length !== 10 || probabilities.length !== 5 || !GROUPS.includes(label)) throw Error("Ancestry dimensions mismatch");
  if (probabilities.some(x => !finite(x) || x < 0) || Math.abs(probabilities.reduce((a,b)=>a+b,0)-1)>1e-8) throw Error("Invalid ancestry probabilities");
  let fitted = reference.pgs_regression_intercept;
  for (let k = 0; k < 10; k++) fitted += reference.pgs_regression_coefficients[k] * pcs[k];
  const groupZ = GROUPS.map(g => (raw-reference.group_statistics[g].mean)/reference.group_statistics[g].sd);
  return {PGS_raw: raw, PGS_PCA_adjusted:(raw-fitted-reference.residual_mean)/reference.residual_sd,
    PGS_group_adjusted:groupZ[GROUPS.indexOf(label)],
    PGS_weighted_group_adjusted:groupZ.reduce((v,z,g)=>v+z*probabilities[g],0)};
}
export function ancestryFromPCs(pcs, classifier) {
  const logits = classifier.coefficients.map((row,i) => row.reduce((x,b,k)=>x+b*pcs[k],classifier.intercept[i]));
  const maximum = Math.max(...logits);
  const e = logits.map(x=>Math.exp(x-maximum)), total=e.reduce((a,b)=>a+b,0);
  const probabilities=GROUPS.map(g=>e[classifier.classes.indexOf(g)]/total);
  return {pcs,probabilities,label:GROUPS[probabilities.indexOf(Math.max(...probabilities))]};
}
export async function projectAncestry(calls, manifest, fetchJSON) {
  const pcs=manifest.bias.slice(); let called=0, total=0;
  for (const filename of manifest.chromosome_files) {
    const block=await fetchJSON(filename);
    for (let j=0;j<block.markers.length;j++) {
      const marker=block.markers[j]; let d=alleleCount(calls,marker,marker.counted);
      if (finite(d)) called++;
      d=Math.fround(finite(d)?d:block.imputation_mean[j]);
      d=Math.fround(d-block.scaler_mean[j]); d=Math.fround(d/block.scaler_scale[j]);
      for(let k=0;k<pcs.length;k++) pcs[k]+=d*block.loadings[k][j];
      total++;
    }
  }
  if(total!==manifest.marker_count || called/total<manifest.minimum_called_fraction) throw Error("Insufficient frozen ancestry markers or incompatible build");
  if(manifest.whiten) for(let k=0;k<pcs.length;k++) pcs[k]/=Math.sqrt(manifest.explained_variance[k]);
  return {...ancestryFromPCs(pcs,manifest.classifier),called_fraction:called/total};
}
export function parse23andMe(text) {
  const calls=new Map(), conflicts=new Set(); let count=0;
  for(const line of text.split(/\r?\n/)) {
    if(line.startsWith("#")) {
      if(/(?:build\s*=?\s*|GRCh|hg)(?:18|36|38)\b/i.test(line)) throw Error("A GRCh37 array file is required");
      continue;
    }
    const f=line.trim().split(/\s+/); if(f.length!==4 || !/^\d+$/.test(f[1]) || !/^\d+$/.test(f[2])) continue;
    if(Number(f[1])<1 || Number(f[1])>22) continue;
    count++; const key=`${Number(f[1])}:${Number(f[2])}`, value=[...f[3].toUpperCase()].sort().join("");
    if(!/^[ACGT]{2}$/.test(value) || conflicts.has(key)) continue;
    if(calls.has(key)&&calls.get(key)!==value) {calls.delete(key);conflicts.add(key);} else calls.set(key,value);
  }
  if(count<100) throw Error("No recognizable autosomal 23andMe table");
  return calls;
}
