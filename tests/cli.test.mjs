import test from "node:test"
import assert from "node:assert/strict"
import {
	existsSync,
	statSync,
	chmodSync,
	mkdirSync,
	rmSync,
	unlinkSync,
	symlinkSync,
	readlinkSync,
	readFileSync,
} from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import cli from "../dist/package.json" with { type: "json" }
import { workspace, put, text } from "./fixture.mjs"

test("two machines and a single runtime, with no local modules and a deliberately broken local package", (t) => {
	const { machine, repo } = workspace(t)
	const a = machine("desktop"),
		b = machine("mbp")
	a.init()
	b.init()
	put(
		repo + "/local.ts",
		'import {machine,file} from "@yunfi/dote"\nexport const shared = file("~/.common",{content:machine})',
	)
	put(repo + "/node_modules/example/package.json", '{"type":"module","exports":"./index.js"}')
	put(repo + "/node_modules/example/index.js", 'export const extra = "extra"')
	put(repo + "/zshrc.tmpl", '{{ machine }}{% if machine == "mbp" %} / laptop{% endif %}')
	a.configure(
		[
			'import {file,machine} from "@yunfi/dote"',
			'import { shared } from "./local.ts"',
			'import { extra } from "example"',
			'import {writeSync} from "node:fs"',
			'console.log("noise")',
			'writeSync(1,"unsafe logging")',
			"const choice: string = machine",
			'export default [shared,file("~/.zshrc",{source:new URL("./zshrc.tmpl",import.meta.url)}),',
			'file("~/"+choice,{content:async () => (await import("@yunfi/dote")).file===file?extra:"wrong"})]',
		].join("\n"),
	)
	put(repo + "/shared-source", "shared")
	put(
		a.manifest,
		JSON.stringify([{ source: "shared-source", target: "~/.desktop", machines: ["desktop"] }]),
	)
	const first = a.run(["plan"])
	assert.equal(first.data.items.length, 4)
	assert.equal(existsSync(a.db), false)
	assert.equal(existsSync(a.home + "/.zshrc"), false)
	a.run(["apply", "--yes"])
	put(repo + "/node_modules/@yunfi/dote/package.json", '{"type":"module","exports":"./bad.js"}')
	put(repo + "/node_modules/@yunfi/dote/bad.js", 'throw Error("repo-local runtime executed")')
	b.run(["apply", "--yes"])
	assert.equal(text(a.home + "/.zshrc"), "desktop")
	assert.equal(text(b.home + "/.zshrc"), "mbp / laptop")
	assert.equal(text(b.home + "/.common"), "mbp")
	assert.equal(text(b.home + "/mbp"), "extra")
	assert(!existsSync(b.home + "/.desktop"))
	assert.equal(text(a.home + "/.desktop"), "shared")
	assert(a.run(["plan"]).data.items.every((item) => item.kind === "ok"))
	assert.equal(b.run(["cat", "~/.zshrc"]).data.contents, "mbp / laptop")
	assert.equal(b.run(["re-add", "~/.zshrc", "--yes"], 1).error.code, "UNSUPPORTED_DIRECTION")
})

test("version mismatch stops before configuration; help and history never execute the entrypoint", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	const marker = a.repo + "/loaded"
	a.configure(
		'import {writeFileSync} from "node:fs";writeFileSync(' +
			JSON.stringify(marker) +
			',"oops");export default []',
	)
	const [major, minor] = cli.version.split(".").map(Number)
	const requireVersion = (version) =>
		put(
			a.repo + "/package.json",
			JSON.stringify({ type: "module", devDependencies: { [cli.name]: version } }),
		)
	for (const version of [
		`${major === 0 ? 1 : major - 1}.0.0`,
		`${major}.${minor + 1}.0`,
		`^${cli.version}`,
		`${major}.${minor}.0.0`,
	]) {
		requireVersion(version)
		assert.equal(a.run(["plan"], 1).error.code, "API_VERSION")
	}
	assert(!existsSync(marker))
	assert(a.run(["apply", "--yes", "--help"]).data.documentation.includes("apply"))
	assert.deepEqual(a.run(["history"]).data.runs, [])
	assert(!existsSync(a.db))
	requireVersion(minor > 0 ? `${major}.${minor - 1}.0` : cli.version)
	a.run(["plan"])
	assert(existsSync(marker))
})

