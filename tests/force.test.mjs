import test from "node:test"
import assert from "node:assert/strict"
import { existsSync, statSync, chmodSync, unlinkSync } from "node:fs"
import { workspace, put, text } from "./fixture.mjs"

test("force previews and replaces a whole-file conflict while keeping normal apply protected", (t) => {
	const { machine, repo } = workspace(t)
	const a = machine("desktop")
	a.init()
	a.configure(
		'import {file} from "@yunfi/dote";export default [file("~/rc",{source:new URL("./rc",import.meta.url)})]',
	)
	put(repo + "/rc", "common\nnew\n")
	put(a.home + "/rc", "common\nold\nextra\n")
	const blocked = a.run(["apply", "~/rc", "--yes"], 2)
	assert.deepEqual(blocked.data.next, ["dote", "plan", "--force", "~/rc"])
	const plan = a.run(["plan", "--force", "~/rc"])
	const item = plan.data.items[0]
	assert.equal(item.kind, "change")
	assert.equal(item.data.overwrite, true)
	assert.deepEqual(item.data.lines, { additions: 1, deletions: 2 })
	assert(!Object.hasOwn(item, "diff"))
	assert.equal(text(a.home + "/rc"), "common\nold\nextra\n")
	assert.match(a.run(["diff", "--force", "~/rc"]).data.items[0].diff, /\+new/)
	a.run(["apply", "--force", "~/rc", "--yes"])
	assert.equal(text(a.home + "/rc"), "common\nnew\n")
	const clean = a.run(["plan", "--force", "~/rc"]).data
	assert.equal(clean.items[0].kind, "ok")
	assert.equal(clean.items[0].data.recordOnly, false)
	assert(!clean.next)
	put(a.home + "/rc", "local edit\n")
	a.run(["apply", "~/rc", "--yes"], 2)
	a.run(["apply", "--force", "~/rc", "--yes"])
	assert.equal(text(a.home + "/rc"), "common\nnew\n")
	put(a.home + "/rc", "local again\n")
	put(repo + "/rc", "source again\n")
	a.run(["apply", "--force", "~/rc", "--yes"])
	assert.equal(text(a.home + "/rc"), "source again\n")
	assert.equal(text(repo + "/rc"), "source again\n")
})

test("apply and forced previews withhold whole-file bodies, explicit diff shows the changes", (t) => {
	const a = workspace(t).machine("desktop")
	a.init()
	a.configure('import {file} from "@yunfi/dote";export default [file("~/rc",{content:"wanted\\n"})]')
	const marker = "EXAMPLE_PRIVATE_RC_COMMENT"
	put(a.home + "/rc", "# " + marker + "\n")
	for (const args of [
		["status"],
		["build"],
		["check"],
		["apply", "--yes"],
		["apply", "--force"],
		["plan", "--force"],
		["status"],
		["check"],
		["build"],
	]) {
		const output = a.invoke([...args, "--json"])
		assert(!output.stdout.includes(marker))
		assert(!output.stderr.includes(marker))
		const plain = a.invoke(args)
		assert(!plain.stdout.includes(marker))
		assert(!plain.stderr.includes(marker))
		assert.equal(text(a.home + "/rc"), "# " + marker + "\n")
	}
	assert(JSON.stringify(a.run(["diff", "--force"])).includes(marker))
	assert.equal(a.run(["apply", "--force"], 1).error.code, "CONFIRMATION_REQUIRED")
})

test("force supports templates and generated files while secrets remain private", (t) => {
	const { machine, repo } = workspace(t)
	const a = machine("desktop")
	a.init()
	a.executable("op", "printf DEMO_SECRET_FORCE_123")
	put(repo + "/rc.tmpl", 'machine={{ machine }}\n{{ secret("op://demo/item/value") }}\n')
	a.configure(
		'import {file} from "@yunfi/dote";export default [file("~/rc",{source:new URL("./rc.tmpl",import.meta.url)}),file("~/generated",{content:ctx=>ctx.machine+"\\n"})]',
	)
	put(a.home + "/rc", "old\n")
	put(a.home + "/generated", "old\n")
	const plan = a.run(["plan", "--force"])
	assert.deepEqual(plan.data.items[0].data.lines, { unavailable: "sensitive" })
	for (const args of [
		["diff", "--force"],
		["plan", "--force"],
		["apply", "--force", "--yes"],
	]) {
		assert(!JSON.stringify(a.run(args)).includes("DEMO_SECRET_FORCE_123"))
	}
	assert.equal(text(a.home + "/rc"), "machine=desktop\nDEMO_SECRET_FORCE_123\n")
	assert.equal(statSync(a.home + "/rc").mode & 0o777, 0o600)
	assert.equal(text(a.home + "/generated"), "desktop\n")
	assert.equal(a.run(["plan", "--force"]).data.items[0].kind, "ok")
	assert(!JSON.stringify(a.run(["history"])).includes("DEMO_SECRET_FORCE_123"))
})

