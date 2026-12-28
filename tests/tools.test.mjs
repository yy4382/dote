import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, writeFile, mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import test from "node:test"
import { action, brew, command } from "../packages/lib/build/tools.js"

async function fixture(t) {
	const root = await mkdtemp(join(tmpdir(), "dote-tools-"))
	const bin = join(root, "bin")
	await mkdir(bin)
	const previousPath = process.env.PATH
	process.env.PATH = bin
	t.after(async () => {
		if (previousPath === undefined) delete process.env.PATH
		else process.env.PATH = previousPath
		await rm(root, { recursive: true, force: true })
	})
	const records = new Map()
	const state = {
		get: (key) => structuredClone(records.get(key)),
		set: (key, value) => records.set(key, structuredClone(value)),
		delete: (key) => records.delete(key),
	}
	const context = (intent = "normal") => ({
		home: root,
		repository: root,
		machine: "test",
		vars: {},
		platform: process.platform,
		arch: process.arch,
		intent,
		state,
		dependency: () => ({ kind: "ok" }),
		fetch: async () => {
			throw new Error("Unexpected input")
		},
		secret: () => {
			throw new Error("Unexpected secret")
		},
		tempDir: () => root,
		claim: () => {},
	})
	const executable = async (name, source) => {
		const path = join(bin, name)
		await writeFile(path, `#!${process.execPath}\n${source}\n`, { mode: 0o755 })
		return path
	}
	const version = async (name, value) =>
		executable(name, `process.stdout.write(${JSON.stringify(value)})`)
	return { root, bin, records, state, context, executable, version }
}

const readVersion = (bin) => execFileSync(bin, ["--version"], { encoding: "utf8" })

test("command constructors declare resources without probing", () => {
	let calls = 0
	const tool = command("dote-test", {
		version: ">=1.0.0",
		readVersion: () => {
			calls++
			return "1.0.0"
		},
		onMissing: "manual",
		install: ["package-manager", "install", "dote-test"],
	})
	assert.equal(tool.id, "command:dote-test")
	assert.equal(tool.manual, "install")
	assert.equal(calls, 0)
})

test("commands distinguish missing, unexecutable and installed", async (t) => {
	const f = await fixture(t)
	const tool = command("dote-test")
	assert.equal((await tool.plan(f.context())).kind, "warn")
	await writeFile(join(f.bin, "dote-test"), "not executable\n", { mode: 0o644 })
	assert.equal((await tool.plan(f.context())).kind, "warn")
	await rm(join(f.bin, "dote-test"))
	await f.version("dote-test", "1.0.0")
	assert.equal((await tool.plan(f.context())).kind, "ok")
	assert.equal(f.records.size, 0)
})

test("manual install is previewed without running and rechecks when selected", async (t) => {
	const f = await fixture(t)
	let installs = 0
	const tool = command("dote-test", {
		onMissing: "manual",
		install: async () => {
			installs++
			await f.version("dote-test", "1.0.0")
		},
	})
	assert.equal((await tool.plan(f.context())).kind, "warn")
	assert.equal(installs, 0)
	const selected = await tool.plan(f.context("manual"))
	assert.equal(selected.kind, "change")
	assert.equal(selected.readiness, "afterApply")
	assert.equal(installs, 0)
	assert.equal((await selected.apply(f.context("manual"))).verified, true)
	assert.equal(installs, 1)
	assert.equal((await tool.plan(f.context("manual"))).kind, "ok")
	await selected.apply(f.context("manual"))
	assert.equal(installs, 1)
})

test("minimum version, exact version and downgrade use the declared reader", async (t) => {
	const f = await fixture(t)
	await f.version("dote-test", "2.0.0")
	assert.equal(
		(await command("dote-test", { version: ">=1.5.0", readVersion }).plan(f.context())).kind,
		"ok",
	)
	const pinned = command("dote-test", {
		version: "1.5.0",
		readVersion,
		onMismatch: "auto",
		update: async () => {
			await f.version("dote-test", "1.5.0")
		},
	})
	const plan = await pinned.plan(f.context())
	assert.equal(plan.kind, "change")
	assert.equal(plan.readiness, "afterApply")
	assert.equal((await plan.apply(f.context())).verified, true)
	assert.equal((await pinned.plan(f.context())).kind, "ok")
})