test("add keeps default home and non-home sources inside managed", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	for (const [target, source, flags] of [
		["~/shared", "managed/home/shared", []],
		["~/local", "managed/home/local", ["--machine"]],
		[a.base + "/outside/shared", join("managed/root", a.base, "outside/shared"), []],
		[a.base + "/outside/local", join("managed/root", a.base, "outside/local"), ["--machine"]],
	]) {
		put(target.startsWith("~/") ? a.home + target.slice(1) : target, "original")
		const added = a.run(["add", target, ...flags, "--yes"])
		assert.equal(added.data.mapping.source, source)
		assert.equal(text(join(a.repo, source)), "original")
		assert.equal(a.run(["source", target]).data.source, pathToFileURL(join(a.repo, source)).href)
	}
})

test("two machines add the same target independently and preserve duplicate rejection", (t) => {
	const { machine, repo } = workspace(t)
	const a = machine("desktop"),
		b = machine("mbp")
	for (const host of [a, b]) {
		host.init()
		put(host.home + "/.config/tool/config", host.env.HOME)
		if (host === b) {
			const before = text(a.manifest)
			chmodSync(repo + "/managed/home/.config/tool/config", 0o640)
			const preview = b.run(["add", "~/.config/tool/config", "--machine", "--dry-run", "--yes"])
			assert.deepEqual(preview.data.relocations, [
				{
					machine: "desktop",
					from: "managed/home/.config/tool/config",
					to: "managed/machines/desktop/home/.config/tool/config",
				},
			])
			assert.equal(text(a.manifest), before)
			assert(!existsSync(repo + "/managed/machines"))
			assert(!existsSync(b.db))
		}
		host.run(["add", "~/.config/tool/config", "--machine", "--yes"])
		if (host === a)
			assert.equal(JSON.parse(text(a.manifest))[0].source, "managed/home/.config/tool/config")
	}
	assert(!existsSync(repo + "/managed/home/.config/tool/config"))
	assert.equal(statSync(repo + "/managed/machines/desktop/home/.config/tool/config").mode & 0o777, 0o640)
	assert.deepEqual(JSON.parse(text(a.manifest)), [
		{
			target: "~/.config/tool/config",
			source: "managed/machines/desktop/home/.config/tool/config",
			machines: ["desktop"],
		},
		{
			target: "~/.config/tool/config",
			source: "managed/machines/mbp/home/.config/tool/config",
			machines: ["mbp"],
		},
	])
	for (const [host, name] of [
		[a, "desktop"],
		[b, "mbp"],
	]) {
		const source = join(repo, "managed/machines", name, "home/.config/tool/config")
		assert.equal(text(source), host.home)
		assert.equal(host.run(["source", "~/.config/tool/config"]).data.source, pathToFileURL(source).href)
		assert.equal(
			host.run(["add", "~/.config/tool/config", "--machine", "--yes"], 1).error.code,
			"ALREADY_MANAGED",
		)
		put(source, name + " updated")
		host.run(["apply", "~/.config/tool/config", "--yes"])
		assert.equal(text(host.home + "/.config/tool/config"), name + " updated")
		put(host.home + "/.config/tool/config", name + " captured")
		host.run(["re-add", "~/.config/tool/config", "--yes"])
		assert.equal(text(source), name + " captured")
	}
	const c = machine("third")
	c.init()
	put(c.home + "/.config/tool/config", "third")
	const third = c.run(["add", "~/.config/tool/config", "--machine", "--yes"])
	assert.equal(third.data.mapping.source, "managed/machines/third/home/.config/tool/config")
	assert.deepEqual(third.data.relocations, [])
	assert.equal(JSON.parse(text(a.manifest)).length, 3)
	assert.equal(b.run(["add", "~/.config/tool/config", "--yes"], 1).error.code, "ALREADY_MANAGED")
	put(a.home + "/shared", "shared")
	put(b.home + "/shared", "other")
	a.run(["add", "~/shared", "--yes"])
	for (const flags of [[], ["--machine"]])
		assert.equal(b.run(["add", "~/shared", ...flags, "--yes"], 1).error.code, "ALREADY_MANAGED")
	assert.equal(text(repo + "/managed/home/shared"), "shared")
})