test("force does not bypass missing dependencies, field conflicts or directory protections", (t) => {
	const a = workspace(t).machine("desktop")
	a.init()
	a.configure(
		'import {file,command} from "@yunfi/dote";const jq=command("dote-nonexistent-jq",{onMissing:"blocked"});export default [file("~/rc",{content:"wanted",dependsOn:[jq]})]',
	)
	put(a.home + "/rc", "local")
	a.run(["apply", "--force", "--yes"], 2)
	assert.equal(text(a.home + "/rc"), "local")
	a.configure(
		'import {file} from "@yunfi/dote";export default [file("~/prefs.json",{fields:{nested:{enabled:true}}})]',
	)
	put(a.home + "/prefs.json", '{"nested":"keep"}')
	assert.equal(a.run(["apply", "--force", "--yes"], 2).data.items[0].data.code, "FIELD_TYPE_CONFLICT")
	assert.equal(text(a.home + "/prefs.json"), '{"nested":"keep"}')
	put(a.repo + "/skill/x", "wanted")
	put(a.home + "/out/x", "local")
	a.configure(
		'import {directory} from "@yunfi/dote";export default [directory("~/out",{source:new URL("./skill",import.meta.url)})]',
	)
	assert.equal(a.run(["apply", "--force", "--yes"], 2).data.items[0].data.code, "DIRECTORY_CONFLICT")
	assert.equal(text(a.home + "/out/x"), "local")
	a.configure(
		'import {directory} from "@yunfi/dote";export default [directory("~",{source:new URL("./skill",import.meta.url),mode:"exclusive"})]',
	)
	assert.equal(a.run(["apply", "--force", "--yes"], 1).error.code, "RESERVED_TARGET")
})

test("force retains ordinary-file type, secret access, and source Git conflict checks", (t) => {
	const { machine, repo } = workspace(t)
	const a = machine("desktop")
	a.init()
	a.configure('import {file} from "@yunfi/dote";export default [file("~/bin",{content:"x"})]')
	assert.equal(a.run(["apply", "--force", "--yes"], 2).data.items[0].data.code, "WRONG_TYPE")
	put(repo + "/secret.tmpl", '{{ secret("op://missing/item/value") }}')
	a.executable("op", "exit 1")
	a.configure(
		'import {file} from "@yunfi/dote";export default [file("~/out",{source:new URL("./secret.tmpl",import.meta.url)})]',
	)
	assert.equal(a.run(["apply", "--force", "--yes"], 2).data.items[0].data.code, "SECRET_UNAVAILABLE")
	assert(!existsSync(a.home + "/out"))
	a.configure(
		'import {file} from "@yunfi/dote";export default [file("~/out",{source:new URL("./source",import.meta.url)})]',
	)
	put(repo + "/source", "base")
	a.git("init")
	a.git("add", ".")
	a.git("commit", "-m", "base")
	a.git("checkout", "-b", "other")
	put(repo + "/source", "other")
	a.git("commit", "-am", "other")
	a.git("checkout", "-")
	put(repo + "/source", "main")
	a.git("commit", "-am", "main")
	assert.throws(() => a.git("merge", "other"))
	assert.equal(a.run(["apply", "--force", "--yes"], 2).data.items[0].data.code, "GIT_CONFLICT")
	assert(!existsSync(a.home + "/out"))
})

