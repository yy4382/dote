import assert from "node:assert/strict"
import { createRequire } from "node:module"
import test from "node:test"
import { FieldError, planFields, remove } from "../packages/lib/build/structured.js"

const require = createRequire(new URL("../packages/lib/package.json", import.meta.url))
const { parse: parseJsonc } = require("jsonc-parser")
const { parse: readToml } = require("smol-toml")
const parseToml = (text) => JSON.parse(JSON.stringify(readToml(text)))
const { parse: parseYaml } = require("yaml")
const parse = (format, text) =>
	format === "toml" ? parseToml(text) : format === "yaml" ? parseYaml(text) : parseJsonc(text)
const error = (code, pointer) => (err) =>
	err instanceof FieldError && err.code === code && (pointer === undefined || err.pointer === pointer)
const fixtures = {
	json: '{\n  "model": "old",\n  "features": { "a": false, "b": true },\n  "unmanaged": "keep"\n}\n',
	jsonc:
		'// configuration\n{\n  "model": "old", // selected model\n  "features": { "a": false, "b": true },\n  "unmanaged": "keep", // user preference\n}\n',
	yaml: "# configuration\nmodel: old # selected model\nfeatures:\n  a: false\n  b: true\nunmanaged: keep # user preference\n",
	toml: '# configuration\nmodel = "old" # selected model\nunmanaged = "keep" # user preference\n[features]\na = false\nb = true\n',
}

