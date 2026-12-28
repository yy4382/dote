import { test } from "node:test"
import assert from "node:assert/strict"
import {
	existsSync,
	readFileSync,
	statSync,
	rmSync,
	symlinkSync,
	renameSync,
	appendFileSync,
} from "node:fs"
import { execFileSync } from "node:child_process"
import { workspace, put, text } from "./fixture.mjs"

test("structure-aware deployment and release affect exactly one omitted field", (t) => {
	const a = workspace(t).machine("desktop")
	a.init()
	const path = a.home + "/prefs.json"
	const initial =
		'{\n  // untouched\n  "editor.fontSize": 13,\n  "prefs": { "flag": false, "unknown": null }\n}\n'
	put(path, initial)
	const config = (fields) =>
		a.configure(
			'import {file} from "@yunfi/dote";export default [file("~/prefs.json",{format:"jsonc",fields:' +
				JSON.stringify(fields) +
				"})]",
		)
	config({ "editor.fontSize": 15, prefs: { flag: true, added: "new" } })
	a.run(["apply", "--yes"])
	assert.match(text(path), /untouched/)
	assert.match(text(path), /"editor.fontSize": 15/)
	assert.equal(a.run(["plan"]).data.items[0].kind, "ok")
	const release = ["state", "release", path, "/prefs/flag", "--yes"]
	a.run(release, 2)
	put(path, text(path).replace("true", '"custom"'))
	const actual = text(path)
	config({})
	const blocked = a.run(["apply", "--yes"], 2)
	assert.match(blocked.data.items[0].summary, /dote state release ~\/prefs.json \/prefs\/flag/)
	assert.deepEqual(blocked.data.items[0].data.next, [
		"dote",
		"state",
		"release",
		"~/prefs.json",
		"/prefs/flag",
	])
	a.run(release)
	assert.equal(text(path), actual)
	a.run(release, 2)
	a.run(["apply", "--yes"])
	assert.match(text(path), /custom/)
	assert.match(text(path), /13/)
	assert.match(text(path), /unknown/)
	assert(!text(path).includes("added"))
})

test("TOML data from a source only changes managed keys, a malformed target stops all writes", (t) => {
	const a = workspace(t).machine("desktop")
	a.init()
	const file = a.home + "/config.toml"
	put(file, '# local\nmodel = "a"\n[projects]\nfoo = false\n')
	put(a.repo + "/config.toml", 'model = "b"\n')
	a.configure(
		'import {file} from "@yunfi/dote";export default [file("~/config.toml",{source:new URL("./config.toml",import.meta.url),fields:true}),file("~/other",{content:"ok"})]',
	)
	a.run(["apply", file, "--yes"])
	assert.equal(text(file), '# local\nmodel = "b"\n[projects]\nfoo = false\n')
	put(file, "invalid = ")
	a.run(["apply", "--yes"], 2)
	assert(!existsSync(a.home + "/other"))
	assert.equal(text(file), "invalid = ")
})

test("1Password is read during Plan only. Output, history, SQLite and error paths redact the secret", (t) => {
	const a = workspace(t).machine("test")
	a.init()
	const marker = "EXAMPLE_PRIVATE_STRING_9977"
	const path = a.home + "/credential"
	const hits = a.home + "/lookup"
	a.executable("op", 'echo yes >> "$HOME/lookup"; printf "' + marker + '"')
	put(a.repo + "/credential.tmpl", '{{ secret("op://demo/item/field") | json }}')
	a.configure(
		'import {file} from "@yunfi/dote";export default [file("~/credential",{source:new URL("./credential.tmpl",import.meta.url)}),file("~/other",{content:"ok"})]',
	)
	for (const args of [["source", path], ["plan"], ["cat", path], ["diff"], ["explain", path]]) {
		const result = a.run(args)
		assert(!JSON.stringify(result).includes(marker))
		if (args[0] === "source") assert(!existsSync(hits))
	}
	assert.equal(text(hits), "yes\n".repeat(4))
	assert(!existsSync(a.db))
	a.run(["apply", "--yes"])
	assert.equal(text(hits), "yes\n".repeat(5))
	assert.equal(text(path), JSON.stringify(marker))
	assert.equal(statSync(path).mode & 0o777, 0o600)
	assert(!readFileSync(a.db).includes(marker))
	assert(!JSON.stringify(a.run(["history"])).includes(marker))
	assert.equal(a.run(["plan"]).data.items[0].kind, "ok")
	a.executable("op", 'echo "' + marker + '" >&2; exit 1')
	const before = text(hits)
	const blocked = a.run(["apply", "--yes"], 2)
	assert(!JSON.stringify(blocked).includes(marker))
	assert.equal(text(hits), before)
	assert.equal(a.run(["history"]).data.runs.length, 1)
})