test("forced preview separates baseline, mode and directory member changes and reports accurate lines", (t) => {
	const a = workspace(t).machine("desktop")
	a.init()
	put(a.home + "/equal", "same\n")
	put(a.home + "/mode", "same\n")
	chmodSync(a.home + "/mode", 0o644)
	put(a.repo + "/tree/a", "one\ntwo\n")
	put(a.repo + "/tree/b", "three")
	a.configure(
		'import {file,directory} from "@yunfi/dote";export default [file("~/equal",{content:"same\\n"}),file("~/mode",{content:"same\\n",mode:0o600}),directory("~/out",{source:new URL("./tree",import.meta.url)})]',
	)
	const items = a.run(["plan", "--force"]).data.items
	assert.equal(items[0].data.recordOnly, true)
	assert.equal(items[1].data.contentChanged, false)
	assert.equal(items[1].data.recordOnly, false)
	assert.equal(items[1].data.modeChanged, true)
	assert.deepEqual(
		items[2].data.changes.map((x) => [x.path, x.lines]),
		[
			["~/out/a", { additions: 2, deletions: 0 }],
			["~/out/b", { additions: 1, deletions: 0 }],
		],
	)
	const preview = a.invoke(["plan", "--force"]).stdout
	assert.match(preview, /Record only 1 resource/)
	assert.match(preview, /Mode 0644 -> 0600/)
	assert.match(preview, /\+2 -0  ~\/out\/a/)
	assert.match(preview, /\+1 -0  ~\/out\/b/)
	assert(!preview.includes("+one"))
})

test("force preview shows installation commands and keeps manual actions opt-in", (t) => {
	const a = workspace(t).machine("desktop")
	a.init()
	const log = a.home + "/ran"
	a.executable("asc", "printf ran > " + JSON.stringify(log))
	a.configure(
		'import {command,action} from "@yunfi/dote";export default [command("dote-nonexistent-tool",{onMissing:"auto",install:["asc","skills","install"]}),action("manual",{run:["asc","skills","install"],when:"manual"})]',
	)
	const plan = a.run(["plan", "--force"])
	assert.deepEqual(plan.data.items[0].data.command.arguments, ["skills", "install"])
	assert.equal(plan.data.items[1].kind, "skip")
	assert(!existsSync(log))
	assert.match(a.invoke(["plan", "--force"]).stdout, /Run asc skills install/)
	assert(!existsSync(log))
	assert.equal(a.run(["actions", "--force"], 1).error.code, "commander.unknownOption")
	for (const run of [
		["npx", "skills", "add", "owner/pkg"],
		["custom-tool", "sync", "--dry-run"],
	]) {
		a.configure(
			'import {action} from "@yunfi/dote";export default [action("test",{when:"always",run:' +
				JSON.stringify(run) +
				"})]",
		)
		assert.deepEqual(a.run(["plan", "--force"]).data.items[0].data.command.arguments, run.slice(1))
		assert(a.invoke(["plan", "--force"]).stdout.includes("Run " + run.join(" ")))
	}
})

test("command previews explicitly withhold executable scripts and possible credentials", (t) => {
	const a = workspace(t).machine("desktop")
	a.init()
	for (const args of [
		[process.execPath, "--eval", "EXAMPLE_SCRIPT_PRIVATE_CONTENT"],
		["asc", "skills", "install", "--token", "EXAMPLE_PRIVATE_TOKEN"],
		["custom-tool", "--passphrase", "EXAMPLE_PRIVATE_VALUE"],
		["custom-tool", "-HAuthorization: Bearer EXAMPLE_PRIVATE_VALUE"],
		["custom-tool", "--key=EXAMPLE_PRIVATE_VALUE"],
		["custom-tool", "sync", "https://example.invalid?token=EXAMPLE_PRIVATE_TOKEN"],
		["custom-tool", "sync", "EXAMPLE_PRIVATE\nOUTPUT"],
	]) {
		a.configure(
			'import {action} from "@yunfi/dote";export default [action("test",{when:"always",run:' +
				JSON.stringify(args) +
				"})]",
		)
		const preview = a.run(["plan", "--force"])
		assert(JSON.stringify(preview.data.items[0].data.command.arguments).match(/hidden|withheld/))
		assert(!JSON.stringify(preview).includes("EXAMPLE_"))
		assert.match(a.invoke(["plan", "--force"]).stdout, /withheld/)
	}
})

