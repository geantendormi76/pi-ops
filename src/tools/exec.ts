import { execFile } from "node:child_process";

export interface ExecResult {
	stdout: string;
	stderr: string;
	code: number;
	/** True when the caller's AbortSignal cut the process short. */
	aborted?: boolean;
}

/**
 * Run a binary with argv (never a shell string), UTF-8 output, bounded buffer.
 * Resolves instead of rejecting so callers can fall back to another backend.
 * An aborted signal also resolves (code 130, `aborted: true`) rather than rejecting.
 */
export function execFileText(cmd: string, args: string[], timeout = 30_000, signal?: AbortSignal): Promise<ExecResult> {
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve({ stdout: "", stderr: "aborted", code: 130, aborted: true });
			return;
		}
		execFile(cmd, args, { timeout, signal, windowsHide: true, encoding: "utf8", maxBuffer: 32 << 20 }, (error, stdout, stderr) => {
			const err = error as { code?: unknown; name?: string } | null;
			if (err && (err.name === "AbortError" || err.code === "ABORT_ERR")) {
				resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") || "aborted", code: 130, aborted: true });
				return;
			}
			const code = typeof err?.code === "number" ? err.code : err ? 1 : 0;
			resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), code });
		});
	});
}

export async function commandExists(cmd: string): Promise<boolean> {
	const result = await execFileText(process.platform === "win32" ? "where.exe" : "which", [cmd], 10_000);
	return result.code === 0 && Boolean(result.stdout.trim());
}
