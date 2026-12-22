// Shared test loader: resolves jiti/typebox without hardcoding machine paths.
// Resolution order: env vars (PI_JITI_PATH / PI_TYPEBOX_PATH) -> standard
// module resolution -> newest ~/.pi/agent/install/releases/<ver> copy.
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";

/** Absolute repo root, derived from this file's own location. */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const FIXTURES_DIR = path.join(REPO_ROOT, "test", "fixtures");

/** Safe absolute filesystem path inside the repo (Windows-friendly). */
export function repoPath(...parts) {
	return path.join(REPO_ROOT, ...parts);
}

/** file:// URL of a repo-relative path, for jiti.import(). */
export function repoUrl(relPath) {
	return pathToFileURL(repoPath(relPath)).href;
}

function envOverride(name) {
	const value = process.env[name];
	if (!value) return undefined;
	if (!fs.existsSync(value)) {
		throw new Error(`[pi-ops test] ${name} points to a missing file: ${value}`);
	}
	return value;
}

/** Try standard require.resolve for a module name, relative to metaUrl. */
function tryResolve(metaUrl, id) {
	try {
		return createRequire(metaUrl).resolve(id);
	} catch {
		return undefined;
	}
}

/** Compare semantic-ish version strings; higher sorts first. */
function compareVersionsDesc(a, b) {
	const pa = a.split(".").map((part) => Number.parseInt(part, 10) || 0);
	const pb = b.split(".").map((part) => Number.parseInt(part, 10) || 0);
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

/**
 * Find an installed module file under ~/.pi/agent/install/releases/<ver>.
 * `candidates` lists entry files to accept; `current` is a valid alias dir.
 */
function findInReleases(metaUrl, candidates) {
	const releasesDir = path.join(os.homedir(), ".pi", "agent", "install", "releases");
	if (!fs.existsSync(releasesDir)) return undefined;

	const dirs = [];
	if (fs.existsSync(path.join(releasesDir, "current"))) dirs.push("current");
	for (const entry of fs.readdirSync(releasesDir, { withFileTypes: true })) {
		if (entry.isDirectory() && entry.name !== "current") dirs.push(entry.name);
	}
	dirs.sort((a, b) => compareVersionsDesc(a, b));

	for (const dir of dirs) {
		for (const rel of candidates) {
			const candidate = path.join(releasesDir, dir, ...rel.split("/"));
			if (fs.existsSync(candidate)) return candidate;
		}
	}
	return undefined;
}

/** Resolve one dependency: env override first, then require.resolve, then releases scan. */
function resolveDep(metaUrl, id, envVar, candidates, hint) {
	const fromEnv = envOverride(envVar);
	if (fromEnv) return fromEnv;
	const resolved = tryResolve(metaUrl, id);
	if (resolved) return resolved;
	const found = findInReleases(metaUrl, candidates);
	if (found) return found;
	throw new Error(
		`[pi-ops test] cannot locate "${id}". Set ${envVar} to the module file path, or install it so standard resolution works. ${hint ?? ""}`.trim(),
	);
}

/**
 * Create a jiti instance wired with a typebox alias, resolving both safely.
 * `extraAlias` lets a test override additional module ids (e.g. stub a src module).
 */
export async function createPiJiti(metaUrl, extraAlias = {}) {
	const { createJiti } = await import(pathToFileURL(resolveDep(metaUrl, "jiti/lib/jiti.mjs", "PI_JITI_PATH", ["node_modules/jiti/lib/jiti.mjs"])).href);
	const typeboxPath = resolveDep(metaUrl, "typebox/build/index.mjs", "PI_TYPEBOX_PATH", ["node_modules/typebox/build/index.mjs"]);
	return createJiti(metaUrl, { alias: { typebox: typeboxPath, ...extraAlias } });
}