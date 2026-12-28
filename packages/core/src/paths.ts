import { existsSync, realpathSync } from "node:fs"
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path"
import type { Environment, Resource, Target } from "./types.js"
import { problem } from "./problem.js"

export function expandPath(path: string, home: string): string {
	if (path.includes("\0")) throw problem("INVALID_PATH", "Invalid path")
	if (path === "~") return home
	if (path.startsWith("~/")) return join(home, path.slice(2))
	if (!isAbsolute(path)) throw problem("INVALID_PATH", "Expected an absolute path or ~/…: " + path)
	return normalize(path)
}
export function displayPath(path: string, home: string): string {
	const absolute = expandPath(path, home)
	return contains(home, absolute) ? join("~", relative(home, absolute)) : absolute
}
export function contains(parent: string, path: string) {
	const rel = relative(parent, path)
	return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)
}
export function physicalPath(path: string): string {
	let base = resolve(path)
	while (!existsSync(base) && dirname(base) !== base) base = dirname(base)
	return resolve(realpathSync.native(base), relative(base, path))
}

export type Claim = { resource: Resource; target: Target }

export function checkOwnership(
	claims: readonly Claim[],
	env: Environment,
	physical: boolean,
	reserved: readonly string[] = [],
) {
	const key = (path: string) => {
		const absolute = expandPath(path, env.home)
		const actual = physical ? physicalPath(absolute) : absolute
		return env.platform === "darwin" || env.platform === "win32"
			? actual.normalize("NFC").toLowerCase()
			: actual
	}
	const repo = key(env.repository)
	const protectedPaths = reserved.map(key)
	const owners = new Map<string, Claim[]>()
	const entries = claims.map((claim) => ({ claim, path: key(claim.target.path) }))
	for (const { claim, path } of entries) {
		const t = claim.target
		if (
			protectedPaths.some(
				(root) =>
					contains(root, path) ||
					(contains(path, root) && (t.kind === "file" || t.mode === "exclusive")),
			)
		) {
			throw problem(
				"RESERVED_TARGET",
				"Deployment overlaps Dote's local configuration, database or cache: " + t.path,
				{ id: claim.resource.id },
			)
		}
		if (
			contains(repo, path) ||
			(contains(path, repo) && (t.kind === "file" || t.mode === "exclusive"))
		) {
			throw problem("REPOSITORY_TARGET", "Deployment overlaps the configuration repository: " + t.path, {
				id: claim.resource.id,
			})
		}
		const same = owners.get(path) ?? []
		same.push(claim)
		owners.set(path, same)
	}
	for (const { claim, path } of entries) {
		for (let ancestor = path; ; ancestor = dirname(ancestor)) {
			for (const other of owners.get(ancestor) ?? []) {
				if (other === claim) continue
				if (other.resource === claim.resource && ancestor !== path && other.target.kind === "directory")
					continue
				if (
					other.target.kind === "directory" &&
					other.target.mode === "merge" &&
					(ancestor !== path || (claim.target.kind === "directory" && claim.target.mode === "merge"))
				)
					continue
				const ids = [other.resource.id, claim.resource.id]
				throw problem(
					"TARGET_CONFLICT",
					"Multiple writers for " + claim.target.path + ": " + ids.join(", "),
					{ ids, paths: [other.target.path, claim.target.path] },
				)
			}
			if (dirname(ancestor) === ancestor) break
		}
	}
}
