import { lstatSync, mkdirSync, opendirSync, rmdirSync, unlinkSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { homedir } from "node:os"
import { fileURLToPath } from "node:url"
import { z } from "zod"
import { isDeepStrictEqual } from "node:util"
import { record } from "./formats/shared.js"
import {
	contains,
	displayPath,
	expandPath,
	physicalPath,
	problem,
	resource,
	type Context,
	type Dependency,
	type MaybePromise,
	type Resource,
} from "@dote/core"
import {
	compare,
	digest,
	filePreview,
	readFile,
	recheckFile,
	saveFile,
	assertResolved,
	type FileSnapshot,
} from "./storage.js"
import { render, trackedSecrets } from "./render.js"

export interface DirectoryLimits {
	entries: number
	depth: number
	bytes: number
	milliseconds: number
	deletions: number
	deletionRatio: number
}

type DirectorySource =
	{ source: URL; build?: never } | { source?: never; build(ctx: Context): MaybePromise<string | URL> }
export type DirectoryOptions = DirectorySource & {
	mode?: "merge" | "exclusive"
	dependsOn?: readonly Dependency[]
	limits?: Partial<DirectoryLimits>
}

const memberSchema = z.object({
	hash: z.string().regex(/^[a-f0-9]{64}$/),
	created: z.boolean(),
	sensitive: z.boolean().optional(),
})
type Member = z.infer<typeof memberSchema>
type DirectoryState = { version: 1; members: Record<string, Member>; directories: string[] }
type Scan = { files: Map<string, FileSnapshot>; directories: string[]; signature: string }
type Desired = { bytes: Buffer; source: FileSnapshot; sensitive: boolean }
type Write = { kind: "write"; name: string; before: FileSnapshot | undefined; desired: Desired }
type Delete = { kind: "delete"; name: string; before: FileSnapshot }
type Operation = (Write | Delete) & { lines: ReturnType<typeof filePreview>["lines"] }

const defaults: DirectoryLimits = {
	entries: 5_000,
	depth: 32,
	bytes: 64 * 1024 * 1024,
	milliseconds: 3_000,
	deletions: 100,
	deletionRatio: 0.5,
}
const stateKey = "directory"

export function directory(path: string, options: DirectoryOptions): Resource {
	if (!path.trim()) throw problem("INVALID_PATH", "Directory target cannot be empty")
	const canonical = displayPath(expandPath(path, homedir()), homedir())
	const mode = options.mode ?? "merge"
	if ((options.source === undefined) === (options.build === undefined))
		throw problem("INVALID_SOURCE", "Choose one directory source or build")
	const limits = { ...defaults, ...options.limits }
	validateLimits(limits)
	return resource({
		id: "directory:" + canonical,
		targets: [{ kind: "directory", path: canonical, mode }],
		source: options.source,
		dependsOn: options.dependsOn,
		async plan(ctx) {
			const tracked = trackedSecrets(ctx)
			const selected =
				options.source !== undefined ? options.source : await options.build(tracked.context)
			const buildSensitive = tracked.used()
			const source = selected instanceof URL ? fileURLToPath(selected) : resolve(selected)
			const target = expandPath(path, ctx.home)
			const sourceReal = physicalPath(source)
			const targetReal = physicalPath(target)
			validateRoots({ source, target, sourceReal, targetReal, ctx, mode })
			const original = scan(source, limits, false, ctx.repository)
			const previous = parseState(ctx.state.get<unknown>(stateKey))
			const desired = new Map<string, Desired>()
			const folders = new Set(original.directories)
			let renderedBytes = 0
			for (const [name, snapshot] of original.files) {
				const output = name.endsWith(".tmpl") ? name.slice(0, -5) : name
				validateMember(output)
				if (desired.has(output) || folders.has(output))
					throw problem("TARGET_CONFLICT", `Duplicate directory output: ${output}`)
				const memberSecrets = trackedSecrets(tracked.context)
				const bytes = name.endsWith(".tmpl")
					? render(snapshot.bytes.toString("utf8"), memberSecrets.context)
					: snapshot.bytes
				renderedBytes += bytes.length
				if (renderedBytes > limits.bytes)
					throw problem("SCAN_LIMIT", "Rendered output exceeds the byte budget")
				desired.set(output, {
					source: snapshot,
					bytes,
					sensitive: buildSensitive || memberSecrets.used(),
				})
			}
			const current = mode === "exclusive" ? scan(target, limits, true) : undefined
			const names = new Set([
				...desired.keys(),
				...Object.keys(previous.members),
				...(current?.files.keys() ?? []),
			])
			if (names.size > limits.entries)
				throw problem("SCAN_LIMIT", "Directory members exceed the configured entry budget")
			const operations: Operation[] = []
			const members = new Map<string, Member>()
			const warnings: string[] = []
			const checks: (() => void)[] = []
			const conflict: string[] = []
			const diffs: string[] = []
			let targetBytes = 0
			const targetStarted = performance.now()
			for (const name of names) {
				validateMember(name)
				const destination = join(target, name)
				validateTargetMember(target, destination)
				const before = current?.files.get(name) ?? readTarget(destination)
				checks.push(recheckFile(destination, before))
				const wanted = desired.get(name)
				const old = Object.hasOwn(previous.members, name) ? previous.members[name] : undefined
				if (wanted) {
					ctx.claim({ kind: "file", path: destination })
					const comparison = compare(before, wanted.bytes, old?.hash)
					if (["local", "both", "unbased"].includes(comparison.status)) {
						conflict.push(name)
						continue
					}
					const sensitive = wanted.sensitive || Boolean(old?.sensitive && old.hash === comparison.hash)
					members.set(name, {
						hash: comparison.hash,
						created: old?.created ?? before === undefined,
						...(sensitive ? { sensitive: true } : {}),
					})
					if (comparison.status !== "equal" || (sensitive && before && before.mode !== 0o600)) {
						const preview = filePreview(
							displayPath(destination, ctx.home),
							before?.bytes,
							wanted.bytes,
							tracked.used() || !!old?.sensitive,
						)
						if (preview.diff) diffs.push(preview.diff)
						operations.push({
							kind: "write",
							name,
							before,
							desired: { ...wanted, sensitive },
							lines: preview.lines,
						})
					}
				} else if (before) {
					if (mode === "exclusive" || (old?.created && before.hash === old.hash)) {
						ctx.claim({ kind: "file", path: destination })
						const path = displayPath(destination, ctx.home)
						diffs.push("Remove " + path)
						const { lines } = filePreview(
							path,
							before.bytes,
							Buffer.alloc(0),
							tracked.used() || !!old?.sensitive,
						)
						operations.push({ kind: "delete", name, before, lines })
					} else {
						warnings.push(`Preserved ${name}: no unchanged Dote-created file to remove`)
					}
				}
			}
			function readTarget(destination: string): FileSnapshot | undefined {
				const stat = lstatSync(destination, { throwIfNoEntry: false })
				targetBytes += stat?.size ?? 0
				if (targetBytes > limits.bytes || performance.now() - targetStarted > limits.milliseconds)
					throw problem("SCAN_LIMIT", "Directory target reads exceed their configured budget")
				const snapshot = readFile(destination)
				if (snapshot) targetBytes += Math.max(0, snapshot.bytes.length - (stat?.size ?? 0))
				if (targetBytes > limits.bytes || performance.now() - targetStarted > limits.milliseconds)
					throw problem("SCAN_LIMIT", "Directory target reads exceed their configured budget")
				return snapshot
			}
			if (conflict.length)
				return {
					kind: "blocked",
					summary: `Local directory members differ from the source: ${conflict.join(", ")}`,
					data: { code: "DIRECTORY_CONFLICT", paths: conflict },
				}
			const extraDirectories = current?.directories.filter((name) => !folders.has(name)) ?? []
			const deletions = operations.filter((op) => op.kind === "delete").map((op) => op.name)
			if (mode === "exclusive")
				validateDeletions(
					deletions.length,
					current?.files.size ?? 0,
					desired.size,
					extraDirectories.length,
					limits,
				)
			const directories = planDirectories({
				ctx,
				target,
				required: folders,
				previous: previous.directories,
				exclusive: mode === "exclusive" ? extraDirectories : undefined,
				deletions,
			})
			const next: DirectoryState = {
				version: 1,
				members: Object.fromEntries(members),
				directories: [...directories.retained, ...directories.missing],
			}
			const recheck = () => {
				if (physicalPath(source) !== sourceReal || physicalPath(target) !== targetReal)
					throw problem("STALE_PLAN", "Directory roots changed after planning")
				validateRoots({ source, target, sourceReal, targetReal, ctx, mode })
				if (scan(source, limits, false, ctx.repository).signature !== original.signature)
					throw problem("STALE_PLAN", "Directory source changed after planning")
				if (current && scan(target, limits, true).signature !== current.signature)
					throw problem("STALE_PLAN", "Exclusive target changed after planning")
				directories.recheck()
				for (const check of checks) check()
			}
			const changedState = !isDeepStrictEqual(previous, next)
			const present = (name: string) => displayPath(join(target, name), ctx.home)
			const writes = !!(operations.length || directories.missing.length || directories.cleanup.length)
			for (const name of directories.cleanup) diffs.push("Remove if empty " + present(name))
			const data = {
				files: desired.size,
				writes: operations.filter((item) => item.kind === "write").length,
				deletions: deletions.length,
				sensitive: tracked.used(),
				changes: operations.map((operation) => ({
					kind: operation.kind,
					path: present(operation.name),
					lines: operation.lines,
				})),
				createdDirectories: directories.missing.map(present),
				removedDirectories: directories.cleanup.map(present),
				recordOnly: !writes && changedState,
			}
			if (!writes && !changedState)
				return { kind: "ok", summary: "Directory is up to date", warnings, data, recheck }
			return {
				kind: "change",
				readiness: writes ? "afterApply" : "now",
				summary: writes
					? "Deploy " + data.writes + " files and remove " + data.deletions + " files"
					: "Record directory ownership",
				warnings,
				data,
				diff: [...directories.missing.map((name) => "Create directory " + present(name)), ...diffs].join(
					"\n",
				),
				apply({ state }) {
					recheck()
					const created = new Set(directories.retained)
					const progress = new Map(Object.entries(previous.members))
					try {
						for (const name of directories.missing) {
							const destination = join(target, name)
							validateTargetMember(target, destination)
							if (mkdirSync(destination, { recursive: true, mode: 0o700 })) created.add(name)
						}
						for (const operation of operations) {
							const destination = join(target, operation.name)
							validateTargetMember(target, destination)
							recheckFile(destination, operation.before)()
							if (operation.kind === "write") {
								const { before, desired } = operation
								saveFile(
									destination,
									before,
									desired.bytes,
									desired.sensitive ? 0o600 : (before?.mode ?? desired.source.mode),
								)
								const member = members.get(operation.name)
								if (member) progress.set(operation.name, member)
							} else {
								unlinkSync(destination)
								progress.delete(operation.name)
							}
						}
						for (const name of directories.cleanup) {
							const destination = join(target, name)
							validateTargetMember(target, destination)
							const stat = lstatSync(destination, { throwIfNoEntry: false })
							if (stat?.isDirectory() && empty(destination)) {
								rmdirSync(destination)
								created.delete(name)
							}
						}
					} catch (error) {
						state.set(stateKey, {
							version: 1,
							members: Object.fromEntries(progress),
							directories: [...created],
						})
						throw error
					}
					state.set(stateKey, { ...next, directories: [...created] })
					return { verified: true, warnings }
				},
			}
		},
	})
}

function planDirectories({
	ctx,
	target,
	required,
	previous,
	exclusive,
	deletions,
}: {
	ctx: Context
	target: string
	required: Set<string>
	previous: string[]
	exclusive: string[] | undefined
	deletions: string[]
}) {
	const arranged = ["", ...required].sort((a, b) => a.length - b.length)
	const missing = arranged.filter((name) => {
		const destination = join(target, name)
		validateTargetMember(target, destination)
		if (name) ctx.claim({ kind: "directory", path: destination, mode: "merge" })
		const stat = lstatSync(destination, { throwIfNoEntry: false })
		if (stat && !stat.isDirectory()) throw problem("WRONG_TYPE", "Expected directory: " + destination)
		return !stat
	})
	const absent = new Set(missing)
	const retained = previous.filter((name) => {
		const destination = join(target, name)
		validateTargetMember(target, destination)
		const stat = lstatSync(destination, { throwIfNoEntry: false })
		if (stat && !stat.isDirectory())
			throw problem("WRONG_TYPE", "Former directory changed type: " + destination)
		return !!stat
	})
	const candidates = exclusive ?? retained.filter((name) => name && !required.has(name))
	const shrinking = new Set(deletions.flatMap(parents))
	const cleanup = candidates
		.sort((a, b) => b.length - a.length)
		.filter((name) => {
			if (!exclusive && !shrinking.has(name) && !empty(join(target, name))) return false
			for (const ancestor of parents(name)) shrinking.add(ancestor)
			return true
		})
	return {
		missing,
		retained,
		cleanup,
		recheck() {
			for (const name of arranged) {
				const destination = join(target, name)
				validateTargetMember(target, destination)
				const now = lstatSync(destination, { throwIfNoEntry: false })
				if (now ? !now.isDirectory() : !absent.has(name))
					throw problem("STALE_PLAN", "Directory changed after planning: " + destination)
			}
		},
	}
}

function validateLimits(limits: DirectoryLimits) {
	for (const [name, value] of Object.entries(limits)) {
		if (!Number.isFinite(value) || value < 0 || (name !== "deletionRatio" && !Number.isInteger(value)))
			throw problem("INVALID_LIMIT", `Invalid directory budget: ${name}`)
	}
	if (limits.deletionRatio > 1)
		throw problem("INVALID_LIMIT", "Directory deletion ratio cannot exceed one")
}

function validateMember(name: string) {
	if (
		!name ||
		isAbsolute(name) ||
		name.split(/[\\/]/).some((part) => !part || part === "." || part === "..") ||
		name.includes("\0")
	)
		throw problem("INVALID_STATE", "Invalid directory member path")
}

function parents(name: string): string[] {
	const result: string[] = []
	for (let parent = dirname(name); parent !== "."; parent = dirname(parent)) result.push(parent)
	return result
}

function validateRoots({
	source,
	target,
	sourceReal,
	targetReal,
	ctx,
	mode,
}: {
	source: string
	target: string
	sourceReal: string
	targetReal: string
	ctx: Context
	mode: "merge" | "exclusive"
}) {
	if (contains(sourceReal, targetReal) || contains(targetReal, sourceReal))
		throw problem("SOURCE_TARGET_OVERLAP", "Directory source and target must not contain each other")
	if (contains(physicalPath(ctx.repository), targetReal))
		throw problem("REPOSITORY_TARGET", "Directory deployment cannot modify its configuration repository")
	const root = lstatSync(source, { throwIfNoEntry: false })
	if (!root?.isDirectory())
		throw problem("INVALID_SOURCE", "Directory source must be an existing ordinary directory")
	const destination = lstatSync(target, { throwIfNoEntry: false })
	if (destination && !destination.isDirectory())
		throw problem("WRONG_TYPE", "Directory target must be an ordinary directory")
	if (mode === "exclusive") {
		const forbidden = [
			ctx.home,
			"/",
			"/etc",
			"/usr",
			"/bin",
			"/sbin",
			"/var",
			"/private",
			"/opt",
			"/Applications",
			"/Library",
			"/System",
			"/Volumes",
			"/tmp",
			join(ctx.home, "Library"),
			join(ctx.home, ".config"),
			join(ctx.home, ".local"),
			join(ctx.home, ".agents"),
			join(ctx.home, ".codex"),
			join(ctx.home, ".claude"),
		]
		if (
			forbidden.some((value) => targetReal === physicalPath(value)) ||
			contains(targetReal, physicalPath(ctx.home)) ||
			["/dev", "/proc", "/sys"].some((value) => contains(value, targetReal))
		)
			throw problem("UNSAFE_EXCLUSIVE", "Exclusive ownership requires a dedicated small directory")
	}
}

function validateTargetMember(root: string, destination: string) {
	if (!contains(root, destination)) throw problem("PATH_ESCAPE", "Directory output escapes its target")
	for (let current = destination; contains(root, current); current = dirname(current)) {
		const stat = lstatSync(current, { throwIfNoEntry: false })
		if (stat?.isSymbolicLink())
			throw problem("SYMLINK_TARGET", `Directory target contains a symbolic link: ${current}`)
		if (current !== destination && stat && !stat.isDirectory())
			throw problem("WRONG_TYPE", `Directory parent is not a directory: ${current}`)
		if (current === root) break
	}
	if (!contains(physicalPath(root), physicalPath(destination)))
		throw problem("PATH_ESCAPE", "Directory output resolves outside its target")
}

function scan(root: string, limits: DirectoryLimits, optional: boolean, repository?: string): Scan {
	const files = new Map<string, FileSnapshot>()
	const directories: string[] = []
	const started = performance.now()
	let entries = 0
	let bytes = 0
	const stat = lstatSync(root, { throwIfNoEntry: false })
	if (!stat && optional) return { files, directories, signature: digest("absent") }
	if (!stat?.isDirectory()) throw problem("WRONG_TYPE", "Expected an ordinary directory to scan")
	if (repository) assertResolved(root, repository)
	const dev = stat.dev
	const signature: unknown[] = []
	const budget = (depth: number) => {
		if (
			entries > limits.entries ||
			bytes > limits.bytes ||
			depth > limits.depth ||
			performance.now() - started > limits.milliseconds
		)
			throw problem("SCAN_LIMIT", "Directory scan exceeded its configured budget")
	}
	const visit = (path: string, depth: number) => {
		budget(depth)
		const handle = opendirSync(path)
		try {
			for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
				entries++
				budget(depth)
				if (entry.name.toLowerCase() === ".git")
					throw problem("GIT_METADATA", "Refusing to copy or delete a Git metadata directory")
				const absolute = join(path, entry.name)
				const name = relative(root, absolute)
				validateMember(name)
				const current = lstatSync(absolute)
				if (current.dev !== dev)
					throw problem("MOUNT_BOUNDARY", "Directory scan cannot cross a mount boundary")
				if (current.isDirectory()) {
					directories.push(name)
					signature.push([name, "directory", current.mode & 0o777])
					visit(absolute, depth + 1)
				} else if (current.isFile()) {
					bytes += current.size
					budget(depth)
					const file = readFile(absolute)
					if (!file) throw problem("STALE_PLAN", "File disappeared during directory scan")
					bytes += Math.max(0, file.bytes.length - current.size)
					budget(depth)
					files.set(name, file)
					signature.push([name, file.hash, file.mode])
				} else
					throw problem(
						"UNSUPPORTED_MEMBER",
						"Directory trees currently accept only ordinary files and directories",
					)
			}
		} finally {
			handle.closeSync()
		}
	}
	visit(root, 0)
	directories.sort()
	return {
		files: new Map([...files].sort(([a], [b]) => a.localeCompare(b))),
		directories,
		signature: digest(
			JSON.stringify(signature.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))),
		),
	}
}

