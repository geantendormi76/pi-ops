// Smoke test: load the real extension entry point and verify what it registers.
// Run: node test/smoke.test.mjs
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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

// --- getFacts degraded fallback must satisfy HostFacts completely --------
// Regression: the catch fallback used to omit wslDistros, so formatFacts and
// buildWindowsPromptSection would throw TypeError. Stub probeHost to reject
// and assert the session still gets a full windows_environment section.
{
	const dir = mkdtempSync(path.join(tmpdir(), "pi-ops-smoke-"));
	const stub = path.join(dir, "probe-stub.mjs");
	writeFileSync(stub, "export async function probeHost() { throw new Error('forced probe failure'); }\nexport function formatFacts() { return 'fmt'; }\n");
	const failingJiti = await createPiJiti(import.meta.url, { "./probe.ts": stub });
	const failingMod = await failingJiti.import(repoPath("src", "index.ts"));

	const handlers = {};
	const stubPi = {
		registerTool() {}, registerCommand() {}, registerFlag() {}, registerShortcut() {},
		on: (name, fn) => (handlers[name] = fn),
		getAllTools: () => [], getActiveTools: () => [], setActiveTools() {},
		getFlag: () => false, sendMessage() {},
	};
	failingMod.default(stubPi);

	await handlers.session_start({}, { cwd: REPO_ROOT });
	const event = { systemPromptOptions: { sections: {} } };
	await handlers.before_agent_start(event);
	const section = event.systemPromptOptions.sections.windows_environment;
	assert.equal(typeof section, "string", "degraded probe must still produce the windows environment section");
	assert.match(section, /This host is Windows/, "degraded section must render without TypeError");
}

console.log(`smoke: ${tools.length} tools, ${commands.length} command, ${events.length} event handlers — OK`);
