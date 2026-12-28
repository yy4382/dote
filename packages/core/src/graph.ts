import graphlib from "@dagrejs/graphlib"
import { z } from "zod"
import type { Dependency, Environment, Resource } from "./types.js"
import { checkOwnership, contains, expandPath, type Claim } from "./paths.js"
import { problem } from "./problem.js"

export function upstream(edge: Dependency): Resource {
	return "plan" in edge ? edge : edge.resource
}

export function staticClaims(resources: readonly Resource[]): Claim[] {
	return resources.flatMap((resource) =>
		(resource.targets ?? []).map((target) => ({ resource, target })),
	)
}

export const targetSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("file"), path: z.string().min(1) }),
	z.object({
		kind: z.literal("directory"),
		path: z.string().min(1),
		mode: z.enum(["merge", "exclusive"]),
	}),
])
const shape = z.object({
	id: z.string().trim().min(1),
	plan: z.function(),
	dependsOn: z
		.array(
			z.union([
				z.object({ id: z.string(), plan: z.function() }),
				z.strictObject({ resource: z.object({ id: z.string() }), optional: z.literal(true) }),
			]),
		)
		.optional(),
	targets: z.array(targetSchema).optional(),
	source: z.instanceof(URL).optional(),
	manual: z.enum(["install", "run"]).optional(),
})

export function graph(roots: readonly Resource[], env: Environment) {
	if (!Array.isArray(roots))
		throw problem("INVALID_CONFIG", "dote.ts must default-export an array of resources")
	const byId = new Map<string, Resource>()
	const dag = new graphlib.Graph()
	const queue = [...roots]
	const key = (id: string) => "r:" + id
	for (const node of queue) {
		if (!shape.safeParse(node).success)
			throw problem("INVALID_RESOURCE", "Invalid resource or dependency. Check id, plan and targets")
		const prior = byId.get(node.id)
		if (prior === node) continue
		if (prior) {
			const origins = [prior, node].map((r) => r.source?.href ?? r.id)
			throw problem("DUPLICATE_ID", "Duplicate resource " + node.id + " (" + origins.join(", ") + ")", {
				origins,
			})
		}
		byId.set(node.id, node)
		dag.setNode(key(node.id), node)
		for (const edge of node.dependsOn ?? []) {
			const dep = upstream(edge)
			if (!dep?.id || typeof dep.id !== "string")
				throw problem("INVALID_RESOURCE", "Invalid dependency on " + node.id)
			queue.push(dep)
			dag.setEdge(key(dep.id), key(node.id))
		}
	}
	if (!graphlib.alg.isAcyclic(dag)) {
		const cycles = graphlib.alg.findCycles(dag).map((component) => {
			const members = new Set(component)
			const loop = new Map<string, number>()
			let cursor = component.at(0)
			while (cursor && !loop.has(cursor)) {
				loop.set(cursor, loop.size)
				cursor = dag.predecessors(cursor)?.find((id: string) => members.has(id))
			}
			if (!cursor) return component.map((id) => id.slice(2))
			return [...loop.keys()]
				.slice(loop.get(cursor))
				.concat(cursor)
				.map((id) => id.slice(2))
		})
		throw problem("CYCLE", "Cyclic dependencies: " + cycles.map((c) => c.join(" → ")).join(", "), {
			cycles,
		})
	}
	const ordered: Resource[] = graphlib.alg.topsort(dag).map((id) => dag.node(id))
	const claims = staticClaims(ordered)
	checkOwnership(claims, env, false)
	function lookup(selector: string): Resource {
		const direct = byId.get(selector)
		if (direct) return direct
		if (selector.startsWith("~") || selector.startsWith("/")) {
			const path = expandPath(selector, env.home)
			let options = claims.filter(({ target }) => expandPath(target.path, env.home) === path)
			if (!options.length)
				options = claims.filter(
					({ target }) =>
						target.kind === "directory" && contains(expandPath(target.path, env.home), path),
				)
			const candidates = [...new Set(options.map((v) => v.resource))]
			if (candidates.length === 1 && candidates[0]) return candidates[0]
			if (candidates.length)
				throw problem("AMBIGUOUS_TARGET", "Use a resource ID for " + selector, {
					ids: candidates.map((c) => c.id),
				})
		}
		throw problem("UNKNOWN_RESOURCE", "Unknown resource or target: " + selector)
	}
	function select(selectors: readonly string[]) {
		if (!selectors.length) return ordered
		const selected = new Set(selectors.map(lookup))
		for (const entry of selected) for (const edge of entry.dependsOn ?? []) selected.add(upstream(edge))
		return ordered.filter((node) => selected.has(node))
	}
	return { ordered, select, lookup }
}
