import { z } from "zod"
import { staticClaims, targetSchema, upstream } from "./graph.js"
import { diagnostic, isSerializable, problem } from "./problem.js"
import { checkOwnership } from "./paths.js"
import {
	type ApplyContext,
	type Context,
	type Environment,
	type ExecutionResult,
	type GitInput,
	type Plan,
	type PlanView,
	type Resource,
	type State,
} from "./types.js"

export interface Services {
	env: Environment
	force?: boolean
	catalog?: readonly Resource[]
	reserved?: readonly string[]
	state: (resource: Resource) => State
	fetch: (resource: Resource, input: GitInput) => Promise<string>
	secret: (ref: string) => string
	tempDir: () => string
	inputsChanged?: (resource: Resource) => boolean
}

export type Entry = { resource: Resource; plan: Plan; context: Context }
export type Outcome = {
	id: string
	status: "success" | "skipped" | "failed" | "pending"
} & ExecutionResult & {
		error?: ReturnType<typeof diagnostic>
	}

const executionResult = z.strictObject({
	summary: z.string().optional(),
	verified: z.boolean().optional(),
	warnings: z.array(z.string()).optional(),
	data: z.unknown().optional(),
})

const shared = {
	data: z.unknown().optional(),
	diff: z.string().optional(),
	recheck: z.function().optional(),
}
const warnings = z.array(z.string()).optional()
const result = z.discriminatedUnion("kind", [
	z.strictObject({
		...shared,
		kind: z.enum(["change", "run"]),
		summary: z.string(),
		readiness: z.enum(["now", "afterApply", "unknown"]),
		apply: z.function(),
		warnings,
	}),
	z.strictObject({ ...shared, kind: z.literal("ok"), summary: z.string().optional(), warnings }),
	z.strictObject({ ...shared, kind: z.enum(["skip", "warn", "blocked"]), summary: z.string() }),
])

export function view(plan: Plan): PlanView {
	const { apply: _apply, recheck: _recheck, ...preview } = plan
	return preview
}

function runnable(plan: Plan) {
	return (
		plan.kind === "ok" ||
		((plan.kind === "change" || plan.kind === "run") && plan.readiness !== "unknown")
	)
}

export async function planBatch(
	resources: readonly Resource[],
	services: Services,
	manual: ReadonlySet<string> = new Set(),
): Promise<Entry[]> {
	const entries: Entry[] = []
	const planned = new Map<Resource, Plan>()
	const selected = new Set(resources.map((r) => r.id))
	const claims = staticClaims([
		...resources,
		...(services.catalog ?? []).filter((r) => !selected.has(r.id)),
	])
	for (const resource of resources) {
		const deps = resource.dependsOn ?? []
		let planning = true
		const material = new Map<GitInput, Promise<string>>()
		const secrets = new Map<string, string>()
		function requirePlanning() {
			if (!planning)
				throw problem("NOT_PLANNED", "Declare inputs, targets and secrets during Plan: " + resource.id)
		}
		const context: Context = {
			...services.env,
			intent: manual.has(resource.id) ? "manual" : "normal",
			force: services.force ?? false,
			state: { get: (key) => services.state(resource).get(key) },
			dependency(dep) {
				const current = planned.get(dep)
				if (!current || !deps.some((edge) => upstream(edge) === dep))
					throw problem("UNDECLARED_DEPENDENCY", "Dependency not declared: " + dep.id)
				return view(current)
			},
			claim: (target) => {
				requirePlanning()
				if (!targetSchema.safeParse(target).success)
					throw problem("INVALID_TARGET", "Invalid target claimed by " + resource.id)
				claims.push({ resource, target })
			},
			secret(ref) {
				const selected = secrets.get(ref)
				if (selected !== undefined) return selected
				requirePlanning()
				const value = services.secret(ref)
				secrets.set(ref, value)
				return value
			},
			fetch(input) {
				const selected = material.get(input)
				if (selected) return selected
				requirePlanning()
				const result = services.fetch(resource, input)
				material.set(input, result)
				return result
			},
			tempDir: services.tempDir,
		}
		let plan: Plan
		try {
			const missing = deps.flatMap((edge) => {
				const dep = upstream(edge)
				const prior = planned.get(dep)
				if (!prior)
					throw problem("UNPLANNED_DEPENDENCY", "Plan must include " + dep.id + " before " + resource.id)
				return !("plan" in edge) || runnable(prior) ? [] : [dep.id]
			})
			if (missing.length)
				throw problem(
					"DEPENDENCY_NOT_READY",
					"Required dependencies unavailable: " + missing.join(", "),
					{ missing },
				)
			plan = await resource.plan(context)
			if (!result.safeParse(plan).success) {
				throw problem("INVALID_PLAN", "Invalid plan for " + resource.id)
			}
			if (plan.data !== undefined && !isSerializable(plan.data))
				throw problem("INVALID_PLAN", "Plan data must be JSON serializable: " + resource.id)
			if (plan.kind === "ok" && services.inputsChanged?.(resource)) {
				plan = {
					...plan,
					kind: "change",
					summary: "Record updated input revisions",
					readiness: "now",
					apply: () => ({ verified: true }),
				}
			}
		} catch (error) {
			const info = diagnostic(error)
			plan = { kind: "blocked", summary: info.message, data: info }
		}
		planning = false
		entries.push({ resource, plan, context })
		planned.set(resource, plan)
	}
	checkOwnership(claims, services.env, true, services.reserved)
	return entries
}

