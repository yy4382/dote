import { cpSync, lstatSync } from "node:fs"
import { access, readFile } from "node:fs/promises"
import { resolve, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
	applyBatch,
	canApply,
	diagnostic,
	expandPath,
	pending,
	planBatch,
	problem,
	type Entry,
	type Outcome,
	type Resource,
} from "@dote/core"
import { type FileResource } from "@dote/lib"
import { addMapping, initPlan, load, type Loaded } from "./config.js"
import { parseArgs, type Request, type Report } from "./commands.js"
import { defaultSkillTarget, doteSkillSource, environment, home } from "./environment.js"
import {
	approve,
	cancelled,
	choices,
	conflict,
	describe,
	interactive,
	items,
	outcomeText,
	planText,
	promptActions,
	shellCommand,
} from "./output.js"
import { runtime, secrets, type Runtime } from "./runtime.js"
import { store, safeJSON } from "./state.js"

function show(data: unknown): Report {
	return { data, text: JSON.stringify(data, null, 2) }
}

function rejected(data: unknown, text: string, code = "PLAN_BLOCKED"): Report {
	return {
		data,
		text,
		code: 2,
		error: { code, message: "Some selected conditions are not satisfied. No changes made." },
	}
}

async function execute(request: Request, r: Runtime, entries: Entry[], extra?: object): Promise<Report> {
	const { name, options } = request
	const display =
		name === "apply" || (name === "plan" && options.force)
			? "summary"
			: ["status", "check", "build"].includes(name)
				? "status"
				: "diff"
	const preview = planText(entries, display)
	const actionable = entries.some(({ plan }) => plan.kind === "change" || plan.kind === "run")
	const allowed = canApply(entries)
	const canForce =
		name === "apply" &&
		!options.force &&
		entries.some(({ plan }) => {
			if (plan.kind !== "blocked") return false
			const data = conflict.safeParse(plan.data)
			return data.success && data.data.direction === "apply"
		})
	const next = canForce
		? ["dote", "plan", "--force", ...request.args]
		: name === "plan" && options.force && allowed && actionable
			? ["dote", "apply", "--force", ...request.args]
			: undefined
	const data = {
		items: items(entries, r, display === "diff"),
		...extra,
		...(next ? { next } : {}),
	}
	let text = extra ? preview + "\n" + JSON.stringify(extra, null, 2) : preview
	if (next)
		text +=
			"\n\n" + (canForce ? "Preview local overwrites with " : "To execute, run ") + shellCommand(next)
	if (!allowed) return rejected(data, text)
	if (name === "check" && entries.some(({ plan }) => plan.kind === "warn"))
		return rejected(data, text, "CHECK_FAILED")
	if (options.dryRun) return { data, text }
	if (!["apply", "add", "re-add", "release", "actions"].includes(name)) return { data, text }
	if (name !== "actions" && actionable && !(await approve(options, r.hide(text)))) return cancelled
	if (!entries.length) return { data, text }
	const started = new Date().toISOString()
	const changes = entries.map(({ resource, plan }) => ({
		id: resource.id,
		kind: plan.kind,
		summary: plan.summary,
	}))
	const metadata = { started, command: name, changes }
	r.begin(name === "release" ? [] : entries.map(({ resource }) => resource))
	const save = r.db.startRun({ ...metadata, outcomes: pending(entries) })
	function history(results: readonly Outcome[], complete = false) {
		const outcomes = results.map(({ id, status, summary, verified, error, warnings }) => ({
			id,
			status,
			summary,
			verified,
			error: error?.code,
			warnings,
		}))
		return { ...metadata, finished: complete ? new Date().toISOString() : undefined, outcomes }
	}
	const outcomes = await applyBatch(entries, r.services, (results, entry) => {
		const outcome = results.find((item) => item.id === entry.resource.id)
		if (name !== "release" && outcome?.status === "success") r.applied(entry.resource)
		save(history(results))
	})
	save(history(outcomes, true))
	const failed = outcomes.find((row) => row.status === "failed")
	return {
		data: { ...data, outcomes },
		text: text + "\n" + outcomeText(outcomes),
		code: failed ? 1 : 0,
		error: failed?.error,
	}
}

