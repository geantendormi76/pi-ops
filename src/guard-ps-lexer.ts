/**
 * Pure PowerShell lexical splitter for the command guard. Zero I/O, zero dependencies.
 *
 * PowerShell text is not POSIX: `'...'` literals, `@'...'@` / `@"..."@` here-strings,
 * `#` and `<# ... #>` comments, backtick escapes, and `{ ... }` / `(...)` / `$(...)`
 * groups all change what counts as a command. This lexer classifies every character
 * region once so the guard can inspect real command segments instead of guessing
 * with quote-blind POSIX heuristics.
 */

/** One inspectable command segment produced by the lexer. */
export interface PsSegment {
	/** Exact source text of the segment (trimmed). */
	raw: string;
	/** First token of the segment (may include quotes or be a group opener). */
	command: string;
	/** Everything after the first token (trimmed). */
	argsRaw: string;
	/**
	 * Only expandable text: unquoted runs plus double-quoted strings (including
	 * double-quoted here-strings). Single-quoted literals, comments and group
	 * delimiters are excluded, so `$VAR` scans never see quoted or commented text.
	 */
	expandableText: string;
	/**
	 * Uppercased names of `$NAME = ...` assignments seen at or before this segment
	 * (including assignments inside this segment). Used to avoid false `$VAR` blocks.
	 */
	assignedVars: string[];
}

export interface LexResult {
	segments: PsSegment[];
	/** Uppercased names of every assignment anywhere in the command. */
	assignedVars: Set<string>;
}

type Tok =
	| { kind: "text"; text: string }
	| { kind: "literal"; text: string }
	| { kind: "comment"; text: string }
	| { kind: "sep"; text: string }
	| { kind: "group"; text: string; inner: string };

