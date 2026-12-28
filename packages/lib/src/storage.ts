import { isUtf8 } from "node:buffer"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs"
import { dirname, relative, sep } from "node:path"
import writeAtomic from "write-file-atomic"
import { structuredPatch, formatPatch } from "diff"
import { problem, physicalPath, contains } from "@dote/core"

export type FileSnapshot = { bytes: Buffer; mode: number; hash: string }
export type Permission = number | string

export function permission(value: Permission | undefined): number | undefined {
	if (value === undefined) return
	if (typeof value === "string" && /^0?[0-7]{3}$/.test(value)) value = parseInt(value, 8)
	if (typeof value === "number" && Number.isInteger(value) && value >= 0o400 && value <= 0o777)
		return value
	throw problem("INVALID_MODE", 'Use owner-readable octal permission bits such as 0o600 or "0600"')
}
export function digest(contents: Buffer | string) {
	return createHash("sha256").update(contents).digest("hex")
}
export function readFile(path: string): FileSnapshot | undefined {
	const stat = lstatSync(path, { throwIfNoEntry: false })
	if (!stat) return
	if (!stat.isFile()) throw problem("WRONG_TYPE", "Expected a regular file at " + path)
	const bytes = readFileSync(path)
	return { bytes, hash: digest(bytes), mode: stat.mode & 0o777 }
}
export function assertResolved(path: string, repo: string) {
	if (existsSync(repo + "/.git") && contains(repo, path)) {
		let unresolved
		try {
			unresolved = execFileSync(
				"git",
				["--literal-pathspecs", "ls-files", "--unmerged", "-z", "--", relative(repo, path) || "."],
				{ cwd: repo, stdio: ["ignore", "pipe", "pipe"] },
			)
		} catch {
			throw problem("GIT_STATUS", "Cannot check Git conflicts for " + path)
		}
		if (unresolved.length) throw problem("GIT_CONFLICT", "Resolve the Git conflict in " + path)
	}
}
export function assertCapturePath(repo: string, path: string) {
	const root = physicalPath(repo)
	const target = physicalPath(path)
	const local = relative(root, target).normalize("NFC").toLowerCase()
	if (
		!contains(root, target) ||
		!local ||
		local.split(sep).some((segment) => [".git", "node_modules"].includes(segment)) ||
		["dote.files.json", "dote.ts", "package.json", "tsconfig.json"].includes(local)
	) {
		throw problem(
			"INVALID_SOURCE",
			"Expected an ordinary source file inside the repository, outside metadata and dependencies: " +
				path,
		)
	}
}
export function sourceFile(path: string, repo: string) {
	assertResolved(path, repo)
	return readFile(path)
}

export function recheckFile(path: string, old: FileSnapshot | undefined, repo?: string) {
	const real = physicalPath(path)
	return () => {
		if (repo) assertResolved(path, repo)
		const now = readFile(path)
		if (old?.hash !== now?.hash || old?.mode !== now?.mode || physicalPath(path) !== real)
			throw problem("STALE_PLAN", path + " changed after planning. Preview again")
	}
}

export function saveFile(
	path: string,
	before: FileSnapshot | undefined,
	contents: Buffer,
	mode?: number,
) {
	const wanted = mode ?? before?.mode ?? 0o600
	if (!before || !before.bytes.equals(contents)) {
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
		writeAtomic.sync(path, contents, { mode: wanted })
	} else if (wanted !== before.mode) {
		chmodSync(path, wanted)
	}
	const actual = readFile(path)
	if (!actual?.bytes.equals(contents) || actual.mode !== wanted)
		throw problem("VERIFICATION_FAILED", "File verification failed at " + path)
}

export function filePreview(label: string, from: Buffer | undefined, to: Buffer, sensitive: boolean) {
	if (from?.equals(to)) return { lines: { additions: 0, deletions: 0 }, diff: undefined }
	if (sensitive) return { diff: "[sensitive content changed]", lines: { unavailable: "sensitive" } }
	const before = from ?? Buffer.alloc(0)
	if (before.length + to.length > 512 * 1024)
		return { diff: "[binary or large file changed]", lines: { unavailable: "large" } }
	if (!isUtf8(before) || !isUtf8(to) || before.includes(0) || to.includes(0)) {
		return { diff: "[binary or large file changed]", lines: { unavailable: "binary" } }
	}
	const patch = structuredPatch("a/" + label, "b/" + label, before.toString(), to.toString(), "", "", {
		context: 3,
		timeout: 500,
	})
	if (!patch) return { diff: "[diff omitted]", lines: { unavailable: "timeout" } }
	let additions = 0
	let deletions = 0
	for (const hunk of patch.hunks) {
		for (const line of hunk.lines) {
			if (line.startsWith("+")) additions++
			if (line.startsWith("-")) deletions++
		}
	}
	return { diff: formatPatch(patch), lines: { additions, deletions } }
}
export function compare(local: FileSnapshot | undefined, desired: Buffer, baseHash: string | undefined) {
	const hash = digest(desired)
	const baselineKnown = baseHash !== undefined
	const localChanged = baselineKnown ? local?.hash !== baseHash : null
	const sourceChanged = baselineKnown ? hash !== baseHash : null
	const status =
		local?.hash === hash
			? "equal"
			: !baselineKnown
				? local
					? "unbased"
					: "create"
				: !localChanged
					? "update"
					: !sourceChanged
						? "local"
						: "both"
	return { status, hash, baselineKnown, localChanged, sourceChanged } as const
}
