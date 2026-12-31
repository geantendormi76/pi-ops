// Guard regression tests. Run: node test/guard.test.mjs
import assert from "node:assert/strict";
import os from "node:os";
import { createPiJiti, REPO_ROOT, repoPath } from "./_loader.mjs";

const jiti = await createPiJiti(import.meta.url);
const { inspectBash, inspectPowerShell, splitSegments, commandWord } = await jiti.import(repoPath("src", "guard.ts"));

// Host facts are machine-specific; derive them instead of hardcoding.
const homePosix = os.homedir().replace(/\\/g, "/");
const repoPosix = REPO_ROOT.replace(/\\/g, "/");

const facts = {
	osVersion: "10.0.26200.0",
	arch: "x64",
	uiLocale: "zh-CN",
	ansiCodePage: "936",
	bashVersion: "5.3.5(1)-release",
	bashKind: "Cygwin bash",
	pwshVersion: "7.6.7",
	pwshPath: "C:/Program Files/PowerShell/7/pwsh.exe",
	tools: { git: "git version 2.55", node: "v24.20.0", rg: "ripgrep 15.2.0", uv: "uv 0.13.1", winget: "v1.29", npm: "11.19.0", fd: "fd 10" },
	missing: ["python", "py", "make", "docker", "scoop", "choco", "pip", "python3"],
	stubs: ["python", "python3"],
	drives: ["C:", "D:"],
	home: homePosix,
	cwdHint: repoPosix,
	probedAt: new Date().toISOString(),
};

const cases = [
	// [label, kind, command, expected kind, expected substring]
	["sudo stripped", "bash", "sudo ls /c/dev", "rewrite", "ls /c/dev"],
	["apt blocked", "bash", "sudo apt-get install -y jq", "block", "winget"],
	["brew blocked", "bash", "brew install ripgrep", "block", "winget"],
	["systemctl blocked", "bash", "systemctl restart nginx", "block", "Get-Service"],
	["python stub blocked", "bash", "python3 -m http.server 8000", "block", "uv run"],
	["python after pipe blocked", "bash", "cat x | python -c 'print(1)'", "block", "uv run"],
	["pip blocked", "bash", "pip install requests", "block", "uv pip install"],
	["xdg-open rewritten", "bash", "xdg-open report.html", "rewrite", 'cmd //c start "" report.html'],
	["posix home blocked", "bash", "cd /home/zhz/project && ls", "block", homePosix],
	["make blocked", "bash", "make build", "block", "toolchain"],
	["docker blocked", "bash", "docker compose up", "block", "Docker"],
	["normal command allowed", "bash", `cd ${repoPosix} && node --version`, "allow", ""],
	["rg allowed", "bash", "rg -n 'apt-get' src/", "allow", ""],
	["git allowed", "bash", "git status --short", "allow", ""],
	["uv allowed", "bash", "uv run script.py", "allow", ""],
	["echo apt allowed", "bash", "echo 'apt-get is unavailable'", "allow", ""],
	["powershell ls -la blocked", "ps", "ls -la", "block", "Get-ChildItem -Force"],
	["powershell rm -rf blocked", "ps", "rm -rf node_modules", "block", "Remove-Item -Recurse -Force"],
	["powershell export blocked", "ps", "export PATH=/x:$PATH", "block", "$env:"],
	["powershell bash grep blocked", "ps", "ls | grep foo", "block", "Select-String"],
	["powershell dev null blocked", "ps", "node app.js 2>/dev/null", "block", "$null"],
	["powershell env var blocked", "ps", "echo $HOME_PATH", "block", "$env:"],
	["powershell native allowed", "ps", "Get-ChildItem -Force", "allow", ""],
	["powershell env allowed", "ps", "$env:PATH", "allow", ""],
	// PowerShell parity for the bash host-fact rules.
	["ps apt blocked", "ps", "apt-get install jq", "block", "winget"],
	["ps sudo apt blocked", "ps", "sudo apt-get install jq", "block", "winget"],
	["ps sudo stripped", "ps", "sudo Get-ChildItem", "rewrite", "Get-ChildItem"],
	["ps systemctl blocked", "ps", "systemctl restart nginx", "block", "Get-Service"],
	["ps python stub blocked", "ps", "python3 -m http.server 8000", "block", "uv run"],
	["ps xdg-open rewritten", "ps", "xdg-open report.html", "rewrite", "Start-Process report.html"],
	["ps posix home blocked", "ps", "Set-Location /home/test/proj", "block", homePosix],
	["ps make blocked", "ps", "make build", "block", "toolchain"],
	["ps docker blocked", "ps", "docker ps", "block", "Docker"],
	// Phase 2: lexer-based $VAR rules (no false blocks on quotes/builtins/assignments).
	["ps single-quoted var allowed", "ps", "Write-Output '$FOO'", "allow", ""],
	["ps single-quoted regex allowed", "ps", "'foo$BAR'", "allow", ""],
	["ps assigned var allowed", "ps", "$MAX_RETRIES = 3; Write-Output $MAX_RETRIES", "allow", ""],
	["ps builtin LASTEXITCODE allowed", "ps", "if ($LASTEXITCODE -ne 0) { exit 1 }", "allow", ""],
	["ps builtin PID allowed", "ps", "Write-Output $PID", "allow", ""],
	["ps builtin IsWindows allowed", "ps", "if ($IsWindows) { Write-Host ok }", "allow", ""],
	["ps pipeline automatic var allowed", "ps", "@(0,1,2) | Where-Object { $_ -eq 0 }", "allow", ""],
	["ps pipeline automatic var property allowed", "ps", "Get-ChildItem | ForEach-Object { $_.Name }", "allow", ""],
	["ps pipeline PSItem allowed", "ps", "@(0,1,2) | Where-Object { $PSItem -eq 0 }", "allow", ""],
	["ps double-quoted undefined var blocked", "ps", 'Write-Output "$FOO_BAR"', "block", "$env:FOO_BAR"],
	["ps here-string allowed", "ps", "$text = @'\napt-get install jq\nrm -rf /\n'@", "allow", ""],
	["ps line comment allowed", "ps", "# apt-get install jq", "allow", ""],
	["ps block comment allowed", "ps", "<# systemctl restart x #>", "allow", ""],
	["ps scriptblock lookup allowed", "ps", "Get-ChildItem | ForEach-Object { Select-String foo }", "allow", ""],
	["ps scriptblock apt blocked", "ps", "{ apt-get install jq }", "block", "winget"],
	// Phase 2: Windows-native irreversible-command layer.
	["ps remove drive root blocked", "ps", "Remove-Item -Recurse -Force C:\\", "block", "PI_OPS_ALLOW_DESTRUCTIVE"],
	["ps remove home blocked", "ps", "Remove-Item -Recurse -Force $HOME", "block", "PI_OPS_ALLOW_DESTRUCTIVE"],
	["ps remove cwd blocked", "ps", "Remove-Item -Recurse -Force .", "block", "PI_OPS_ALLOW_DESTRUCTIVE"],
	["ps remove git blocked", "ps", "Remove-Item -Recurse -Force .git", "block", "PI_OPS_ALLOW_DESTRUCTIVE"],
	["ps remove dist allowed", "ps", "Remove-Item -Recurse -Force ./dist", "allow", ""],
	["ps remove node_modules allowed", "ps", "Remove-Item -Recurse -Force node_modules", "allow", ""],
	["ps remove subpath allowed", "ps", "Remove-Item -Recurse -Force C:\\temp\\build", "allow", ""],
	["ps format-volume blocked", "ps", "Format-Volume -DriveLetter C", "block", "PI_OPS_ALLOW_DESTRUCTIVE"],
	["ps vssadmin blocked", "ps", "vssadmin delete shadows /all", "block", "PI_OPS_ALLOW_DESTRUCTIVE"],
	["ps diskpart blocked", "ps", "diskpart", "block", "PI_OPS_ALLOW_DESTRUCTIVE"],
	["ps git reset hard blocked", "ps", "git reset --hard HEAD~1", "block", "PI_OPS_ALLOW_DESTRUCTIVE"],
	["ps git clean blocked", "ps", "git clean -fdx", "block", "PI_OPS_ALLOW_DESTRUCTIVE"],
	["ps git push force blocked", "ps", "git push --force origin main", "block", "PI_OPS_ALLOW_DESTRUCTIVE"],
	["ps git force-with-lease allowed", "ps", "git push --force-with-lease origin feat", "allow", ""],
	["ps git reset soft allowed", "ps", "git reset --soft HEAD~1", "allow", ""],
	["ps destructive bypass", "ps", "git reset --hard HEAD~1", "allow", "", { allowDestructive: true }],
];

