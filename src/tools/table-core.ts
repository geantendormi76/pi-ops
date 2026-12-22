/**
 * CSV/TSV reading: BOM-aware decoding plus a strict RFC 4180 parser and row paging.
 * Excel on this host exports UTF-16LE and ANSI/GBK by default, so decode problems are
 * reported instead of being papered over with replacement characters.
 */

export type Encoding = "utf-8" | "utf-16le" | "utf-16be" | "gb18030";

export interface DecodeOptions {
	/** Explicit decoding; "auto" (the default) detects BOM / strict UTF-8 / GBK. */
	encoding?: "auto" | Encoding;
	/** Allow the GBK fallback when strict UTF-8 fails and no BOM is present. */
	allowGbkFallback?: boolean;
}

export interface DecodedText {
	text: string;
	encoding: Encoding;
	hadBom: boolean;
	/** Share of U+FFFD characters — high values mean the bytes are not UTF-8 (likely GBK). */
	replacementRatio: number;
	/** True when the encoding was guessed (gb18030 fallback), so the UI can label it. */
	autoDetected?: boolean;
}

function replacementRatio(text: string): number {
	return text ? (text.match(/\uFFFD/g)?.length ?? 0) / text.length : 0;
}

function decodeWithEncoding(body: Buffer, encoding: Encoding): string {
	return body.toString(encoding === "utf-16be" ? "utf16le" : encoding);
}

function decodeGb18030(buffer: Buffer, fatal: boolean): string {
	try {
		return new TextDecoder("gb18030", { fatal }).decode(buffer);
	} catch {
		// Node built without full ICU cannot represent gb18030.
		throw new Error("gb18030 decoding is unavailable in this Node runtime (missing ICU data)");
	}
}

/** Strip a BOM that matches the given encoding; returns the body and whether one was found. */
function stripBomFor(buffer: Buffer, encoding: Encoding): { body: Buffer; hadBom: boolean } {
	if (encoding === "utf-8" && buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
		return { body: buffer.subarray(3), hadBom: true };
	}
	if (encoding === "utf-16le" && buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
		return { body: buffer.subarray(2), hadBom: true };
	}
	if (encoding === "utf-16be" && buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
		const body = Buffer.from(buffer.subarray(2));
		body.swap16();
		return { body, hadBom: true };
	}
	return { body: buffer, hadBom: false };
}

/**
 * Decode a byte buffer. Explicit encoding wins; otherwise BOM detection runs
 * first, then strict UTF-8, then (only when allowed and NUL-free) a GBK
 * fallback, and finally lossy UTF-8 so the caller can report replacement ratio.
 */
export function decodeText(buffer: Buffer, options: DecodeOptions = {}): DecodedText {
	const requested = options.encoding ?? "auto";

	if (requested !== "auto") {
		if (requested === "gb18030") {
			return { text: decodeGb18030(buffer, false), encoding: "gb18030", hadBom: false, replacementRatio: 0 };
		}
		const { body, hadBom } = stripBomFor(buffer, requested);
		return { text: decodeWithEncoding(body, requested), encoding: requested, hadBom, replacementRatio: 0 };
	}

	// BOM first: UTF-8 / UTF-16LE / UTF-16BE.
	if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
		const text = buffer.subarray(3).toString("utf8");
		return { text, encoding: "utf-8", hadBom: true, replacementRatio: replacementRatio(text) };
	}
	if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
		const text = buffer.subarray(2).toString("utf-16le");
		return { text, encoding: "utf-16le", hadBom: true, replacementRatio: replacementRatio(text) };
	}
	if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
		const body = Buffer.from(buffer.subarray(2));
		body.swap16();
		const text = body.toString("utf16le");
		return { text, encoding: "utf-16be", hadBom: true, replacementRatio: replacementRatio(text) };
	}

	// No BOM: strict UTF-8 decodes only genuine UTF-8.
	try {
		const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
		return { text, encoding: "utf-8", hadBom: false, replacementRatio: 0 };
	}
	catch {
		// fall through to the GBK fallback / lossy decode
	}

	// GBK fallback: only when allowed, and NUL bytes would hint at UTF-16 or binary instead.
	if (options.allowGbkFallback && !buffer.includes(0)) {
		try {
			const text = new TextDecoder("gb18030", { fatal: true }).decode(buffer);
			return { text, encoding: "gb18030", hadBom: false, replacementRatio: 0, autoDetected: true };
		}
		catch {
			// fall through to lossy UTF-8
		}
	}

	// Last resort: lossy UTF-8 so the caller can measure how badly it failed.
	const text = buffer.toString("utf8");
	return { text, encoding: "utf-8", hadBom: false, replacementRatio: replacementRatio(text) };
}

