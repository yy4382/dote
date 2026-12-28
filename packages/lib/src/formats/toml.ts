import { parse as parseToml } from "smol-toml"
import { parseTOML } from "toml-eslint-parser"
import type { AST } from "toml-eslint-parser"
import { FieldError, eolOf, lineRange, lookup, pointer, replace } from "./shared.js"
import type { Json, StructuredDocument } from "./shared.js"

type Entry = { node: AST.TOMLKeyValue; path: string[] }
type Inline = { node: AST.TOMLInlineTable; path: string[] }

export function tomlDocument(text: string): StructuredDocument {
	let tree: AST.TOMLProgram
	let value: unknown
	try {
		tree = parseTOML(text)
		value = parseToml(text, { integersAsBigInt: "asNeeded" })
	} catch {
		throw new FieldError("INVALID_DOCUMENT", "Expected valid TOML")
	}
	const entries = new Map<string, Entry>()
	const inlines: Inline[] = []
	const tables: AST.TOMLTable[] = []
	const arrays: string[][] = []
	const collect = (node: AST.TOMLKeyValue, parent: string[]) => {
		const path = [
			...parent,
			...node.key.keys.map((key) => (key.type === "TOMLBare" ? key.name : key.value)),
		]
		entries.set(pointer(path), { node, path })
		if (node.value.type === "TOMLInlineTable") {
			inlines.push({ node: node.value, path })
			for (const child of node.value.body) collect(child, path)
		}
	}
	for (const node of tree.body[0].body) {
		if (node.type === "TOMLKeyValue") collect(node, [])
		else if (node.kind === "array" || node.resolvedKey.some((key) => typeof key === "number")) {
			arrays.push(node.resolvedKey.filter((key): key is string => typeof key === "string"))
		} else {
			tables.push(node)
			for (const child of node.body)
				collect(
					child,
					node.resolvedKey.filter((key): key is string => typeof key === "string"),
				)
		}
	}
	const preserveParents = (path: readonly string[], result: string) => {
		for (let depth = path.length - 1; depth > 0; depth--) {
			const parent = path.slice(0, depth)
			const next = tomlDocument(result)
			if (!lookup(next.value, parent).present) result = next.set(parent, { present: true, value: {} })
		}
		return result
	}
	return {
		value,
		set(path, wanted) {
			if (
				arrays.some(
					(array) => pointer(path) === pointer(array) || prefix(path, array) || prefix(array, path),
				)
			)
				throw new FieldError(
					"UNSUPPORTED_STRUCTURE",
					"Array-of-tables edits require a custom resource",
					pointer(path),
				)
			const entry = entries.get(pointer(path))
			if (entry) {
				if (wanted.present)
					return replace(
						text,
						entry.node.value.range[0],
						entry.node.value.range[1],
						tomlValue(wanted.value, path),
					)
				if (entry.node.parent.type === "TOMLInlineTable") {
					const siblings = entry.node.parent.body
					const index = siblings.indexOf(entry.node)
					const next = siblings[index + 1]
					const previous = siblings[index - 1]
					if (next) return replace(text, entry.node.range[0], next.range[0], "")
					if (previous) return replace(text, previous.range[1], entry.node.range[1], "")
					return replace(text, entry.node.range[0], entry.node.range[1], "")
				}
				const [start, end] = lineRange(text, entry.node.range[0], entry.node.range[1])
				return preserveParents(path, replace(text, start, end, ""))
			}
			const table = tables.find(
				(node) =>
					pointer(node.resolvedKey.filter((key): key is string => typeof key === "string")) ===
					pointer(path),
			)
			if (table) {
				if (
					!wanted.present &&
					table.body.length === 0 &&
					!tables.some(
						(other) =>
							other !== table &&
							prefix(
								path,
								other.resolvedKey.filter((key): key is string => typeof key === "string"),
							),
					)
				) {
					const [start, end] = lineRange(text, table.range[0], table.key.range[1])
					return preserveParents(path, replace(text, start, end, ""))
				}
				throw new FieldError(
					"UNSUPPORTED_STRUCTURE",
					"Whole-table replacement requires a custom resource",
					pointer(path),
				)
			}
			if (!wanted.present) return text
			const inline = inlines
				.filter((item) => prefix(item.path, path))
				.sort((a, b) => b.path.length - a.path.length)[0]
			if (inline) {
				const addition = `${tomlKey(path.slice(inline.path.length))} = ${tomlValue(wanted.value, path)}`
				return replace(
					text,
					inline.node.range[1] - 1,
					inline.node.range[1] - 1,
					`${inline.node.body.length ? ", " : " "}${addition} `,
				)
			}
			const parent = tables
				.filter((node) =>
					prefix(
						node.resolvedKey.filter((key): key is string => typeof key === "string"),
						path,
					),
				)
				.sort((a, b) => b.resolvedKey.length - a.resolvedKey.length)[0]
			const relative = parent ? path.slice(parent.resolvedKey.length) : path
			const item = parent?.body.at(-1)
			const firstTable = tree.body[0].body.find((node) => node.type === "TOMLTable")
			const offset = parent
				? lineRange(text, item?.range[0] ?? parent.range[0], item?.range[1] ?? parent.key.range[1])[1]
				: (firstTable?.range[0] ?? text.length)
			const eol = eolOf(text)
			const before = offset > 0 && text[offset - 1] !== "\n" ? eol : ""
			return replace(
				text,
				offset,
				offset,
				`${before}${tomlKey(relative)} = ${tomlValue(wanted.value, path)}${eol}`,
			)
		},
	}
}

function prefix(parent: readonly string[], child: readonly string[]): boolean {
	return parent.length < child.length && parent.every((key, index) => key === child[index])
}

function tomlKey(path: readonly string[]): string {
	return path.map((key) => (/^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key))).join(".")
}

function tomlValue(value: Json, path: readonly string[]): string {
	if (value === null)
		throw new FieldError("UNSUPPORTED_VALUE", "TOML cannot represent null", pointer(path))
	if (typeof value === "string") return JSON.stringify(value)
	if (typeof value === "boolean" || typeof value === "number") return String(value)
	if (Array.isArray(value)) return `[${value.map((item: Json) => tomlValue(item, path)).join(", ")}]`
	return `{ ${Object.entries(value)
		.map(([key, item]) => `${tomlKey([key])} = ${tomlValue(item, [...path, key])}`)
		.join(", ")} }`
}
