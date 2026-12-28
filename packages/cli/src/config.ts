import {
	closeSync,
	fchmodSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs"
import { registerHooks } from "node:module"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { major, lt, valid } from "semver"
import { parse, stringify } from "smol-toml"
import { z } from "zod"
import {
	checkOwnership,
	contains,
	displayPath,
	expandPath,
	graph,
	physicalPath,
	problem,
	type Environment,
	type Resource,
} from "@dote/core"
import { assertCapturePath, file, readFile, recheckFile, saveFile } from "@dote/lib"
import {
	checkLayout,
	defaultSkillTarget,
	home,
	machineName,
	packageName,
	paths,
	version,
} from "./environment.js"

const row = z.strictObject({
	target: z.string().min(1),
	source: z.string().min(1),
	machines: z.array(machineName).nonempty().optional(),
	mode: z
		.string()
		.regex(/^0[0-7]{3}$/)
		.optional(),
})
export type Mapping = z.infer<typeof row>
const mappingList = z.array(row)
const packageShape = z.object({
	type: z.literal("module"),
	devDependencies: z.record(z.string(), z.string()).optional(),
	dependencies: z.record(z.string(), z.string()).optional(),
})

export const jsonFile = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + "\n")
export function initPlan(dir: string, name: string) {
	if (!machineName.safeParse(name).success)
		throw problem("MACHINE_REQUIRED", "Specify a machine name, e.g. --machine mbp")
	const repository = physicalPath(resolve(dir.startsWith("~") ? expandPath(dir, home) : dir))
	checkLayout(repository)
	const existing = readFile(paths.config)
	const output = new Map<string, Buffer>()
	const files = [
		[
			"package.json",
			jsonFile({ private: true, type: "module", devDependencies: { [packageName]: version } }),
		],
		["tsconfig.json", jsonFile({ extends: packageName + "/tsconfig.json" })],
		["dote.files.json", jsonFile([])],
		[
			"dote.ts",
			Buffer.from(`import { directory, doteSkillSource, type Resource } from "${packageName}"

export default [
	directory("${defaultSkillTarget}", { source: doteSkillSource }),
] satisfies readonly Resource[]
`),
		],
	] as const
	for (const [rel, content] of files) {
		const path = join(repository, rel)
		if (!readFile(path)) output.set(path, content)
	}
	if (existing) {
		const prior = environmentForInit(existing.bytes)
		if (prior.machine !== name || prior.repository !== repository)
			throw problem(
				"EXISTING_CONFIG",
				"Preserving existing association. Edit " + paths.config + " to switch machines or repositories",
			)
	} else output.set(paths.config, Buffer.from(stringify({ repository, machine: name }) + "\n"))
	const rechecks = Array.from(output.keys(), (p) => recheckFile(p, undefined))
	return {
		data: { repository, machine: name, create: Array.from(output.keys()) },
		apply() {
			for (const check of rechecks) check()
			for (const [file, bytes] of output) saveFile(file, undefined, bytes)
		},
	}
}
function environmentForInit(bytes: Buffer) {
	const saved = parse(bytes.toString())
	return {
		machine: saved.machine,
		repository:
			typeof saved.repository === "string"
				? physicalPath(expandPath(saved.repository, home))
				: undefined,
	}
}

function checkVersion(repo: string) {
	let metadata
	try {
		metadata = packageShape.parse(JSON.parse(readFileSync(join(repo, "package.json"), "utf8")))
	} catch {
		throw problem("INVALID_PACKAGE", "Expected a package.json with type module in " + repo)
	}
	const expected = metadata.devDependencies?.[packageName] ?? metadata.dependencies?.[packageName]
	if (
		!expected ||
		valid(expected) !== expected ||
		major(expected) !== major(version) ||
		lt(version, expected)
	) {
		throw problem(
			"API_VERSION",
			"Expected an exact " + packageName + " version with the same major, no newer than CLI " + version,
			{ required: expected, version },
		)
	}
}

export function sourcePath(env: Environment, name: string) {
	const path = resolve(env.repository, name)
	if (
		!name ||
		isAbsolute(name) ||
		!contains(env.repository, path) ||
		!contains(env.repository, physicalPath(path)) ||
		relative(env.repository, path).split(sep).includes(".git") ||
		name.endsWith(".tmpl") ||
		path === env.repository
	) {
		throw problem(
			"INVALID_MAPPING",
			"Expected a regular source inside the repository. Use file() for templates: " + name,
		)
	}
	return path
}

