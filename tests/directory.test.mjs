import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, writeFile, readFile, rm, lstat, symlink, stat, chmod } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { pathToFileURL } from "node:url"
import { directory } from "../packages/lib/build/directory.js"

async function fixture(t) {
	const root = await mkdtemp(join(tmpdir(), "dote-directory-"))
	t.after(() => rm(root, { recursive: true, force: true }))
	const home = join(root, "home"),
		source = join(root, "source"),
		repo = join(root, "repo"),
		target = join(home, "skills")
	await Promise.all([home, source, repo].map((path) => mkdir(path)))
	const data = new Map(),
		claims = []
	const state = {
		get: (key) => structuredClone(data.get(key)),
		set: (key, value) => data.set(key, structuredClone(value)),
		delete: (key) => data.delete(key),
	}
	const ctx = {
		home,
		repository: repo,
		machine: "test",
		vars: {},
		platform: process.platform,
		arch: process.arch,
		intent: "normal",
		state,
		claim: (t) => claims.push(t),
		tempDir: () => {
			throw Error("unexpected temp")
		},
		dependency: () => {
			throw Error("unexpected dependency")
		},
		fetch: () => {
			throw Error("unexpected fetch")
		},
		secret: () => {
			throw Error("unexpected secret")
		},
	}
	const put = async (base, name, text = "content") => {
		const path = join(base, name)
		await mkdir(dirname(path), { recursive: true })
		await writeFile(path, text)
		return path
	}
	const resource = (options) => directory(target, { source: pathToFileURL(source), ...options })
	const apply = async (plan) => {
		assert.equal(plan.kind, "change")
		return plan.apply(ctx)
	}
	return { root, home, source, repo, target, ctx, data, claims, put, resource, apply }
}

test("planning is read-only; merge creates five sibling directories and repeats without rewriting", async (t) => {
	const f = await fixture(t)
	for (const name of ["A", "B", "C", "D", "E"]) await f.put(f.source, name + "/SKILL.md", name)
	const r = f.resource()
	const plan = await r.plan(f.ctx)
	assert.equal(plan.readiness, "afterApply")
	assert.equal(existsSync(f.target), false)
	assert.equal(f.data.size, 0)
	assert.equal(f.claims.filter((t) => t.kind === "file").length, 5)
	assert.equal(f.claims.filter((t) => t.kind === "directory").length, 5)
	await f.apply(plan)
	assert.equal(await readFile(join(f.target, "A/SKILL.md"), "utf8"), "A")
	const before = await stat(join(f.target, "A/SKILL.md"))
	assert.equal((await r.plan(f.ctx)).kind, "ok")
	assert.equal((await stat(join(f.target, "A/SKILL.md"))).mtimeMs, before.mtimeMs)
})

test("merge removes only its unchanged created member and leaves unrelated notes and trees", async (t) => {
	const f = await fixture(t)
	for (const name of ["A", "B", "C", "D", "E"]) await f.put(f.source, name + "/SKILL.md", name)
	const r = f.resource()
	await f.apply(await r.plan(f.ctx))
	await f.put(f.target, "E/notes.md", "private notes")
	await f.put(f.target, "personal/local", "local")
	await symlink("/missing-unrelated-target", join(f.target, "unrelated-link"))
	await rm(join(f.source, "E"), { recursive: true })
	await f.put(f.source, "F/SKILL.md", "F")
	const plan = await r.plan(f.ctx)
	assert.equal(plan.kind, "change")
	await f.apply(plan)
	assert.equal(existsSync(join(f.target, "E/SKILL.md")), false)
	assert.equal(await readFile(join(f.target, "E/notes.md"), "utf8"), "private notes")
	assert.equal(await readFile(join(f.target, "personal/local"), "utf8"), "local")
	assert.equal((await lstat(join(f.target, "unrelated-link"))).isSymbolicLink(), true)
	assert.equal(await readFile(join(f.target, "F/SKILL.md"), "utf8"), "F")
	assert.equal((await r.plan(f.ctx)).kind, "ok")
})

