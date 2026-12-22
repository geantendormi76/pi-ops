import type { HostFacts } from "./probe.ts";

export type GuardDecision = { kind: "allow" } | { kind: "rewrite"; command: string; note: string } | { kind: "block"; reason: string };

/** Which shells the session actually has active; drives which substitutes the guard may suggest. */
export interface GuardOptions {
	hasBash?: boolean;
	hasPowerShell?: boolean;
}

const ALLOW: GuardDecision = { kind: "allow" };

const PKG_MANAGERS = new Set(["apt", "apt-get", "aptitude", "apt-cache", "dpkg", "yum", "dnf", "pacman", "zypper", "apk", "brew", "snap"]);
const SERVICE_TOOLS = new Set(["systemctl", "journalctl", "service", "update-rc.d", "rc-service", "systemd-analyze", "loginctl"]);
const PYTHON_TOOLS = new Set(["python", "python3", "pip", "pip3", "poetry", "pyenv", "virtualenv", "conda", "py"]);
const OPENERS = new Set(["xdg-open", "gnome-open", "kde-open", "open", "gio"]);
const PATH_CONSUMERS = new Set(["cd", "ls", "cat", "cp", "mv", "rm", "mkdir", "tar", "unzip", "git", "node", "npm", "npx", "code", "notepad", "uv", "rg"]);
const PS_PATH_CONSUMERS = new Set(["set-location", "sl", "get-childitem", "gc", "copy-item", "ci", "move-item", "mi", "remove-item", "ri", "new-item", "ni"]);
const WRAPPERS = new Set(["sudo", "command", "env", "nohup", "time", "exec", "builtin", "&"]);

/** Split a shell command line into simple commands, respecting quotes. */
export function splitSegments(command: string): string[] {
	const out: string[] = [];
	let buf = "";
	let quote: string | null = null;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (quote) {
			buf += ch;
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			buf += ch;
			continue;
		}
		if (ch === "\\") {
			buf += ch + (command[i + 1] ?? "");
			i++;
			continue;
		}
		if (";&|\n()".includes(ch)) {
			out.push(buf);
			buf = "";
			continue;
		}
		buf += ch;
	}
	out.push(buf);
	return out.map((segment) => segment.trim()).filter(Boolean);
}

