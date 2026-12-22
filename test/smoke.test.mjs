// Smoke test: load the real extension entry point and verify what it registers.
// Run: node test/smoke.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createPiJiti, REPO_ROOT, repoPath } from "./_loader.mjs";

const jiti = await createPiJiti(import.meta.url);

const CWD = REPO_ROOT;
const mod = await jiti.import(`${CWD}/src/index.ts`);
const piOps = mod.default;
assert.equal(typeof piOps, "function", "default export must be the extension factory");

const tools = [];
const commands = [];
const events = [];
const flags = [];
const pi = {
	registerTool: (tool) => tools.push(tool),
	registerCommand: (name) => commands.push(name),
	registerFlag: (name) => flags.push(name),
	registerShortcut() {},
	on: (name) => events.push(name),
	getAllTools: () => [
		{ name: "powershell" },
		{ name: "grep" },
		{ name: "find" },
		{ name: "ls" },
	],
	getActiveTools: () => ["read", "bash", "edit", "write"],
	setActiveTools() {},
	getFlag: () => false,
	sendMessage() {},
};

piOps(pi);

const names = tools.map((tool) => tool.name).sort();
assert.deepEqual(names, ["diff_files", "read_docx", "read_many", "read_pdf", "read_table", "win_env"], `registered tools: ${names.join(", ")}`);
for (const tool of tools) {
	assert.equal(typeof tool.description, "string");
	assert.ok(tool.description.length > 40, `${tool.name} needs a usable description`);
	assert.equal(typeof tool.execute, "function");
	assert.ok(tool.parameters, `${tool.name} needs a parameters schema`);
	assert.equal(typeof tool.promptSnippet, "string", `${tool.name} needs a prompt snippet`);
}

assert.deepEqual(flags, ["no-win-guard"]);
assert.deepEqual(commands, ["winenv"]);
for (const required of ["session_start", "before_agent_start", "tool_call"]) {
	assert.ok(events.includes(required), `missing handler: ${required}`);
}

// --- Stubbed scenarios (jiti's module cache is shared across instances in one
// process, so an aliased probe only loads reliably in a fresh child process).
// Each scenario writes a probe stub + runner script to a temp dir and prints the
// resulting windows_environment section to stdout.
const SCENARIO_SCRIPT = `
const { createPiJiti } = await import(process.env.PI_LOADER);
const jiti = await createPiJiti(import.meta.url, { "./probe.ts": process.env.PI_STUB });
const mod = await jiti.import(process.env.PI_INDEX);
const handlers = {};
const pi = {
	registerTool() {}, registerCommand() {}, registerFlag() {}, registerShortcut() {},
	on: (name, fn) => (handlers[name] = fn),
	getAllTools: () => [], getActiveTools: () => JSON.parse(process.env.PI_ACTIVE), setActiveTools() {},
	getFlag: () => false, sendMessage() {},
};
mod.default(pi);
await handlers.session_start({}, { cwd: process.env.PI_CWD });
const event = { systemPromptOptions: { sections: {} } };
await handlers.before_agent_start(event);
process.stdout.write(event.systemPromptOptions.sections.windows_environment ?? "");
`;

async function runStubbedScenario(stubSource, activeTools) {
	const dir = mkdtempSync(path.join(tmpdir(), "pi-ops-smoke-"));
	const stub = path.join(dir, "probe-stub.mjs");
	writeFileSync(stub, stubSource);
	const script = path.join(dir, "scenario.mjs");
	writeFileSync(script, SCENARIO_SCRIPT);
	return execFileSync(process.execPath, [script], {
		encoding: "utf8",
		env: {
			...process.env,
			PI_LOADER: pathToFileURL(repoPath("test", "_loader.mjs")).href,
			PI_STUB: stub,
			PI_INDEX: repoPath("src", "index.ts"),
			PI_ACTIVE: JSON.stringify(activeTools),
			PI_CWD: REPO_ROOT,
		},
	});
}

const baseFacts = {
	osVersion: "10.0.26200.0",
	arch: "x64",
	uiLocale: "zh-CN",
	ansiCodePage: "936",
	bashVersion: "5.3.5(1)-release",
	bashKind: "Cygwin bash",
	pwshVersion: "5.1.22621",
	pwshPath: "",
	tools: { git: "git version 2.55" },
	missing: ["make", "docker"],
	stubs: [],
	drives: ["C:"],
	wslDistros: [],
	home: "C:/Users/tester",
	cwdHint: "C:/dev/pi-ops",
	probedAt: "2020-01-01T00:00:00.000Z",
};
const FACTS_STUB = `export async function probeHost() { return ${JSON.stringify(baseFacts)}; }\nexport function formatFacts() { return "fmt"; }\n`;