test("adoption of equal existing contents records ownership without claiming creation", async (t) => {
	const f = await fixture(t)
	await f.put(f.source, "A/SKILL.md", "same")
	await f.put(f.target, "A/SKILL.md", "same")
	const r = f.resource(),
		before = await stat(join(f.target, "A/SKILL.md"))
	const plan = await r.plan(f.ctx)
	assert.equal(plan.readiness, "now")
	await f.apply(plan)
	assert.equal((await stat(join(f.target, "A/SKILL.md"))).mtimeMs, before.mtimeMs)
	await rm(join(f.source, "A"), { recursive: true })
	const removal = await r.plan(f.ctx)
	assert(removal.warnings.some((value) => value.includes("A/SKILL.md")))
	await f.apply(removal)
	assert.equal(await readFile(join(f.target, "A/SKILL.md"), "utf8"), "same")
})

test("unbased differences and local edits block the whole directory before writing", async (t) => {
	const f = await fixture(t)
	await f.put(f.source, "A", "desired")
	await f.put(f.target, "A", "different")
	await f.put(f.source, "B", "independent")
	const r = f.resource(),
		first = await r.plan(f.ctx)
	assert.equal(first.kind, "blocked")
	assert.equal(existsSync(join(f.target, "B")), false)
	await f.put(f.target, "A", "desired")
	await f.apply(await r.plan(f.ctx))
	await f.put(f.target, "A", "local")
	await f.put(f.source, "B", "changed source")
	assert.equal((await r.plan(f.ctx)).kind, "blocked")
	assert.equal(await readFile(join(f.target, "B"), "utf8"), "independent")
})

test("source-only edits deploy; changed removed members are preserved with warnings", async (t) => {
	const f = await fixture(t)
	await f.put(f.source, "A", "first")
	const r = f.resource()
	await f.apply(await r.plan(f.ctx))
	await f.put(f.source, "A", "second")
	await f.apply(await r.plan(f.ctx))
	assert.equal(await readFile(join(f.target, "A"), "utf8"), "second")
	await f.put(f.target, "A", "user changed")
	await rm(join(f.source, "A"))
	const plan = await r.plan(f.ctx)
	assert.equal(plan.kind, "change")
	assert.equal(plan.warnings.length, 1)
	await f.apply(plan)
	assert.equal(await readFile(join(f.target, "A"), "utf8"), "user changed")
	assert.equal((await r.plan(f.ctx)).kind, "ok")
})

test("templated generated outputs are computed once; secrets remain absent from plans and ownership", async (t) => {
	const f = await fixture(t)
	await f.put(f.source, "A/SKILL.md.tmpl", '{{ machine }} {{ secret("op://example/item/key") }}')
	let builds = 0,
		secrets = 0
	f.ctx.secret = () => {
		secrets++
		return "unique-directory-secret"
	}
	const r = directory(f.target, {
		async build() {
			builds++
			return f.source
		},
	})
	const plan = await r.plan(f.ctx)
	assert.equal(builds, 1)
	assert.equal(secrets, 1)
	assert.equal(JSON.stringify(plan).includes("unique-directory-secret"), false)
	await f.apply(plan)
	assert.equal(builds, 1)
	assert.equal(secrets, 1)
	assert.equal(await readFile(join(f.target, "A/SKILL.md"), "utf8"), "test unique-directory-secret")
	assert.equal((await stat(join(f.target, "A/SKILL.md"))).mode & 0o777, 0o600)
	assert.equal(JSON.stringify([...f.data]).includes("unique-directory-secret"), false)
	await f.put(f.target, "A/SKILL.md", "hand edit")
	assert.equal((await r.plan(f.ctx)).kind, "blocked")
})

test("apply rechecks changed source, current files and source membership", async (t) => {
	const f = await fixture(t)
	await f.put(f.source, "A", "one")
	const r = f.resource()
	const plan = await r.plan(f.ctx)
	await f.put(f.source, "B", "new input")
	assert.throws(() => plan.apply(f.ctx), { code: "STALE_PLAN" })
	assert.equal(existsSync(f.target), false)
	await rm(join(f.source, "B"))
	await f.apply(await r.plan(f.ctx))
	await f.put(f.source, "A", "two")
	const second = await r.plan(f.ctx)
	await f.put(f.target, "A", "user")
	assert.throws(() => second.apply(f.ctx), { code: "STALE_PLAN" })
	assert.equal(await readFile(join(f.target, "A"), "utf8"), "user")
})

