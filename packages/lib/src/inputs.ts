import type { GitInput } from "@dote/core"
import { z } from "zod"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import {
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	readlink,
	rename,
	rm,
	writeFile,
} from "node:fs/promises"
import { devNull } from "node:os"
import { basename, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

type GitSelection = { ref: string } | { version: "latest" } | { commit: string } | { tag: string }
type ResolvedInput = { commit: string; path: string }
const declarations = new Map<string, GitInput>()
const execute = promisify(execFile)
const commitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

function digest(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex")
}

function sourceUrl(url: string | URL): string {
	const text = url instanceof URL ? (url.protocol === "file:" ? fileURLToPath(url) : url.href) : url
	if (typeof text !== "string" || !text.trim() || /[\x00-\x1f\x7f]/.test(text) || text.startsWith("-")) {
		throw new Error("A Git input requires a repository URL or local path")
	}
	if (text.startsWith("file:")) return fileURLToPath(text)
	return /^(?:[\w+.-]+:\/\/|(?:[^@/:]+@)?[^/:]+:)/.test(text) || isAbsolute(text) ? text : resolve(text)
}

function selection(input: GitSelection): [string, string] {
	const entries = Object.entries(input)
	if (entries.length !== 1) throw new Error("A Git input requires exactly one selection")
	const [key, value] = entries[0] ?? []
	if (typeof value !== "string" || !value || /[\x00-\x20\x7f]/.test(value)) {
		throw new Error("A Git input selection must be a nonempty string without whitespace")
	}
	if (key === "version" && value === "latest") return [key, "HEAD"]
	if (key === "commit" && commitPattern.test(value)) return [key, value]
	if (key === "ref" || key === "tag") {
		if (
			value.startsWith("-") ||
			value.endsWith("/") ||
			value.endsWith(".") ||
			/[~^:?*\[\\]|\.\.|@\{|\/\/|(?:^|\/)\.|\.lock(?:\/|$)/.test(value)
		) {
			throw new Error("A Git input ref or tag must be a valid ref name")
		}
		return [key, key === "tag" ? `refs/tags/${value}` : value]
	}
	throw new Error("Use a full Git commit, a ref, a tag, or version latest")
}

function selectionOf(input: GitInput): GitSelection {
	if ("commit" in input) return { commit: input.commit }
	if ("tag" in input) return { tag: input.tag }
	if ("ref" in input) return { ref: input.ref }
	return { version: input.version }
}

export function git(url: string | URL, options: GitSelection): GitInput {
	const normalized = sourceUrl(url)
	selection(options)
	const input: GitInput = Object.freeze({ kind: "git", url: normalized, ...options })
	declarations.set(inputKey(input), input)
	return input
}

export function declaredInputs(): readonly GitInput[] {
	return [...declarations.values()]
}

export function inputKey(input: GitInput): string {
	const [kind, value] = selection(selectionOf(input))
	const identity = JSON.stringify([input.url, kind, value])
	let label = "repository"
	try {
		label = basename(new URL(input.url).pathname) || label
	} catch {
		label = basename(input.url) || label
	}
	label = label
		.replace(/\.git$/, "")
		.replace(/[^a-zA-Z0-9._-]/g, "-")
		.slice(0, 48)
	return `git:${label}:${kind}:${digest(identity)}`
}

function gitEnvironment(): NodeJS.ProcessEnv {
	const env = { ...process.env }
	for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key]
	return {
		...env,
		GIT_CONFIG_GLOBAL: devNull,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
		GIT_ASKPASS: "",
		GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o StrictHostKeyChecking=yes",
		LC_ALL: "C",
	}
}

async function runGit(args: readonly string[], cwd: string): Promise<string> {
	try {
		const result = await execute(
			"git",
			["-c", `core.hooksPath=${devNull}`, "-c", "credential.interactive=false", ...args],
			{
				cwd,
				env: gitEnvironment(),
				encoding: "utf8",
				timeout: 120_000,
				maxBuffer: 32 * 1024 * 1024,
			},
		)
		return result.stdout
	} catch {
		throw new Error(
			"Git input could not be fetched or materialized. Check Git, access, and the selected revision",
		)
	}
}

async function treeDigest(root: string): Promise<string> {
	const hash = createHash("sha256")
	async function visit(directory: string, relative: string): Promise<void> {
		const entries = await readdir(directory)
		entries.sort()
		for (const name of entries) {
			if (name.toLowerCase() === ".git") throw new Error("Git metadata is not allowed in an input tree")
			const path = join(directory, name)
			const item = await lstat(path)
			const member = relative ? `${relative}/${name}` : name
			if (item.isSymbolicLink()) {
				hash.update(JSON.stringify(["link", member, await readlink(path)]))
			} else if (item.isDirectory()) {
				hash.update(JSON.stringify(["directory", member]))
				await visit(path, member)
			} else if (item.isFile()) {
				const content = createHash("sha256")
				for await (const chunk of createReadStream(path)) content.update(chunk)
				hash.update(
					JSON.stringify(["file", member, item.mode & 0o777, item.size, content.digest("hex")]),
				)
			} else throw new Error("A Git input tree contains an unsupported file type")
		}
	}
	await visit(root, "")
	return hash.digest("hex")
}

const cacheManifest = z.object({
	version: z.literal(1),
	source: z.string(),
	commit: z.string().regex(commitPattern),
	digest: z.string().regex(/^[a-f0-9]{64}$/),
})
type CacheManifest = z.infer<typeof cacheManifest>

async function cached(
	directory: string,
	source: string,
	commit: string,
): Promise<ResolvedInput | undefined> {
	try {
		const info = await lstat(directory)
		if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Invalid cache directory")
	} catch (error) {
		if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")
			return undefined
		throw new Error("Git input cache is invalid. Remove the affected cache entry and retry")
	}
	try {
		const manifest = cacheManifest.parse(
			JSON.parse(await readFile(join(directory, "manifest.json"), "utf8")),
		)
		const tree = join(directory, "tree")
		const info = await lstat(tree)
		if (
			manifest.source !== source ||
			manifest.commit !== commit ||
			!info.isDirectory() ||
			info.isSymbolicLink() ||
			manifest.digest !== (await treeDigest(tree))
		)
			throw new Error("Cache validation failed")
		return { commit, path: tree }
	} catch {
		throw new Error(
			"Git input cache is incomplete or changed. Remove the affected cache entry and retry",
		)
	}
}

export async function resolveInput({
	input,
	selected,
	cache,
}: {
	input: GitInput
	selected?: string
	cache: string
}): Promise<ResolvedInput> {
	const [kind, requested] = selection(selectionOf(input))
	const url = sourceUrl(input.url)
	if (selected !== undefined && !commitPattern.test(selected))
		throw new Error("Selected Git revision must be a full commit")
	if (kind === "commit" && selected !== undefined && selected !== requested)
		throw new Error("Selected Git revision does not match the pinned commit")
	const source = digest(url)
	const parent = join(resolve(cache), "git", source)
	const exact = selected ?? (kind === "commit" ? requested : undefined)
	if (exact) {
		const found = await cached(join(parent, exact), source, exact)
		if (found) return found
	}
	await mkdir(parent, { recursive: true, mode: 0o700 })
	const temporary = await mkdtemp(join(parent, ".fetch-"))
	try {
		const repository = join(temporary, "repository.git")
		const tree = join(temporary, "tree")
		await mkdir(tree)
		const revision = exact ?? requested
		const advertised =
			exact ??
			(await runGit(["ls-remote", "--exit-code", "--", url, revision], temporary))
				.split("\n")
				.map((line) => line.split("\t")[0])
				.find((value) => value !== undefined && commitPattern.test(value))
		if (!advertised) throw new Error("Git did not advertise a revision for the selected ref")
		await runGit(
			[
				"init",
				"--bare",
				"--template=",
				`--object-format=${advertised.length === 64 ? "sha256" : "sha1"}`,
				repository,
			],
			temporary,
		)
		await runGit(
			[`--git-dir=${repository}`, "fetch", "--no-tags", "--depth=1", "--", url, revision],
			temporary,
		)
		const commit = (
			await runGit(
				[`--git-dir=${repository}`, "rev-parse", "--verify", "FETCH_HEAD^{commit}"],
				temporary,
			)
		).trim()
		if (!commitPattern.test(commit) || (exact !== undefined && commit !== exact))
			throw new Error("Git returned a different revision than requested")
		const directory = join(parent, commit)
		const prior = await cached(directory, source, commit)
		if (prior) return prior
		const listing = await runGit([`--git-dir=${repository}`, "ls-tree", "-rz", commit], temporary)
		if (listing.split("\0").some((line) => line.startsWith("160000 ")))
			throw new Error("Git submodules require an explicit separate input")
		await runGit([`--git-dir=${repository}`, `--work-tree=${tree}`, "read-tree", commit], temporary)
		await runGit(
			[`--git-dir=${repository}`, `--work-tree=${tree}`, "checkout-index", "--all", `--prefix=${tree}/`],
			temporary,
		)
		const manifest: CacheManifest = { version: 1, source, commit, digest: await treeDigest(tree) }
		await rm(repository, { recursive: true, force: true })
		await writeFile(join(temporary, "manifest.json"), JSON.stringify(manifest), {
			mode: 0o600,
			flag: "wx",
		})
		try {
			await rename(temporary, directory)
		} catch (error) {
			const winner = await cached(directory, source, commit)
			if (winner) return winner
			throw error
		}
		return { commit, path: join(directory, "tree") }
	} finally {
		await rm(temporary, { recursive: true, force: true })
	}
}
