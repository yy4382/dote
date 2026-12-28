import test from "node:test"
import assert from "node:assert/strict"
import { existsSync, rmSync, readFileSync, mkdirSync, symlinkSync } from "node:fs"
import { workspace, put, text } from "./fixture.mjs"

test("retiring a secret reference does not expose the previous sensitive content", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	const secret = "DEMO_SENSITIVE_44"
	a.executable("op", "printf " + secret)
	const sources = ["creds.tmpl", "skills/token.tmpl"]
	for (const path of sources) put(a.repo + "/" + path, '{{ secret("op://test/demo/key") }}')
	a.configure(
		'import {file,directory} from "@yunfi/dote"; export default [file("~/creds",{source:new URL("./creds.tmpl",import.meta.url)}), directory("~/out",{source:new URL("./skills",import.meta.url)})]',
	)
	a.run(["apply", "--yes"])
	for (const path of sources) put(a.repo + "/" + path, "retired")
	const plan = a.run(["diff"])
	assert(!JSON.stringify(plan).includes(secret), "old secrets must not appear in removed lines")
	const deployed = a.run(["apply", "--yes"])
	assert(!JSON.stringify(deployed).includes(secret))
	assert.equal(text(a.home + "/out/token"), "retired")
	assert.equal(text(a.home + "/creds"), "retired")
	assert(!readFileSync(a.db).includes(secret))
})

test("scoped merge cannot delete a different static owner's target", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	put(a.repo + "/skills/x", "existing")
	const dir = 'directory("~/out",{source:new URL("./skills",import.meta.url)})'
	a.configure('import {directory} from "@yunfi/dote";export default [' + dir + "]")
	a.run(["apply", "--yes"])
	rmSync(a.repo + "/skills/x")
	a.configure(
		'import {directory,file} from "@yunfi/dote";export default [' +
			dir +
			',file("~/out/x",{content:"existing"})]',
	)
	a.run(["apply", "~/out/x", "--yes"])
	const blocked = a.run(["apply", "~/out", "--yes"], 1)
	assert.equal(blocked.error.code, "TARGET_CONFLICT")
	assert.equal(text(a.home + "/out/x"), "existing")
})
test(
	"case aliases in the same directory fail while planning on a case-insensitive platform",
	{ skip: process.platform !== "darwin" },
	(t) => {
		const a = workspace(t).machine("one")
		a.init()
		put(a.repo + "/skills/Example", "A")
		put(a.repo + "/skills/example.tmpl", "B")
		a.configure(
			'import {directory} from "@yunfi/dote";export default [directory("~/out",{source:new URL("./skills",import.meta.url)})]',
		)
		assert.equal(a.run(["apply", "--yes"], 1).error.code, "TARGET_CONFLICT")
		assert(!existsSync(a.home + "/out"))
	},
)

test("a previously available required tool must remain available", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	const tool = a.executable("dote-test-fake", "exit 0")
	a.configure(
		[
			'import {resource,command,file} from "@yunfi/dote"',
			'import {unlinkSync} from "node:fs"',
			'const cmd=command("dote-test-fake")',
			'const remove=resource({id:"remove",dependsOn:[cmd],plan(){return {kind:"change",summary:"change demo",readiness:"afterApply",apply(){unlinkSync(' +
				JSON.stringify(tool) +
				");return {verified:true}}}}})",
			'export default [file("~/dependent",{content:"stop",dependsOn:[cmd,remove]})]',
		].join("\n"),
	)
	a.run(["apply", "--yes"], 1)
	assert(!existsSync(a.home + "/dependent"))
})

test("an explicit negative verification stops execution even for readiness now", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	a.configure(
		'import {resource,file} from "@yunfi/dote";const tool=resource({id:"tool",plan(){return {kind:"change",summary:"verify",readiness:"now",apply(){return {verified:false}}}}});export default [file("~/out",{content:"do not deploy",dependsOn:[tool]})]',
	)
	a.run(["apply", "--yes"], 1)
	assert(!existsSync(a.home + "/out"))
})