export function canApply(entries: readonly Entry[]) {
	return entries.every((e) => e.plan.kind !== "blocked")
}

export function pending(entries: readonly Entry[]): Outcome[] {
	return entries.map((e) => ({ id: e.resource.id, status: "pending" }))
}

export async function applyBatch(
	entries: readonly Entry[],
	services: Services,
	record?: (outcomes: readonly Outcome[], entry: Entry) => void,
): Promise<Outcome[]> {
	if (!canApply(entries)) throw problem("PLAN_BLOCKED", "Resolve all blocked items before applying")
	const outcomes = pending(entries)
	const complete = new Map<Resource, Entry>()
	for (const [index, entry] of entries.entries()) {
		const { resource, plan, context } = entry
		const id = resource.id
		try {
			for (const edge of resource.dependsOn ?? []) {
				const previous = complete.get(upstream(edge))
				if (!previous)
					throw problem("DEPENDENCY_NOT_READY", "Missing successful dependency " + upstream(edge).id)
				if (
					previous.plan.kind === "ok" ||
					("readiness" in previous.plan && previous.plan.readiness === "now")
				)
					await previous.plan.recheck?.()
			}
			await plan.recheck?.()
			if (plan.kind === "run" || plan.kind === "change") {
				const ctx: ApplyContext = { ...context, state: services.state(resource) }
				const details = await plan.apply(ctx)
				if (details !== undefined && !executionResult.safeParse(details).success) {
					throw problem("INVALID_RESULT", "Invalid execution result for " + id)
				}
				const invalidReport = details?.data !== undefined && !isSerializable(details.data)
				if (
					(plan.readiness === "afterApply" && details?.verified !== true) ||
					(plan.readiness === "now" && details?.verified === false)
				) {
					throw problem("VERIFICATION_FAILED", "Could not verify " + id + " after execution")
				}
				outcomes[index] = {
					...details,
					...(invalidReport
						? {
								data: undefined,
								warnings: [
									...(details?.warnings ?? []),
									"The result data was not serializable and has been omitted",
								],
							}
						: {}),
					id,
					status: "success",
					verified: plan.readiness === "unknown" ? false : (details?.verified ?? true),
				}
			} else {
				outcomes[index] =
					plan.kind === "ok" ? { id, status: "success", verified: true } : { id, status: "skipped" }
			}
			complete.set(resource, entry)
			record?.(outcomes, entry)
		} catch (error) {
			outcomes[index] = { id, status: "failed", error: diagnostic(error) }
			for (let next = index + 1; next < entries.length; next++) {
				const item = outcomes[next]
				if (item) item.status = "skipped"
			}
			record?.(outcomes, entry)
			break
		}
	}
	return outcomes
}