const ASSIGNMENT_RE = /\$([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)/g;

function skipLineComment(src: string, start: number): number {
	const nl = src.indexOf("\n", start);
	return nl === -1 ? src.length : nl;
}

function skipBlockComment(src: string, start: number): number {
	const end = src.indexOf("#>", start + 2);
	return end === -1 ? src.length : end + 2;
}

/** Single-quoted string with '' escaping. Returns the index just past the closing quote. */
function skipSingleQuoted(src: string, start: number): number {
	let i = start + 1;
	while (i < src.length) {
		if (src[i] === "'") {
			if (src[i + 1] === "'") {
				i += 2;
				continue;
			}
			return i + 1;
		}
		i++;
	}
	return src.length;
}

/** Double-quoted string with backtick escaping. Returns the index just past the closing quote. */
function skipDoubleQuoted(src: string, start: number): number {
	let i = start + 1;
	while (i < src.length) {
		const ch = src[i];
		if (ch === "`") {
			i += 2;
			continue;
		}
		if (ch === '"') return i + 1;
		i++;
	}
	return src.length;
}

/**
 * Finds the end of a here-string whose opening quote char is `quote`, starting the
 * line scan after the opening delimiter. The closing delimiter is `'@` / `"@` at the
 * start of a line (leading whitespace allowed). Returns the index just past it.
 */
function findHereStringEnd(src: string, start: number, quote: string): number {
	const closing = quote + "@";
	const firstNl = src.indexOf("\n", start);
	if (firstNl === -1) return src.length;
	let lineStart = firstNl + 1;
	while (lineStart <= src.length) {
		let lineEnd = src.indexOf("\n", lineStart);
		if (lineEnd === -1) lineEnd = src.length;
		const line = src.slice(lineStart, lineEnd);
		if (line.trimStart().startsWith(closing)) {
			return lineStart + line.indexOf(closing) + closing.length;
		}
		lineStart = lineEnd + 1;
	}
	return src.length;
}

/**
 * Given `src[start]` being `{` or `(`, returns the index of the matching close char,
 * skipping strings, comments and backtick escapes. Returns -1 when unbalanced so the
 * caller can treat the opener as ordinary text (no garbage empty segments).
 */
function findGroupEnd(src: string, start: number): number {
	let depth = 0;
	let i = start;
	while (i < src.length) {
		const ch = src[i];
		if (ch === "'") {
			i = skipSingleQuoted(src, i);
			continue;
		}
		if (ch === '"') {
			i = skipDoubleQuoted(src, i);
			continue;
		}
		if (ch === "`") {
			i += 2;
			continue;
		}
		if (ch === "#") {
			i = skipLineComment(src, i);
			continue;
		}
		if (ch === "<" && src[i + 1] === "#") {
			i = skipBlockComment(src, i);
			continue;
		}
		if (ch === "{" || ch === "(") {
			depth++;
			i++;
			continue;
		}
		if (ch === "}" || ch === ")") {
			depth--;
			if (depth === 0) return i;
			i++;
			continue;
		}
		i++;
	}
	return -1;
}

/** Single pass: classify the source into text / literal / comment / separator / group tokens. */
function scanTokens(src: string): Tok[] {
	const toks: Tok[] = [];
	let buf = "";
	const flush = () => {
		if (buf) {
			toks.push({ kind: "text", text: buf });
			buf = "";
		}
	};
	let i = 0;
	while (i < src.length) {
		const ch = src[i];

		if (ch === "#") {
			const end = skipLineComment(src, i);
			flush();
			toks.push({ kind: "comment", text: src.slice(i, end) });
			i = end;
			continue;
		}
		if (ch === "<" && src[i + 1] === "#") {
			const end = skipBlockComment(src, i);
			flush();
			toks.push({ kind: "comment", text: src.slice(i, end) });
			i = end;
			continue;
		}

		if (ch === "@" && (src[i + 1] === "'" || src[i + 1] === '"')) {
			const quote = src[i + 1];
			const after = src[i + 2];
			if (after === "\n" || after === "\r" || after === undefined) {
				const end = findHereStringEnd(src, i + 2, quote);
				flush();
				toks.push({ kind: quote === "'" ? "literal" : "text", text: src.slice(i, end) });
				i = end;
				continue;
			}
		}

		if (ch === "'") {
			const end = skipSingleQuoted(src, i);
			flush();
			toks.push({ kind: "literal", text: src.slice(i, end) });
			i = end;
			continue;
		}
		if (ch === '"') {
			const end = skipDoubleQuoted(src, i);
			flush();
			toks.push({ kind: "text", text: src.slice(i, end) });
			i = end;
			continue;
		}

		if (ch === "`") {
			buf += ch + (src[i + 1] ?? "");
			i += 2;
			continue;
		}

		if (ch === ";" || ch === "\n" || ch === "\r") {
			flush();
			toks.push({ kind: "sep", text: ch });
			i++;
			if (ch === "\r" && src[i] === "\n") i++;
			continue;
		}
		if (ch === "&" || ch === "|") {
			const doubled = src[i + 1] === ch;
			flush();
			toks.push({ kind: "sep", text: doubled ? ch + ch : ch });
			i += doubled ? 2 : 1;
			continue;
		}

		if (ch === "{" || ch === "(") {
			const end = findGroupEnd(src, i);
			if (end > i) {
				flush();
				toks.push({ kind: "group", text: src.slice(i, end + 1), inner: src.slice(i + 1, end) });
				i = end + 1;
				continue;
			}
			buf += ch;
			i++;
			continue;
		}

		buf += ch;
		i++;
	}
	flush();
	return toks;
}

function buildSegment(toks: Tok[], out: PsSegment[], assigned: Set<string>): void {
	const raw = toks.map((tok) => tok.text).join("");
	const trimmed = raw.trim();
	if (!trimmed) return;
	const expandableText = toks.filter((tok) => tok.kind === "text").map((tok) => tok.text).join("");

	// Record assignments so references to them are never false-flagged downstream.
	for (const match of expandableText.matchAll(ASSIGNMENT_RE)) {
		assigned.add(match[1].toUpperCase());
	}

	const commandMatch = trimmed.match(/^(\S+)/);
	const command = commandMatch ? commandMatch[1] : "";
	const argsRaw = trimmed.slice(command.length).trim();

	out.push({
		raw: trimmed,
		command,
		argsRaw,
		expandableText,
		assignedVars: [...assigned],
	});

	// Recurse into embedded groups so nested commands are checked too.
	for (const tok of toks) {
		if (tok.kind === "group") buildSegments(tok.inner, out, assigned);
	}
}

function buildSegments(src: string, out: PsSegment[], assigned: Set<string>): void {
	const toks = scanTokens(src);
	let current: Tok[] = [];
	for (const tok of toks) {
		if (tok.kind === "sep" || tok.kind === "comment") {
			if (current.length) {
				buildSegment(current, out, assigned);
				current = [];
			}
			continue;
		}
		current.push(tok);
	}
	if (current.length) buildSegment(current, out, assigned);
}

/** Lex a PowerShell command into inspectable segments plus its assignment set. Pure. */
export function lexPowerShell(command: string): LexResult {
	const assignedVars = new Set<string>();
	const segments: PsSegment[] = [];
	buildSegments(command, segments, assignedVars);
	return { segments, assignedVars };
}