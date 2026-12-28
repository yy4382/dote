import { isDeepStrictEqual } from "node:util"
import { z } from "zod"
import { jsonDocument } from "./formats/json.js"
import { tomlDocument } from "./formats/toml.js"
import { yamlDocument } from "./formats/yaml.js"
import {
	FieldError,
	jsonValue,
	lookup,
	pointer,
	readPresence,
	record,
	samePresence,
} from "./formats/shared.js"
import type { Json, Presence, StructuredDocument } from "./formats/shared.js"

export type Format = "toml" | "json" | "jsonc" | "yaml"
export const remove: unique symbol = Symbol.for("dote.fields.remove")
export type Field = Json | typeof remove | Fields
export interface Fields {
	readonly [key: string]: Field
}
export { FieldError }

type Claim = { path: string[]; original: Presence; last: Presence }
type State = { version: 1; claims: Claim[]; parents: string[][] }
type Declaration = { path: string[]; wanted: Presence }

export interface PlanFieldsOptions {
	format: Format
	current: string | undefined
	fields: Fields
	previous?: unknown
	release?: string
}

export function planFields({ format, current, fields, previous, release }: PlanFieldsOptions): {
	text: string
	state: unknown
	changes: string[]
} {
	const desired = declarations(fields)
	const prior = parseState(previous)
	let text = current ?? ""
	let document = parseDocument(
		format,
		current === undefined && (format === "json" || format === "jsonc") ? "{}" : text,
	)
	const changes: string[] = []
	const claims = new Map(prior.claims.map((claim) => [pointer(claim.path), claim]))
	const wanted = new Map(desired.map((declaration) => [pointer(declaration.path), declaration]))
	const parents = new Map(prior.parents.map((path) => [pointer(path), path]))

	if (release !== undefined) {
		const path = parsePointer(release)
		const key = pointer(path)
		const claim = claims.get(key)
		if (!claim || wanted.has(key) || desired.some((item) => overlaps(path, item.path))) {
			throw new FieldError(
				"FIELD_NOT_RELEASABLE",
				"Only an omitted, previously managed leaf can be released",
				key,
			)
		}
		claims.delete(key)
		for (const [id, parent] of parents) {
			if (overlaps(parent, path) && ![...claims.values()].some((other) => overlaps(parent, other.path)))
				parents.delete(id)
		}
		return { text, state: state(claims, parents), changes: [`Release ${key}`] }
	}

	const union = [...prior.claims.map((claim) => claim.path), ...desired.map((item) => item.path)]
	for (let i = 0; i < union.length; i++) {
		for (let j = i + 1; j < union.length; j++) {
			const a = union[i],
				b = union[j]
			if (a && b && overlaps(a, b) && pointer(a) !== pointer(b))
				throw new FieldError("FIELD_SHAPE_CONFLICT", "Managed field paths overlap", pointer(a))
		}
	}

	const set = (path: string[], value: Presence) => {
		const result = document.set(path, value)
		const next = parseDocument(format, result)
		if (
			!samePresence(readPresence(next.value, path), value) ||
			!isDeepStrictEqual(expectEdit(document.value, path, value), next.value, { skipPrototype: true })
		)
			throw new FieldError(
				"UNSUPPORTED_STRUCTURE",
				"Cannot safely edit field without changing unmanaged data",
				pointer(path),
			)
		text = result
		document = next
	}

	for (const claim of prior.claims) {
		const key = pointer(claim.path)
		if (wanted.has(key)) continue
		const local = readPresence(document.value, claim.path)
		if (samePresence(local, claim.original)) {
			changes.push(`Release ${key}`)
		} else if (samePresence(local, claim.last)) {
			set(claim.path, claim.original)
			changes.push(`Restore ${key}`)
		} else {
			throw Object.assign(
				new FieldError("FIELD_CONFLICT", "Local field changed before restoration", key),
				{ details: { releasable: true } },
			)
		}
		claims.delete(key)
	}

	for (const declaration of desired) {
		const key = pointer(declaration.path)
		const local = readPresence(document.value, declaration.path)
		const old = claims.get(key)
		if (old && !samePresence(local, old.last) && !samePresence(local, declaration.wanted))
			throw new FieldError("FIELD_CONFLICT", "Local managed field changed", key)
		for (let depth = 1; declaration.wanted.present && depth < declaration.path.length; depth++) {
			const parent = declaration.path.slice(0, depth)
			if (!lookup(document.value, parent).present) parents.set(pointer(parent), parent)
		}
		if (!samePresence(local, declaration.wanted)) {
			set(declaration.path, declaration.wanted)
			changes.push(`${declaration.wanted.present ? "Set" : "Remove"} ${key}`)
		} else if (!old) {
			changes.push(`Claim ${key}`)
		}
		claims.set(key, {
			path: declaration.path,
			original: old?.original ?? local,
			last: declaration.wanted,
		})
	}

	for (const path of [...parents.values()].sort((a, b) => b.length - a.length)) {
		const key = pointer(path)
		const local = lookup(document.value, path)
		if (!local.present) parents.delete(key)
		else if (
			record(local.value) &&
			Object.keys(local.value).length === 0 &&
			!desired.some((item) => overlaps(path, item.path))
		) {
			set(path, { present: false })
			changes.push("Remove empty parent " + key)
			parents.delete(key)
		}
	}
	return { text, state: state(claims, parents), changes }
}