test("record-only summaries still show warnings for preserved directory members", (t) => {
	const a = workspace(t).machine("desktop")
	a.init()
	a.configure(
		'import {directory} from "@yunfi/dote";export default [directory("~/out",{source:new URL("./tree",import.meta.url)})]',
	)
	put(a.repo + "/tree/kept", "mine")
	put(a.home + "/out/kept", "mine")
	a.run(["apply", "--yes"])
	unlinkSync(a.repo + "/tree/kept")
	const item = a.run(["plan", "--force"]).data.items[0]
	assert.equal(item.data.recordOnly, true)
	assert.match(a.invoke(["plan", "--force"]).stdout, /Preserved kept/)
	assert.equal(text(a.home + "/out/kept"), "mine")
})

test("structured fields report actual line changes without exposing unmanaged contents", (t) => {
	const a = workspace(t).machine("desktop")
	a.init()
	put(a.home + "/prefs.json", '{\n  "size": 10,\n  "private": "EXAMPLE_PRIVATE_VALUE"\n}\n')
	a.configure(
		'import {file} from "@yunfi/dote";export default [file("~/prefs.json",{fields:{size:12}})]',
	)
	const plan = a.run(["plan", "--force"])
	assert.deepEqual(plan.data.items[0].data.lines, { additions: 1, deletions: 1 })
	assert(!JSON.stringify(plan).includes("EXAMPLE_PRIVATE_VALUE"))
	assert(!a.invoke(["plan", "--force"]).stdout.includes("EXAMPLE_PRIVATE_VALUE"))
})

test("directory deletion statistics keep existing path-only differences and count missing final newlines", (t) => {
	const a = workspace(t).machine("desktop")
	a.init()
	put(a.repo + "/tree/a", "one")
	put(a.repo + "/tree/b", "OLD_DIRECTORY_PRIVATE_VALUE")
	a.configure(
		'import {directory} from "@yunfi/dote";export default [directory("~/out",{source:new URL("./tree",import.meta.url)})]',
	)
	a.run(["apply", "--yes"])
	put(a.repo + "/tree/a", "two\nthree\n")
	unlinkSync(a.repo + "/tree/b")
	const changes = a.run(["plan", "--force"]).data.items[0].data.changes
	assert.deepEqual(
		changes.map((x) => [x.path, x.lines]),
		[
			["~/out/a", { additions: 2, deletions: 1 }],
			["~/out/b", { additions: 0, deletions: 1 }],
		],
	)
	const diff = a.run(["diff", "--force"]).data.items[0].diff
	assert.match(diff, /Remove ~\/out\/b/)
	assert(!diff.includes("OLD_DIRECTORY_PRIVATE_VALUE"))
})

test("binary and large whole-file overwrites provide honest unavailable line counts", (t) => {
	const a = workspace(t).machine("desktop")
	a.init()
	put(a.home + "/binary", Buffer.from([0, 1, 2]))
	put(a.home + "/large", "a".repeat(512 * 1024))
	a.configure(
		'import {file} from "@yunfi/dote";export default [file("~/binary",{content:new Uint8Array([0,3])}),file("~/large",{content:"small"})]',
	)
	const plan = a.run(["plan", "--force"])
	assert.deepEqual(
		plan.data.items.map((x) => x.data.lines),
		[{ unavailable: "binary" }, { unavailable: "large" }],
	)
	assert(plan.data.items.every((x) => x.data.overwrite))
})

test("forced writes still recheck a file changed after Plan", (t) => {
	const a = workspace(t).machine("desktop")
	a.init()
	put(a.home + "/rc", "local")
	a.configure(
		'import {resource,file,home} from "@yunfi/dote";import {writeFileSync} from "node:fs";const changer=resource({id:"change-target",plan(){return {kind:"change",summary:"change target",readiness:"afterApply",apply(){writeFileSync(home+"/rc","new local");return {verified:true}}}}});export default [file("~/rc",{content:"wanted",dependsOn:[changer]})]',
	)
	const result = a.run(["apply", "--force", "--yes"], 1)
	assert.equal(result.error.code, "STALE_PLAN")
	assert.equal(text(a.home + "/rc"), "new local")
})