for (const format of ["json", "jsonc", "yaml", "toml"]) {
	test(`${format} restores original fields and removes added fields while preserving unmanaged data`, () => {
		const first = planFields({
			format,
			current: fixtures[format],
			fields: { model: "new", features: { a: true, c: true } },
		})
		assert.deepEqual(parse(format, first.text), {
			model: "new",
			unmanaged: "keep",
			features: { a: true, b: true, c: true },
		})
		assert.deepEqual(first.changes, ["Set /model", "Set /features/a", "Set /features/c"])
		const next = planFields({
			format,
			current: first.text,
			fields: { model: "new" },
			previous: first.state,
		})
		assert.deepEqual(parse(format, next.text), {
			model: "new",
			unmanaged: "keep",
			features: { a: false, b: true },
		})
		const last = planFields({ format, current: next.text, fields: {}, previous: next.state })
		assert.deepEqual(parse(format, last.text), parse(format, fixtures[format]))
		assert.deepEqual(last.state.claims, [])
		if (format !== "json") {
			assert.match(last.text, /# configuration|\/\/ configuration/u)
			assert.match(last.text, /selected model/u)
			assert.match(last.text, /user preference/u)
		}
	})

	test(`${format} converges without rewriting unchanged fields or advancing original values`, () => {
		const fields = { model: "new", features: { a: true } }
		const first = planFields({ format, current: fixtures[format], fields })
		const snapshot = JSON.stringify(first.state)
		const again = planFields({ format, current: first.text, fields, previous: first.state })
		assert.equal(again.text, first.text)
		assert.deepEqual(again.state, first.state)
		assert.deepEqual(again.changes, [])
		assert.equal(JSON.stringify(first.state), snapshot)
		const updated = planFields({
			format,
			current: again.text,
			fields: { model: "newer", features: { a: true } },
			previous: again.state,
		})
		const restore = planFields({ format, current: updated.text, fields: {}, previous: updated.state })
		assert.deepEqual(parse(format, restore.text), parse(format, fixtures[format]))
	})

	test(`${format} treats arrays as a single managed field`, () => {
		const first = planFields({ format, current: undefined, fields: { list: ["a", { enabled: true }] } })
		assert.deepEqual(parse(format, first.text).list, ["a", { enabled: true }])
		assert.equal(first.state.claims.length, 1)
		assert.deepEqual(first.state.claims[0].path, ["list"])
		const next = planFields({
			format,
			current: first.text,
			fields: { list: ["b"] },
			previous: first.state,
		})
		assert.deepEqual(parse(format, next.text).list, ["b"])
	})

	test(`${format} deletes explicitly managed absent fields and restores their originals`, () => {
		const first = planFields({ format, current: fixtures[format], fields: { model: remove } })
		assert.equal(Object.hasOwn(parse(format, first.text), "model"), false)
		const unchanged = planFields({
			format,
			current: first.text,
			fields: { model: remove },
			previous: first.state,
		})
		assert.deepEqual(unchanged.changes, [])
		const last = planFields({ format, current: first.text, fields: {}, previous: first.state })
		assert.equal(parse(format, last.text).model, "old")
	})

	test(`${format} refuses local changes and releases only the omitted selected field`, () => {
		const first = planFields({
			format,
			current: fixtures[format],
			fields: { model: "new", features: { a: true } },
		})
		const local = first.text.replace(/"new"/u, '"custom"')
		assert.throws(
			() => planFields({ format, current: local, fields: {}, previous: first.state }),
			error("FIELD_CONFLICT", "/model"),
		)
		assert.throws(
			() => planFields({ format, current: local, fields: { model: "new" }, previous: first.state }),
			error("FIELD_CONFLICT", "/model"),
		)
		const released = planFields({
			format,
			current: local,
			fields: {},
			previous: first.state,
			release: "/model",
		})
		assert.equal(released.text, local)
		assert.deepEqual(released.changes, ["Release /model"])
		assert.deepEqual(
			released.state.claims,
			first.state.claims.filter((claim) => claim.path[0] !== "model"),
		)
		assert.throws(
			() =>
				planFields({
					format,
					current: local,
					fields: { model: remove },
					previous: first.state,
					release: "/model",
				}),
			error("FIELD_NOT_RELEASABLE"),
		)
		assert.throws(
			() =>
				planFields({ format, current: local, fields: {}, previous: first.state, release: "/unknown" }),
			error("FIELD_NOT_RELEASABLE"),
		)
	})

	test(`${format} removes only empty parents it created`, () => {
		const first = planFields({ format, current: undefined, fields: { created: { child: true } } })
		const restored = planFields({ format, current: first.text, fields: {}, previous: first.state })
		const value = parse(format, restored.text) ?? {}
		assert.equal(Object.hasOwn(value, "created"), false)
		assert.deepEqual(restored.state.parents, [])
		const concurrent = planFields({
			format,
			current: first.text,
			fields: { created: { extra: "user", child: true } },
		})
		const keepExtra = planFields({ format, current: concurrent.text, fields: {}, previous: first.state })
		assert.deepEqual(parse(format, keepExtra.text).created, { extra: "user" })
	})

	test(`${format} keeps literal dots and pointer escapes in keys`, () => {
		const fields = { "editor.fontSize": 16, "a/b": { "~key": true }, editor: { fontSize: 12 } }
		const first = planFields({ format, current: undefined, fields })
		const value = parse(format, first.text)
		assert.equal(value["editor.fontSize"], 16)
		assert.equal(value.editor.fontSize, 12)
		assert.equal(value["a/b"]["~key"], true)
		const released = planFields({
			format,
			current: first.text,
			fields: { editor: { fontSize: 12 } },
			previous: first.state,
			release: "/a~1b/~0key",
		})
		assert.equal(released.text, first.text)
		assert(!released.state.claims.some((claim) => claim.path[0] === "a/b"))
	})
}

test("a release can preserve a parent replaced with a scalar", () => {
	const first = planFields({
		format: "json",
		current: '{"features":{"a":false}}',
		fields: { features: { a: true } },
	})
	const released = planFields({
		format: "json",
		current: '{"features":"custom"}',
		fields: {},
		previous: first.state,
		release: "/features/a",
	})
	assert.equal(released.text, '{"features":"custom"}')
	assert.deepEqual(released.state.claims, [])
})

test("null is a managed JSON value independent from absence", () => {
	const first = planFields({ format: "json", current: '{"a":null}', fields: { a: "value", b: null } })
	const last = planFields({ format: "json", current: first.text, fields: {}, previous: first.state })
	assert.deepEqual(JSON.parse(last.text), { a: null })
	assert.throws(
		() => planFields({ format: "toml", current: "", fields: { a: null } }),
		error("UNSUPPORTED_VALUE", "/a"),
	)
})

test("existing JSONC scalar edits preserve unrelated bytes and comments", () => {
	const current = '{\r\n\t"editor.fontSize" : 11, // keep me\r\n\t"other": {"theme":"dark"},\r\n}\r\n'
	const result = planFields({ format: "jsonc", current, fields: { "editor.fontSize": 18 } })
	assert.equal(result.text, current.replace("11", "18"))
})

test("TOML scalar edits preserve unrelated date types, comments and table headers", () => {
	const current =
		'# keep\ncreated = 1979-05-27T07:32:00Z\n[features]\na = false # flag\nwhen = 1979-05-27\n[projects."path.with.dots"]\ntrust_level = "trusted"\n'
	const result = planFields({ format: "toml", current, fields: { features: { a: true } } })
	assert.equal(result.text, current.replace("a = false", "a = true"))
	assert.throws(
		() => planFields({ format: "toml", current, fields: { created: "today" } }),
		error("INVALID_VALUE", "/created"),
	)
})

test("TOML inline table insertion, update and removal preserve its siblings", () => {
	const current = "features = { a = false, b = 42 } # inline\n"
	const result = planFields({ format: "toml", current, fields: { features: { a: true, c: "new" } } })
	assert.deepEqual(parseToml(result.text).features, { a: true, b: 42, c: "new" })
	const restored = planFields({
		format: "toml",
		current: result.text,
		fields: {},
		previous: result.state,
	})
	assert.deepEqual(parseToml(restored.text).features, { a: false, b: 42 })
	assert.match(restored.text, /# inline/u)
})

test("TOML adds root settings before table declarations", () => {
	const current = "# keep\n[features]\na = false\n"
	const result = planFields({ format: "toml", current, fields: { model: "new" } })
	assert.deepEqual(parseToml(result.text), { model: "new", features: { a: false } })
})

test("YAML scalar updates preserve unrelated quotes and inline comments", () => {
	const current = "name: old # selected\nother : 'keep single quotes' # keep\n"
	const result = planFields({ format: "yaml", current, fields: { name: "new" } })
	assert.equal(result.text, current.replace("name: old", 'name: "new"'))
})

test("YAML flow mappings retain valid comma placement", () => {
	for (const field of ["a", "b", "c"]) {
		const current = "features: { a: 1, b: 2, c: 3 } # keep\n"
		const result = planFields({ format: "yaml", current, fields: { features: { [field]: remove } } })
		const expected = { a: 1, b: 2, c: 3 }
		delete expected[field]
		assert.deepEqual(parseYaml(result.text).features, expected)
		assert.match(result.text, /# keep/u)
	}
})

test("YAML cannot edit aliases and anchors accidentally", () => {
	assert.throws(
		() =>
			planFields({
				format: "yaml",
				current: "source: &common\n  a: 1\nother: *common\n",
				fields: { source: { a: 2 } },
			}),
		error("UNSUPPORTED_STRUCTURE"),
	)
})

test("ambiguous or invalid documents and state fail without exposing values", () => {
	for (const [format, current] of [
		["json", '{"a":1,"a":2}'],
		["jsonc", '{"a":1,"a":2}'],
		["toml", "a = 1\na = 2"],
		["yaml", "a: 1\na: 2"],
		["json", ""],
		["json", "[]"],
		["toml", "bad secret-token"],
		["yaml", "[invalid"],
	]) {
		assert.throws(
			() => planFields({ format, current, fields: {} }),
			(err) => err instanceof FieldError && !err.message.includes("secret-token"),
		)
	}
	assert.throws(
		() => planFields({ format: "json", current: "{}", fields: {}, previous: {} }),
		error("INVALID_FIELD_STATE"),
	)
	assert.throws(
		() => planFields({ format: "json", current: "{}", fields: {}, release: "/bad~3key" }),
		error("INVALID_POINTER"),
	)
})

test("field conflicts do not mutate prior state or include the current value in diagnostics", () => {
	const first = planFields({ format: "json", current: '{"a":"original"}', fields: { a: "managed" } })
	const stored = JSON.stringify(first.state)
	assert.throws(
		() =>
			planFields({ format: "json", current: '{"a":"secret-token"}', fields: {}, previous: first.state }),
		(err) => err.code === "FIELD_CONFLICT" && !err.message.includes("secret-token"),
	)
	assert.equal(JSON.stringify(first.state), stored)
})

test("unchanged originals release without writing or reverting other local edits", () => {
	const first = planFields({ format: "json", current: '{"a":false,"b":0}', fields: { a: true } })
	const current = '{ "a" : false, "b": 123 }'
	const result = planFields({ format: "json", current, fields: {}, previous: first.state })
	assert.equal(result.text, current)
	assert.deepEqual(result.state.claims, [])
})

test("empty nested declaration objects omit prior leaves without claiming the container", () => {
	const first = planFields({
		format: "json",
		current: '{"features":{"a":false,"local":"keep"}}',
		fields: { features: { a: true } },
	})
	const result = planFields({
		format: "json",
		current: first.text,
		fields: { features: {} },
		previous: first.state,
	})
	assert.deepEqual(JSON.parse(result.text), { features: { a: false, local: "keep" } })
	assert.deepEqual(result.state.claims, [])
})

test("TOML removal preserves preexisting implicit parent containers", () => {
	const current = "features.a = false # keep parent\n"
	const result = planFields({ format: "toml", current, fields: { features: { a: remove } } })
	assert.deepEqual(parseToml(result.text), { features: {} })
	const restored = planFields({
		format: "toml",
		current: result.text,
		fields: {},
		previous: result.state,
	})
	assert.deepEqual(parseToml(restored.text), { features: { a: false } })
})

test("YAML block arrays and block strings can be updated and restored without touching neighbors", () => {
	const current = "before: keep\nlist:\n  - a\n  - b\ntext: |-\n  hello\n  world\nafter: keep # tail\n"
	const result = planFields({ format: "yaml", current, fields: { list: ["next"], text: "new" } })
	assert.deepEqual(parseYaml(result.text), {
		before: "keep",
		list: ["next"],
		text: "new",
		after: "keep",
	})
	assert.match(result.text, /before: keep\n/u)
	assert.match(result.text, /after: keep # tail\n/u)
	const restored = planFields({
		format: "yaml",
		current: result.text,
		fields: {},
		previous: result.state,
	})
	assert.deepEqual(parseYaml(restored.text), parseYaml(current))
})

test("all formats refuse traversing a scalar parent without losing that scalar", () => {
	for (const [format, current] of [
		["json", '{"a":1}'],
		["jsonc", '{"a":1}'],
		["toml", "a = 1\n"],
		["yaml", "a: 1\n"],
	]) {
		assert.throws(
			() => planFields({ format, current, fields: { a: { b: true } } }),
			error("FIELD_TYPE_CONFLICT", "/a"),
		)
	}
})

test("explicit deletion of an absent nested field does not claim or later remove its parents", () => {
	const first = planFields({ format: "json", current: "{}", fields: { features: { absent: remove } } })
	assert.deepEqual(first.state.parents, [])
	const local = '{"features":{}}'
	const next = planFields({ format: "json", current: local, fields: {}, previous: first.state })
	assert.equal(next.text, local)
})

test("YAML implicit null values keep required spacing before values and comments", () => {
	for (const current of [
		"a:\nother: keep\n",
		"a : # keep\nother: keep\n",
		"a:   \nother: keep\n",
		"{a: , other: keep}\n",
	]) {
		const result = planFields({ format: "yaml", current, fields: { a: 42 } })
		assert.deepEqual(parseYaml(result.text), { a: 42, other: "keep" })
		if (current.includes("# keep")) assert.match(result.text, /# keep/u)
	}
})

test("JSONC removal never consumes the next property's comment or the previous inline comment", () => {
	for (const eol of ["\n", "\r\n"]) {
		const current = [
			"{",
			'  "first": 1, // belongs to first',
			"  // heading for next",
			'  "next": 2,',
			"  /* footer */",
			'  "last": 3',
			"}",
		].join(eol)
		for (const key of ["first", "next", "last"]) {
			const result = planFields({ format: "jsonc", current, fields: { [key]: remove } })
			assert(result.text.includes("// heading for next"))
			assert(result.text.includes("// belongs to first"))
			assert(result.text.includes("/* footer */"))
			assert(!Object.hasOwn(parseJsonc(result.text), key))
			assert.equal(result.text.split(eol).join("").includes("\n"), false)
		}
	}
})
test("JSONC explicit deletion and restoration keep comments around a trailing comma", () => {
	const current = '{"prefs":{"erase":true /* local note */, // keep this\n}, "extra":1}'
	const result = planFields({ format: "jsonc", current, fields: { prefs: { erase: remove } } })
	const restored = planFields({
		format: "jsonc",
		current: result.text,
		fields: {},
		previous: result.state,
	})
	for (const text of [result.text, restored.text]) {
		assert.match(text, /local note/)
		assert.match(text, /keep this/)
	}
	assert.deepEqual(parseJsonc(restored.text), parseJsonc(current))
})
test("field restoration cannot silently round unsafe integers", () => {
	const current = '{"id":9007199254740993,"enabled":false}'
	assert.throws(() => planFields({ format: "json", current, fields: { id: 2 } }), {
		code: "INVALID_VALUE",
	})
	const result = planFields({ format: "json", current, fields: { enabled: true } })
	assert.match(result.text, /9007199254740993/)
})