async function manual(request: Request, loaded: Loaded, r: Runtime) {
	const { options } = request
	const graph = loaded.resources
	let ids = [...new Set(options.run ?? [])]
	if (!ids.length) {
		const candidates = graph.ordered.filter((resource) => resource.manual).map((resource) => resource.id)
		const available = candidates.length
			? choices(await planBatch(graph.select(candidates), r.services))
			: []
		if (!interactive(options) || !available.length)
			return {
				data: { candidates: available },
				text:
					available.map((c) => [c.section, c.id, c.summary].join("  ")).join("\n") ||
					"No manual actions available.",
			}
		ids = await promptActions(available, r.hide)
		r.resetPreview()
		if (!ids.length) return cancelled
	}
	for (const id of ids) {
		const found = graph.lookup(id)
		if (found.id !== id || !found.manual)
			throw problem("NOT_MANUAL", "Expected a manual candidate ID: " + id)
	}
	const manual = new Set(ids)
	const entries = await planBatch(graph.select(ids), r.services, manual)
	for (const entry of entries) {
		const { resource, plan } = entry
		if (resource.manual !== "install" || !manual.has(resource.id)) continue
		if (plan.kind === "ok") manual.delete(resource.id)
		if (plan.kind === "warn" || plan.kind === "skip")
			entry.plan = { kind: "blocked", summary: plan.summary }
	}
	if (!manual.size)
		return { data: { items: [], outcomes: [] }, text: "Selected conditions are already satisfied." }
	const selected = new Set(graph.select([...manual]))
	return execute(
		request,
		r,
		entries.filter((entry) => selected.has(entry.resource)),
	)
}

async function inputs(request: Request, r: Runtime) {
	const { args, options } = request
	if (!args.length)
		return show({
			inputs: r.list().map(({ id, commit, input, applied }) => ({
				id,
				commit,
				applied,
				selection:
					input &&
					("ref" in input
						? input.ref
						: "tag" in input
							? input.tag
							: "commit" in input
								? input.commit
								: input.version),
			})),
		})
	if (args[0] !== "update") throw problem("INVALID_USAGE", "Use dote inputs update [ids...]")
	const changes = await r.update(args.slice(1))
	const result = show({ changes })
	if (changes.some((c) => c.commit !== c.before)) {
		if (!(await approve(options, result.text))) return cancelled
		r.begin()
	}
	return result
}

function isFileResource(resource: Resource): resource is FileResource {
	return "cat" in resource && typeof resource.cat === "function"
}

function targetFile(graph: Loaded["resources"], selector: string) {
	const resource = graph.lookup(selector)
	if (!isFileResource(resource)) throw problem("NOT_FILE", resource.id + " is not a file() declaration")
	return resource
}

function singleFilePlan(
	{ name, args }: Request,
	{ id, release, capture }: FileResource,
): Resource["plan"] {
	if (name === "release" && release) {
		const pointer = required(args[1], "field pointer")
		return (ctx) => release(ctx, pointer)
	}
	if (name === "re-add" && capture) return capture
	throw problem("UNSUPPORTED_DIRECTION", name + " is not available for " + id)
}

function required(value: string | undefined, label: string) {
	if (!value) throw problem("INVALID_USAGE", "Expected a nonempty " + label)
	return value
}

