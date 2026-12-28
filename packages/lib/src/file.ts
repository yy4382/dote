import { homedir } from "node:os"
import { extname } from "node:path"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual } from "node:util"
import { isUtf8 } from "node:buffer"
import {
	displayPath,
	expandPath,
	problem,
	type Context,
	type Dependency,
	type MaybePromise,
	type Resource,
	type Plan,
} from "@dote/core"
import {
	assertCapturePath,
	compare,
	filePreview,
	permission,
	readFile,
	recheckFile,
	saveFile,
	sourceFile,
	type Permission,
} from "./storage.js"
import { render, trackedSecrets } from "./render.js"
import { planFields, type Fields, type Format } from "./structured.js"
import { tomlDocument } from "./formats/toml.js"
import { jsonDocument } from "./formats/json.js"
import { yamlDocument } from "./formats/yaml.js"
import { jsonValue, record } from "./formats/shared.js"

type Content = string | Uint8Array
type From<T> = T | ((ctx: Context) => MaybePromise<T>)
type Whole = { source: URL; content?: never } | { source?: never; content: From<Content> }
export type FileOptions = {
	mode?: Permission
	dependsOn?: readonly Dependency[]
	sensitive?: boolean
} & (
	| (Whole & { fields?: true; format?: Format })
	| { source?: never; content?: never; fields: From<Fields>; format?: Format }
)
export interface FileResource extends Resource {
	capture?: (ctx: Context, add?: { commit: () => void }) => Plan
	release?: (ctx: Context, pointer: string) => Promise<Plan>
	cat: (ctx: Context) => Promise<string>
}
type Baseline = { hash: string; mode?: number; sensitive?: boolean }

function asText(bytes: Buffer) {
	if (!isUtf8(bytes) || bytes.includes(0)) throw problem("NOT_TEXT", "Expected UTF-8 text")
	return bytes.toString("utf8")
}

function formatOf(path: string): Format {
	switch (extname(path).toLowerCase()) {
		case ".toml":
			return "toml"
		case ".json":
			return "json"
		case ".jsonc":
			return "jsonc"
		case ".yaml":
		case ".yml":
			return "yaml"
		default:
			throw problem("INVALID_FORMAT", "Set format to json, jsonc, yaml, or toml")
	}
}
function parseFields(text: string, format: Format): Fields {
	const { value } =
		format === "toml"
			? tomlDocument(text)
			: format === "yaml"
				? yamlDocument(text)
				: jsonDocument(text, format === "jsonc")
	if (!record(value)) throw problem("INVALID_FIELDS", "The source must be an object")
	return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, jsonValue(entry, [key])]))
}

