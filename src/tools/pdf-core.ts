import { execFileText } from "./exec.ts";
import { clip, junkRatio } from "./text.ts";
import fs from "node:fs";
import path from "node:path";

/** Page window bounds, mirroring dsh-ops' read_pdf contract (default 10, hard cap 32 per call). */
export const PDF_DEFAULT_PAGES = 10;
export const PDF_MAX_PAGES_PER_CALL = 32;
/** Refuse absurd inputs instead of loading hundreds of megabytes into memory. */
export const MAX_DOCUMENT_BYTES = 64 * 1024 * 1024;

/** Convert an offset/limit window (1-based, like dsh-ops) into an explicit page list. */
export function pageWindow(offset: number | undefined, limit: number | undefined): number[] {
	const start = Math.max(1, Math.floor(offset ?? 1));
	const count = Math.min(PDF_MAX_PAGES_PER_CALL, Math.max(1, Math.floor(limit ?? PDF_DEFAULT_PAGES)));
	return Array.from({ length: count }, (_, index) => start + index);
}

/** Parse "3", "1-5", "1,4,7-9" into sorted 1-based page numbers. */
export function parsePageRange(spec: string | undefined): number[] | undefined {
	if (!spec || !spec.trim()) return undefined;
	const pages: number[] = [];
	for (const part of spec.split(",")) {
		const piece = part.trim();
		if (!piece) continue;
		const range = /^(\d+)\s*[-–:]\s*(\d+)$/.exec(piece);
		if (range) {
			const from = Number(range[1]);
			const to = Number(range[2]);
			if (from <= 0 || to < from) throw new Error(`invalid page range "${piece}"`);
			for (let page = from; page <= Math.min(to, from + 300); page++) pages.push(page);
			continue;
		}
		const single = Number(piece);
		if (!Number.isInteger(single) || single <= 0) throw new Error(`invalid page number "${piece}"`);
		pages.push(single);
	}
	return pages.length ? [...new Set(pages)].sort((left, right) => left - right) : undefined;
}

/** Group sorted page numbers into contiguous runs: [1,2,5,10,11] → [[1,2],[5],[10,11]]. */
export function groupContiguousPages(pages: number[]): number[][] {
	const groups: number[][] = [];
	for (const page of pages) {
		const last = groups[groups.length - 1];
		if (last && page === last[last.length - 1] + 1) last.push(page);
		else groups.push([page]);
	}
	return groups;
}

/** Turn form-feed-delimited pages into numbered sections so the model can cite pages. */
export function labelPages(text: string, firstPage: number, alwaysLabel = false): string {
	const pageTexts = text.split("\f");
	while (pageTexts.length > 1 && !pageTexts[pageTexts.length - 1]!.trim()) pageTexts.pop();
	if (pageTexts.length <= 1 && !alwaysLabel) return text.replace(/\f/g, "").replace(/\n{3,}/g, "\n\n").trim();
	return pageTexts
		.map((pageText, index) => `--- page ${firstPage + index} ---\n${pageText.replace(/[ \t]+$/gm, "").trim()}`)
		.join("\n\n")
		.trim();
}

export interface PdfExtraction {
	text: string;
	backend: "pdftotext" | "pypdf";
	/** Exact page count when known; undefined when the window filled up, i.e. "at least". */
	totalPages?: number;
	observedPages: number;
	firstPage: number;
	empty: boolean;
}

/**
 * Candidate locations for pdftotext. Git for Windows ships it in mingw64/bin, which is on the
 * bash tool's PATH but usually NOT on the Windows PATH the extension process inherits.
 */
export function pdftotextCandidates(): string[] {
	const candidates = ["pdftotext"];
	if (process.platform === "win32") {
		const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA ? `${process.env.LOCALAPPDATA}\\Programs` : undefined];
		for (const root of roots) {
			if (!root) continue;
			candidates.push(`${root}\\Git\\mingw64\\bin\\pdftotext.exe`, `${root}\\Git\\usr\\bin\\pdftotext.exe`);
		}
	}
	return candidates;
}

let cachedPdftotext: Promise<string | null> | undefined;

/**
 * Locate pdftotext relative to the running git install. `git --exec-path` ends in
 * e.g. `<root>/mingw64/libexec/git-core`; walk up the ancestors and collect any
 * `<root>/mingw64/bin` or `<root>/usr/bin` copies (D-drive / portable Git).
 * Failures are silent: the caller simply falls back to pypdf.
 */
async function gitRootCandidates(): Promise<string[]> {
	try {
		const probe = await execFileText("git", ["--exec-path"], 10_000);
		if (probe.code !== 0) return [];
		const execPath = probe.stdout.trim().split(/\r?\n/)[0]?.trim();
		if (!execPath) return [];
		const found: string[] = [];
		let dir = path.dirname(execPath.replace(/\\/g, "/"));
		for (let depth = 0; depth < 5; depth++) {
			for (const rel of ["mingw64/bin/pdftotext.exe", "usr/bin/pdftotext.exe"]) {
				const candidate = path.join(dir, ...rel.split("/"));
				if (fs.existsSync(candidate)) found.push(candidate);
			}
			const parent = path.dirname(dir);
			if (parent === dir) break;
			dir = parent;
		}
		return found;
	} catch {
		return [];
	}
}