test("an installation plan refuses a changed command before running its recipe", async (t) => {
	const f = await fixture(t)
	let installs = 0
	const tool = command("dote-test", {
		version: ">=2.0.0",
		readVersion,
		onMissing: "auto",
		install: async () => {
			installs++
		},
	})
	const plan = await tool.plan(f.context())
	assert.equal(plan.kind, "change")
	await f.version("dote-test", "1.0.0")
	await assert.rejects(plan.apply(f.context()), { code: "PRECONDITION_CHANGED" })
	assert.equal(installs, 0)
})

test("manual repair metadata reflects the current condition", async (t) => {
	const f = await fixture(t)
	const tool = command("dote-test", {
		version: ">=2.0.0",
		readVersion,
		onMismatch: "manual",
		update: () => {},
	})
	const missing = await tool.plan(f.context())
	assert.equal(missing.kind, "warn")
	assert.equal(missing.data.manualAvailable, false)
	await f.version("dote-test", "1.0.0")
	const mismatch = await tool.plan(f.context())
	assert.equal(mismatch.kind, "warn")
	assert.equal(mismatch.data.manualAvailable, true)
})

test("unreadable or invalid versions never satisfy a requirement or disclose output", async (t) => {
	const f = await fixture(t)
	await f.version("dote-test", "irrelevant")
	for (const reader of [
		() => "private-reader-output",
		() => {
			throw new Error("private-reader-output")
		},
	]) {
		const plan = await command("dote-test", { version: ">=1.0.0", readVersion: reader }).plan(
			f.context(),
		)
		assert.equal(plan.kind, "blocked")
		assert(!JSON.stringify(plan).includes("private-reader-output"))
	}
	assert.throws(() => command("dote-test", { version: "garbage", readVersion }), {
		code: "INVALID_VERSION_REQUIREMENT",
	})
	assert.throws(() => command("dote-test", { readVersion }), { code: "INVALID_VERSION_REQUIREMENT" })
	assert.throws(() => command("../bad"), { code: "INVALID_COMMAND" })
})

test("an installer writing to a lower priority PATH cannot report a version fix", async (t) => {
	const f = await fixture(t)
	const low = join(f.root, "lower-priority")
	await mkdir(low)
	await f.version("dote-test", "1.0.0")
	process.env.PATH = f.bin + delimiter + low
	const tool = command("dote-test", {
		version: ">=2.0.0",
		readVersion,
		onMismatch: "auto",
		update: async () => {
			await writeFile(join(low, "dote-test"), `#!${process.execPath}\nprocess.stdout.write('2.0.0')\n`, {
				mode: 0o755,
			})
		},
	})
	const plan = await tool.plan(f.context())
	await assert.rejects(plan.apply(f.context()), { code: "COMMAND_NOT_READY" })
	assert.equal((await tool.plan(f.context())).kind, "change")
})

test("missing repair recipes block while normal installed commands need no history", async (t) => {
	const f = await fixture(t)
	assert.equal((await command("dote-test", { onMissing: "auto" }).plan(f.context())).kind, "blocked")
	await f.version("dote-test", "1.0.0")
	const tool = command("dote-test", { version: ">=2.0.0", readVersion, onMismatch: "manual" })
	assert.equal((await tool.plan(f.context("manual"))).kind, "blocked")
	assert.equal(f.records.size, 0)
})

