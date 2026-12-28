import test from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { bin, workspace, text, put } from "./fixture.mjs"

test(
	"interactive action picker cancels and selects across both sections in a PTY",
	{ skip: !existsSync("/usr/bin/expect") },
	(t) => {
		const a = workspace(t).machine("interactive")
		a.init()
		a.executable(
			"install-demo",
			'printf "#!/bin/sh\\nexit 0\\n" > "$HOME/bin/demo-cli"; chmod +x "$HOME/bin/demo-cli"',
		)
		a.executable("run-demo", 'echo done >> "$HOME/runs"')
		a.configure(
			[
				'import {command, action} from "@yunfi/dote"',
				'export default [command("demo-cli", {onMissing:"manual",install:["install-demo"]}),',
				'action("job:run",{title:"Run demo",when:"manual",run:["run-demo"]})]',
			].join("\n"),
		)
		function drive(sequence) {
			const input = [
				"set timeout 7",
				"spawn -noecho $env(NODE_BIN) $env(DOTE_BIN) actions",
				"expect {",
				'  "Run manually" {}',
				"  timeout { exit 70 }",
				"  eof { exit 71 }",
				"}",
				"after 150",
				...sequence.flatMap((k) => ['send -- "' + k + '"', "after 100"]),
				"expect {",
				"  timeout { exit 72 }",
				"  eof {}",
				"}",
				"catch wait res",
				"exit [lindex $res 3]",
			].join("\n")
			const result = spawnSync("/usr/bin/expect", ["-f", "-"], {
				cwd: a.base,
				input,
				encoding: "utf8",
				timeout: 15000,
				env: { ...a.env, TERM: "xterm-256color", NODE_BIN: process.execPath, DOTE_BIN: bin },
			})
			assert.equal(result.status, 0, result.stdout + result.stderr)
			return result.stdout
		}
		assert.match(drive(["q"]), /Cancelled/)
		assert(!existsSync(a.home + "/runs"))
		assert(!existsSync(a.scripts + "/demo-cli"))
		drive([" ", "\\033\\133B", " ", "\\033\\133A", "\\r"])
		assert(existsSync(a.scripts + "/demo-cli"))
		assert.equal(text(a.home + "/runs"), "done\n")
		assert.deepEqual(
			a.run(["actions"]).data.candidates.map((x) => x.id),
			["job:run"],
		)
	},
)

function answer(a, command, atPrompt = [], expected = 0, response = "y") {
	const input = [
		"set timeout 8",
		"spawn -noecho $env(NODE_BIN) $env(DOTE_BIN) " + command,
		"expect {",
		'  "Proceed?" {}',
		"  timeout { exit 70 }",
		"  eof { exit 71 }",
		"}",
		...atPrompt,
		'send -- "' + response + '\\r"',
		"expect {",
		"  timeout { exit 72 }",
		"  eof {}",
		"}",
		"catch wait res",
		"exit [lindex $res 3]",
	].join("\n")
	const result = spawnSync("/usr/bin/expect", ["-f", "-"], {
		cwd: a.base,
		input,
		encoding: "utf8",
		timeout: 16000,
		env: { ...a.env, TERM: "xterm-256color", NODE_BIN: process.execPath, DOTE_BIN: bin, REPO: a.repo },
	})
	assert.equal(result.status, expected, result.stdout + result.stderr)
	return result.stdout + result.stderr
}

test(
	"source splitting previews relocation and leaves files intact on decline or stale confirmation",
	{ skip: !existsSync("/usr/bin/expect") },
	async (t) => {
		for (const kind of ["decline", "manifest", "source", "destination"]) {
			await t.test(kind, (t) => {
				const { machine, repo } = workspace(t)
				const a = machine("desktop"),
					b = machine("mbp")
				for (const host of [a, b]) host.init()
				put(a.home + "/plain", "previous")
				a.run(["add", "~/plain", "--machine", "--yes"])
				put(b.home + "/plain", "new")
				const before = text(a.manifest)
				const destination = repo + "/managed/machines/desktop/home/plain"
				const changes =
					kind === "manifest"
						? ['set path "$env(REPO)/dote.files.json"', "set value {[]}"]
						: kind === "source"
							? ['set path "$env(REPO)/managed/home/plain"', "set value {edited}"]
							: kind === "destination"
								? [
										'file mkdir "$env(REPO)/managed/machines/desktop/home"',
										'set path "$env(REPO)/managed/machines/desktop/home/plain"',
										"set value {occupied}",
									]
								: []
				const transcript = answer(
					b,
					"add ~/plain --machine",
					changes.length
						? [...changes, "set file [open $path w]", "puts -nonewline $file $value", "close $file"]
						: [],
					kind === "decline" ? 0 : 1,
					kind === "decline" ? "n" : "y",
				)
				assert.match(transcript, /Capture file and split machine sources/)
				assert.match(transcript, /managed\/home\/plain/)
				assert.match(transcript, /managed\/machines\/desktop\/home\/plain/)
				assert.equal(text(a.manifest), kind === "manifest" ? "[]" : before)
				assert.equal(text(repo + "/managed/home/plain"), kind === "source" ? "edited" : "previous")
				assert(!existsSync(repo + "/managed/machines/mbp/home/plain"))
				if (kind === "destination") assert.equal(text(destination), "occupied")
				else assert(!existsSync(destination))
				if (kind === "decline") assert(!existsSync(b.db))
			})
		}
	},
)

