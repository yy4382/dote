import test from "node:test"
import assert from "node:assert/strict"
import {
	mkdtempSync,
	writeFileSync,
	readFileSync,
	statSync,
	rmSync,
	mkdirSync,
	chmodSync,
} from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { tmpdir } from "node:os"
import { file } from "../packages/lib/build/index.js"

function fixture(t) {
	const dir = mkdtempSync(join(tmpdir(), "dote-files-"))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const repository = join(dir, "repo")
	mkdirSync(repository)
	const values = new Map()
	const ctx = {
		repository,
		home: dir,
		machine: "desktop",
		vars: {},
		platform: "darwin",
		arch: "arm64",
		state: { get: (k) => values.get(k), set: (k, v) => values.set(k, JSON.parse(JSON.stringify(v))) },
	}
	const target = join(dir, "target")
	const src = join(repository, "source")
	const source = pathToFileURL(src)
	return { ctx, target, src, source, values }
}
test("takeover writes only a baseline, re-add captures only local changes, permissions remain separate", async (t) => {
	const { ctx, target, src, source } = fixture(t)
	writeFileSync(target, "A", { mode: 0o600 })
	writeFileSync(src, "A")
	const r = file(target, { source, mode: "0600" })
	const before = statSync(target)
	const p = await r.plan(ctx)
	assert.equal(p.readiness, "now")
	await p.apply(ctx)
	assert.equal(statSync(target).mtimeMs, before.mtimeMs)
	assert.equal((await r.plan(ctx)).kind, "ok")
	writeFileSync(target, "B")
	chmodSync(target, 0o644)
	assert.equal((await r.plan(ctx)).kind, "blocked")
	const capture = r.capture(ctx)
	assert.equal(capture.warnings.length, 1)
	await capture.apply(ctx)
	assert.equal(readFileSync(src, "utf8"), "B")
	assert.equal(statSync(target).mode & 0o777, 0o644)
	const fix = await r.plan(ctx)
	assert.equal(fix.diff, undefined)
	await fix.apply(ctx)
	assert.equal(statSync(target).mode & 0o777, 0o600)
	writeFileSync(src, "C")
	assert.equal(r.capture(ctx).kind, "blocked")
	const update = await r.plan(ctx)
	assert.match(update.diff, /\+C/)
	await update.apply(ctx)
	assert.equal(readFileSync(target, "utf8"), "C")
})
test("no baseline, dual edits, missing source, changed source between plan and execution", async (t) => {
	const { ctx, target, src, source } = fixture(t)
	const r = file(target, { source })
	writeFileSync(target, "A")
	writeFileSync(src, "B")
	assert.equal((await r.plan(ctx)).data.status, "unbased")
	assert.equal(r.capture(ctx).data.wouldOverwrite, "source")
	writeFileSync(src, "A")
	await (await r.plan(ctx)).apply(ctx)
	writeFileSync(target, "B")
	writeFileSync(src, "C")
	assert.equal((await r.plan(ctx)).data.status, "both")
	assert.equal(r.capture(ctx).kind, "blocked")
	writeFileSync(target, "A")
	const p = await r.plan(ctx)
	writeFileSync(src, "D")
	assert.throws(p.recheck, { code: "STALE_PLAN" })
	rmSync(src)
	await assert.rejects(r.plan(ctx), { code: "MISSING_SOURCE" })
	assert.equal(readFileSync(target, "utf8"), "A")
})
test("only final template output is compared and sensitive data never appears in plan/state", async (t) => {
	const { ctx, target, src, values } = fixture(t)
	let reads = 0
	const secret = "sensitive-string"
	ctx.secret = () => {
		reads++
		return secret
	}
	writeFileSync(src + ".tmpl", '{{ machine }}: {{ secret("op://v/i/f") | shell }}')
	const r = file(target, { source: pathToFileURL(src + ".tmpl") })
	const p = await r.plan(ctx)
	assert.equal(p.kind, "change")
	assert(!JSON.stringify(p).includes(secret))
	await p.apply(ctx)
	assert.equal(reads, 1)
	assert.equal(readFileSync(target, "utf8"), "desktop: 'sensitive-string'")
	assert.equal(statSync(target).mode & 0o777, 0o600)
	assert(!JSON.stringify([...values]).includes(secret))
	assert.equal((await r.plan(ctx)).kind, "ok")
	assert.equal(r.capture, undefined)
	assert.equal(await r.cat(ctx), "[sensitive]")
	writeFileSync(target, "user edit")
	assert.equal((await r.plan(ctx)).kind, "blocked")
})
test("generated content uses the same baseline, cannot be captured", async (t) => {
	const { ctx, target } = fixture(t)
	let content = "v1"
	const r = file(target, { content: () => content })
	await (await r.plan(ctx)).apply(ctx)
	writeFileSync(target, "local")
	assert.equal((await r.plan(ctx)).kind, "blocked")
	content = "local"
	assert.equal((await r.plan(ctx)).readiness, "now")
	assert.equal(r.capture, undefined)
})