test("JSON redacts object keys and preserves booleans in history", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	a.executable("op", "printf true")
	a.configure(
		[
			'import {resource} from "@yunfi/dote"',
			'export default [resource({id:"test",plan(ctx){const value=ctx.secret("op://fake/demo/value");',
			'return {kind:"change",summary:"one",readiness:"afterApply",data:{[value]:"present"},apply(){return {verified:true}}}}})]',
		].join("\n"),
	)
	const data = a.run(["apply", "--yes"]).data
	assert(!Object.hasOwn(data.items[0].data, "true"))
	assert.equal(a.run(["history"]).data.runs[0].outcomes[0].verified, true)
})
test("a non-serializable plan cannot pass the write gate", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	a.configure(
		'import {file,resource} from "@yunfi/dote";export default [file("~/out",{content:"no"}),resource({id:"counter",plan(){return {kind:"ok",data:{counter:1n}}}})]',
	)
	a.run(["apply", "--yes"], 2)
	assert(!existsSync(a.db))
	assert(!existsSync(a.home + "/out"))
})
test("manual installation cannot authorize an automatic repair or run stale dependencies", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	a.executable("trigger", 'touch "$HOME/requested"')
	a.configure(
		[
			'import {command, file} from "@yunfi/dote"',
			'const dep=file("~/dep",{content:"setup"})',
			'export default [command("dote-mixed-policy",{version:"2.0.0", readVersion:()=>"2.0.0", onMissing:"auto", install:["trigger"], onMismatch:"manual", update:["trigger"],dependsOn:[dep]})]',
		].join("\n"),
	)
	assert.deepEqual(a.run(["actions"]).data.candidates, [])
	const args = ["actions", "--run", "command:dote-mixed-policy"]
	a.run(args, 2)
	assert(!existsSync(a.home + "/requested"))
	assert(!existsSync(a.home + "/dep"))
	a.executable("dote-mixed-policy", "exit 0")
	assert.deepEqual(a.run(args).data.outcomes, [])
	assert(!existsSync(a.home + "/dep"))
	assert(!existsSync(a.db))
})
test("re-add and add do not treat an entry point or Git metadata as an ordinary source", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	a.git("init")
	put(a.home + "/candidate", "replacement")
	for (const path of ["dote.ts", "package.json", "dote.files.json", "tsconfig.json", ".git/HEAD"]) {
		assert.equal(a.invoke(["add", "~/candidate", "--source", path, "--yes"]).status, 1)
	}
	a.configure(
		'import {file} from "@yunfi/dote";export default [file("~/candidate",{source:new URL("./package.json",import.meta.url)})]',
	)
	put(a.home + "/candidate", text(a.repo + "/package.json"))
	a.run(["apply", "--yes"])
	put(a.home + "/candidate", "overwrite")
	a.run(["re-add", "~/candidate", "--yes"], 2)
	assert.equal(JSON.parse(text(a.repo + "/package.json")).type, "module")
})
test("unreadable managed mode is rejected before file capture", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	put(a.home + "/plain", "unchanged")
	a.run(["add", "~/plain", "--mode", "0000", "--yes"], 1)
	assert.deepEqual(JSON.parse(text(a.manifest)), [])
	assert(!existsSync(a.db))
})
test("source splitting preflights missing, occupied and aliased paths without writing", async (t) => {
	for (const kind of [
		"missing",
		"occupied",
		"source-link",
		"source-parent-link",
		"destination-link",
		"outside-link",
		"claimed-destination",
		"claimed-new-source",
		"typescript-new-source",
		"capture-parent",
		"capture-child",
		"capture-link",
	]) {
		await t.test(kind, (t) => {
			const { machine, repo, base } = workspace(t)
			const a = machine("desktop"),
				b = machine("mbp")
			for (const host of [a, b]) host.init()
			put(a.home + "/plain", "previous")
			a.run(["add", "~/plain", "--machine", "--yes"])
			const original = repo + "/managed/home/plain"
			const destination = repo + "/managed/machines/desktop/home/plain"
			put(b.home + "/plain", "new")
			if (kind === "missing") rmSync(original)
			if (kind === "occupied") put(destination, "occupied")
			if (kind === "source-link") {
				put(repo + "/elsewhere", "previous")
				rmSync(original)
				symlinkSync(repo + "/elsewhere", original)
			}
			if (kind === "source-parent-link") {
				rmSync(repo + "/managed/home", { recursive: true })
				put(repo + "/unrelated/plain", "previous")
				symlinkSync(repo + "/unrelated", repo + "/managed/home")
			}
			if (kind === "destination-link") {
				mkdirSync(repo + "/managed/machines/desktop", { recursive: true })
				symlinkSync(repo + "/managed/home", repo + "/managed/machines/desktop/home")
			}
			if (kind === "outside-link") {
				mkdirSync(repo + "/managed/machines", { recursive: true })
				symlinkSync(base + "/outside", repo + "/managed/machines/desktop")
			}
			if (kind === "capture-link") {
				mkdirSync(repo + "/unrelated", { recursive: true })
				mkdirSync(repo + "/managed/machines", { recursive: true })
				symlinkSync(repo + "/unrelated", repo + "/managed/machines/mbp")
			}
			if (kind === "typescript-new-source")
				b.configure(
					'import {directory} from "@yunfi/dote";export default [directory("~/other",{source:new URL("./managed/machines/mbp/",import.meta.url)})]',
				)
			if (kind === "claimed-destination" || kind === "claimed-new-source") {
				const rows = JSON.parse(text(a.manifest))
				rows.push({
					target: "~/other",
					source:
						kind === "claimed-destination"
							? "managed/machines/desktop/home/plain"
							: "managed/machines/mbp/home/plain",
					machines: ["elsewhere"],
				})
				put(a.manifest, JSON.stringify(rows))
			}
			const before = text(a.manifest)
			const flags = []
			if (kind === "capture-parent") flags.push("--source", "managed/machines/desktop")
			if (kind === "capture-child") flags.push("--source", "managed/machines/desktop/home/plain/nested")
			b.run(["add", "~/plain", "--machine", ...flags, "--dry-run", "--yes"], 2)
			const blocked = b.run(["add", "~/plain", "--machine", ...flags, "--yes"], 2)
			assert.equal(blocked.error.code, "PLAN_BLOCKED")
			assert.equal(text(a.manifest), before)
			assert(!existsSync(repo + "/managed/machines/mbp/home/plain"))
			assert(!existsSync(b.db))
			assert.equal(text(b.home + "/plain"), "new")
			if (kind !== "missing") assert.equal(text(original), "previous")
			if (kind === "occupied") assert.equal(text(destination), "occupied")
			if (kind === "capture-parent" || kind === "capture-child")
				assert(!existsSync(repo + "/managed/machines/desktop"))
			if (kind === "capture-link") assert(!existsSync(repo + "/unrelated/home/plain"))
			assert(!existsSync(base + "/outside/home/plain"))
		})
	}
})
test("non-file resource source metadata does not interfere with machine source splitting", (t) => {
	const { machine, repo } = workspace(t)
	const a = machine("desktop"),
		b = machine("mbp")
	for (const host of [a, b]) host.init()
	put(a.home + "/plain", "previous")
	a.run(["add", "~/plain", "--machine", "--yes"])
	b.configure(
		'import {resource} from "@yunfi/dote";export default [resource({id:"metadata",source:new URL("https://example.invalid/input"),plan(){return {kind:"ok"}}})]',
	)
	put(b.home + "/plain", "new")
	b.run(["add", "~/plain", "--machine", "--yes"])
	assert.equal(text(repo + "/managed/machines/desktop/home/plain"), "previous")
	assert.equal(text(repo + "/managed/machines/mbp/home/plain"), "new")
})
test(
	"a case alias cannot allocate an independent version to another mapping's physical source",
	{ skip: process.platform !== "darwin" && process.platform !== "win32" },
	(t) => {
		const { machine, repo } = workspace(t)
		const a = machine("desktop"),
			b = machine("mbp")
		for (const host of [a, b]) host.init()
		put(a.home + "/plain", "same")
		a.run(["add", "~/plain", "--machine", "--yes"])
		put(b.home + "/Plain", "same")
		const before = text(a.manifest)
		for (const flags of [["--dry-run", "--yes"], ["--yes"]]) {
			const blocked = b.run(["add", "~/Plain", "--machine", ...flags], 2)
			assert.equal(blocked.data.items[0].data.code, "SOURCE_CONFLICT")
		}
		assert.equal(text(a.manifest), before)
		assert.equal(text(repo + "/managed/home/plain"), "same")
		assert(!existsSync(b.db))
	},
)

