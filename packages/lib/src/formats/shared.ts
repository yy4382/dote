import { isDeepStrictEqual } from "node:util"
import type { JsonValue } from "@dote/core"

export type Json = JsonValue

export type Presence = { present: false } | { present: true; value: Json }

export class FieldError extends Error {
	readonly code: string
	readonly pointer: string | undefined
	constructor(code: string, message: string, pointer?: string) {
		super(pointer === undefined ? message : `${message} (${pointer})`)
		this.name = "FieldError"
		this.code = code
		this.pointer = pointer
	}
}

export function pointer(path: readonly string[]): string {
	return path.map((part) => `/${part.replaceAll("~", "~0").replaceAll("/", "~1")}`).join("")
}

export function record(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false
	const proto: unknown = Object.getPrototypeOf(value)
	return proto === Object.prototype || proto === null
}

export function jsonValue(value: unknown, path: readonly string[] = [], depth = 0): Json {
	if (depth > 100) throw new FieldError("INVALID_VALUE", "Field nesting is too deep", pointer(path))
	if (value === null || typeof value === "string" || typeof value === "boolean") return value
	if (typeof value === "number" && Number.isFinite(value)) {
		if (Number.isInteger(value) && !Number.isSafeInteger(value))
			throw new FieldError(
				"INVALID_VALUE",
				"Cannot preserve an integer outside the safe range",
				pointer(path),
			)
		return value
	}
	if (Array.isArray(value)) return value.map((item: unknown) => jsonValue(item, path, depth + 1))
	if (record(value)) {
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [key, jsonValue(item, [...path, key], depth + 1)]),
		)
	}
	throw new FieldError("INVALID_VALUE", "Field cannot be represented as JSON data", pointer(path))
}

export function lookup(
	value: unknown,
	path: readonly string[],
): { present: false } | { present: true; value: unknown } {
	let current: unknown = value
	for (let index = 0; index < path.length; index++) {
		if (!record(current)) {
			throw new FieldError(
				"FIELD_TYPE_CONFLICT",
				"Field parent is not an object",
				pointer(path.slice(0, index)),
			)
		}
		const key = path[index]
		if (key === undefined || !Object.hasOwn(current, key)) return { present: false }
		current = current[key]
	}
	return { present: true, value: current }
}

export function readPresence(value: unknown, path: readonly string[]): Presence {
	const found = lookup(value, path)
	return found.present ? { present: true, value: jsonValue(found.value, path) } : found
}

export function samePresence(a: Presence, b: Presence): boolean {
	return isDeepStrictEqual(a, b, { skipPrototype: true })
}

export interface StructuredDocument {
	readonly value: unknown
	set(path: readonly string[], value: Presence): string
}

export function eolOf(text: string): string {
	return text.includes("\r\n") ? "\r\n" : "\n"
}

export function replace(text: string, start: number, end: number, value: string): string {
	return text.slice(0, start) + value + text.slice(end)
}

export function lineRange(text: string, start: number, end: number): [number, number] {
	const first = text.lastIndexOf("\n", start - 1) + 1
	const next = text.indexOf("\n", end)
	return [first, next === -1 ? text.length : next + 1]
}

export function nested(path: readonly string[], value: Json): Json {
	let result = value
	for (const part of [...path].reverse()) result = Object.fromEntries([[part, result]])
	return result
}