test(
	"a failed new capture preserves the neutral source without creating the relocation destination",
	{ skip: !existsSync("/usr/bin/expect") || process.getuid?.() === 0 },
	(t) => {
		const { machine, repo } = workspace(t)
		const a = machine("desktop"),
			b = machine("mbp")
		for (const host of [a, b]) host.init()
		put(a.home + "/plain", "previous")
		a.run(["add", "~/plain", "--machine", "--yes"])
		put(b.home + "/plain", "new")
		const before = text(a.manifest)
		const transcript = answer(
			b,
			"add ~/plain --machine",
			[
				'file mkdir "$env(REPO)/managed/machines/mbp/home"',
				'file attributes "$env(REPO)/managed/machines/mbp/home" -permissions 0500',
			],
			1,
		)
		assert.match(transcript, /EACCES|permission denied/i)
		assert.equal(text(a.manifest), before)
		assert.equal(text(repo + "/managed/home/plain"), "previous")
		assert(!existsSync(repo + "/managed/machines/desktop/home/plain"))
		assert(!existsSync(repo + "/managed/machines/mbp/home/plain"))
	},
)

test(
	"a module edited during release confirmation leaves the field and claim intact",
	{ skip: !existsSync("/usr/bin/expect") },
	(t) => {
		const a = workspace(t).machine("interactive")
		a.init()
		put(a.repo + "/fields.ts", "export default { own: true }")
		a.configure(
			'import {file} from "@yunfi/dote";import fields from "./fields.ts";export default [file("~/settings.json",{fields})]',
		)
		put(a.home + "/settings.json", '{"own":false}')
		a.run(["apply", "--yes"])
		put(a.repo + "/fields.ts", "export default {}")
		const transcript = answer(
			a,
			"state release $env(HOME)/settings.json /own",
			[
				'set file [open "$env(REPO)/fields.ts" w]',
				"puts $file {export default { own: true }}",
				"close $file",
			],
			1,
		)
		assert.match(transcript, /changed after planning/)
		assert.equal(a.run(["history"]).data.runs.length, 1)
		put(a.repo + "/fields.ts", "export default {}")
		a.run(["apply", "--yes"])
		assert.deepEqual(JSON.parse(text(a.home + "/settings.json")), { own: false })
	},
)

test(
	"the interactive approval and final summary redact secret-bearing descriptions",
	{ skip: !existsSync("/usr/bin/expect") },
	(t) => {
		const a = workspace(t).machine("interactive")
		a.init()
		const token = "demo-private-string"
		a.executable("op", "printf " + token)
		a.configure(
			'import {resource} from "@yunfi/dote"; export default [resource({id:"token",plan(ctx){const summary=ctx.secret("op://test/token/value");return {kind:"change",summary,readiness:"now",apply(){return {summary}}}}})]',
		)
		const transcript = answer(a, "apply")
		assert(!transcript.includes(token))
		assert.match(transcript, /redacted/)
		assert(!JSON.stringify(a.run(["history"])).includes(token))
	},
)

test(
	"force approval shows the overwrite and external command before either runs",
	{ skip: !existsSync("/usr/bin/expect") },
	(t) => {
		const a = workspace(t).machine("interactive")
		a.init()
		a.executable("asc", 'echo "$@" >> "$HOME/invocations"')
		a.configure(
			[
				'import {file, action} from "@yunfi/dote"',
				'export default [file("~/profile", {content: "new\\nsecond\\n"}),',
				'action("skills:install", {when: "always", run: ["asc", "skills", "install"]})]',
			].join("\n"),
		)
		const target = a.home + "/profile"
		const log = a.home + "/invocations"
		put(target, "# old private note\n")
		const declined = answer(a, "apply --force", [], 0, "n")
		const preview = declined.split("Proceed?")[0]
		assert.match(preview, /~\/profile/)
		assert.match(preview, /\+2\s+-1/)
		assert.match(preview, /asc skills install/)
		assert(!declined.includes("old private note"))
		assert.equal(text(target), "# old private note\n")
		assert(!existsSync(log))
		assert(!existsSync(a.db))
		answer(a, "apply --force")
		assert.equal(text(target), "new\nsecond\n")
		assert.equal(text(log), "skills install\n")
	},
)

test(
	"force still protects a target edited during confirmation",
	{ skip: !existsSync("/usr/bin/expect") },
	(t) => {
		const a = workspace(t).machine("interactive")
		a.init()
		a.configure(
			'import {file} from "@yunfi/dote"; export default [file("~/profile", {content: "repo"})]',
		)
		put(a.home + "/profile", "local")
		answer(
			a,
			"apply --force",
			['set f [open "$env(HOME)/profile" w]', "puts -nonewline $f edited", "close $f"],
			1,
		)
		assert.equal(text(a.home + "/profile"), "edited")
		assert.equal(a.run(["plan"], 2).data.items[0].data.status, "unbased")
	},
)

test(
	"a competing apply during confirmation invalidates the pending plan",
	{ skip: !existsSync("/usr/bin/expect") },
	(t) => {
		const a = workspace(t).machine("interactive")
		a.init()
		a.configure(
			'import {file} from "@yunfi/dote";export default [file("~/outer",{content:"one"}),file("~/other",{content:"two"})]',
		)
		const transcript = answer(
			a,
			"apply $env(HOME)/outer",
			["exec $env(NODE_BIN) $env(DOTE_BIN) apply $env(HOME)/other --yes --json 2>@1"],
			1,
		)
		assert.match(transcript, /State changed while planning/)
		assert(!existsSync(a.home + "/outer"))
		assert.equal(text(a.home + "/other"), "two")
		assert.equal(a.run(["history"]).data.runs.length, 1)
	},
)