/** Split delimited text into records, honouring quotes, escaped quotes and embedded newlines. */
export function parseDelimited(text: string, delimiter: string): string[][] {
	const records: string[][] = [];
	let cells: string[] = [];
	let cell = "";
	let quoted = false;
	let index = 0;
	while (index < text.length) {
		const char = text[index];
		if (quoted) {
			if (char === '"') {
				if (text[index + 1] === '"') {
					cell += '"';
					index += 2;
					continue;
				}
				quoted = false;
				index++;
				continue;
			}
			cell += char;
			index++;
			continue;
		}
		if (char === '"' && cell === "") {
			quoted = true;
			index++;
			continue;
		}
		if (char === delimiter) {
			cells.push(cell);
			cell = "";
			index++;
			continue;
		}
		if (char === "\r") {
			// CRLF and lone CR (classic Mac CSV) both end a record.
			cells.push(cell);
			records.push(cells);
			cells = [];
			cell = "";
			index += text[index + 1] === "\n" ? 2 : 1;
			continue;
		}
		if (char === "\n") {
			cells.push(cell);
			records.push(cells);
			cells = [];
			cell = "";
			index++;
			continue;
		}
		cell += char;
		index++;
	}
	if (cell !== "" || cells.length) {
		cells.push(cell);
		records.push(cells);
	}
	return records.filter((record) => record.length > 1 || record[0] !== "");
}

export interface TablePage {
	columns?: string[];
	rows: Array<{ row: number; cells: string[] }>;
	total: number;
	offset: number;
	limit: number;
	nextOffset?: number;
}

/** Page data rows (1-based, header excluded) out of a parsed table. */
export function pageTable(records: string[][], hasHeader: boolean, offset: number, limit: number): TablePage {
	const columns = hasHeader ? records[0] : undefined;
	const data = hasHeader ? records.slice(1) : records;
	const start = Math.max(1, Math.floor(offset));
	const size = Math.max(1, Math.floor(limit));
	const slice = data.slice(start - 1, start - 1 + size);
	const nextOffset = start - 1 + slice.length < data.length ? start + slice.length : undefined;
	return {
		columns,
		rows: slice.map((cells, index) => ({ row: start + index, cells })),
		total: data.length,
		offset: start,
		limit: size,
		nextOffset,
	};
}

/** Render a page as a pipe table with cells escaped for one-line rows. */
export function renderTable(page: TablePage): string {
	const width = Math.max(page.columns?.length ?? 0, ...page.rows.map((row) => row.cells.length), 1);
	const escape = (value: string) => value.replace(/\r?\n/g, "\\n").replace(/\|/g, "\\|").trim();
	const lines: string[] = [];
	if (page.columns) {
		const header = Array.from({ length: width }, (_, i) => escape(page.columns![i] ?? ""));
		lines.push(`| row | ${header.join(" | ")} |`, `|---|${header.map(() => "---").join("|")}|`);
	}
	for (const row of page.rows) {
		const cells = Array.from({ length: width }, (_, i) => escape(row.cells[i] ?? ""));
		lines.push(`| ${row.row} | ${cells.join(" | ")} |`);
	}
	return lines.join("\n");
}
