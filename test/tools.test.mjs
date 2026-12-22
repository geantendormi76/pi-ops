// Tests for the PDF / DOCX / diff tools. Run: node test/tools.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPiJiti, REPO_ROOT } from "./_loader.mjs";
import { makeZip } from "./make-fixtures.mjs";

const jiti = await createPiJiti(import.meta.url);
const CWD = REPO_ROOT;
const pdf = await jiti.import(`${CWD}/src/tools/pdf-core.ts`);
const docx = await jiti.import(`${CWD}/src/tools/docx-core.ts`);
const diff = await jiti.import(`${CWD}/src/tools/diff-core.ts`);
const text = await jiti.import(`${CWD}/src/tools/text.ts`);
const execCore = await jiti.import(`${CWD}/src/tools/exec.ts`);
const tableCore = await jiti.import(`${CWD}/src/tools/table-core.ts`);
const probe = await jiti.import(`${CWD}/src/probe.ts`);

let checks = 0;
function check(name, fn) {
	checks++;
	try {
		fn();
	} catch (error) {
		console.error(`FAIL ${name}`);
		throw error;
	}
}
async function checkAsync(name, fn) {
	checks++;
	try {
		await fn();
	} catch (error) {
		console.error(`FAIL ${name}`);
		throw error;
	}
}

// --- page range parsing -------------------------------------------------
check("parsePageRange single", () => assert.deepEqual(pdf.parsePageRange("3"), [3]));
check("parsePageRange range", () => assert.deepEqual(pdf.parsePageRange("1-3"), [1, 2, 3]));
check("parsePageRange mixed + dedupe", () => assert.deepEqual(pdf.parsePageRange("1,4,7-9,9"), [1, 4, 7, 8, 9]));
check("parsePageRange also accepts en dash", () => assert.deepEqual(pdf.parsePageRange("2–4"), [2, 3, 4]));
check("parsePageRange empty -> undefined", () => assert.equal(pdf.parsePageRange("  "), undefined));
check("parsePageRange rejects garbage", () => assert.throws(() => pdf.parsePageRange("abc"), /invalid page/));
check("parsePageRange rejects inverted range", () => assert.throws(() => pdf.parsePageRange("5-2"), /invalid page range/));

// --- page labelling ----------------------------------------------------
check("labelPages numbers pages", () => {
	const out = pdf.labelPages("first\fsecond\f", 4);
	assert.match(out, /--- page 4 ---\nfirst/);
	assert.match(out, /--- page 5 ---\nsecond/);
});
check("labelPages leaves single page unlabelled", () => {
	assert.equal(pdf.labelPages("only page\n\f", 1), "only page");
});

// --- real pdftotext on the fixture -------------------------------------
await checkAsync("extractPdfText reads whole fixture", async () => {
	const result = await pdf.extractPdfText(`${CWD}/test/fixtures/sample.pdf`);
	assert.equal(result.backend, "pdftotext");
	assert.equal(result.empty, false);
	assert.equal(result.totalPages, 2);
	assert.equal(result.observedPages, 2);
	assert.equal(result.firstPage, 1);
	assert.match(result.text, /Hello pi-ops PDF/);
	assert.match(result.text, /Second page here/);
	assert.match(result.text, /--- page 1 ---/);
});
await checkAsync("extractPdfText honours page range", async () => {
	const result = await pdf.extractPdfText(`${CWD}/test/fixtures/sample.pdf`, [2]);
	assert.match(result.text, /--- page 2 ---/);
	assert.match(result.text, /Second page here/);
	assert.doesNotMatch(result.text, /Hello pi-ops PDF/);
});
await checkAsync("extractPdfText reflow mode works", async () => {
	const result = await pdf.extractPdfText(`${CWD}/test/fixtures/sample.pdf`, undefined, false);
	assert.match(result.text, /Hello pi-ops PDF/);
});

// --- docx --------------------------------------------------------------
check("readZipEntries inflates a deflated entry", () => {
	const entries = docx.readZipEntries(readFileSync(`${CWD}/test/fixtures/sample.docx`), ["word/document.xml"]);
	assert.ok(entries.get("word/document.xml").toString("utf8").includes("Quarterly report"));
});
check("readZipEntries ignores unrequested entries", () => {
	const entries = docx.readZipEntries(readFileSync(`${CWD}/test/fixtures/sample.docx`), ["word/header1.xml"]);
	assert.deepEqual([...entries.keys()], ["word/header1.xml"]);
});
check("readZipEntries rejects non-zip", () => assert.throws(() => docx.readZipEntries(Buffer.from("not a zip at all, just text"), ["x"]), /not a zip/));