test("scan budgets reject incomplete source and exclusive target without any mutation", async (t) => {
	const f = await fixture(t)
	await f.put(f.source, "A", "1234")
	await f.put(f.source, "B", "5678")
	await assert.rejects(f.resource({ limits: { entries: 1 } }).plan(f.ctx), { code: "SCAN_LIMIT" })
	await assert.rejects(f.resource({ limits: { bytes: 4 } }).plan(f.ctx), { code: "SCAN_LIMIT" })
	await assert.rejects(f.resource({ limits: { milliseconds: 0 } }).plan(f.ctx), { code: "SCAN_LIMIT" })
	assert.equal(existsSync(f.target), false)
	await f.put(f.target, "A", "1234")
	await f.put(f.target, "B", "5678")
	await f.put(f.target, "C", "9")
	await assert.rejects(f.resource({ mode: "exclusive", limits: { entries: 2 } }).plan(f.ctx), {
		code: "SCAN_LIMIT",
	})
	assert.equal(await readFile(join(f.target, "C"), "utf8"), "9")
})

test("exclusive cleanup is explicit and refuses empty sources or excessive deletions", async (t) => {
	const f = await fixture(t)
	await f.put(f.source, "A", "same")
	await f.put(f.target, "A", "same")
	await f.put(f.target, "B", "remove")
	const r = f.resource({ mode: "exclusive" })
	const plan = await r.plan(f.ctx)
	await f.apply(plan)
	assert.equal(existsSync(join(f.target, "B")), false)
	await f.put(f.target, "B", "one")
	await f.put(f.target, "C", "two")
	await assert.rejects(r.plan(f.ctx), { code: "DELETE_LIMIT" })
	await rm(join(f.source, "A"))
	await assert.rejects(
		f.resource({ mode: "exclusive", limits: { deletionRatio: 1, deletions: 1000 } }).plan(f.ctx),
		{ code: "DELETE_LIMIT" },
	)
	assert.equal(await readFile(join(f.target, "C"), "utf8"), "two")
})

test("exclusive mode guards HOME and ancestors, source overlap and links", async (t) => {
	const f = await fixture(t)
	await f.put(f.source, "A", "same")
	for (const target of [f.home, dirname(f.home), "/"]) {
		await assert.rejects(
			directory(target, { source: pathToFileURL(f.source), mode: "exclusive" }).plan(f.ctx),
			(error) => ["UNSAFE_EXCLUSIVE", "SOURCE_TARGET_OVERLAP"].includes(error.code),
		)
	}
	await assert.rejects(
		directory(join(f.source, "child"), { source: pathToFileURL(f.source) }).plan(f.ctx),
		{ code: "SOURCE_TARGET_OVERLAP" },
	)
	await symlink(f.home, join(f.source, "escape"))
	await assert.rejects(f.resource().plan(f.ctx), { code: "UNSUPPORTED_MEMBER" })
	await rm(join(f.source, "escape"))
	await mkdir(f.target)
	await symlink(f.root, join(f.target, "nested"))
	await f.put(f.source, "nested/file", "content")
	await assert.rejects(f.resource().plan(f.ctx), { code: "SYMLINK_TARGET" })
	assert.equal(existsSync(join(f.root, "file")), false)
})

test("duplicate rendered outputs and invalid persisted paths fail before deployment", async (t) => {
	const f = await fixture(t)
	await f.put(f.source, "A", "one")
	await f.put(f.source, "A.tmpl", "two")
	await assert.rejects(f.resource().plan(f.ctx), { code: "TARGET_CONFLICT" })
	await rm(join(f.source, "A.tmpl"))
	f.data.set("directory", {
		version: 1,
		members: { "../escape": { hash: "a".repeat(64), created: true } },
		directories: [],
	})
	await assert.rejects(f.resource().plan(f.ctx), { code: "INVALID_STATE" })
	assert.equal(existsSync(f.target), false)
})

test("new executable files preserve source mode while existing unmanaged mode is retained", async (t) => {
	const f = await fixture(t)
	const file = await f.put(f.source, "script", "#!/bin/sh\nexit 0\n")
	await chmod(file, 0o755)
	await f.put(f.source, "config", "one")
	await f.put(f.target, "config", "one")
	await chmod(join(f.target, "config"), 0o600)
	const r = f.resource()
	await f.apply(await r.plan(f.ctx))
	assert.equal((await stat(join(f.target, "script"))).mode & 0o777, 0o755)
	assert.equal((await stat(join(f.target, "config"))).mode & 0o777, 0o600)
})