test(
	"machine labels differing only in case cannot collide while splitting sources",
	{ skip: process.platform !== "darwin" && process.platform !== "win32" },
	(t) => {
		const { machine, repo } = workspace(t)
		const a = machine("desktop"),
			b = machine("other")
		for (const host of [a, b]) host.init()
		const settings = b.env.XDG_CONFIG_HOME + "/dote/config.toml"
		put(settings, text(settings).replace('machine = "other"', 'machine = "DESKTOP"'))
		put(a.home + "/plain", "previous")
		a.run(["add", "~/plain", "--machine", "--yes"])
		const before = text(a.manifest)
		put(b.home + "/plain", "new")
		const blocked = b.run(["add", "~/plain", "--machine", "--yes"], 2)
		assert.equal(blocked.data.items[0].data.code, "SOURCE_CONFLICT")
		assert.equal(text(a.manifest), before)
		assert.equal(text(repo + "/managed/home/plain"), "previous")
		assert(!existsSync(repo + "/managed/machines"))
		assert(!existsSync(b.db))
	},
)
test("a deleted, conflicted Git member cannot be mistaken for a directory cleanup", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	a.git("init", "-b", "main")
	a.configure(
		'import {directory} from "@yunfi/dote";export default [directory("~/out",{source:new URL("./skills",import.meta.url)})]',
	)
	const member = a.repo + "/skills/demo"
	put(member, "original")
	put(a.repo + "/skills/keep", "keep")
	a.git("add", ".")
	a.git("commit", "-m", "base")
	a.run(["apply", "--yes"])
	a.git("switch", "-c", "other")
	put(member, "remote")
	a.git("commit", "-am", "remote")
	a.git("switch", "main")
	a.git("rm", "skills/demo")
	a.git("commit", "-m", "delete")
	assert.throws(() => a.git("merge", "other"))
	rmSync(member, { force: true })
	assert(a.git("ls-files", "-u", "skills/demo"))
	assert.equal(a.run(["apply", "--yes"], 2).data.items[0].data.code, "GIT_CONFLICT")
	assert.equal(text(a.home + "/out/demo"), "original")
})