export function readManifest(env: Environment) {
	const path = join(env.repository, "dote.files.json")
	const current = readFile(path)
	const unchanged = recheckFile(path, current)
	let value: unknown
	try {
		value = current ? JSON.parse(current.bytes.toString()) : []
	} catch {
		throw problem("INVALID_MANIFEST", "Invalid JSON in " + path)
	}
	const parsed = mappingList.safeParse(value)
	if (!parsed.success) {
		const issue = parsed.error.issues[0]
		throw problem(
			"INVALID_MANIFEST",
			"Invalid mapping at " + path + " [" + issue?.path.join(".") + "]",
			{ path: issue?.path },
		)
	}
	const mappings = parsed.data
	const files = mappings.flatMap((item, index) => {
		try {
			const src = sourcePath(env, item.source)
			expandPath(item.target, env.home)
			if (item.machines && !item.machines.includes(env.machine)) return []
			return [file(item.target, { source: pathToFileURL(src), mode: item.mode })]
		} catch (error) {
			throw problem(
				"INVALID_MANIFEST",
				"Invalid mapping at " +
					path +
					" [" +
					index +
					"]: " +
					(error instanceof Error ? error.message : "invalid row"),
			)
		}
	})
	return {
		files,
		mappings,
		unchanged,
		save(next: readonly Mapping[]) {
			unchanged()
			saveFile(path, current, jsonFile(next))
		},
	}
}

export async function load(env: Environment) {
	const repo = env.repository
	checkVersion(repo)
	const manifest = readManifest(env)
	const guards = new Map<string, () => void>()
	function watch(path: string) {
		if (!guards.has(path)) guards.set(path, recheckFile(path, readFile(path)))
	}
	watch(paths.config)
	watch(join(repo, "package.json"))
	const hook = registerHooks({
		load(url, context, next) {
			if (url.startsWith("file:")) {
				const path = fileURLToPath(url)
				if (contains(repo, path) && !relative(repo, path).split(sep).includes("node_modules"))
					watch(path)
			}
			return next(url, context)
		},
		resolve(specifier, context, next) {
			if (specifier === packageName && context.parentURL?.startsWith("file:")) {
				const parent = fileURLToPath(context.parentURL)
				if (contains(repo, parent) && !relative(repo, parent).split(sep).includes("node_modules")) {
					return { shortCircuit: true, url: new URL("./index.js", import.meta.url).href }
				}
			}
			return next(specifier, context)
		},
	})
	try {
		const entry = pathToFileURL(join(repo, "dote.ts"))
		const config: unknown = (await import(entry.href)).default
		if (!Array.isArray(config))
			throw problem("INVALID_CONFIG", "dote.ts must default-export a Resource array")
		const resources = graph([...manifest.files, ...config], env)
		return {
			resources,
			manifest,
			recheck() {
				manifest.unchanged()
				for (const check of guards.values()) check()
			},
			close: () => hook.deregister(),
		}
	} catch (err) {
		hook.deregister()
		throw err
	}
}
export type Loaded = Awaited<ReturnType<typeof load>>

type Relocation = { machine: string; from: string; to: string }

function sourceKey(env: Environment, path: string) {
	const actual = physicalPath(path)
	return env.platform === "darwin" || env.platform === "win32"
		? actual.normalize("NFC").toLowerCase()
		: actual
}

function overlaps(a: string, b: string) {
	return contains(a, b) || contains(b, a)
}

function planRelocation(env: Environment, move: Relocation, capture: string) {
	const from = sourcePath(env, move.from)
	const to = sourcePath(env, move.to)
	const checkPaths = () => {
		for (const path of [from, to, capture]) {
			assertCapturePath(env.repository, path)
			for (let part = path; part !== env.repository; part = dirname(part))
				if (lstatSync(part, { throwIfNoEntry: false })?.isSymbolicLink())
					throw problem("INVALID_SOURCE", "Cannot relocate a source through a symbolic link: " + part)
		}
	}
	checkPaths()
	const oldKey = sourceKey(env, from)
	const newKey = sourceKey(env, to)
	const captureKey = sourceKey(env, capture)
	if (overlaps(oldKey, newKey) || overlaps(captureKey, newKey) || overlaps(oldKey, captureKey))
		throw problem("SOURCE_CONFLICT", "Machine source paths overlap: " + move.to)
	const original = readFile(from)
	if (!original) throw problem("MISSING_SOURCE", "Cannot relocate a missing source: " + move.from)
	if (readFile(to)) throw problem("SOURCE_EXISTS", "Preserving existing source at " + move.to)
	const checkOld = recheckFile(from, original, env.repository)
	const checkNew = recheckFile(to, undefined, env.repository)
	const recheck = () => {
		checkPaths()
		checkOld()
		checkNew()
	}
	recheck()
	return {
		recheck,
		copy() {
			recheck()
			mkdirSync(dirname(to), { recursive: true, mode: 0o700 })
			const fd = openSync(to, "wx", original.mode)
			try {
				writeFileSync(fd, original.bytes)
				fchmodSync(fd, original.mode)
				fsyncSync(fd)
			} finally {
				closeSync(fd)
			}
			recheckFile(to, original, env.repository)()
		},
		remove(manifest: Buffer) {
			if (!readFile(join(env.repository, "dote.files.json"))?.bytes.equals(manifest))
				throw problem("STALE_PLAN", "Manifest changed while relocating sources. Preserving " + move.from)
			recheckFile(to, original, env.repository)()
			checkPaths()
			checkOld()
			unlinkSync(from)
		},
	}
}