test("manual menu does not run unrelated builds. Blocked selection and failed execution have different histories", (t) => {
	const a = workspace(t).machine("test")
	a.init()
	a.executable("do-job", 'echo run >> "$HOME/runs"; echo subprocess-output; echo stderr >&2')
	const source = [
		'import {command, action, file} from "@yunfi/dote"',
		'export default [command("awol-tool",{onMissing:"manual",install:["do-job"]}),',
		'action("job:ok",{run:["do-job"],when:"manual"}),action("job:fail",{run:["intentional-test-error"],when:"manual"}),',
		'file("~/unrelated",{content(){throw Error("blocked unrelated build")}})]',
	].join("\n")
	a.configure(source)
	const menu = a.run(["actions"]).data.candidates
	assert.deepEqual(
		menu.map((m) => m.section),
		["install", "run", "run"],
	)
	assert(!existsSync(a.db))
	assert(!existsSync(a.home + "/runs"))
	a.run(["apply", "--yes"], 2)
	assert.equal(a.run(["history"]).data.runs.length, 0)
	const { data } = a.run(["actions", "--run", "job:ok", "--run", "job:ok", "--run", "job:fail"], 1)
	assert.deepEqual(
		data.outcomes.map((o) => o.status),
		["success", "failed"],
	)
	assert.equal(text(a.home + "/runs"), "run\n")
	const after = a.run(["actions"]).data.candidates
	assert.match(after.find((m) => m.id === "job:ok").summary, /last success/)
	assert.equal(after.find((m) => m.id === "job:fail").data.incomplete, true)
	a.configure('throw new Error("bad entrypoint")')
	const last = a.run(["history"]).data.runs[0]
	assert.deepEqual(
		last.outcomes.map((o) => o.status),
		["success", "failed"],
	)
	assert(!Object.hasOwn(last.changes[0], "diff"))
})

test("two consumers reuse a selected revision and promote only successful deployments", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	const source = a.base + "/upstream"
	put(source + "/v", "A")
	const git = (...args) =>
		execFileSync("git", args, {
			cwd: source,
			env: a.env,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim()
	git("init", "--template=", "-q", "--initial-branch=main")
	git("add", ".")
	git("commit", "-qm", "A")
	const A = git("rev-parse", "HEAD")
	a.configure(
		[
			'import {file,git} from "@yunfi/dote"',
			'import {readFileSync} from "node:fs"',
			"const input=git(" + JSON.stringify(source) + ',{ref:"main"})',
			'export default ["first","second"].map(n=>file("~/"+n,{content:async ctx=>readFileSync(await ctx.fetch(input)+"/v")}))',
		].join("\n"),
	)
	a.run(["build"])
	assert(!existsSync(a.db))
	assert(!existsSync(a.home + "/first"))
	a.run(["apply", "--yes"])
	assert.equal(a.run(["inputs"]).data.inputs[0].commit, A)
	put(source + "/v", "B")
	git("commit", "-qam", "B")
	const B = git("rev-parse", "HEAD")
	rmSync(a.env.XDG_CACHE_HOME, { recursive: true })
	assert.equal(a.run(["cat", "~/first"]).data.contents, "A")
	assert.equal(a.run(["inputs", "update", "--yes"]).data.changes[0].commit, B)
	assert.equal(text(a.home + "/first"), "A")
	a.run(["apply", "~/first", "--yes"])
	put(a.home + "/second", "local")
	a.run(["apply", "~/second", "--yes"], 2)
	for (const [target, applied] of [
		["first", B],
		["second", A],
	]) {
		const entry = a.run(["explain", "~/" + target], target === "first" ? 0 : 2).data.items[0]
		assert.equal(entry.inputs[0].resolved, B)
		assert.equal(entry.inputs[0].applied, applied)
	}
	put(a.home + "/second", "A")
	renameSync(source, source + ".offline")
	a.run(["apply", "~/second", "--yes"])
	assert.equal(text(a.home + "/second"), "B")
	a.run(["inputs", "update", "--yes"], 1)
	assert.equal(a.run(["inputs"]).data.inputs[0].commit, B)
})

test("read-only history, plan and source and no-TTY confirmations", (t) => {
	const a = workspace(t).machine("desktop")
	a.init()
	a.configure(
		'import {file} from "@yunfi/dote";export default [file("~/artifact",{content(){throw Error("construction would run")}})]',
	)
	const data = a.run(["source", "~/artifact"]).data
	assert.equal(data.id, "file:~/artifact")
	assert(!existsSync(a.db))
	a.configure('import {file} from "@yunfi/dote";export default [file("~/artifact",{content:"file"})]')
	assert.equal(a.run(["apply"], 1).error.code, "CONFIRMATION_REQUIRED")
	assert(!existsSync(a.db))
	a.run(["apply", "--yes"])
	const time = statSync(a.db).mtimeMs
	a.run(["history"])
	a.run(["plan"])
	assert.equal(statSync(a.db).mtimeMs, time)
	a.run(["apply", "missing", "--yes"], 1)
	const wrong = a.invoke(["unknown", "--json"])
	assert.equal(JSON.parse(wrong.stdout).ok, false)
})

test("repository and source path aliases are not valid write targets", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	symlinkSync(a.repo, a.home + "/alias")
	a.configure(
		'import {file} from "@yunfi/dote";export default [file("~/alias/generated",{content:"unsafe"})]',
	)
	assert.equal(a.run(["apply", "--yes"], 1).error.code, "REPOSITORY_TARGET")
	assert(!existsSync(a.repo + "/generated"))
	symlinkSync(a.home, a.repo + "/outside")
	put(a.manifest, JSON.stringify([{ target: "~/target", source: "outside/x" }]))
	assert.equal(a.run(["plan"], 1).error.code, "INVALID_MANIFEST")
})

test("unknown configuration and child noise still produce a single JSON result", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	a.configure('import {writeSync} from "node:fs";writeSync(1,"noise");process.exit(0)')
	assert.equal(a.run(["plan"], 1).error.code, "CLI_EXIT")
	a.configure("export default []")
	appendFileSync(a.repo + "/dote.ts", "\nunknown()")
	a.run(["plan"], 1)
})