test("merge target byte limits apply to declared members without scanning unrelated files", async (t) => {
	const f = await fixture(t)
	await f.put(f.source, "A", "small")
	await f.put(f.target, "A", "long local content")
	await assert.rejects(f.resource({ limits: { bytes: 10 } }).plan(f.ctx), { code: "SCAN_LIMIT" })
	assert.equal(await readFile(join(f.target, "A"), "utf8"), "long local content")
	await f.put(f.target, "A", "small")
	await f.put(f.target, "unrelated", "very long unrelated contents that must not count")
	const plan = await f.resource({ limits: { bytes: 10 } }).plan(f.ctx)
	assert.equal(plan.readiness, "now")
})

test("only Dote-created empty directories are removed; empty source directories deploy", async (t) => {
	const f = await fixture(t)
	await mkdir(join(f.source, "A/B"), { recursive: true })
	const r = f.resource()
	await f.apply(await r.plan(f.ctx))
	assert.equal((await stat(join(f.target, "A/B"))).isDirectory(), true)
	await rm(join(f.source, "A"), { recursive: true })
	await f.apply(await r.plan(f.ctx))
	assert.equal(existsSync(join(f.target, "A")), false)
	assert.equal((await r.plan(f.ctx)).kind, "ok")
})

test("a directory of 25 skills commits one verified manifest and previews removal paths", async (t) => {
	const f = await fixture(t)
	const r = f.resource()
	for (let i = 0; i < 25; i++) await f.put(f.source, "demo-" + i + "/SKILL.md", "skill " + i)
	const original = f.ctx.state.set
	let writes = 0
	f.ctx.state.set = (...args) => {
		writes++
		return original(...args)
	}
	await f.apply(await r.plan(f.ctx))
	assert.equal(writes, 1)
	await rm(join(f.source, "demo-0"), { recursive: true })
	const next = await r.plan(f.ctx)
	assert(next.diff.includes("demo-0/SKILL.md"))
	assert(next.data.removedDirectories.some((path) => path.endsWith("demo-0")))
	await f.apply(next)
	assert.equal(existsSync(join(f.target, "demo-0")), false)
	assert.equal((await r.plan(f.ctx)).kind, "ok")
})
test("shared merge roots may appear during apply but are never claimed as newly created", async (t) => {
	const f = await fixture(t)
	await f.put(f.source, "A/SKILL.md")
	const r = f.resource()
	const plan = await r.plan(f.ctx)
	await f.put(f.target, "A/local.txt", "preserve")
	await f.apply(plan)
	assert.equal(await readFile(join(f.target, "A/local.txt"), "utf8"), "preserve")
	assert(!f.data.get("directory").directories.includes("A"))
})
test("a missing former directory loses ownership, even if someone creates it again", async (t) => {
	const f = await fixture(t)
	const r = f.resource()
	await mkdir(join(f.source, "gone"))
	await f.apply(await r.plan(f.ctx))
	await rm(join(f.source, "gone"), { recursive: true })
	await rm(join(f.target, "gone"), { recursive: true })
	const release = await r.plan(f.ctx)
	assert.equal(release.kind, "change")
	await f.apply(release)
	await mkdir(join(f.target, "gone"))
	assert.equal((await r.plan(f.ctx)).kind, "ok")
	assert(existsSync(join(f.target, "gone")))
})
test("hidden Git metadata is neither copied nor deleted as directory content", async (t) => {
	const f = await fixture(t)
	await f.put(f.source, ".git/config", "repository metadata")
	await assert.rejects(f.resource().plan(f.ctx), { code: "GIT_METADATA" })
	assert(!existsSync(f.target))
})
test("a member named __proto__ is an ordinary file throughout merge and removal", async (t) => {
	const f = await fixture(t)
	await f.put(f.source, "__proto__", "my file")
	const r = f.resource()
	await f.apply(await r.plan(f.ctx))
	assert.equal((await r.plan(f.ctx)).kind, "ok")
	await rm(join(f.source, "__proto__"))
	await f.apply(await r.plan(f.ctx))
	assert(!existsSync(join(f.target, "__proto__")))
})