test("action plan does not execute its command and selected action executes once", async (t) => {
	const f = await fixture(t)
	const target = join(f.root, "result")
	const task = action("test:action", {
		run: [
			process.execPath,
			"--eval",
			`require('node:fs').writeFileSync(${JSON.stringify(target)}, 'done'); process.stdout.write('private-child-output')`,
		],
		when: "manual",
	})
	assert.equal(task.manual, "run")
	assert.equal((await task.plan(f.context())).kind, "skip")
	await assert.rejects(readFile(target), { code: "ENOENT" })
	const plan = await task.plan(f.context("manual"))
	assert.equal(plan.kind, "run")
	assert.equal(plan.readiness, "unknown")
	await assert.rejects(readFile(target), { code: "ENOENT" })
	const result = await plan.apply(f.context("manual"))
	assert.equal(result.verified, false)
	assert.equal(await readFile(target, "utf8"), "done")
	assert(!JSON.stringify(result).includes("private-child-output"))
	assert.equal((await task.plan(f.context())).kind, "skip")
})

test("once and changed remember completed invocations without claiming installed contents", async (t) => {
	const f = await fixture(t)
	let runs = 0
	const once = action("test:once", {
		run: () => {
			runs++
		},
		when: "once",
	})
	await (await once.plan(f.context())).apply(f.context())
	assert.equal((await once.plan(f.context())).kind, "ok")
	await (await once.plan(f.context("manual"))).apply(f.context("manual"))
	assert.equal(runs, 2)
	f.records.clear()
	let revision = "secret-trigger-a"
	const changed = action("test:changed", {
		run: () => {
			runs++
		},
		when: { changed: () => revision },
	})
	await (await changed.plan(f.context())).apply(f.context())
	assert.equal((await changed.plan(f.context())).kind, "ok")
	assert(!JSON.stringify([...f.records]).includes(revision))
	revision = "secret-trigger-b"
	assert.equal((await changed.plan(f.context())).kind, "run")
})

test("partial failure retains an incomplete record and retries despite an old matching success", async (t) => {
	const f = await fixture(t)
	let failure = false
	let writes = 0
	const task = action("test:many", {
		when: { changed: "same-version" },
		run: async () => {
			for (const name of ["a", "b", "c", "d", "e"]) {
				await mkdir(join(f.root, name), { recursive: true })
				writes++
				if (failure && name === "c") throw new Error("private-install-error")
			}
		},
	})
	await (await task.plan(f.context())).apply(f.context())
	assert.equal(writes, 5)
	assert.equal((await task.plan(f.context())).kind, "ok")
	failure = true
	await assert.rejects(
		(await task.plan(f.context("manual"))).apply(f.context("manual")),
		(err) => err.code === "COMMAND_FAILED" && !err.message.includes("private-install-error"),
	)
	assert.equal(writes, 8)
	const retry = await task.plan(f.context())
	assert.equal(retry.kind, "run")
	assert.equal(retry.data.incomplete, true)
	assert.equal(retry.warnings.length, 1)
	failure = false
	await retry.apply(f.context())
	assert.equal(writes, 13)
	assert.equal((await task.plan(f.context())).kind, "ok")
	assert.equal(f.state.get("action").pending, undefined)
})

test("a failed report preserves success and does not repeat a completed action", async (t) => {
	const f = await fixture(t)
	let runs = 0
	const task = action("test:report", {
		when: "once",
		run: () => {
			runs++
		},
		report: () => {
			throw new Error("private-report-error")
		},
	})
	const result = await (await task.plan(f.context())).apply(f.context())
	assert.equal(result.verified, false)
	assert.equal(result.warnings.length, 1)
	assert(!JSON.stringify(result).includes("private-report-error"))
	assert.equal((await task.plan(f.context())).kind, "ok")
	assert.equal(runs, 1)
})

test("a custom action trigger can skip, and manual selection can override it", async (t) => {
	const f = await fixture(t)
	let runs = 0
	const task = action("test:trigger", {
		when: () => false,
		run: () => {
			runs++
		},
	})
	assert.equal((await task.plan(f.context())).kind, "skip")
	await (await task.plan(f.context("manual"))).apply(f.context("manual"))
	assert.equal(runs, 1)
	assert.equal((await task.plan(f.context())).kind, "skip")
	const invalid = action("test:trigger-failed", {
		when: () => {
			throw new Error("secret")
		},
		run: () => {},
	})
	assert.equal((await invalid.plan(f.context())).kind, "blocked")
})