const xml = docx.readZipEntries(readFileSync(`${CWD}/test/fixtures/sample.docx`), ["word/document.xml"]).get("word/document.xml").toString("utf8");
const body = docx.docxXmlToText(xml);
check("docx paragraphs split", () => assert.match(body, /^Quarterly report$/m));
check("docx joins runs in one paragraph", () => assert.match(body, /Chapter 1 — Windows notes/));
check("docx keeps tabs", () => assert.match(body, /Windows notes\ttabbed/));
check("docx renders table rows as pipes", () => assert.match(body, /^Metric \| Value$/m));
check("docx keeps a row on one line", () => assert.match(body, /^Retries \| 7$/m));
check("docx keeps CJK", () => assert.match(body, /中文段落：命令执行失败/));
check("docx decodes entities", () => assert.match(body, /& more/));
check("docx drops deleted revisions", () => assert.doesNotMatch(body, /deleted revision text/));
check("docx keeps surviving text after deletion", () => assert.match(body, /kept text/));
check("docx strips all tags", () => assert.doesNotMatch(body, /<w:/));

// --- diff --------------------------------------------------------------
check("summarizeDiff counts hunks and lines", () => {
	const stats = diff.summarizeDiff(["@@ -1,2 +1,3 @@", " context", "-old", "+new", "+extra", "--- a/x", "+++ b/x"].join("\n"));
	assert.deepEqual(stats, { hunks: 1, added: 2, removed: 1 });
});
check("relabelDiff rewrites headers", () => {
	const out = diff.relabelDiff(["diff --git a/tmp-1 b/tmp-2", "--- tmp-1", "+++ file.ts", "@@ -1 +1 @@"].join("\n"), "HEAD", "file.ts");
	assert.match(out, /^diff --git a\/HEAD b\/file\.ts$/m);
	assert.match(out, /^--- HEAD$/m);
	assert.match(out, /^\+\+\+ file\.ts$/m);
});
check("relabelDiff leaves hunk content alone", () => {
	assert.match(diff.relabelDiff("@@ -1 +1 @@\n-old\n+new", "HEAD", "f.ts"), /-old\n\+new/);
});

const repo = mkdtempSync(path.join(tmpdir(), "pi-ops-diff-"));
await checkAsync("stashHeadVersion returns the committed text", async () => {
	const file = path.join(repo, "a.txt");
	writeFileSync(file, "one\n");
	const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
	git("init", "-q");
	git("config", "user.email", "test@example.com");
	git("config", "user.name", "test");
	git("add", ".");
	git("commit", "-q", "-m", "first");
	writeFileSync(file, "two\n");
	const stashed = await diff.stashHeadVersion(file);
	assert.equal(readFileSync(stashed.tempPath, "utf8"), "one\n");
	assert.match(stashed.reloadedFrom, /HEAD:a\.txt$/);
});
await checkAsync("stashHeadVersion explains a missing HEAD version", async () => {
	const file = path.join(repo, "untracked.txt");
	writeFileSync(file, "x\n");
	await assert.rejects(() => diff.stashHeadVersion(file), /HEAD has no version/);
});
await checkAsync("stashHeadVersion explains a non-repo", async () => {
	const stray = mkdtempSync(path.join(tmpdir(), "pi-ops-norepo-"));
	const file = path.join(stray, "x.txt");
	writeFileSync(file, "x\n");
	await assert.rejects(() => diff.stashHeadVersion(file), /not inside a git repository/);
});

// --- shared helpers ----------------------------------------------------
check("clip leaves short text alone", () => {
	const result = text.clip("hello", 100);
	assert.equal(result.truncated, false);
	assert.equal(result.text, "hello");
});
check("clip keeps head and tail with a marker", () => {
	const result = text.clip("A".repeat(50) + "B".repeat(50), 40);
	assert.equal(result.truncated, true);
	assert.equal(result.originalChars, 100);
	assert.match(result.text, /characters cut/);
	assert.ok(result.text.startsWith("A"));
	assert.ok(result.text.endsWith("B"));
});
check("junkRatio ignores clean text", () => assert.equal(text.junkRatio("clean ascii"), 0));
check("junkRatio flags replacement chars", () => assert.ok(text.junkRatio("\uFFFD\uFFFD\uFFFDabc") > 0.4));

