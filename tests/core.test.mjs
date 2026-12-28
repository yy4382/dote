import test from "node:test"
import assert from "node:assert/strict"
import {
	graph,
	optional,
	readyNow,
	planBatch,
	applyBatch,
	resource,
	canApply,
} from "../packages/core/build/index.js"

const env = {
	home: "/tmp/home",
	repository: "/tmp/example",
	machine: "desktop",
	platform: "darwin",
	arch: "arm64",
	vars: {},
}
const services = {
	env,
	state: () => ({ get: () => undefined }),
	tempDir: () => {
		throw Error("unexpected temp directory")
	},
}
const ok = { kind: "ok" }
const file = (path) => ({ kind: "file", path })
const node = (id, plan = () => ok, options = {}) => resource({ id, plan, ...options })
const change = (apply, readiness = "afterApply") => ({
	kind: "change",
	summary: "test",
	readiness,
	apply,
})

test("source selection is static. A shared dependency runs once per batch", async () => {
	const log = []
	const dep = node("command:test", () => {
		log.push("plan")
		return change(() => {
			log.push("apply")
			return { verified: true }
		})
	})
	const a = node("a", () => ok, { dependsOn: [dep], targets: [file("~/.zshrc")] })
	const b = node(
		"b",
		(ctx) => {
			assert.equal(ctx.dependency(dep).readiness, "afterApply")
			return ok
		},
		{ dependsOn: [optional(dep)] },
	)
	const g = graph([a, b], env)
	assert.equal(g.lookup("/tmp/home/.zshrc"), a)
	assert.deepEqual(g.select(["a"]), [dep, a])
	assert.deepEqual(g.select(["command:test"]), [dep])
	assert.deepEqual(log, [])
	const batch = await planBatch(g.ordered, services)
	assert.deepEqual(log, ["plan"])
	await applyBatch(batch, services)
	assert.deepEqual(log, ["plan", "apply"])
})
test("reject duplicate ids, cycles, target collisions and writes to the repo", async () => {
	assert.throws(() => graph([node("one"), node("one")], env), { code: "DUPLICATE_ID" })
	const a = node("a")
	const b = node("b", undefined, { dependsOn: [a] })
	a.dependsOn = [b]
	assert.throws(() => graph([a], env), { code: "CYCLE" })
	const write = (id, path) => node(id, undefined, { targets: [file(path)] })
	assert.throws(() => graph([write("z", "~/.zshrc"), write("y", "/tmp/home/.ZSHRC")], env), {
		code: "TARGET_CONFLICT",
	})
	assert.throws(() => graph([write("z", "/tmp/example/target")], env), { code: "REPOSITORY_TARGET" })
	const explicit = write("a", "~/shared/x")
	const build = node(
		"b",
		(ctx) => {
			ctx.claim(file("~/shared/x"))
			return ok
		},
		{ targets: [{ kind: "directory", mode: "merge", path: "~/shared" }] },
	)
	await assert.rejects(planBatch(graph([explicit, build], env).ordered, services), {
		code: "TARGET_CONFLICT",
	})
})
test("blocking one resource vetoes the whole apply including callbacks on independent resources", async () => {
	let writes = 0
	const jq = node("jq", () =>
		change(() => {
			writes++
		}),
	)
	const generated = node(
		"generated",
		(ctx) => (readyNow(ctx.dependency(jq)) ? ok : { kind: "blocked", summary: "needs jq during plan" }),
		{ dependsOn: [jq] },
	)
	const separate = node("file", () =>
		change(() => {
			writes++
		}),
	)
	const batch = await planBatch(graph([separate, generated], env).ordered, services)
	assert.equal(canApply(batch), false)
	await assert.rejects(applyBatch(batch, services), { code: "PLAN_BLOCKED" })
	assert.equal(writes, 0)
})
test("required dependencies need a verified result, optional edges allow warn, skip and unknown", async () => {
	for (const result of [
		{ kind: "warn", summary: "missing" },
		{ kind: "skip", summary: "not checked" },
		change(() => {}, "unknown"),
	]) {
		const tool = node("tool", () => result)
		const link = node("link", () => ok, { dependsOn: [tool] })
		assert.equal(canApply(await planBatch([tool, link], services)), false)
		link.dependsOn = [optional(tool)]
		assert.equal(canApply(await planBatch([tool, link], services)), true)
	}
	let writes = 0
	const setup = node("setup", () => change(() => {}))
	const consuming = node(
		"consumer",
		() =>
			change(() => {
				writes++
			}),
		{ dependsOn: [setup] },
	)
	const result = await applyBatch(await planBatch([setup, consuming], services), services)
	assert.equal(result[0].error.code, "VERIFICATION_FAILED")
	assert.equal(result[1].status, "skipped")
	assert.equal(writes, 0)
})
test("invalid runtime plans and undeclared dependencies fail closed", async () => {
	const dep = node("dep")
	const invalid = node("bad", () => ({ kind: "run", summary: "no readiness", apply() {} }))
	const other = node("other", (ctx) => {
		ctx.dependency(dep)
		return ok
	})
	const batch = await planBatch([dep, invalid, other], services)
	assert.deepEqual(
		batch.slice(1).map((e) => e.plan.data.code),
		["INVALID_PLAN", "UNDECLARED_DEPENDENCY"],
	)
})