/** Resolve a working pdftotext once per process; null means "fall back to pypdf". */
export function resolvePdftotext(): Promise<string | null> {
	if (!cachedPdftotext) {
		cachedPdftotext = (async () => {
			const candidates = [...pdftotextCandidates(), ...(await gitRootCandidates())];
			for (const candidate of candidates) {
				const probe = await execFileText(candidate, ["-v"], 10_000);
				const banner = `${probe.stdout}${probe.stderr}`;
				// Xpdf exits 99 for -v; both it and poppler print a version banner with the name.
				if (/pdftotext version/i.test(banner)) return candidate;
			}
			return null;
		})();
	}
	return cachedPdftotext;
}

/** Forget the resolved binary (used by tests and after installing Git). */
export function resetPdftotextCache(): void {
	cachedPdftotext = undefined;
}

/** Extract PDF text with pdftotext (ships with Git for Windows), falling back to pypdf through uv. */
export async function extractPdfText(file: string, pages?: number[], layout = true, signal?: AbortSignal): Promise<PdfExtraction> {
	const firstPage = pages?.[0] ?? 1;
	const binary = await resolvePdftotext();
	const baseArgs = ["-enc", "UTF-8", ...(layout ? ["-layout"] : [])];

	let pdftotextOk = false;
	let backendError = binary ? "" : "not installed";
	const runs: Array<{ text: string; start: number }> = [];

	if (binary) {
		if (pages === undefined) {
			const run = await execFileText(binary, [...baseArgs, file, "-"], 60_000, signal);
			if (run.code === 0) {
				pdftotextOk = true;
				runs.push({ text: run.stdout.replace(/\r\n/g, "\n"), start: 1 });
			} else {
				backendError = run.stderr.trim() || `exit ${run.code}`;
			}
		} else {
			// Discrete selection: one run per contiguous range, so asking for [1,10] never
			// drags pages 2-9 along as part of a single -f 1 -l 10 window.
			for (const group of groupContiguousPages(pages)) {
				const run = await execFileText(binary, [...baseArgs, "-f", String(group[0]), "-l", String(group[group.length - 1]), file, "-"], 60_000, signal);
				if (run.code === 0) runs.push({ text: run.stdout.replace(/\r\n/g, "\n"), start: group[0] });
				else if (!backendError) backendError = run.stderr.trim() || `exit ${run.code}`;
			}
			pdftotextOk = runs.length > 0;
		}
	}

	if (pdftotextOk) {
		let observed = 0;
		const labelled: string[] = [];
		for (const run of runs) {
			// Count pages from the real form-feed structure — never from "--- page " labels,
			// which body text can contain verbatim.
			const pageTexts = run.text.split("\f");
			while (pageTexts.length > 1 && !pageTexts[pageTexts.length - 1]!.trim()) pageTexts.pop();
			observed += pageTexts.filter((pageText, index, all) => index < all.length - 1 || pageText.trim()).length;
			labelled.push(labelPages(run.text, run.start, pages !== undefined));
		}
		// A short window means the window ran past the end, so the total is exact; a full window
		// only proves the document has at least that many pages.
		const totalPages = pages ? (observed < pages.length ? firstPage + observed - 1 : undefined) : observed;
		const text = labelled.join("\n\n");
		return { text, backend: "pdftotext", totalPages, observedPages: observed, firstPage, empty: !text.trim() };
	}

	// Fallback: python + pypdf, cached by uv (only reached when pdftotext is unavailable).
	const script = [
		"import sys",
		"from pypdf import PdfReader",
		"reader = PdfReader(sys.argv[1])",
		"total = len(reader.pages)",
		"wanted = [int(p) for p in sys.argv[2].split(',') if p] or list(range(1, total + 1))",
		"parts = []",
		"for number in wanted:",
		"    try:",
		"        parts.append(reader.pages[number - 1].extract_text() or '')",
		"    except Exception as exc:",
		"        parts.append('[page %d failed: %s]' % (number, exc))",
		"sys.stdout.write('\\f'.join(parts))",
		"sys.stderr.write('PAGES=%d;OBS=%d' % (total, len(parts)))",
	].join("\n");
	const pypdf = await execFileText("uv", ["run", "--no-project", "--quiet", "--with", "pypdf", "python", "-c", script, file, (pages ?? []).join(",")], 180_000, signal);
	if (pypdf.code === 0) {
		const total = Number(/PAGES=(\d+)/.exec(pypdf.stderr)?.[1] ?? 0) || undefined;
		const observed = Number(/OBS=(\d+)/.exec(pypdf.stderr)?.[1] ?? 0);
		const labelled = labelPages(pypdf.stdout.replace(/\r\n/g, "\n"), firstPage, pages !== undefined);
		return { text: labelled, backend: "pypdf", totalPages: total, observedPages: observed, firstPage, empty: !labelled };
	}

	throw new Error(
		`no PDF text backend worked — pdftotext: ${backendError}; pypdf via uv: ${pypdf.stderr.trim().split("\n").slice(-2).join(" ") || `exit ${pypdf.code}`}`,
	);
}
