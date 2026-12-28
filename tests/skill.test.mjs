import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { cpSync, existsSync, readdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { bin, put, text, workspace } from "./fixture.mjs"

const target = "~/.agents/skills/dote"

test("init declares the bundled skill without installing it, and apply manages only that skill", (t) => {
	const { machine, repo } = workspace(t)
	const desktop = machine("desktop")
	desktop.init()
	const folder = join(desktop.home, ".agents/skills/dote")
	assert(!existsSync(folder))
	assert.deepEqual(JSON.parse(text(desktop.manifest)), [])
	const { items } = desktop.run(["plan"]).data
	assert.deepEqual(
		items.map((row) => row.id),
		["directory:" + target],
	)
	const [skill] = items
	assert.equal(skill.kind, "change")
	assert.deepEqual(skill.targets, [{ kind: "directory", mode: "merge", path: target }])
	const source = desktop.run(["skill"]).data.path
	assert.equal(resolve(fileURLToPath(skill.source)), resolve(source))
	assert(!existsSync(folder))
	assert(!existsSync(desktop.db))
	const extra = join(folder, "my-notes.md")
	const neighbor = join(folder, "..", "another", "SKILL.md")
	put(extra, "my own notes")
	put(neighbor, "another skill")
	desktop.run(["apply", target, "--yes"])
	for (const name of [
		"SKILL.md",
		...readdirSync(join(source, "references")).map((f) => join("references", f)),
	]) {
		assert.equal(text(join(folder, name)), text(join(source, name)))
	}
	assert.equal(text(extra), "my own notes")
	assert.equal(text(neighbor), "another skill")
	assert.equal(desktop.run(["plan"]).data.items[0].kind, "ok")
	const mbp = machine("mbp")
	mbp.init()
	assert.equal(mbp.run(["plan", target]).data.items[0].kind, "change")
	assert(!existsSync(join(mbp.home, ".agents/skills")))
	const custom = "export default []\n"
	desktop.configure(custom)
	desktop.init()
	assert.equal(text(join(repo, "dote.ts")), custom)
	assert.deepEqual(desktop.run(["plan"]).data.items, [])
	assert(existsSync(join(folder, "SKILL.md")))
})

test("a different CLI installation can preview and update its bundled skill without overwriting local edits", (t) => {
	const a = workspace(t).machine("desktop")
	a.init()
	a.run(["apply", "--yes"])
	const installed = join(a.home, ".agents/skills/dote/SKILL.md")
	const previous = text(installed)
	const cli = join(a.base, "upgraded cli")
	cpSync(dirname(dirname(bin)), cli, { recursive: true })
	const replacement = previous + "\nnew bundled instructions\n"
	put(join(cli, "dist/skills/dote/SKILL.md"), replacement)
	const run = (...args) =>
		JSON.parse(
			execFileSync(process.execPath, [join(cli, "dist/bin.js"), ...args, "--json"], {
				env: a.env,
				cwd: a.base,
				encoding: "utf8",
			}),
		)
	const planned = run("plan", target).data.items[0]
	assert.equal(planned.data.writes, 1)
	assert.equal(text(installed), previous)
	run("apply", target, "--yes")
	assert.equal(text(installed), replacement)
	assert.equal(run("plan").data.items[0].kind, "ok")
	put(installed, "customized")
	const blocked = a.run(["apply", "--yes"], 2)
	assert.equal(blocked.data.items[0].data.code, "DIRECTORY_CONFLICT")
	assert.equal(text(installed), "customized")
})

test("init preserves existing declarations and never injects a hidden default resource", (t) => {
	const a = workspace(t).machine("existing")
	const entry = 'import { file } from "@yunfi/dote"\nexport default [file("~/own",{content:"own"})]\n'
	a.configure(entry)
	a.init()
	assert.equal(text(join(a.repo, "dote.ts")), entry)
	assert.deepEqual(
		a.run(["plan"]).data.items.map((item) => item.id),
		["file:~/own"],
	)
	a.run(["apply", "--yes"])
	assert(!existsSync(join(a.home, ".agents/skills")))
})