export function addMapping(
	env: Environment,
	loaded: Loaded,
	path: string,
	options: { machine?: boolean; mode?: string; source?: string },
) {
	const full = resolve(path.startsWith("~") ? expandPath(path, env.home) : path)
	const target = displayPath(full, env.home)
	const scoped = options.machine
	const mappings = loaded.manifest.mappings
	const peers = mappings.filter((m) => expandPath(m.target, env.home) === full)
	if (peers.some((m) => !scoped || !m.machines || m.machines.includes(env.machine)))
		throw problem("ALREADY_MANAGED", "Already mapped. Review dote re-add " + target)
	const rel = contains(env.home, full) ? join("home", relative(env.home, full)) : join("root", full)
	const neutral = join("managed", rel)
	const source =
		options.source ?? (peers.length ? join("managed", "machines", env.machine, rel) : neutral)
	const mapping = row.parse({
		target,
		source,
		machines: scoped ? [env.machine] : undefined,
		mode: options.mode,
	})
	const src = sourcePath(env, source)
	assertCapturePath(env.repository, src)
	const key = (name: string) => sourceKey(env, sourcePath(env, name))
	const sources = mappings.map((mapping) => ({ mapping, key: key(mapping.source) }))
	const resourceSources = loaded.resources.ordered.flatMap((resource) =>
		resource.source?.protocol === "file:" ? [sourceKey(env, fileURLToPath(resource.source))] : [],
	)
	const used = (path: string, except?: Mapping) =>
		sources.some((source) => source.mapping !== except && overlaps(source.key, path)) ||
		resourceSources.some((source) => overlaps(source, path))
	const previous = peers.find((m) => m.machines?.length === 1 && m.source === neutral)
	const oldMachine = previous?.machines?.[0]
	const oldKey = previous && key(previous.source)
	const relocation =
		previous && oldMachine && oldKey && key(source) !== oldKey && !used(oldKey, previous)
			? {
					machine: oldMachine,
					from: previous.source,
					to: join("managed", "machines", oldMachine, rel),
				}
			: undefined
	const next = [
		...mappings.map((m) => (m === previous && relocation ? { ...m, source: relocation.to } : m)),
		mapping,
	]
	const capture = file(full, { source: pathToFileURL(src), mode: options.mode })
	const { capture: planCapture } = capture
	if (!planCapture) throw problem("INVALID_SOURCE", "Cannot capture this source file")
	const combined: Resource[] = [...loaded.resources.ordered, capture]
	const all = graph(combined, env).ordered
	checkOwnership(
		all.flatMap((resource) => resource.targets?.map((target) => ({ resource, target })) ?? []),
		env,
		true,
	)
	return {
		mapping,
		relocations: relocation ? [relocation] : [],
		resource: {
			...capture,
			plan(ctx) {
				if (!options.source && used(key(source)))
					throw problem("SOURCE_CONFLICT", "Default source path is already referenced: " + source)
				if (relocation && used(key(relocation.to), previous))
					throw problem(
						"SOURCE_CONFLICT",
						"Relocation destination is already referenced: " + relocation.to,
					)
				const move = relocation && planRelocation(env, relocation, src)
				const plan = planCapture(ctx, {
					commit() {
						loaded.manifest.unchanged()
						move?.copy()
						loaded.manifest.save(next)
					},
				})
				if (plan.kind !== "change") return plan
				return {
					...plan,
					summary: move ? "Capture file and split machine sources" : plan.summary,
					async recheck() {
						loaded.manifest.unchanged()
						await plan.recheck?.()
						move?.recheck()
					},
					async apply(ctx) {
						const result = await plan.apply(ctx)
						move?.remove(jsonFile(next))
						return result
					},
				}
			},
		} satisfies Resource,
	}
}
