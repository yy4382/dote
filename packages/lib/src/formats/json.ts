import {
	applyEdits,
	createScanner,
	findNodeAtLocation,
	getNodeValue,
	modify,
	parseTree,
} from "jsonc-parser"
import type { Node as JsonNode, ParseError } from "jsonc-parser"
import { FieldError, eolOf, lineRange, pointer } from "./shared.js"
import type { StructuredDocument } from "./shared.js"

export function jsonDocument(text: string, comments: boolean): StructuredDocument {
	const errors: ParseError[] = []
	const tree = parseTree(text, errors, {
		allowTrailingComma: comments,
		disallowComments: !comments,
	})
	if (errors.length || tree?.type !== "object")
		throw new FieldError("INVALID_DOCUMENT", "Expected a valid object document")
	checkKeys(tree, [])
	const value: unknown = getNodeValue(tree)
	return {
		value,
		set(path, wanted) {
			if (!wanted.present) return removeProperty(text, tree, path)
			const indentation = text.match(/(?:^|\n)([\t ]+)"/)?.[1]
			return applyEdits(
				text,
				modify(text, [...path], wanted.value, {
					formattingOptions: {
						insertSpaces: !indentation?.includes("\t"),
						tabSize: indentation?.length || 2,
						eol: eolOf(text),
					},
				}),
			)
		},
	}
}

function removeProperty(text: string, tree: JsonNode, path: readonly string[]) {
	const property = findNodeAtLocation(tree, [...path])?.parent
	const siblings = property?.parent?.children
	if (property?.type !== "property" || !siblings)
		throw new FieldError("UNSUPPORTED_STRUCTURE", "Cannot locate JSON property", pointer(path))

	const scanner = createScanner(text, true)
	const commaAfter = (node: JsonNode) => {
		scanner.setPosition(node.offset + node.length)
		scanner.scan()
		const offset = scanner.getTokenOffset()
		return text[offset] === "," ? offset : undefined
	}
	const previous = siblings[siblings.indexOf(property) - 1]
	const comma = commaAfter(property) ?? (previous && commaAfter(previous))
	const end = property.offset + property.length
	const until = comma === end ? end + 1 : end
	const [startOfLine, endOfLine] = lineRange(text, property.offset, until)
	const ownLine =
		!text.slice(startOfLine, property.offset).trim() && !text.slice(until, endOfLine).trim()
	const offset = ownLine ? startOfLine : property.offset
	const edits = [{ offset, length: (ownLine ? endOfLine : until) - offset, content: "" }]
	if (comma !== undefined && comma !== end) edits.push({ offset: comma, length: 1, content: "" })
	return applyEdits(text, edits)
}

function checkKeys(node: JsonNode, path: string[]): void {
	if (node.type === "object") {
		const keys = new Set<string>()
		for (const property of node.children ?? []) {
			const key: unknown = property.children?.[0]?.value
			const child = property.children?.[1]
			if (typeof key !== "string" || !child || keys.has(key))
				throw new FieldError("INVALID_DOCUMENT", "Duplicate or invalid object key", pointer(path))
			keys.add(key)
			checkKeys(child, [...path, key])
		}
	} else if (node.type === "array") {
		for (const child of node.children ?? []) checkKeys(child, path)
	}
}