let failed = 0;
for (const [label, shell, command, expectedKind, expectedSubstring, opts] of cases) {
	const decision = shell === "ps" ? inspectPowerShell(command, facts, opts) : inspectBash(command, facts, opts);
	const kindOk = decision.kind === expectedKind;
	const sub = expectedKind === "block" ? decision.reason : expectedKind === "rewrite" ? decision.command : "";
	const subOk = !expectedSubstring || String(sub).includes(expectedSubstring);
	if (!kindOk || !subOk) {
		failed++;
		console.error(`FAIL ${label}: expected ${expectedKind}/${expectedSubstring}, got ${decision.kind} :: ${JSON.stringify(decision)}`);
	}
}

// Bashless session: the Unix-tool block must not suggest the `bash` tool.
{
	const decision = inspectPowerShell("ls | grep foo", facts, { hasBash: false });
	if (decision.kind !== "block" || !decision.reason.includes("Select-String") || decision.reason.includes("bash")) {
		failed++;
		console.error(`FAIL no-bash grep hint: ${JSON.stringify(decision)}`);
	}
}

// Segment splitting must not cut inside quotes.
const segments = splitSegments(`echo "a && b" && rg -n "x|y" src`);
if (segments.length !== 2) {
	failed++;
	console.error(`FAIL splitSegments: ${JSON.stringify(segments)}`);
}
const { word } = commandWord(`FOO=1 BAR="x y" sudo env git status`);
if (word !== "git") {
	failed++;
	console.error(`FAIL commandWord: ${word}`);
}

// --- lexer unit checks ----------------------------------------------------
let extraChecks = 0;
{
	extraChecks += 2;
	const { lexPowerShell } = await jiti.import(repoPath("src", "guard-ps-lexer.ts"));
	const lex = lexPowerShell("$MAX_RETRIES = 3; Write-Output $MAX_RETRIES");
	assert.equal(lex.segments.length, 2, `expected 2 segments, got ${lex.segments.length}`);
	assert.ok(lex.assignedVars.has("MAX_RETRIES"), "assignments must be collected uppercased");
	assert.deepEqual(lex.segments[1].assignedVars, ["MAX_RETRIES"], "later segments must see prior assignments");
	const quoted = lexPowerShell(`Write-Output '$FOO' # $COMMENTED`);
	assert.ok(
		!quoted.segments.some((segment) => segment.expandableText.includes("$FOO")),
		"single-quoted text must not be expandable",
	);
	assert.ok(
		!quoted.segments.some((segment) => segment.expandableText.includes("$COMMENTED")),
		"comments must not be expandable",
	);
}

console.log(failed === 0 ? `PASS all ${cases.length + 3 + extraChecks} guard checks` : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
