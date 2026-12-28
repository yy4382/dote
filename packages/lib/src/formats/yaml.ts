import { isAlias, isMap, isNode, isScalar, parseDocument, stringify, visit } from "yaml"
import type { Pair, YAMLMap } from "yaml"
import { FieldError, eolOf, lineRange, nested, pointer, replace } from "./shared.js"
import type { StructuredDocument } from "./shared.js"

export function yamlDocument(text: string): StructuredDocument {
	const document = parseDocument(text, { keepSourceTokens: true, prettyErrors: false, uniqueKeys: true })
	if (document.errors.length || (document.contents !== null && !isMap(document.contents)))
		throw new FieldError("INVALID_DOCUMENT", "Expected a valid YAML mapping")
	visit(document, {
		Node(_key, node) {
			if (isAlias(node) || ("anchor" in node && node.anchor) || node.tag)
				throw new FieldError(
					"UNSUPPORTED_STRUCTURE",
					"YAML aliases, anchors and explicit tags require a custom resource",
				)
		},
		Pair(_key, pair) {
			if (!isScalar(pair.key) || typeof pair.key.value !== "string")
				throw new FieldError("UNSUPPORTED_STRUCTURE", "YAML mapping keys must be strings")
		},
	})
	const value: unknown = document.contents === null ? {} : document.toJS({ maxAliasCount: 0 })
	return {
		value,
		set(path, wanted) {
			if (!isMap(document.contents)) {
				if (!wanted.present) return text
				return (
					text +
					(text && !text.endsWith("\n") ? eolOf(text) : "") +
					stringify(nested(path, wanted.value))
				)
			}
			let parent: YAMLMap = document.contents
			let index = 0
			let pair: Pair | undefined
			for (; index < path.length; index++) {
				const key = path[index]
				pair = parent.items.find((entry) => isScalar(entry.key) && entry.key.value === key)
				if (!pair || index === path.length - 1) break
				if (!isMap(pair.value))
					throw new FieldError(
						"FIELD_TYPE_CONFLICT",
						"Field parent is not an object",
						pointer(path.slice(0, index + 1)),
					)
				parent = pair.value
			}
			if (pair && index === path.length - 1) {
				if (!isNode(pair.key) || !pair.key.range)
					throw new FieldError("UNSUPPORTED_STRUCTURE", "Cannot locate YAML key", pointer(path))
				if (wanted.present) {
					if (!isNode(pair.value) || !pair.value.range) {
						const colon = text.indexOf(":", pair.key.range[1])
						if (colon === -1)
							throw new FieldError("UNSUPPORTED_STRUCTURE", "Cannot locate YAML value", pointer(path))
						return replace(text, colon + 1, colon + 1, ` ${JSON.stringify(wanted.value)}`)
					}
					const [start, end] = pair.value.range
					const trailing = text.slice(start, end).endsWith("\n") ? eolOf(text) : ""
					const lead = start === end && text[start - 1] === ":" ? " " : ""
					const gap = start === end && text[start] === "#" ? " " : ""
					return replace(text, start, end, lead + JSON.stringify(wanted.value) + gap + trailing)
				}
				const end = isNode(pair.value) && pair.value.range ? pair.value.range[1] : pair.key.range[1]
				if (parent.flow) {
					const at = parent.items.indexOf(pair)
					const next = parent.items[at + 1]
					const previous = parent.items[at - 1]
					if (next && isNode(next.key) && next.key.range)
						return replace(text, pair.key.range[0], next.key.range[0], "")
					if (previous && isNode(previous.value) && previous.value.range)
						return replace(text, previous.value.range[1], end, "")
					return replace(text, pair.key.range[0], end, "")
				}
				if (parent.items.length === 1 && parent.range) {
					const [start, finish] = parent.range
					return replace(
						text,
						start,
						finish,
						"{}" + (text.slice(start, finish).endsWith("\n") ? eolOf(text) : ""),
					)
				}
				const [start, finish] = lineRange(
					text,
					pair.key.range[0],
					end > 0 && text[end - 1] === "\n" ? end - 1 : end,
				)
				return replace(text, start, finish, "")
			}
			if (!wanted.present) return text
			if (parent.flow && parent.range) {
				const tail = path.slice(index)
				const first = tail[0]
				if (first === undefined) throw new FieldError("INVALID_PATH", "Empty field path")
				const addition = `${JSON.stringify(first)}: ${JSON.stringify(nested(tail.slice(1), wanted.value))}`
				return replace(
					text,
					parent.range[1] - 1,
					parent.range[1] - 1,
					`${parent.items.length ? ", " : " "}${addition} `,
				)
			}
			const first = parent.items[0]
			if (!parent.range || !first || !isNode(first.key) || !first.key.range)
				throw new FieldError("UNSUPPORTED_STRUCTURE", "Cannot locate YAML mapping", pointer(path))
			const start = first.key.range[0]
			const lineStart = text.lastIndexOf("\n", start - 1) + 1
			const indentation = text.slice(lineStart, start)
			if (!/^ *$/.test(indentation))
				throw new FieldError("UNSUPPORTED_STRUCTURE", "Cannot preserve YAML indentation", pointer(path))
			const offset = parent.range[1]
			const eol = eolOf(text)
			const addition = stringify(nested(path.slice(index), wanted.value))
				.trimEnd()
				.split("\n")
				.map((line) => indentation + line)
				.join(eol)
			return replace(
				text,
				offset,
				offset,
				`${offset && text[offset - 1] !== "\n" ? eol : ""}${addition}${eol}`,
			)
		},
	}
}
