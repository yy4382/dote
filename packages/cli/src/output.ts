import { z } from "zod"
import checkbox, { Separator } from "@inquirer/checkbox"
import confirm from "@inquirer/confirm"
import { problem, view, type Entry, type Outcome, type Resource } from "@dote/core"
import type { Options, Report } from "./commands.js"
import type { Runtime } from "./runtime.js"

export const cancelled: Report = { data: { cancelled: true }, text: "Cancelled. No changes made." }
export const interactive = (options: Options) =>
	!options.json && !!process.stdin.isTTY && !!process.stdout.isTTY

export async function approve(options: Options, text: string) {
	if (options.yes) return true
	if (!interactive(options))
		throw problem("CONFIRMATION_REQUIRED", "Review the preview and pass --yes to approve")
	process.stderr.write(text + "\n")
	return confirm({ message: "Proceed?", default: false }, { output: process.stderr })
}

export function describe(resource: Resource) {
	return {
		id: resource.id,
		source: resource.source?.href,
		targets: resource.targets ?? [],
		dependsOn: (resource.dependsOn ?? []).map((edge) =>
			"plan" in edge ? { id: edge.id, optional: false } : { id: edge.resource.id, optional: true },
		),
	}
}

const releaseConflict = z.object({
	code: z.literal("FIELD_CONFLICT"),
	pointer: z.string(),
	details: z.object({ releasable: z.literal(true) }),
})
function describePlan(resource: Resource, plan: Entry["plan"]) {
	const preview = view(plan)
	if (plan.kind !== "blocked") return preview
	const issue = releaseConflict.safeParse(plan.data)
	const target = resource.targets?.[0]
	if (!issue.success || target?.kind !== "file") return preview
	const next = ["dote", "state", "release", target.path, issue.data.pointer]
	const command = shellCommand(next)
	return {
		...preview,
		summary: plan.summary + ". To keep the local value, run " + command,
		data: { ...issue.data, next },
	}
}

export function items(entries: readonly Entry[], runtime: Runtime, includeDiff = true) {
	return entries.map(({ resource, plan }) => {
		const { diff, ...preview } = describePlan(resource, plan)
		return {
			...describe(resource),
			...preview,
			...(includeDiff && diff !== undefined ? { diff } : {}),
			inputs: runtime.revisions(resource),
		}
	})
}

export function shellCommand(command: readonly string[]) {
	return command
		.map((part) =>
			/^[A-Za-z0-9_.~\/-]+$/.test(part) ? part : "'" + part.replaceAll("'", "'\\''") + "'",
		)
		.join(" ")
}

const lineSummary = z.union([
	z.object({ additions: z.number().int().nonnegative(), deletions: z.number().int().nonnegative() }),
	z.object({ unavailable: z.string() }),
])
const fileSummary = z.object({
	target: z.string(),
	contentChanged: z.boolean(),
	recordOnly: z.boolean(),
	modeChanged: z.boolean(),
	mode: z.number().optional(),
	currentMode: z.number().optional(),
	lines: lineSummary,
})
const directorySummary = z.object({
	recordOnly: z.boolean(),
	changes: z.array(z.object({ kind: z.string(), path: z.string(), lines: lineSummary })),
	createdDirectories: z.array(z.string()),
	removedDirectories: z.array(z.string()),
})
const commandSummary = z.object({
	command: z.union([
		z.object({ kind: z.literal("callback") }),
		z.object({
			kind: z.literal("command"),
			executable: z.string(),
			arguments: z.union([z.array(z.string()), z.literal("hidden")]),
		}),
	]),
})

function lineText(lines: z.infer<typeof lineSummary>) {
	return "unavailable" in lines
		? "[" + lines.unavailable + "; line counts unavailable]"
		: "+" + lines.additions + " -" + lines.deletions
}

function changeSummary(plan: Entry["plan"], heading: string) {
	const file = fileSummary.safeParse(plan.data)
	if (file.success) {
		const d = file.data
		if (d.recordOnly && !plan.warnings?.length) return []
		const rows = [d.contentChanged ? heading + "  " + lineText(d.lines) : heading]
		if (d.modeChanged) {
			const octal = (mode: number | undefined) =>
				mode === undefined ? "default" : "0" + mode.toString(8)
			rows.push("   Mode " + octal(d.currentMode) + " -> " + octal(d.mode))
		}
		return rows
	}
	const directory = directorySummary.safeParse(plan.data)
	if (directory.success) {
		const d = directory.data
		if (d.recordOnly && !plan.warnings?.length) return []
		return [
			heading,
			...d.changes.map((item) => "   " + item.kind + " " + lineText(item.lines) + "  " + item.path),
			...d.createdDirectories.map((path) => "   Create directory " + path),
			...d.removedDirectories.map((path) => "   Remove directory if empty " + path),
		]
	}
	const command = commandSummary.safeParse(plan.data)
	if (command.success && (plan.kind === "change" || plan.kind === "run")) {
		const d = command.data.command
		if (d.kind === "callback") return [heading, "   Run TypeScript callback (changes unknown)"]
		return [
			heading,
			"   Run " +
				shellCommand([d.executable, ...(Array.isArray(d.arguments) ? d.arguments : [])]) +
				(d.arguments === "hidden" ? " [arguments withheld]" : ""),
		]
	}
	return [heading]
}

