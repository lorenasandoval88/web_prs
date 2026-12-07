/** Minimal RFC 4180 reader: returns an array of row objects keyed by the header. */
export function readCsv(text) {
	const rows = [];
	let field = "", row = [], quoted = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (quoted) {
			if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
			else if (ch === '"') quoted = false;
			else field += ch;
		} else if (ch === '"') quoted = true;
		else if (ch === ",") { row.push(field); field = ""; }
		else if (ch === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
		else if (ch !== "\r") field += ch;
	}
	if (field !== "" || row.length) { row.push(field); rows.push(row); }
	const header = rows.shift();
	return rows.filter((r) => r.length === header.length).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]])));
}