// --- getFacts degraded fallback must satisfy HostFacts completely --------
// Regression: the catch fallback used to omit wslDistros, so formatFacts and
// buildWindowsPromptSection would throw TypeError. Stub probeHost to reject
// and assert the session still gets a full windows_environment section.
{
	const section = await runStubbedScenario(
		"export async function probeHost() { throw new Error('forced probe failure'); }\nexport function formatFacts() { return 'fmt'; }\n",
		["read", "bash", "edit", "write"],
	);
	assert.equal(typeof section, "string");
	assert.ok(section.length > 0, "degraded probe must still produce the windows environment section");
	assert.match(section, /This host is Windows/, "degraded section must render without TypeError");
	assert.match(section, /Shell mode: bash-only/, "degraded scenario runs with bash-only active tools");
}

// --- prompt section trims to the session's active shells (ShellMode) -----
// pwsh-only: bash guidance trimmed, real probed pwsh version, no timestamps.
{
	const section = await runStubbedScenario(FACTS_STUB, ["read", "powershell", "edit", "write"]);
	assert.match(section, /Shell mode: PowerShell-only/, "pwsh-only must declare the mode");
	assert.ok(!section.includes("Two shells are available"), "pwsh-only must not claim two shells");
	assert.ok(!section.includes("bash tool:"), "pwsh-only must omit the bash tool line");
	assert.ok(!section.includes("sed -i"), "pwsh-only must not suggest sed -i");
	assert.ok(!section.includes("cmd //c chcp 65001"), "pwsh-only must not suggest chcp 65001");
	assert.ok(!section.includes('cmd //c start ""'), "pwsh-only must not suggest cmd //c start");
	assert.ok(!section.includes("only exist on the bash side"), "pwsh-only must not reference bash-side tools");
	assert.ok(!section.includes("2020-01-01"), "prompt section must not embed a timestamp (KV prefix cache)");
	assert.ok(section.includes("5.1.22621"), `must use the probed pwsh version, got:\n${section}`);
	assert.ok(!section.includes("pwsh 7"), "must not hardcode pwsh 7");
}

// dual: both shells described.
{
	const section = await runStubbedScenario(FACTS_STUB, ["read", "bash", "powershell", "edit", "write"]);
	assert.match(section, /Two shells are available/, "dual must describe both shells");
	assert.match(section, /- `bash` = /, "dual must keep the bash line");
	assert.match(section, /- `powershell` = /, "dual must keep the powershell line");
}

// dual with an unavailable bash probe (WSL stub, no Git bash): the prompt must
// not claim POSIX coreutils work; it must state bash is unavailable.
{
	const unavailableFacts = JSON.stringify({ ...baseFacts, bashKind: "unavailable", bashVersion: "" });
	const section = await runStubbedScenario(
		`export async function probeHost() { return ${unavailableFacts}; }\nexport function formatFacts() { return "fmt"; }\n`,
		["read", "bash", "powershell", "edit", "write"],
	);
	assert.ok(!section.includes("POSIX coreutils"), "dual + unavailable bash must not claim POSIX coreutils");
	assert.match(section, /- `bash` = unavailable/, "dual must state bash is unavailable");
}

// bash-only: no powershell tool suggestion.
{
	const section = await runStubbedScenario(FACTS_STUB, ["read", "bash", "edit", "write"]);
	assert.match(section, /Shell mode: bash-only/, "bash-only must declare the mode");
	assert.ok(!section.includes("Use the `powershell` tool"), "bash-only must not route work to the powershell tool");
	assert.ok(!section.includes("powershell tool:"), "bash-only must omit the powershell tool line");
}

// formatFacts trims shell lines per mode without touching other content.
{
	const probe = await jiti.import(repoPath("src", "probe.ts"));
	const dual = probe.formatFacts(baseFacts);
	const pwshOnly = probe.formatFacts(baseFacts, "pwsh-only");
	const bashOnly = probe.formatFacts(baseFacts, "bash-only");
	assert.ok(dual.includes("bash tool:") && dual.includes("powershell tool:"), "default dual keeps both shell lines");
	assert.ok(!pwshOnly.includes("bash tool:") && pwshOnly.includes("powershell tool:"), "pwsh-only omits the bash line");
	assert.ok(bashOnly.includes("bash tool:") && !bashOnly.includes("powershell tool:"), "bash-only omits the powershell line");
	assert.ok(dual.includes("OS: Windows") && pwshOnly.includes("OS: Windows") && bashOnly.includes("OS: Windows"), "host facts survive every mode");
}

console.log(`smoke: ${tools.length} tools, ${commands.length} command, ${events.length} event handlers — OK`);