async function withConfig(request: Request, loaded: Loaded, r: Runtime): Promise<Report> {
	const { name, args, options } = request
	const graph = loaded.resources
	const env = r.services.env
	if (name === "inputs") return inputs(request, r)
	if (name === "actions") return manual(request, loaded, r)
	if (name === "add") {
		const { resource, mapping, relocations } = addMapping(env, loaded, required(args[0], "target"), {
			machine: options.machine === true,
			mode: options.mode,
			source: options.source,
		})
		return execute(request, r, await planBatch([resource], r.services), { mapping, relocations })
	}
	if (name === "re-add" || name === "release") {
		const resource = targetFile(graph, required(args[0], "target"))
		const operation: Resource = {
			id: resource.id,
			targets: resource.targets,
			source: resource.source,
			plan: singleFilePlan(request, resource),
		}
		return execute(request, r, await planBatch([operation], r.services))
	}
	if (name === "cat") {
		const resource = targetFile(graph, required(args[0], "target"))
		let contents = ""
		const selected = graph.select(args).map((item) =>
			item !== resource
				? item
				: ({
						...resource,
						async plan(ctx) {
							contents = await resource.cat(ctx)
							return { kind: "ok" }
						},
					} satisfies Resource),
		)
		const entries = await planBatch(selected, r.services)
		if (!canApply(entries))
			return rejected({ items: items(entries, r, false) }, planText(entries, "status"))
		return { data: { id: resource.id, contents }, text: contents }
	}
	const entries = await planBatch(graph.select(args), { ...r.services, force: !!options.force })
	if (name === "explain") {
		const data = { machine: env.machine, repository: env.repository, items: items(entries, r) }
		return canApply(entries) ? show(data) : rejected(data, JSON.stringify(data, null, 2))
	}
	return execute(request, r, entries)
}

async function skill({ args, options }: Request): Promise<Report> {
	const source = resolve(fileURLToPath(doteSkillSource))
	const main = join(source, "SKILL.md")
	if (!args.length) return { data: { path: source }, text: await readFile(main, "utf8") }
	if (args[0] !== "install")
		throw problem("INVALID_USAGE", "Use dote skill or dote skill install [destination]")
	const path = args[1] ?? defaultSkillTarget
	const destination = path.startsWith("~") ? expandPath(path, home) : resolve(path)
	if (lstatSync(destination, { throwIfNoEntry: false }))
		throw problem("SKILL_EXISTS", "Preserving existing skill at " + destination)
	await access(main)
	if (!(await approve(options, "Install the bundled Dote skill at " + destination + "?")))
		return cancelled
	cpSync(source, destination, { recursive: true, force: false, errorOnExist: true })
	return { data: { destination }, text: "Installed Dote skill at " + destination }
}

async function run(request: Request, vault: ReturnType<typeof secrets>): Promise<Report> {
	const { name, args, options } = request
	if (name === "init") {
		const plan = initPlan(args[0] ?? process.cwd(), String(options.machine ?? ""))
		const result = show(plan.data)
		if (plan.data.create.length) {
			if (!(await approve(options, result.text))) return cancelled
			plan.apply()
		}
		return result
	}
	if (name === "skill") return skill(request)
	const env = environment()
	if (name === "history") {
		const db = store(env, vault.hide)
		try {
			return show({ runs: db.history() })
		} finally {
			db.close()
		}
	}
	const loaded = await load(env)
	try {
		if (name === "source") {
			const resource = loaded.resources.lookup(required(args[0], "target"))
			return {
				data: describe(resource),
				text: resource.source ? fileURLToPath(resource.source) : "Generated by " + resource.id,
			}
		}
		const r = runtime(env, vault, loaded)
		try {
			return await withConfig(request, loaded, r)
		} finally {
			r.close()
		}
	} finally {
		loaded.close()
	}
}

export function commandName(args: readonly string[]) {
	if (args.includes("--version") || args.includes("-V")) return "version"
	return args.find((arg) => !arg.startsWith("-")) ?? "help"
}
export async function dispatch(args: string[]) {
	const json = args.includes("--json")
	const vault = secrets()
	let command = commandName(args)
	try {
		const parsed = parseArgs(args)
		if ("name" in parsed) command = parsed.name
		const report = "name" in parsed ? await run(parsed, vault) : parsed
		const code = report.code ?? 0
		const output = json
			? safeJSON({ ok: code === 0, command, data: report.data, error: report.error }, vault.hide)
			: vault.hide(report.text)
		return { code, output }
	} catch (error) {
		const failure = diagnostic(error)
		const output = json
			? safeJSON({ ok: false, command, error: failure }, vault.hide)
			: vault.hide(failure.message)
		return { code: 1, output }
	}
}
