import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { problem, type Environment, type GitInput, type Resource, type Services } from "@dote/core"
import { declaredInputs, inputKey, resolveInput } from "@dote/lib"
import { paths, reserved } from "./environment.js"
import { store } from "./state.js"
import type { Loaded } from "./config.js"

export function secrets() {
	const known = new Map<string, string>()
	function secret(ref: string) {
		const prior = known.get(ref)
		if (prior !== undefined) return prior
		if (!ref.startsWith("op://")) throw problem("INVALID_SECRET", "Expected a 1Password reference")
		try {
			const value = execFileSync("op", ["read", ref, "--no-newline"], {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
				timeout: 60000,
			})
			if (!value) throw new Error()
			known.set(ref, value)
			return value
		} catch {
			throw problem(
				"SECRET_UNAVAILABLE",
				"SECRET_UNAVAILABLE: 1Password could not read a secret. Check access and unlock the vault",
			)
		}
	}
	function hide(text: string) {
		for (const value of known.values()) {
			text = text
				.replaceAll(JSON.stringify(value).slice(1, -1), "[redacted]")
				.replaceAll(value, "[redacted]")
		}
		return text
	}
	return { secret, hide }
}

type InputRecord = { commit: string; input?: GitInput }
type Revisions = Record<string, string>

function safeDeclaration(input: GitInput) {
	if (!input.url.includes("://")) return input
	try {
		const url = new URL(input.url)
		if (!url.search && !url.password && !url.hash && (!url.username || url.protocol === "ssh:"))
			return input
	} catch {}
	return undefined
}
export function runtime(env: Environment, vault: ReturnType<typeof secrets>, loaded: Loaded) {
	const db = store(env, vault.hide)
	const sources = db.state("sources")
	const saved = sources.get<Record<string, InputRecord>>("resolved") ?? {}
	let resolved = { ...saved }
	const prepared = new Map<string, ReturnType<typeof resolveInput>>()
	const used = new Map<Resource, Revisions>()
	const temporary: string[] = []
	function earlier(resource: Resource) {
		return sources.get<Revisions>("applied:" + resource.id) ?? {}
	}
	function list() {
		const rows = new Map<string, GitInput | undefined>(
			Object.entries(resolved).map(([key, record]) => [key, record.input]),
		)
		for (const input of declaredInputs()) rows.set(inputKey(input), input)
		return [...rows].map(([id, input]) => ({
			id,
			input,
			commit: resolved[id]?.commit,
			applied: Object.fromEntries(
				loaded.resources.ordered.flatMap((r) => {
					const commit = earlier(r)[id]
					return commit ? [[r.id, commit]] : []
				}),
			),
		}))
	}
	function revisions(resource: Resource) {
		const before = earlier(resource)
		const selected = used.get(resource) ?? {}
		return [...new Set([...Object.keys(before), ...Object.keys(selected)])].map((id) => ({
			id,
			resolved: resolved[id]?.commit,
			applied: before[id],
		}))
	}
	const services: Services = {
		env,
		reserved,
		catalog: loaded.resources.ordered,
		state: (resource) => db.state("resource:" + resource.id),
		secret: vault.secret,
		tempDir() {
			const path = mkdtempSync(join(tmpdir(), "dote-"))
			temporary.push(path)
			return path
		},
		async fetch(resource, input) {
			const id = inputKey(input)
			const task =
				prepared.get(id) ?? resolveInput({ input, selected: resolved[id]?.commit, cache: paths.cache })
			prepared.set(id, task)
			const { commit, path } = await task
			resolved[id] = { commit, input: safeDeclaration(input) }
			used.set(resource, { ...used.get(resource), [id]: commit })
			return path
		},
		inputsChanged: (resource) =>
			revisions(resource).some((r) => used.get(resource)?.[r.id] && r.resolved !== r.applied),
	}
	async function update(ids: string[]) {
		const all = list()
		for (const id of ids)
			if (!all.some((r) => r.id === id)) throw problem("UNKNOWN_INPUT", "Unknown input: " + id)
		const results = []
		for (const row of all) {
			const { id, input, commit: before } = row
			if (ids.length && !ids.includes(id)) continue
			if (!input)
				throw problem(
					"MISSING_INPUT_DECLARATION",
					"Declare this input at module scope before updating it: " + id,
				)
			if ("commit" in input || "tag" in input) continue
			const { commit } = await resolveInput({ input, cache: paths.cache })
			resolved[id] = { commit, input: safeDeclaration(input) }
			results.push({ id, before, commit })
		}
		return results
	}
	return {
		db,
		services,
		list,
		revisions,
		update,
		hide: vault.hide,
		resetPreview() {
			used.clear()
			resolved = { ...saved }
		},
		begin(selected?: readonly Resource[]) {
			loaded.recheck()
			db.begin()
			const ids = selected
				? new Set(selected.flatMap((resource) => Object.keys(used.get(resource) ?? {})))
				: Object.keys(resolved)
			const updates = Array.from(ids).filter((id) => resolved[id]?.commit !== saved[id]?.commit)
			if (updates.length)
				sources.set("resolved", {
					...saved,
					...Object.fromEntries(updates.map((id) => [id, resolved[id]])),
				})
		},
		applied(resource: Resource) {
			const values = used.get(resource)
			if (values) sources.set("applied:" + resource.id, values)
		},
		close() {
			try {
				db.close()
			} finally {
				for (const path of temporary) rmSync(path, { force: true, recursive: true })
			}
		},
	}
}
export type Runtime = ReturnType<typeof runtime>