// --- abort semantics ------------------------------------------------------
await checkAsync("execFileText resolves with aborted flag on a pre-aborted signal", async () => {
	const controller = new AbortController();
	controller.abort();
	const result = await execCore.execFileText("node", ["--version"], 5_000, controller.signal);
	assert.equal(result.aborted, true);
	assert.equal(result.code, 130);
	assert.equal(result.stdout, "");
});

// --- docx: attribute/nested tables, w:br with attributes -----------------
check("docxXmlToText handles tables with attributes and nesting", () => {
	const xml = `<w:body><w:tbl w:id="1"><w:tr><w:tc><w:p><w:r><w:t>outer</w:t></w:r></w:p></w:tc></w:tr><w:tbl><w:tr><w:tc><w:p><w:r><w:t>inner</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:tbl></w:body>`;
	const out = docx.docxXmlToText(xml);
	assert.ok(out.includes("outer"), `outer text missing: ${out}`);
	assert.ok(out.includes("inner"), `nested inner text missing: ${out}`);
});
check("docxXmlToText converts w:br with attributes", () => {
	const out = docx.docxXmlToText(`<w:p><w:r><w:t>a</w:t></w:r><w:br w:type="page"/><w:r><w:t>b</w:t></w:r></w:p>`);
	assert.match(out, /a\nb/);
});
check("readZipEntries throws on maxEntryBytes instead of OOM", () => {
	const zip = makeZip({ "a.txt": "x".repeat(5000) });
	assert.throws(() => docx.readZipEntries(zip, ["a.txt"], 64));
});
check("readZipEntries throws on truncated entry data", () => {
	const zip = makeZip({ "a.txt": "hello" });
	// Keep local header + name (30 + 5 bytes) but cut the compressed data; EOCD intact.
	const truncated = Buffer.concat([zip.subarray(0, 38), zip.subarray(zip.length - 22)]);
	assert.throws(() => docx.readZipEntries(truncated, ["a.txt"]), /truncated|zip/i);
});

// --- table decoding -------------------------------------------------------
// 0xC4E3 0xBAC3 = "你好", 0xD6D0 0xCEC4 = "中文" in GBK/936; invalid UTF-8.
const GBK_BYTES = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x2c, 0x31, 0x0a, 0xd6, 0xd0, 0xce, 0xc4, 0x2c, 0x32, 0x0a]);
check("decodeText auto-detects GBK when allowed", () => {
	const decoded = tableCore.decodeText(GBK_BYTES, { allowGbkFallback: true });
	assert.equal(decoded.encoding, "gb18030");
	assert.equal(decoded.autoDetected, true);
	assert.equal(decoded.replacementRatio, 0);
	assert.equal(decoded.text, "你好,1\n中文,2\n");
});
check("decodeText falls back to lossy UTF-8 when GBK is not allowed", () => {
	const decoded = tableCore.decodeText(GBK_BYTES, { allowGbkFallback: false });
	assert.equal(decoded.encoding, "utf-8");
	assert.ok(decoded.replacementRatio > 0);
});
check("decodeText honours an explicit gb18030 encoding", () => {
	const decoded = tableCore.decodeText(GBK_BYTES, { encoding: "gb18030" });
	assert.equal(decoded.encoding, "gb18030");
	assert.equal(decoded.autoDetected, undefined);
	assert.equal(decoded.text, "你好,1\n中文,2\n");
});
check("parseDelimited supports standalone CR line endings", () => {
	assert.deepEqual(tableCore.parseDelimited("a,b\rc,d\r", ","), [["a", "b"], ["c", "d"]]);
});

// --- pdf: discrete page groups -------------------------------------------
check("groupContiguousPages groups consecutive pages", () => {
	assert.deepEqual(pdf.groupContiguousPages([1, 2, 5, 10, 11]), [[1, 2], [5], [10, 11]]);
});