export function file(target: string, options: FileOptions): FileResource {
	const path = expandPath(target, homedir())
	const name = displayPath(path, homedir())
	const { source, dependsOn } = options
	const src = source && fileURLToPath(source)
	const template = src?.endsWith(".tmpl") ?? false
	const requested = permission(options.mode)
	if (
		[source, options.content, options.fields === true ? undefined : options.fields].filter(
			(v) => v !== undefined,
		).length !== 1
	)
		throw problem("INVALID_SOURCE", "Declare exactly one of source, content or fields for " + target)

	async function prepare(ctx: Context, release?: string) {
		const tracker = trackedSecrets(ctx)
		const current = readFile(path)
		const original = src ? sourceFile(src, ctx.repository) : undefined
		const checkSource = src ? recheckFile(src, original, ctx.repository) : undefined
		const checkTarget = recheckFile(path, current)
		if (src && !original) throw problem("MISSING_SOURCE", "Source file missing: " + src)
		const read = async () => {
			if (original) return template ? render(asText(original.bytes), tracker.context) : original.bytes
			const content =
				typeof options.content === "function" ? await options.content(tracker.context) : options.content
			if (typeof content === "string" || content instanceof Uint8Array) return Buffer.from(content)
			throw problem("INVALID_CONTENT", "Expected text or bytes for " + name)
		}
		const recheck = () => {
			checkSource?.()
			checkTarget()
		}
		if (options.fields !== undefined) {
			const format = options.format ?? formatOf(path)
			const fields =
				options.fields === true
					? parseFields(asText(await read()), format)
					: typeof options.fields === "function"
						? await options.fields(tracker.context)
						: options.fields
			if (options.sensitive || tracker.used())
				throw problem(
					"SENSITIVE_FIELDS",
					"Cannot preserve original sensitive field values. Use a restricted whole-file template",
				)
			const previous = ctx.state.get("fields")
			const edited = planFields({
				format,
				current: current ? asText(current.bytes) : undefined,
				fields,
				previous,
				release,
			})
			return {
				kind: "fields" as const,
				desired: Buffer.from(edited.text),
				edited,
				previous,
				current,
				recheck,
			}
		}
		const desired = await read()
		return {
			kind: "whole" as const,
			desired,
			sensitive: !!options.sensitive || tracker.used(),
			current,
			recheck,
		}
	}

	async function plan(ctx: Context, release?: string): Promise<Plan> {
		const preview = await prepare(ctx, release)
		const { desired, current, recheck } = preview
		if (preview.kind === "fields") {
			const { edited, previous } = preview
			const write =
				release === undefined && (current ? !desired.equals(current.bytes) : desired.length > 0)
			const chmod =
				release === undefined && requested !== undefined && current && current.mode !== requested
			const changedState = !isDeepStrictEqual(edited.state, previous)
			const data = {
				target: name,
				changes: edited.changes,
				modeChanged: !!chmod,
				mode: requested,
				currentMode: current?.mode,
				contentChanged: write,
				recordOnly: !write && !chmod && changedState,
				lines: filePreview(name, current?.bytes, desired, false).lines,
			}
			if (!write && !chmod && !changedState) return { kind: "ok", data, recheck }
			return {
				kind: "change",
				readiness: write || chmod ? "afterApply" : "now",
				data,
				recheck,
				summary: edited.changes.join(", ") || (chmod ? "Correct permissions" : "Record managed fields"),
				diff: edited.changes.join("\n"),
				apply({ state }) {
					if (write || chmod) saveFile(path, current, desired, requested)
					state.set("fields", edited.state)
					return { verified: true }
				},
			}
		}
		const base = ctx.state.get<Baseline>("whole")
		const sensitive = preview.sensitive || !!base?.sensitive
		const mode = requested ?? (sensitive ? 0o600 : undefined)
		if (sensitive && mode !== undefined && (mode & 0o077) !== 0)
			throw problem("UNSAFE_MODE", "Sensitive files require a private mode: " + name)
		const { hash, ...comparison } = compare(current, desired, base?.hash)
		const modeChanged = mode !== undefined && mode !== current?.mode
		const { diff, lines } = filePreview(name, current?.bytes, desired, sensitive)
		const { status } = comparison
		const conflict = status === "unbased" || status === "local" || status === "both"
		const write = status !== "equal" || modeChanged
		const recorded =
			base?.hash === hash && sensitive === !!base.sensitive && (mode === undefined || base.mode === mode)
		const data = {
			target: name,
			source: src,
			direction: "apply",
			...comparison,
			modeChanged,
			mode,
			currentMode: current?.mode,
			sensitive,
			contentChanged: status !== "equal",
			recordOnly: !write && !recorded,
			overwrite: conflict && !!ctx.force,
			lines,
		}
		if (conflict && !ctx.force) {
			const summary =
				status === "unbased"
					? "No trusted baseline. Compare the existing target and source first"
					: status === "both"
						? "Source and local file both changed. Merge them before deploying"
						: src && !template && !sensitive && current
							? "Local edits would be overwritten. Review and use dote re-add"
							: "Local edits would be overwritten. Reconcile with the declaration"
			return {
				kind: "blocked",
				summary,
				diff,
				data: { ...data, code: "SYNC_CONFLICT", wouldOverwrite: "target", next: summary },
			}
		}
		if (!write && recorded) return { kind: "ok", data, recheck }
		const summary = {
			create: "Create file",
			update: "Update file",
			equal: modeChanged ? "Correct permissions" : "Record baseline",
			unbased: "Overwrite existing file (no baseline)",
			local: current ? "Overwrite local edits" : "Restore locally deleted file",
			both: current
				? "Overwrite local edits (both sides changed)"
				: "Restore locally deleted file from updated source",
		}[status]
		return {
			kind: "change",
			readiness: write ? "afterApply" : "now",
			diff,
			data,
			recheck,
			summary,
			apply({ state }) {
				if (write) saveFile(path, current, desired, mode)
				state.set("whole", {
					hash,
					mode,
					sensitive: preview.sensitive || (!!base?.sensitive && hash === base.hash),
				})
				return { verified: true }
			},
		}
	}

	function capture(ctx: Context, add?: { commit: () => void }): Plan {
		if (!src) throw problem("INVALID_SOURCE", "No source file to capture")
		assertCapturePath(ctx.repository, src)
		const local = readFile(path)
		if (!local) throw problem("MISSING_TARGET", "Cannot capture a missing file: " + name)
		const original = sourceFile(src, ctx.repository)
		if (!original && !add) throw problem("MISSING_SOURCE", "Missing source file: " + src)
		const base = ctx.state.get<Baseline>("whole")
		if (base?.sensitive)
			throw problem("SENSITIVE_CAPTURE", "Cannot capture a previously sensitive target")
		const comparison = original
			? compare(local, original.bytes, add ? undefined : base?.hash)
			: undefined
		const modeChanged = requested !== undefined && requested !== local.mode
		const warnings = modeChanged
			? ["Local permissions differ. Use dote apply to correct them."]
			: undefined
		const status = comparison?.status ?? "create"
		const data = {
			target: name,
			source: src,
			direction: add ? "add" : "re-add",
			status,
			baselineKnown: comparison?.baselineKnown ?? false,
			localChanged: comparison?.localChanged ?? null,
			sourceChanged: comparison?.sourceChanged ?? null,
			modeChanged,
		}
		const { diff } = filePreview(name, original?.bytes, local.bytes, false)
		if (status === "unbased" || status === "both" || status === "update") {
			const summary =
				status === "update"
					? "Source has changed. Preview dote apply"
					: status === "both"
						? "Both sides changed. Merge the files first"
						: "Different contents without a common baseline. Compare both files"
			return {
				kind: "blocked",
				summary,
				diff,
				data: { ...data, code: "SYNC_CONFLICT", wouldOverwrite: "source", next: summary },
			}
		}
		const checkTarget = recheckFile(path, local)
		const checkSource = recheckFile(src, original, ctx.repository)
		const recheck = () => {
			checkTarget()
			checkSource()
		}
		if (!add && status === "equal" && base?.hash === local.hash)
			return { kind: "ok", data, warnings, recheck }
		return {
			kind: "change",
			readiness: "now",
			data,
			diff,
			recheck,
			warnings,
			summary: add
				? "Capture file and add mapping"
				: status === "equal"
					? "Record baseline"
					: "Update source file",
			apply({ state }) {
				if (status !== "equal")
					saveFile(src, original, local.bytes, original?.mode ?? (local.mode & 0o100 ? 0o700 : 0o600))
				checkTarget()
				add?.commit()
				if (readFile(src)?.hash !== local.hash)
					throw problem("VERIFICATION_FAILED", "Source changed during capture")
				state.set("whole", { hash: local.hash, mode: modeChanged ? base?.mode : requested })
				return { verified: true }
			},
		}
	}
	return {
		id: "file:" + name,
		source,
		dependsOn,
		targets: [{ kind: "file", path: name }],
		plan: (ctx) => plan(ctx),
		capture:
			src && !template && !options.sensitive && options.fields === undefined ? capture : undefined,
		release: options.fields === undefined ? undefined : plan,
		async cat(ctx) {
			const preview = await prepare(ctx)
			if (preview.kind === "fields") return preview.edited.changes.join("\n")
			return preview.sensitive ? "[sensitive]" : asText(preview.desired)
		},
	}
}