test("expanding a scoped row to share it keeps the neutral source when a later variant is added", (t) => {
	const { machine, repo } = workspace(t)
	const a = machine("desktop"),
		b = machine("mbp"),
		c = machine("third")
	for (const host of [a, b, c]) host.init()
	put(a.home + "/shared", "shared")
	const row = a.run(["add", "~/shared", "--machine", "--yes"]).data.mapping
	assert.equal(row.source, "managed/home/shared")
	row.machines.push("mbp")
	put(a.manifest, JSON.stringify([row]))
	b.run(["apply", "~/shared", "--yes"])
	assert.equal(text(b.home + "/shared"), "shared")
	put(c.home + "/shared", "different")
	const added = c.run(["add", "~/shared", "--machine", "--yes"])
	assert.deepEqual(added.data.relocations, [])
	assert.equal(text(repo + "/managed/home/shared"), "shared")
	assert.deepEqual(JSON.parse(text(a.manifest))[0], row)
	assert.equal(added.data.mapping.source, "managed/machines/third/home/shared")
})

test("splitting a non-home target preserves both versions under the machine root namespaces", (t) => {
	const { machine, base, repo } = workspace(t)
	const a = machine("desktop"),
		b = machine("mbp")
	for (const host of [a, b]) host.init()
	const target = base + "/outside/plain"
	put(target, "desktop")
	const first = a.run(["add", target, "--machine", "--yes"])
	assert.equal(first.data.mapping.source, join("managed/root", target))
	put(target, "mbp")
	b.run(["add", target, "--machine", "--yes"])
	assert.equal(text(join(repo, "managed/machines/desktop/root", target)), "desktop")
	assert.equal(text(join(repo, "managed/machines/mbp/root", target)), "mbp")
	assert(!existsSync(join(repo, "managed/root", target)))
})

test("a variant leaves custom, legacy, shared and reused sources in place", async (t) => {
	for (const kind of ["custom", "legacy", "shared", "reused", "typescript"]) {
		await t.test(kind, (t) => {
			const { machine, repo } = workspace(t)
			const a = machine("desktop"),
				b = machine("mbp")
			for (const host of [a, b]) host.init()
			const source =
				kind === "custom"
					? "custom/plain"
					: kind === "legacy"
						? "machines/desktop/home/plain"
						: "managed/home/plain"
			const row = {
				target: "~/plain",
				source,
				machines: kind === "shared" ? ["desktop", "other"] : ["desktop"],
			}
			const rows = [row]
			if (kind === "reused") rows.push({ target: "~/other", source, machines: ["elsewhere"] })
			if (kind === "typescript")
				b.configure(
					'import {file} from "@yunfi/dote";export default [file("~/other",{source:new URL("./managed/home/plain",import.meta.url)})]',
				)
			put(repo + "/" + source, "previous")
			put(a.manifest, JSON.stringify(rows))
			put(b.home + "/plain", "new")
			const added = b.run(["add", "~/plain", "--machine", "--yes"])
			assert.deepEqual(added.data.relocations, [])
			assert.equal(text(repo + "/" + source), "previous")
			assert.deepEqual(JSON.parse(text(a.manifest)).slice(0, rows.length), rows)
		})
	}
})