async function fakeBrew(f) {
	const record = join(f.root, "brew-state.json")
	const calls = join(f.root, "brew-calls.jsonl")
	await writeFile(record, JSON.stringify({ installed: false, outdated: false, name: "example" }))
	await f.executable(
		"brew",
		`
const fs = require('node:fs')
const path = ${JSON.stringify(record)}
const args = process.argv.slice(2)
const state = JSON.parse(fs.readFileSync(path, 'utf8'))
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, noAutoUpdate: process.env.HOMEBREW_NO_AUTO_UPDATE })+'\\n')
if (args[0] === 'list') {
  if (state.probeFailure) { process.stderr.write('private-brew-error'); process.exit(7) }
  if (state.installed) process.stdout.write(state.name + ' 1.0.0\\n')
} else if (args[0] === 'outdated') {
  if (state.outdated) { process.stdout.write(state.name + '\\n'); process.exit(1) }
} else if (args[0] === 'install' || args[0] === 'upgrade') {
  state.installed = true
  state.outdated = false
  fs.writeFileSync(path, JSON.stringify(state))
} else process.exit(8)
`,
	)
	return {
		set: (value) => writeFile(record, JSON.stringify({ name: "example", ...value })),
		calls: async () => (await readFile(calls, "utf8")).trim().split("\n").map(JSON.parse),
	}
}

test("Homebrew formula and cask use native package state and verify install", async (t) => {
	const f = await fixture(t)
	const fake = await fakeBrew(f)
	for (const kind of ["formula", "cask"]) {
		await fake.set({ installed: false, outdated: false })
		const item = brew[kind]("example", { onMissing: "manual" })
		assert.equal(item.id, `brew:${kind}:example`)
		assert.equal(item.manual, "install")
		assert.equal((await item.plan(f.context())).kind, "warn")
		assert(
			!(await fake.calls()).some(
				(call) => call.args[0] === "install" && call.args.includes(`--${kind}`),
			),
		)
		const plan = await item.plan(f.context("manual"))
		assert.equal(plan.kind, "change")
		assert.equal(plan.readiness, "afterApply")
		assert.equal((await plan.apply(f.context("manual"))).verified, true)
		assert.equal((await item.plan(f.context())).kind, "ok")
		assert((await fake.calls()).some((call) => call.args.join(" ") === `install --${kind} example`))
	}
	assert((await fake.calls()).every((call) => call.noAutoUpdate === "1"))
})

test("Homebrew updates are explicit and default checks do not query outdated", async (t) => {
	const f = await fixture(t)
	const fake = await fakeBrew(f)
	await fake.set({ installed: true, outdated: true })
	assert.equal((await brew.formula("example").plan(f.context())).kind, "ok")
	assert(!(await fake.calls()).some((call) => call.args[0] === "outdated"))
	const item = brew.formula("example", { update: "manual" })
	assert.equal((await item.plan(f.context())).kind, "warn")
	const plan = await item.plan(f.context("manual"))
	assert.equal(plan.kind, "change")
	await plan.apply(f.context("manual"))
	assert.equal((await item.plan(f.context())).kind, "ok")
	assert((await fake.calls()).some((call) => call.args.join(" ") === "upgrade --formula example"))
})

test("Homebrew distinguishes unavailable manager and failed observation", async (t) => {
	const f = await fixture(t)
	assert.equal((await brew.formula("example").plan(f.context())).kind, "warn")
	const fake = await fakeBrew(f)
	await fake.set({ probeFailure: true })
	const plan = await brew.formula("example", { onMissing: "auto" }).plan(f.context())
	assert.equal(plan.kind, "blocked")
	assert(!JSON.stringify(plan).includes("private-brew-error"))
	assert.throws(() => brew.formula("--bad-option"), { code: "INVALID_PACKAGE" })
})
