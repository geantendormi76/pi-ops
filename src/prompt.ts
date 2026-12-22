import { formatFacts, type HostFacts, type ShellMode } from "./probe.ts";

/**
 * The prompt section that keeps the model from emitting Linux commands on Windows.
 * Everything here is a hard fact about this host (probed at session start) plus the
 * command shapes that silently fail on it. The content must stay stable across
 * sessions (no timestamps) so the provider KV prefix cache keeps hitting; only the
 * shell-specific guidance is trimmed by `shellMode`.
 */
export function buildWindowsPromptSection(facts: HostFacts, shellMode: ShellMode = "dual"): string {
	const absent = new Set(facts.missing);
	const notes: string[] = [];
	const pwshLabel = facts.pwshVersion ? `pwsh ${facts.pwshVersion}` : "PowerShell";

	if (absent.has("python") || facts.stubs.includes("python")) {
		notes.push(
			"Python: `python`/`python3`/`pip` are Microsoft Store stubs that exit with \"Python was not found\"; there is no `py` launcher. Use `uv run <script>` / `uv pip install <pkg>` / `uv python install <ver>`.",
		);
	}
	if (absent.has("scoop") && absent.has("choco")) {
		notes.push("Package installs: only winget exists — `winget install --id <PackageId> -e --accept-source-agreements` (`winget search <name>` to find the id). No scoop/choco/brew/apt.");
	}
	if (shellMode === "bash-only") {
		// No `powershell` tool in this session: keep the advice bash-flavoured.
		notes.push("Windows-native work (services, registry, WMI/CIM, scheduled tasks, ACLs, .NET/COM, installers with Windows-style args) belongs in `sc.exe` / `schtasks` / `icacls` style commands, not bash POSIX tools.");
	} else if (facts.pwshVersion) {
		notes.push("Windows-native work (services, registry, WMI/CIM, scheduled tasks, ACLs, .NET/COM, installers with Windows-style args) belongs in the `powershell` tool, not bash.");
	}
	if (facts.ansiCodePage === "936") {
		notes.push(
			shellMode === "pwsh-only"
				? "Console code page is 936 (GBK); pwsh emits UTF-8 by default, so prefer it for any native .exe printing Chinese."
				: "Console code page is 936 (GBK): a native .exe printing Chinese decodes as mojibake in `bash`. Run it through `powershell` (pwsh emits UTF-8) or `cmd //c chcp 65001 >nul & ...`.",
		);
	}

	const modeLine =
		shellMode === "pwsh-only"
			? "Shell mode: PowerShell-only (`bash` tool is not active in this session)."
			: shellMode === "bash-only"
				? "Shell mode: bash-only (`powershell` tool is not active in this session)."
				: shellMode === "none"
					? "Shell mode: no shell tool is active in this session."
					: "Two shells are available — pick deliberately:";

	const bashUnavailable = facts.bashKind === "unavailable";

	const shellLines: string[] = [];
	if (shellMode !== "pwsh-only") {
		shellLines.push(
			bashUnavailable
				? "- `bash` = unavailable (no working Git bash on this host; the System32 WSL stub exits non-zero). Coreutils and `C:/x` path translation are NOT available — run shell work through the `powershell` tool."
				: `- \`bash\` = ${facts.bashKind}. POSIX coreutils (ls, grep, sed, awk, find, xargs) work; \`C:/dev/proj\` and \`/c/dev/proj\` both resolve.`,
		);
	}
	if (shellMode !== "bash-only") {
		shellLines.push(`- \`powershell\` = ${pwshLabel}. Native Windows tooling, cmdlets, and any command whose arguments differ from POSIX conventions.`);
	}

	const portability: string[] = [
		shellMode === "none"
			? "- Paths: forward slashes work. `$HOME` is a real directory; `/root`, `/usr/local`, `/home/<user>` are not. Quote paths containing spaces."
			: "- Paths: forward slashes (`C:/dev/pi-ops`) work in both shells. `$HOME` is a real directory; `/root`, `/usr/local`, `/home/<user>` are not. Quote paths containing spaces.",
		"- Temp files go to `$TEMP`, not `/tmp`, when another Windows program must read them.",
	];
	if (shellMode === "pwsh-only") {
		portability.push(
			"- PowerShell is not bash: env vars are `$env:NAME`; `ls -la` → `Get-ChildItem -Force`; `rm -rf` → `Remove-Item -Recurse -Force`; `2>/dev/null` → `2>$null`; `grep` → `Select-String`; `head`/`tail` → `Get-Content -TotalCount N` / `-Tail N`; open files with `Start-Process <path>`.",
		);
	} else if (shellMode === "bash-only") {
		portability.push(
			bashUnavailable
				? "- No working bash: coreutils are unavailable; use PowerShell-side or native Windows equivalents for file and search work."
				: "- POSIX coreutils (`ls`, `grep`, `sed`, `awk`, `find`, `xargs`) work; `sed -i 's/\\r$//' <file>` fixes CRLF scripts before running them.",
		);
	} else {
		portability.push(
			"- PowerShell is not bash: env vars are `$env:NAME`; `ls -la` → `Get-ChildItem -Force`; `rm -rf` → `Remove-Item -Recurse -Force`; `2>/dev/null` → `2>$null`; `grep`/`sed`/`awk` only exist on the bash side.",
			"- No `xdg-open`/`open`: `powershell` `Start-Process <path>`; bash `cmd //c start \"\" \"<path>\"`.",
			"- CRLF breaks `#!/usr/bin/env bash` scripts: `sed -i 's/\\r$//' <file>` before running them.",
		);
	}
	portability.push(
		"- `chmod`/`chown` barely matter: the git exec bit is `git update-index --chmod=+x <file>`.",
		"- Prefer the `win_env` tool over ad-hoc probing (`ver`, `uname`, `Get-ComputerInfo`), `read_many` over repeated `cat`, and `rg` (installed) over `find | xargs grep`.",
		"- Before retrying a failed command, read the error: if it is a missing tool, use the substitute above instead of re-running the same command with different quoting.",
	);
	if (shellMode === "dual") {
		portability.push("- Native Windows programs often need Windows-style arguments; prefer `powershell` over bash for them instead of escaping across the boundary.");
	}

	const guardLines = [
		"Commands that always fail here (a guard blocks them before they run and returns the fix):",
		"1. `sudo` — no elevation model. If a step truly needs admin, say so and stop retrying.",
		"2. `apt` `apt-get` `dpkg` `yum` `dnf` `pacman` `apk` `snap` `brew` — absent. Install with winget (see below).",
		shellMode === "bash-only"
			? "3. `systemctl` `journalctl` `service … start` — no systemd. Use `sc.exe query` or `sc.exe start <name>`; ask the user for a PowerShell step if one is truly needed."
			: "3. `systemctl` `journalctl` `service … start` — no systemd. Use `Get-Service`, `Start-Service`, `New-Service`, or `sc.exe`.",
		...notes.map((note, index) => `${index + 4}. ${note}`),
	];

	return [
		"This host is Windows, not Linux. The facts below were probed, not assumed:",
		"",
		formatFacts(facts, shellMode),
		"",
		modeLine,
		...shellLines,
		facts.wslDistros.length
			? `- WSL is installed (${facts.wslDistros.join(", ")}): \`wsl -e bash -lc '<cmd>'\` is real Linux with apt/pip, but it is a separate filesystem (/mnt/c/...) — use it only when a Linux-only tool is genuinely required, never for ordinary file or build work.`
			: "- WSL is installed but has no distro: `wsl <cmd>` cannot give you apt, so do not try it.",
		"",
		...guardLines,
		"",
		"Portability rules:",
		...portability,
	].join("\n");
}