export const conflict = z.object({
	code: z.literal("SYNC_CONFLICT"),
	target: z.string(),
	source: z.string().optional(),
	direction: z.string(),
	wouldOverwrite: z.string(),
	baselineKnown: z.boolean(),
	localChanged: z.boolean().nullable(),
	sourceChanged: z.boolean().nullable(),
	modeChanged: z.boolean(),
})
const flag = (value: boolean | null) => (value === null ? "unknown" : value ? "yes" : "no")

const marks = { ok: "✓", warn: "!", skip: "·", change: "~", blocked: "×", run: "▶" }
export function planText(entries: readonly Entry[], display: "summary" | "diff" | "status") {
	const lines: string[] = []
	let recordOnly = 0
	let satisfied = 0
	for (const { resource, plan } of entries) {
		const details = describePlan(resource, plan)
		if (display === "summary" && plan.kind === "ok" && !plan.warnings?.length) {
			satisfied++
			continue
		}
		const heading = [marks[plan.kind], resource.id, details.summary].filter(Boolean).join("  ")
		if (display === "summary" && (plan.kind === "change" || plan.kind === "run")) {
			const rows = changeSummary(plan, heading)
			if (!rows.length) recordOnly++
			lines.push(...rows)
		} else {
			lines.push(heading)
		}
		if (plan.kind === "blocked" && display !== "summary") {
			const result = conflict.safeParse(plan.data)
			if (result.success) {
				const d = result.data
				lines.push(
					"   " +
						d.direction +
						" would overwrite " +
						d.wouldOverwrite +
						" · " +
						(d.source ?? "generated by " + resource.id) +
						(d.direction === "apply" ? " → " : " ← ") +
						d.target,
				)
				lines.push(
					"   Trusted baseline " +
						flag(d.baselineKnown) +
						", source changed " +
						flag(d.sourceChanged) +
						", local changed " +
						flag(d.localChanged) +
						", mode changed " +
						flag(d.modeChanged),
				)
			}
		}
		for (const warning of details.warnings ?? []) lines.push("   ! " + warning)
		if (display === "diff" && details.diff) lines.push(details.diff.trimEnd())
	}
	if (recordOnly)
		lines.push("Record only " + recordOnly + (recordOnly === 1 ? " resource" : " resources"))
	if (satisfied) lines.push(satisfied + " already satisfied")
	return lines.join("\n") || "No resources selected."
}
export function outcomeText(outcomes: Outcome[]) {
	return outcomes
		.flatMap((o) => [
			[o.status, o.id, o.error?.message ?? o.summary, o.verified === false ? "(unverified)" : undefined]
				.filter(Boolean)
				.join("  "),
			...(o.warnings ?? []).map((w) => "   ! " + w),
		])
		.join("\n")
}

export type Choice = { id: string; section: "install" | "run"; summary?: string; data?: unknown }
const actionStatus = z.object({ lastSuccess: z.string().nullable(), incomplete: z.boolean() })

export function choices(entries: Entry[]): Choice[] {
	const results: Choice[] = []
	for (const { resource, plan } of entries) {
		const { manual } = resource
		if (!manual) continue
		const metadata = plan.data
		if (
			manual === "install" &&
			(plan.kind !== "warn" ||
				(metadata &&
					typeof metadata === "object" &&
					"manualAvailable" in metadata &&
					metadata.manualAvailable === false))
		)
			continue
		const status = actionStatus.safeParse(metadata)
		const summary =
			status.success && status.data.lastSuccess
				? [
						plan.summary,
						"last success " + status.data.lastSuccess,
						status.data.incomplete ? "incomplete attempt" : undefined,
					]
						.filter(Boolean)
						.join(" · ")
				: plan.summary
		results.push({ id: resource.id, section: manual, summary, data: metadata })
	}
	return results
}

export async function promptActions(available: Choice[], hide: (text: string) => string) {
	const groups = (["install", "run"] as const).flatMap((section) => {
		const group = available.filter((item) => item.section === section)
		if (!group.length) return []
		return [
			new Separator(section === "install" ? "Install or update" : "Run manually"),
			...group.map(({ id, summary }) => ({
				name: hide(id + (summary ? "  " + summary : "")),
				value: id,
			})),
		]
	})
	const stop = new AbortController()
	const quit = (char: string) => {
		if (char === "q") stop.abort()
	}
	process.stdin.on("keypress", quit)
	try {
		return await checkbox<string>(
			{ message: "Select actions (q to cancel)", choices: groups },
			{ signal: stop.signal },
		)
	} catch (error) {
		if (stop.signal.aborted) return []
		throw error
	} finally {
		process.stdin.off("keypress", quit)
	}
}