test("deployments cannot overwrite Dote's database or treat a linked database as the local state", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	a.configure(
		'import {file} from "@yunfi/dote";export default [file("~/.local/state/dote/state.db",{content:"bad"})]',
	)
	assert.equal(a.run(["apply", "--yes"], 1).error.code, "RESERVED_TARGET")
	assert(!existsSync(a.db))
	const elsewhere = a.base + "/elsewhere"
	put(elsewhere, "not the database")
	mkdirSync(a.home + "/.local/state/dote", { recursive: true })
	symlinkSync(elsewhere, a.db)
	a.configure("export default []")
	assert.equal(a.run(["history"], 1).error.code, "INVALID_STATE_PATH")
	assert.equal(text(elsewhere), "not the database")
})

test("cache or local state redirected into the repository cannot dirty it", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	a.configure('import {file} from "@yunfi/dote";export default [file("~/out",{content:"stop"})]')
	const output = a.invoke(["apply", "--yes", "--json"], { env: { ...a.env, XDG_STATE_HOME: a.repo } })
	assert.equal(output.status, 1)
	assert.equal(JSON.parse(output.stdout).error.code, "REPOSITORY_OVERLAP")
	assert(!existsSync(a.repo + "/dote"))
	assert(!existsSync(a.home + "/out"))
})

test("terminal sync conflicts identify both locations and instruct the user which side to keep", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	put(a.home + "/plain", "one")
	a.run(["add", "~/plain", "--yes"])
	put(a.home + "/plain", "my local edit")
	const result = a.invoke(["plan", "~/plain"])
	assert.equal(result.status, 2)
	assert.match(result.stdout, /managed\/home\/plain/)
	assert.match(result.stdout, /~\/plain/)
	assert.match(result.stdout, /re-add/)
	assert.match(result.stdout, /baseline/i)
})