function parseDocument(format: Format, text: string): StructuredDocument {
	switch (format) {
		case "json":
			return jsonDocument(text, false)
		case "jsonc":
			return jsonDocument(text, true)
		case "toml":
			return tomlDocument(text)
		case "yaml":
			return yamlDocument(text)
	}
}

function declarations(fields: Fields): Declaration[] {
	if (!record(fields)) throw new FieldError("INVALID_FIELDS", "Field declarations must be an object")
	const result: Declaration[] = []
	const visit = (value: unknown, path: string[], depth: number) => {
		if (depth > 100) throw new FieldError("INVALID_FIELDS", "Field nesting is too deep", pointer(path))
		if (value === remove) result.push({ path, wanted: { present: false } })
		else if (record(value)) {
			for (const [key, child] of Object.entries(value)) visit(child, [...path, key], depth + 1)
		} else result.push({ path, wanted: { present: true, value: jsonValue(value, path) } })
	}
	for (const [key, value] of Object.entries(fields)) visit(value, [key], 1)
	return result
}

function parsePointer(value: string): string[] {
	if (!value.startsWith("/") || /~(?![01])/u.test(value))
		throw new FieldError("INVALID_POINTER", "Expected a leaf JSON Pointer")
	return value
		.slice(1)
		.split("/")
		.map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
}

const storedPath = z.array(z.string()).min(1).max(100)
const storedValue = z.discriminatedUnion("present", [
	z.object({ present: z.literal(false) }),
	z.object({ present: z.literal(true), value: z.unknown().transform((value) => jsonValue(value)) }),
])
const storedFields = z.object({
	version: z.literal(1),
	claims: z.array(z.object({ path: storedPath, original: storedValue, last: storedValue })),
	parents: z.array(storedPath),
})
function parseState(value: unknown): State {
	if (value === undefined) return { version: 1, claims: [], parents: [] }
	const parsed = storedFields.safeParse(value)
	if (!parsed.success) throw new FieldError("INVALID_FIELD_STATE", "Unrecognized field state")
	const paths = new Set<string>()
	for (const { path } of parsed.data.claims) {
		const key = pointer(path)
		if (paths.has(key)) throw new FieldError("INVALID_FIELD_STATE", "Duplicate field claim", key)
		paths.add(key)
	}
	return parsed.data
}

function overlaps(a: readonly string[], b: readonly string[]): boolean {
	const length = Math.min(a.length, b.length)
	return a.slice(0, length).every((key, index) => key === b[index])
}

function state(claims: Map<string, Claim>, parents: Map<string, string[]>): State {
	return { version: 1, claims: [...claims.values()], parents: [...parents.values()] }
}

function expectEdit(current: unknown, path: readonly string[], wanted: Presence): unknown {
	const [key, ...tail] = path
	if (key === undefined || !record(current))
		throw new FieldError("FIELD_TYPE_CONFLICT", "Field parent is not an object", pointer(path))
	const output = { ...current }
	if (tail.length) {
		const child = Object.hasOwn(current, key) ? current[key] : {}
		return { ...output, [key]: expectEdit(child, tail, wanted) }
	}
	if (wanted.present) return { ...output, [key]: wanted.value }
	delete output[key]
	return output
}