const directoryState = z.object({
	version: z.literal(1),
	members: z.custom<Record<string, unknown>>(record),
	directories: z.array(z.string()),
})
function parseState(value: unknown): DirectoryState {
	if (value === undefined) return { version: 1, members: {}, directories: [] }
	const parsed = directoryState.safeParse(value)
	if (!parsed.success) throw problem("INVALID_STATE", "Invalid directory ownership state")
	const { directories } = parsed.data
	for (const name of directories) if (name) validateMember(name)
	const members = Object.fromEntries(
		Object.entries(parsed.data.members).map(([name, item]) => {
			validateMember(name)
			const member = memberSchema.safeParse(item)
			if (!member.success) throw problem("INVALID_STATE", "Invalid directory member state")
			return [name, member.data]
		}),
	)
	return { version: 1, members, directories }
}

function empty(path: string): boolean {
	const directory = opendirSync(path)
	try {
		return directory.readSync() === null
	} finally {
		directory.closeSync()
	}
}

function validateDeletions(
	deletions: number,
	before: number,
	desired: number,
	directories: number,
	limits: DirectoryLimits,
) {
	if (
		(!desired && (deletions || directories)) ||
		deletions + directories > limits.deletions ||
		(before && deletions / before > limits.deletionRatio)
	)
		throw problem(
			"DELETE_LIMIT",
			"Exclusive cleanup exceeds its configured deletion budget or has an empty source",
		)
}