test("a process exiting in Apply leaves completed and pending history without running the next file", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	a.configure(
		[
			'import {file, resource} from "@yunfi/dote"',
			'const first=file("~/first",{content:"done"})',
			'const stop=resource({id:"interrupted",dependsOn:[first],plan(){return {kind:"run",summary:"stop now",readiness:"afterApply",apply(){process.exit(33)}}}})',
			'export default [file("~/last",{content:"not executed",dependsOn:[stop]})]',
		].join("\n"),
	)
	assert.equal(a.run(["apply", "--yes"], 1).error.code, "CLI_EXIT")
	assert.equal(text(a.home + "/first"), "done")
	assert(!existsSync(a.home + "/last"))
	a.configure('throw Error("history must never load this")')
	const state = readFileSync(a.db)
	const run = a.run(["history"]).data.runs[0]
	assert.deepEqual(
		run.outcomes.map(({ id, status }) => [id, status]),
		[
			["file:~/first", "success"],
			["interrupted", "pending"],
			["file:~/last", "pending"],
		],
	)
	assert(!run.finished)
	assert.deepEqual(readFileSync(a.db), state)
})

test("concurrent deployment cannot write through the active process lock", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	a.configure(
		[
			'import {file,resource} from "@yunfi/dote"',
			'import {spawnSync} from "node:child_process"',
			'const guard=resource({id:"locked",plan(){return {kind:"change",readiness:"afterApply",summary:"exercise the state lock",apply(){',
			'const nested=spawnSync(process.execPath,[process.argv[1],"apply","~/inner","--yes","--json"],{encoding:"utf8",timeout:5000})',
			'const code=JSON.parse(nested.stdout).error?.code;return {verified:code==="BUSY",data:{code}}}}}})',
			'export default [guard,file("~/inner",{content:"independent"})]',
		].join("\n"),
	)
	const result = a.run(["apply", "locked", "--yes"])
	assert.equal(result.data.outcomes[0].data.code, "BUSY")
	assert(!existsSync(a.home + "/inner"))
	a.run(["apply", "~/inner", "--yes"])
	assert.equal(text(a.home + "/inner"), "independent")
})

test("a field release cannot promote input revisions consumed by remaining fields", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	put(a.repo + "/revision", "original")
	a.git("init", "-b", "main")
	a.git("add", "revision")
	a.git("commit", "-m", "base")
	const source = a.git("rev-parse", "HEAD")
	const config = (more) =>
		a.configure(
			[
				'import {file,git} from "@yunfi/dote"',
				'import {readFileSync} from "node:fs"',
				'const input=git(new URL(".",import.meta.url),{ref:"main"})',
				'export default [file("~/tracked.json",{fields:async ctx=>({revision:readFileSync(await ctx.fetch(input)+"/revision","utf8"),' +
					more +
					"})})]",
			].join("\n"),
		)
	config("obsolete:true")
	a.run(["apply", "--yes"])
	config("")
	put(a.repo + "/revision", "next")
	a.git("commit", "-am", "updated")
	const next = a.git("rev-parse", "HEAD")
	a.run(["inputs", "update", "--yes"])
	a.run(["state", "release", "~/tracked.json", "/obsolete", "--yes"])
	const row = a.run(["inputs"]).data.inputs[0]
	assert.equal(row.commit, next)
	assert.equal(row.applied["file:~/tracked.json"], source)
	assert.deepEqual(JSON.parse(text(a.home + "/tracked.json")), { revision: "original", obsolete: true })
	a.run(["apply", "--yes"])
	assert.equal(a.run(["inputs"]).data.inputs[0].applied["file:~/tracked.json"], next)
	assert.deepEqual(JSON.parse(text(a.home + "/tracked.json")), { revision: "next", obsolete: true })
})

test("a non-JSON action report never turns completed installation into failure or repeats it", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	a.executable("count-demo", 'echo once >> "$HOME/attempts"')
	a.configure(
		'import {action} from "@yunfi/dote";export default [action("example",{when:"once",run:["count-demo"],report(){return {value:3n}}})]',
	)
	const report = a.run(["apply", "--yes"])
	assert.equal(report.data.outcomes[0].status, "success")
	assert.match(report.data.outcomes[0].warnings[0], /report failed/)
	assert.equal(a.run(["plan"]).data.items[0].kind, "ok")
	assert.equal(text(a.home + "/attempts"), "once\n")
})

test("invalid diagnostic details still yield an intelligible blocked plan", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	a.configure(
		'import {problem,resource} from "@yunfi/dote";export default [resource({id:"fail",plan(){throw problem("DEMO","example",{value:2n})}})]',
	)
	const blocked = a.run(["apply", "--yes"], 2)
	assert.equal(blocked.data.items[0].data.code, "DEMO")
	assert.equal(blocked.data.items[0].summary, "example")
	assert(!existsSync(a.db))
})
