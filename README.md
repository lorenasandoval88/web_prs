# webPRS: Your Genome, Your Browser

webPRS is a browser app and JavaScript SDK for calculating polygenic risk scores (PRS) from 23andMe genotype files with [PGS Catalog](https://www.pgscatalog.org) models. Genotype files are processed in the browser and are never uploaded.

**Live app:** https://lorenasandoval88.github.io/web_prs/

<img width="401" height="278" alt="image" src="https://github.com/user-attachments/assets/c0807662-a7e7-4dc1-a8e5-1bb241278dca" />

webPRS is a research and education tool. It is not for clinical use.

---

## Using the app

The app is organized as five numbered steps:

1. **Select/Upload 23andMe Files.** Upload up to 5 of your own raw 23andMe files at a time, browse public Personal Genome Project (PGP) participants, or look participants up by ID. Up to 10 files can be selected.
2. **Select Risk Models.** Browse the PGS Catalog by trait or category and select up to 10 models.
3. **Calculate PRS.** Load the selected genomes and models, then calculate one score per genome and model. Bundled examples (7 genomes, 5 models) let you try this step without choosing anything first.
4. **Inspect Individual PRS Results.** See which variants matched and how much of each model's effect weight they cover.
5. **Cluster PRS Results.** Compare genomes and models in a clustered heatmap.

The **Download QR Code** button in the header saves a PNG that links to the live app.

### Public participants

The participant browser reads [`data/pgp_v5_participants.json`](data/pgp_v5_participants.json): 72 PGP participants with 74 valid 23andMe v5 files on genome build 37.

---

## 23andMe chip overlap index

The app includes [`data/model_chip_overlap.csv`](data/model_chip_overlap.csv), a summary of PGS model coverage on the 23andMe **v2–v5** arrays. It compares GRCh37 variant positions; it does not measure imputation quality or PRS accuracy.

The chip manifests were built from public PGP files using positions found in at least 95% of files. The v2 manifest is based on only three files. The overlap report contains summary statistics, not participant genotypes.

Related Observable notebooks:

- [PGP 23andMe files](https://observablehq.com/@lorenasandoval88/23andme-files-from-the-pgp)
- [Chip manifests](https://observablehq.com/@lorenasandoval88/23andme-manifest)
- [Chip overlap and fingerprints](https://observablehq.com/@lorenasandoval88/23andme-v3v4v5-overlap)
- [Chip classification](https://observablehq.com/@lorenasandoval88/23andme-chip-classification)
- [PGS–chip overlap](https://observablehq.com/@lorenasandoval88/pgs-models-overlap-with-23andme-chips)

---

## Scoring model

The app matches PGS variants to genotype calls and sums effect-allele dosages times
the published effect weights:

$$\text{PRS}_i = \sum_{j} G_{ij} \cdot w_j$$

Weights and `weight_type` are used as reported by the PGS Catalog. Unmatched variants are not imputed. Results include match and weight-coverage statistics; scores should be compared only within the same model.

PRS results are cached in the browser. Use **Clear Cache** in the Calculate PRS step after changing the scoring code.

---

## SDK quick start

The SDK supports browser and Node.js/Cloud Run workflows. More examples are in the [Observable notebook](https://observablehq.com/@lorenasandoval88/polygenic-risk-scores-sdk-examples).

### Browser

```js
const sdk = await import("https://lorenasandoval88.github.io/web_prs/dist/sdk.mjs");
const model = await sdk.pgs.getPgsTxt("PGS000001");
```

### Node.js / Cloud Run

```js
const sdk = await import("./dist/cloud_sdk.mjs");
const model = await sdk.getPgsTxt("PGS000001");
```

---

## SDK API

The browser SDK groups functions under `sdk.pgp`, `sdk.pgs`, `sdk.prs`, and `sdk.clustjs`. The Node.js SDK exports the same functions directly, minus browser-only storage helpers.

Both dist files are fully self-contained bundles: the sibling SDKs ([pgs_catalog_sdk](https://github.com/lorenasandoval88/pgs_catalog_sdk), [personal_genomes_project_sdk](https://github.com/lorenasandoval88/personal_genomes_project_sdk), [clustjs](https://github.com/lorenasandoval88/clustjs)) are pinned as npm dependencies and bundled at build time, so builds are reproducible and the package works with any bundler or in Node.js without extra installs.

---

## Build

Run `npm run build` to generate:
- `dist/sdk.mjs` (browser SDK)
- `dist/cloud_sdk.mjs` (Node-safe SDK)
- `dist/app.mjs` and `dist/chunks/` (web app)

`index.html` loads the built app from `dist/`, so rebuild after changing anything under `src/app` or `src/sdk`. Styles are plain CSS and need no build: `src/css/style.css` holds component styles and `src/css/theme.css` holds the color palette and page layout.

---

## Run the app

Serve the repository with a local static server and open `index.html`. The page needs an internet connection: Bootstrap, Font Awesome, Plotly, and the QR code library load from CDNs, and genomes and models are fetched from the PGP and the PGS Catalog.

---

## License

MIT