test("explicit and existing legacy sources keep their paths through source and re-add", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	put(a.home + "/legacy", "original")
	const added = a.run(["add", "~/legacy", "--machine", "--source", "home/legacy", "--yes"])
	assert.equal(added.data.mapping.source, "home/legacy")
	assert.deepEqual(added.data.mapping.machines, ["one"])
	const old = { target: "~/old", source: "machines/one/home/old", machines: ["one"] }
	put(a.repo + "/" + old.source, "old")
	put(a.manifest, JSON.stringify([added.data.mapping, old]))
	a.run(["apply", "~/old", "--yes"])
	for (const mapping of [added.data.mapping, old]) {
		const source = join(a.repo, mapping.source)
		assert.equal(a.run(["source", mapping.target]).data.source, pathToFileURL(source).href)
		put(a.home + mapping.target.slice(1), "captured " + mapping.target)
		a.run(["re-add", mapping.target, "--yes"])
		assert.equal(text(source), "captured " + mapping.target)
	}
	assert.deepEqual(JSON.parse(text(a.manifest)), [added.data.mapping, old])
	assert(!existsSync(a.repo + "/managed"))
})

test("manifest adoption, mode correction, local capture, TypeScript migration, conflicts and Git merge", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	const path = a.home + "/.gitconfig"
	const initial = "[alias]\n  x = status\n\n[core]\n  editor = vi\n"
	put(path, initial)
	rmSync(a.manifest)
	const entryBefore = text(a.repo + "/dote.ts")
	const added = a.run(["add", path, "--mode", "0600", "--yes"])
	assert.equal(added.data.mapping.machines, undefined)
	assert.equal(text(a.repo + "/dote.ts"), entryBefore)
	const source = join(a.repo, added.data.mapping.source)
	assert.equal(text(source), initial)
	assert.equal(a.run(["plan"]).data.items[0].data.status, "equal")
	a.run(["apply", "--yes"])
	assert.equal(statSync(path).mode & 0o777, 0o600)
	a.git("init", "-q", "--initial-branch=main", "--template=")
	a.git("add", ".")
	a.git("commit", "-qm", "baseline")
	a.git("checkout", "-qb", "other")
	put(source, initial.replace("vi", "nano"))
	a.git("commit", "-qam", "remote edit")
	a.git("checkout", "-q", "main")
	put(path, initial.replace("status", "diff"))
	chmodSync(path, 0o644)
	const captured = a.run(["re-add", path, "--yes"])
	assert.equal(captured.data.items[0].warnings.length, 1)
	assert.equal(statSync(path).mode & 0o777, 0o644)
	a.git("commit", "-qam", "local edit")
	a.git("merge", "-q", "--no-edit", "other")
	const before = a.git("status", "--porcelain")
	a.run(["apply", path, "--yes"])
	assert.equal(text(path), initial.replace("vi", "nano").replace("status", "diff"))
	assert.equal(statSync(path).mode & 0o777, 0o600)
	assert.equal(a.git("status", "--porcelain"), before)
	put(a.manifest, "[]")
	a.configure(
		'import {file} from "@yunfi/dote";export default [file("~/.gitconfig",{source:new URL("./managed/home/.gitconfig",import.meta.url),mode:"0600"})]',
	)
	assert.equal(a.run(["plan"]).data.items[0].kind, "ok")
	put(path, "local")
	put(source, "remote")
	for (const command of ["apply", "re-add"]) {
		const bad = a.run([command, path, "--yes"], 2)
		assert.equal(bad.data.items[0].data.status, "both")
	}
	assert.equal(text(path), "local")
	assert.equal(text(source), "remote")
})