/** Minimal multi-page PDF builder (no external tools needed). */
function makeSimplePdf(pageTexts) {
	const objs = [];
	objs[1] = "<< /Type /Catalog /Pages 2 0 R >>";
	const kids = pageTexts.map((_, index) => `${4 + index * 2} 0 R`).join(" ");
	objs[2] = `<< /Type /Pages /Kids [${kids}] /Count ${pageTexts.length} >>`;
	objs[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
	for (let index = 0; index < pageTexts.length; index++) {
		const pageObj = 4 + index * 2;
		const contentObj = pageObj + 1;
		objs[pageObj] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObj} 0 R >>`;
		const stream = `BT /F1 12 Tf 72 720 Td (${pageTexts[index]}) Tj ET`;
		objs[contentObj] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
	}
	let out = "%PDF-1.4\n";
	const offsets = [];
	for (let index = 1; index < objs.length; index++) {
		offsets[index] = out.length;
		out += `${index} 0 obj\n${objs[index]}\nendobj\n`;
	}
	const xrefOffset = out.length;
	out += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
	for (let index = 1; index < objs.length; index++) out += `${String(offsets[index]).padStart(10, "0")} 00000 n \n`;
	out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
	return Buffer.from(out, "latin1");
}

await checkAsync("extractPdfText handles discrete pages without over-extraction", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "pi-ops-pdf-"));
	const file = path.join(dir, "discrete.pdf");
	writeFileSync(file, makeSimplePdf(["alpha one", "beta --- page 99 ---", "gamma three"]));
	const result = await pdf.extractPdfText(file, [1, 2]);
	assert.equal(result.backend, "pdftotext");
	// The literal "--- page 99 ---" in the body must not inflate the observed count.
	assert.equal(result.observedPages, 2);
	assert.match(result.text, /alpha one/);
	assert.match(result.text, /beta/);
	assert.ok(!result.text.includes("gamma three"), "page 3 must not leak into a [1,2] request");
});

// --- bash probe (Windows WSL stub mojibake) -----------------------------
// System32\bash.exe with no WSL distro exits non-zero and prints UTF-16LE
// Chinese text; decoded as UTF-8 it keeps \u0000/\uFFFD noise characters.
check("parseBashProbe treats failing WSL stub output as unavailable", () => {
	const mojibake = "\u001b[Table\uFFFD\u0000\u8f6c\u7801 \u0000 \uFFFD \u0000\uFFFD";
	assert.deepEqual(probe.parseBashProbe(mojibake, 1), { bashKind: "unavailable", bashVersion: "" });
	// Same noise but even with exit 0 it must not be trusted.
	assert.deepEqual(probe.parseBashProbe(mojibake, 0), { bashKind: "unavailable", bashVersion: "" });
	assert.deepEqual(probe.parseBashProbe("", 1), { bashKind: "unavailable", bashVersion: "" });
});
check("parseBashProbe parses a healthy Git bash", () => {
	assert.deepEqual(probe.parseBashProbe("MINGW64_NT-10.0\n5.2.37(1)-release", 0), {
		bashKind: "Git bash (MSYS2)",
		bashVersion: "5.2.37(1)-release",
	});
});
check("formatFacts marks unavailable bash without claiming coreutils", () => {
	const baseFacts = {
		osVersion: "10.0.26200.0",
		arch: "x64",
		uiLocale: "zh-CN",
		ansiCodePage: "936",
		bashVersion: "",
		bashKind: "unavailable",
		pwshVersion: "7.6.7",
		pwshPath: "C:/Program Files/PowerShell/pwsh.exe",
		tools: { git: "2.55.0" },
		missing: [],
		stubs: [],
		drives: ["C:"],
		wslDistros: [],
		home: "C:/Users/test",
		cwdHint: "C:/dev/proj",
		probedAt: "2026-01-01T00:00:00.000Z",
	};
	const out = probe.formatFacts(baseFacts);
	assert.match(out, /bash tool: unavailable/);
	assert.doesNotMatch(out, /POSIX coreutils present/);
	assert.match(out, /no working Git bash on PATH; WSL has no distro/);
	const withDistros = probe.formatFacts({ ...baseFacts, wslDistros: ["Ubuntu"] });
	assert.match(withDistros, /bash tool: unavailable \(no working Git bash found\)/);
});

console.log(`tools.test.mjs: ${checks} checks passed`);