/** Strip env assignments and wrappers; return the command word and the argument text. */
export function commandWord(segment: string): { word: string; args: string } {
	let rest = segment.trim();
	for (let guard = 0; guard < 8; guard++) {
		const assignment = rest.match(/^([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S*)\s*/);
		if (assignment) {
			rest = rest.slice(assignment[0].length);
			continue;
		}
		const first = rest.match(/^([A-Za-z_.\\/&][^\s]*)\s*/);
		if (first && WRAPPERS.has(first[1])) {
			rest = rest.slice(first[0].length);
			continue;
		}
		break;
	}
	const match = rest.match(/^([^\s;|&]+)\s*([\s\S]*)$/);
	if (!match) return { word: "", args: "" };
	return { word: match[1], args: match[2] ?? "" };
}

function baseName(word: string): string {
	return word.replace(/\\/g, "/").split("/").pop() ?? word;
}

function isAbsent(facts: HostFacts, name: string): boolean {
	return !facts.tools[name] && facts.missing.includes(name);
}

/**
 * Host-fact rules shared by inspectBash and inspectPowerShell: the same absent-tool,
 * stub, POSIX-path and toolchain intercepts regardless of which shell runs them.
 * Pure: no I/O, no side effects. `shell` only changes which substitute is suggested.
 */
function checkHostRules(command: string, facts: HostFacts, shell: "bash" | "ps", opts: GuardOptions): GuardDecision {
	const hasPowerShell = opts.hasPowerShell !== false;

	for (const segment of splitSegments(command)) {
		const { word, args } = commandWord(segment);
		if (!word) continue;
		const cmd = baseName(word).toLowerCase();
		if (!cmd) continue;
		if (cmd === "sudo") continue;

		if (PKG_MANAGERS.has(cmd)) {
			return {
				kind: "block",
				reason:
					`\`${cmd}\` does not exist on this Windows host. ` +
					`Install software with winget: \`winget search <name>\` then \`winget install --id <PackageId> -e --accept-source-agreements\`. ` +
					`Python packages: \`uv pip install <pkg>\`. Node: \`npm i -g <pkg>\`. Already on PATH: rg, fd, jq, curl, git, gh, uv.`,
			};
		}

		if (SERVICE_TOOLS.has(cmd)) {
			const substitutes = hasPowerShell
				? "Use the `powershell` tool instead: `Get-Service <name>`, `Start-Service <name>`, `Stop-Service <name>`, `Get-Service | Where-Object Status -eq Running`, or `sc.exe query`."
				: "No systemd on Windows. Use `sc.exe query` or `sc.exe start <name>`.";
			return { kind: "block", reason: `No systemd on Windows (\`${cmd}\` is unavailable). ${substitutes}` };
		}

		if (PYTHON_TOOLS.has(cmd)) {
			const broken = facts.stubs.includes("python") || facts.stubs.includes("python3") || isAbsent(facts, "python");
			if (broken) {
				return {
					kind: "block",
					reason:
						`\`${cmd}\` is a Microsoft Store stub on this host (it exits with "Python was not found"), and there is no \`py\` launcher. ` +
						`Use uv instead: \`uv run script.py\`, \`uv run --with <pkg> python -c "..."\`, \`uv pip install <pkg>\`, \`uv venv .venv\`, \`uv python install 3.12\`.`,
				};
			}
		}

		if (OPENERS.has(cmd) && args.trim()) {
			const target = args.trim();
			const replacement = shell === "bash" ? `cmd //c start "" ${target}` : `Start-Process ${target}`;
			return { kind: "rewrite", command: command.replace(segment, replacement), note: `${cmd} rewritten to ${replacement} (Windows has no ${cmd}).` };
		}

		if (cmd === "touch" || cmd === "whereis") {
			const substitute = shell === "bash" ? "`printf '' > <path>`" : "`New-Item -ItemType File <path>`";
			return { kind: "block", reason: `\`${cmd}\` is not available. Use ${substitute}.` };
		}

		if ((cmd === "make" || cmd === "gcc" || cmd === "g++" || cmd === "cmake") && isAbsent(facts, "make")) {
			return {
				kind: "block",
				reason: `No C/C++ toolchain on PATH (\`${cmd}\` absent). Prefer a Node/Python scripted step, or install one with winget. Do not retry the same command.`,
			};
		}

		if ((cmd === "docker" || cmd === "podman" || cmd === "kubectl") && isAbsent(facts, "docker")) {
			return {
				kind: "block",
				reason: `\`${cmd}\` is not installed on this host. Skip container steps, or install with \`winget install --id Docker.DockerDesktop -e\` and say that a restart/login is required.`,
			};
		}

		const pathConsumers = shell === "ps" ? new Set([...PATH_CONSUMERS, ...PS_PATH_CONSUMERS]) : PATH_CONSUMERS;
		if (pathConsumers.has(cmd)) {
			const posixPath = args.match(/(^|\s)(\/home\/[A-Za-z0-9_.-]+|\/root|\/usr\/local\/[a-z]*)\b/);
			if (posixPath) {
				return {
					kind: "block",
					reason:
						`\`${posixPath[2]}\` does not exist on Windows. The user's home is \`${facts.home}\` (${shell === "bash" ? "bash: `$HOME`" : "PowerShell: `$env:USERPROFILE`"}), ` +
						`project root is \`${facts.cwdHint}\`, temp is \`$TEMP\`. Use those paths and retry once.`,
				};
			}
		}
	}

	return ALLOW;
}

/** Inspect a bash command against this host's facts. Pure: no I/O, no side effects. */
export function inspectBash(command: string, facts: HostFacts, opts: GuardOptions = {}): GuardDecision {
	if (!command.trim()) return ALLOW;
	// `sudo` is meaningless here: drop it and let the rest of the rules judge the command.
	const stripped = command.replace(/(^|[;&|\n]\s*)sudo(\s+-[A-Za-z-]+)*\s+/g, "$1");
	const sudoNote = stripped === command ? "" : "sudo removed: this host has no elevation model; bash runs as the current user.";

	const decision = checkHostRules(stripped, facts, "bash", opts);
	if (decision.kind !== "allow") {
		if (decision.kind === "rewrite" && sudoNote) decision.note = `${sudoNote} ${decision.note}`;
		return decision;
	}
	if (sudoNote) return { kind: "rewrite", command: stripped, note: sudoNote };
	return ALLOW;
}

/** Inspect a PowerShell command: catch bash habits that PowerShell rejects. */
export function inspectPowerShell(command: string, facts: HostFacts, opts: GuardOptions = {}): GuardDecision {
	if (!command.trim()) return ALLOW;
	const hasBash = opts.hasBash !== false;

	// `sudo` is meaningless here too: strip it, note it, then judge what remains.
	const stripped = command.replace(/(^|[;&|\n]\s*)sudo(\s+-[A-Za-z-]+)*\s+/g, "$1");
	const sudoNote = stripped === command ? "" : "sudo removed: this host has no elevation model; the command runs as the current user.";

	for (const segment of splitSegments(stripped)) {
		const { word, args } = commandWord(segment);
		const cmd = baseName(word).toLowerCase();
		if (!cmd) continue;

		if ((cmd === "ls" || cmd === "dir" || cmd === "ll") && /\s-[a-zA-Z]*[lahr][a-zA-Z]*\b/.test(segment)) {
			return {
				kind: "block",
				reason: `PowerShell has no \`ls -la\`. Use \`Get-ChildItem -Force\` (recurse: \`-Recurse\`; sizes: \`| Format-Table Name,Length\`).`,
			};
		}

		if ((cmd === "rm" || cmd === "del" || cmd === "rmdir") && /-(rf|fr|Rf|fR|r\s+-f)\b/.test(segment)) {
			return {
				kind: "block",
				reason: `PowerShell has no \`rm -rf\`. Use \`Remove-Item -Recurse -Force <path>\` (confirm the path first).`,
			};
		}

		if (cmd === "export") {
			return {
				kind: "block",
				reason: `\`export\` is bash. In PowerShell: \`$env:NAME = "value"\` (session only).`,
			};
		}

		if (cmd === "which") {
			return { kind: "block", reason: `Use \`Get-Command <name>\` in PowerShell (\`where.exe <name>\` also works).` };
		}

		if (cmd === "grep" || cmd === "sed" || cmd === "awk" || cmd === "cut" || cmd === "tr" || cmd === "head" || cmd === "tail" || cmd === "wc" || cmd === "xargs") {
			const reason = hasBash
				? `\`${cmd}\` is a Unix tool, not a cmdlet. Either run it with the \`bash\` tool, or use PowerShell natives: ` +
					`Select-String (grep), Get-Content -TotalCount N / -Tail N (head/tail), -replace (sed), Measure-Object -Line -Word -Character (wc).`
				: `\`${cmd}\` is a Unix tool, not a cmdlet. Use PowerShell natives instead: ` +
					`Select-String (grep), Get-Content -TotalCount N / -Tail N (head/tail), -replace (sed), Measure-Object -Line -Word -Character (wc).`;
			return { kind: "block", reason };
		}

		if (cmd === "uname" || cmd === "chmod" || cmd === "chown") {
			return {
				kind: "block",
				reason: `\`${cmd}\` does not exist in PowerShell. Host info: \`Get-CimInstance Win32_OperatingSystem\`; permissions: \`icacls\`. For the git exec bit: \`git update-index --chmod=+x <file>\`.`,
			};
		}

		if (/\/dev\/null/.test(segment)) {
			return { kind: "block", reason: `No \`/dev/null\` in PowerShell. Redirect instead: \`2>$null\` or \`> $null\`.` };
		}

		if (/\$[A-Z_][A-Z0-9_]{1,}\b/.test(args) && !/\$env:|\$PSVersionTable|\$PSScriptRoot|\$PWD\b|\$HOME\b/.test(segment)) {
			const name = args.match(/\$([A-Z_][A-Z0-9_]{1,})\b/);
			return {
				kind: "block",
				reason: `\`$${name?.[1] ?? "VAR"}\` is not a PowerShell variable. Environment variables are \`$env:${name?.[1] ?? "NAME"}\` (bash-style exports do not carry over).`,
			};
		}
	}

	const hostDecision = checkHostRules(stripped, facts, "ps", opts);
	if (hostDecision.kind !== "allow") {
		if (hostDecision.kind === "rewrite" && sudoNote) hostDecision.note = `${sudoNote} ${hostDecision.note}`;
		return hostDecision;
	}
	if (sudoNote) return { kind: "rewrite", command: stripped, note: sudoNote };
	return ALLOW;
}

/** Detects whether a command mutates anything (used to decide if a note should be surfaced). */
export function describeDecision(decision: GuardDecision): string | undefined {
	if (decision.kind === "rewrite") return decision.note;
	if (decision.kind === "block") return decision.reason;
	return undefined;
}