test("a missing required build condition blocks all writes; scoped apply can install, then deploy", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	a.executable(
		"install-local",
		'printf \'#!/bin/sh\\necho ready\\n\' > "$HOME/bin/fakejq"; chmod +x "$HOME/bin/fakejq"',
	)
	a.configure(
		[
			'import {resource,file,command,optional,readyNow} from "@yunfi/dote"',
			'const jq=command("fakejq",{onMissing:"auto",install:["install-local"]})',
			'const missing=command("dote-example-missing",{onMissing:"warn"})',
			'export default [file("~/first",{content:"one",dependsOn:[optional(missing)]}),',
			'resource({id:"generated",dependsOn:[jq],plan(ctx){return readyNow(ctx.dependency(jq))?{kind:"ok"}:{kind:"blocked",summary:"need jq now"}}})]',
		].join("\n"),
	)
	assert.equal(a.run(["apply", "--yes"], 2).error.code, "PLAN_BLOCKED")
	assert(!existsSync(a.db))
	assert(!existsSync(a.home + "/first"))
	assert(!existsSync(a.scripts + "/fakejq"))
	a.run(["apply", "command:fakejq", "--yes"])
	assert(existsSync(a.scripts + "/fakejq"))
	assert(!existsSync(a.home + "/first"))
	a.run(["apply", "--yes"])
	assert.equal(text(a.home + "/first"), "one")
})

test("manifest errors, untrusted adoption and unavailable mappings never overwrite source or target", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	a.run(["add", "~/missing", "--yes"], 2)
	put(a.home + "/local", "original")
	a.run(["add", "~/local", "--machine", "--yes"])
	const mapping = JSON.parse(text(a.manifest))[0]
	assert.deepEqual(mapping.machines, ["one"])
	const source = join(a.repo, mapping.source)
	const untrusted = workspace(t).machine("other")
	put(a.home + "/local", "changed")
	rmSync(a.db)
	const noBase = a.run(["apply", "--yes"], 2)
	assert.equal(noBase.data.items[0].data.status, "unbased")
	assert.equal(noBase.data.items[0].data.localChanged, null)
	assert.equal(text(source), "original")
	assert(!existsSync(untrusted.db))
	for (const data of [
		"{",
		'[{"target":"x","source":"x"}]',
		JSON.stringify([{ ...mapping, extra: true }]),
		JSON.stringify([{ ...mapping, source: "../outside" }]),
	]) {
		put(a.manifest, data)
		assert.equal(a.run(["plan"], 1).error.code, "INVALID_MANIFEST")
	}
	put(a.manifest, JSON.stringify([mapping, mapping]))
	assert.equal(a.run(["apply", "--yes"], 1).error.code, "DUPLICATE_ID")
	assert.equal(text(a.home + "/local"), "changed")
})

test("manual skill symlink as a user resource without extending Target", (t) => {
	const a = workspace(t).machine("one")
	a.init()
	const skill = readFileSync(new URL("../skills/dote/references/resources.md", import.meta.url), "utf8")
	const snippet = skill
		.split("\x60\x60\x60ts\n")
		.find((s) => s.includes("export const skillLink"))
		.split("\x60\x60\x60")[0]
	a.configure(snippet + "\nexport default [skillLink]")
	const id = "link:claude:example-skill"
	const source = a.home + "/.agents/skills/example-skill",
		dest = a.home + "/.claude/skills/example-skill"
	assert.equal(a.run(["actions"]).data.candidates.length, 0)
	a.run(["actions", "--run", id], 2)
	mkdirSync(source, { recursive: true })
	assert.equal(a.run(["actions"]).data.candidates[0].id, id)
	assert(!existsSync(dest))
	a.run(["actions", "--run", id, "--run", id])
	assert.equal(readlinkSync(dest), source)
	assert.equal(a.run(["actions"]).data.candidates.length, 0)
	assert.equal(a.run(["plan"]).data.items[0].kind, "ok")
	unlinkSync(dest)
	symlinkSync("missing", dest)
	a.run(["actions", "--run", id], 2)
	assert.equal(readlinkSync(dest), "missing")
})
