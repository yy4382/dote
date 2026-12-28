import { execFileSync } from "node:child_process"
import {
	copyFileSync,
	cpSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
	realpathSync,
	existsSync,
} from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { tmpdir } from "node:os"
import assert from "node:assert/strict"

const temp = realpathSync(mkdtempSync(join(tmpdir(), "dote-pack-")))
const pack = resolve("dist")
const compiler = resolve("node_modules/.bin/tsc")
const manifest = JSON.parse(readFileSync(join(pack, "package.json"), "utf8"))
const version = manifest.version
const env = {
	HOME: temp,
	XDG_CONFIG_HOME: join(temp, ".config"),
	XDG_CACHE_HOME: join(temp, ".cache"),
	XDG_DATA_HOME: join(temp, ".local/share"),
	XDG_STATE_HOME: join(temp, ".local/state"),
	PNPM_HOME: join(temp, "pnpm"),
	PATH: [
		dirname(process.execPath),
		join(temp, "pnpm"),
		join(temp, "pnpm", "bin"),
		process.env.PATH,
	].join(":"),
	npm_config_cache: join(temp, "npm"),
	npm_config_offline: "true",
	npm_config_audit: "false",
	npm_config_fund: "false",
	NO_COLOR: "1",
	CI: "1",
}
function exec(bin, args, cwd = temp, custom = {}) {
	return execFileSync(bin, args, {
		cwd,
		env: { ...env, ...custom },
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 45000,
	}).trim()
}
function skillReferences(folder) {
	const skill = readFileSync(join(folder, "SKILL.md"), "utf8")
	const references = [...skill.matchAll(/\]\((references\/[^)]+)\)/g)].map((match) => match[1])
	assert(references.length > 0)
	for (const reference of references) assert(existsSync(join(folder, reference)))
	return references
}
function verify(bin, dir) {
	const run = (...args) => JSON.parse(exec(bin, [...args, "--json"], dir))
	assert.equal(run("--version").data.version, version)
	assert.match(run("plan", "--docs").data.documentation, /1Password/)
	assert.match(run("apply", "--docs").data.documentation, /dote plan --force/)
	skillReferences(run("skill").data.path)
	return run
}

try {
	mkdirSync(join(env.PNPM_HOME, "bin"), { recursive: true })
	const [tar] = JSON.parse(exec("npm", ["pack", pack, "--json", "--ignore-scripts"]))
	const archive = join(temp, tar.filename)
	assert(
		JSON.parse(exec("npx", ["--offline", "--yes", "--package", archive, "dote", "--version", "--json"]))
			.ok,
	)
	assert.match(
		exec("npx", ["--offline", "--yes", "--package", archive, "dote", "plan", "--help"]),
		/--force/,
	)
	const example = join(temp, "two-machines")
	cpSync(resolve("examples/two-machines"), example, {
		recursive: true,
		filter: (source) => basename(source) !== "node_modules",
	})
	const npxHome = join(temp, "npx-home")
	mkdirSync(npxHome)
	const runNpx = (...args) =>
		JSON.parse(
			exec("npx", ["--offline", "--yes", "--package", archive, "dote", ...args, "--json"], temp, {
				HOME: npxHome,
				XDG_CONFIG_HOME: join(npxHome, ".config"),
			}),
		)
	assert(!existsSync(join(example, "node_modules")))
	assert(runNpx("init", example, "--machine", "mbp", "--yes").ok)
	const npxTarget = join(npxHome, ".gitconfig")
	writeFileSync(npxTarget, "local\n")
	const npxPlan = runNpx("plan", "--force", "~/.gitconfig")
	assert(npxPlan.ok)
	const npxPreview = npxPlan.data.items.at(-1)
	assert.equal(npxPreview.kind, "change")
	assert.equal(npxPreview.data.overwrite, true)
	assert.deepEqual(npxPreview.data.lines, { additions: 2, deletions: 1 })
	assert.equal(readFileSync(npxTarget, "utf8"), "local\n")
	assert(!existsSync(join(example, "node_modules")))
	const description = readFileSync(join(example, "package.json"), "utf8")
	exec(
		"npm",
		["install", "--ignore-scripts", "--offline", "--no-save", "--package-lock=false", archive],
		example,
	)
	assert.equal(readFileSync(join(example, "package.json"), "utf8"), description)
	exec(compiler, ["--project", example], example)
	const local = join(example, "node_modules/.bin/dote")
	const exampleHome = join(temp, "example-home")
	mkdirSync(exampleHome)
	const configHome = join(exampleHome, ".config")
	const runExample = (...args) =>
		JSON.parse(
			exec(local, [...args, "--json"], temp, { HOME: exampleHome, XDG_CONFIG_HOME: configHome }),
		)
	assert(runExample("init", example, "--machine", "mbp", "--yes").ok)
	assert.equal(runExample("plan").data.items.filter((row) => row.id === "command:delta").length, 1)
	assert(runExample("apply", "--yes").ok)
	assert(existsSync(join(exampleHome, ".agents/skills/notes/SKILL.md")))
	assert(runExample("plan").data.items.every((row) => ["ok", "warn"].includes(row.kind)))
	console.log("Offline npx and the two-machine configuration passed from the tarball")
	assert(tar.files.every((f) => !f.path.includes("node_modules/")))
	assert(tar.files.some((f) => f.path === "README.md"))
	const docs = new Set([
		"README.md",
		"dist/skills/dote/SKILL.md",
		...skillReferences(runExample("skill").data.path).map((ref) => "dist/skills/dote/" + ref),
	])
	for (const { path } of tar.files) {
		assert(!path.split("/").includes("local"), "Local file in package: " + path)
		const body = readFileSync(join(pack, path), "utf8")
		if (/\.md$/i.test(path) && !docs.has(path)) {
			assert.match(path, /^dist\/docs\/[^/]+\.md$/, "Unexpected documentation in package: " + path)
			const command = basename(path, ".md")
			assert(runExample(command, "--docs").data.documentation.endsWith(body.trim()), path)
		}
		assert(!body.includes(process.cwd()), "Local project path in " + path)
		assert(!/(?:node_modules\/.pnpm\/|workspace:)/.test(body), "Development dependencies in " + path)
	}
	assert(tar.files.some((f) => f.path === "dist/THIRD_PARTY_NOTICES.txt"))
	const dts = readFileSync(join(pack, "dist/index.d.ts"), "utf8")
	assert(!/@dote\/(?:core|lib)|workspace:|node_modules/.test(dts))
	for (const tool of ["npm", "pnpm"]) {
		const dir = join(temp, "consumer-" + tool)
		mkdirSync(dir)
		const pkg = join(dir, "package.json")
		writeFileSync(pkg, JSON.stringify({ private: true, type: "module" }))
		if (tool === "npm") exec("npm", ["install", "--offline", "--ignore-scripts", archive], dir)
		else
			exec(
				"pnpm",
				["add", "--offline", "--ignore-scripts", "--store-dir", join(temp, "store"), archive],
				dir,
			)
		const bin = join(dir, "node_modules/.bin/dote")
		const run = verify(bin, dir)
		if (tool === "npm")
			assert(JSON.parse(exec("npx", ["--offline", "dote", "--version", "--json"], dir)).ok)
		else assert(JSON.parse(exec("pnpm", ["exec", "dote", "--version", "--json"], dir)).ok)
		writeFileSync(
			pkg,
			JSON.stringify({ private: true, type: "module", devDependencies: { [manifest.name]: version } }),
		)
		const home = join(temp, tool + "-scaffold-home")
		mkdirSync(home)
		const scaffold = (...args) =>
			JSON.parse(
				exec(bin, [...args, "--json"], temp, { HOME: home, XDG_CONFIG_HOME: join(home, ".config") }),
			)
		scaffold("init", dir, "--machine", tool, "--yes")
		exec(compiler, ["--project", dir, "--skipLibCheck", "false"], dir)
		const target = join(home, ".agents/skills/dote")
		assert.equal(scaffold("plan", target).data.items[0].kind, "change")
		assert(!existsSync(target))
		scaffold("apply", target, "--yes")
		for (const entry of tar.files.filter((file) => file.path.startsWith("dist/skills/dote/"))) {
			const relative = entry.path.slice("dist/skills/dote/".length)
			assert.deepEqual(readFileSync(join(target, relative)), readFileSync(join(pack, entry.path)))
		}
		assert.equal(scaffold("plan").data.items[0].kind, "ok")
		writeFileSync(
			join(dir, "tsconfig.json"),
			JSON.stringify({
				extends: manifest.name + "/tsconfig.json",
				compilerOptions: { skipLibCheck: false },
			}),
		)
		writeFileSync(
			join(dir, "dote.ts"),
			[
				`import {command, file, optional, machine, resource, type Resource, type PlanView, type Readiness} from ${JSON.stringify(manifest.name)}`,
				'export function readiness(view:PlanView):Readiness | undefined { if(view.kind==="change"||view.kind==="run")return view.readiness }',
				'const dep=command("node",{version:">=24",readVersion:()=> "26.0.0"})',
				'const f=file("~/fixture",{content:()=>machine,dependsOn:[optional(dep)]})',
				'const check=resource({id:"example",plan(ctx){return ctx.machine ? {kind:"ok"} : {kind:"blocked",summary:"no machine"}}})',
				"export default [f,check] satisfies readonly Resource[]",
			].join("\n"),
		)
		exec(compiler, ["--project", dir], dir)
		const fixture = join(home, "fixture")
		writeFileSync(fixture, "local")
		const preview = scaffold("plan", "--force", "~/fixture").data.items.at(-1)
		assert.equal(preview.data.overwrite, true)
		assert.deepEqual(preview.data.lines, { additions: 1, deletions: 1 })
		assert.equal(readFileSync(fixture, "utf8"), "local")
		scaffold("apply", "--force", "~/fixture", "--yes")
		assert.equal(readFileSync(fixture, "utf8"), tool)
		assert.equal(scaffold("plan", "~/fixture").data.items.at(-1).kind, "ok")
		writeFileSync(
			join(dir, "invalid.ts"),
			[
				`import {command,type Plan} from ${JSON.stringify(manifest.name)}`,
				'const p:Plan={kind:"change",summary:"missing readiness",apply(){}}',
				'command("test",{version:"1.0.0"})',
				'command("test",{onMismatch:"warn"})',
				'const wrong:Plan={kind:"ok",readiness:"now",apply(){}}',
				'const other:Plan={kind:"blocked",summary:"blocked",apply(){}}',
			].join("\n"),
		)
		let errors
		try {
			exec(compiler, ["--project", dir], dir)
		} catch (e) {
			errors = e.stdout
		}
		for (const i of [2, 3, 4, 5, 6]) assert.match(errors ?? "", new RegExp("invalid.ts\\(" + i + ","))
		rmSync(join(dir, "invalid.ts"))
		if (tool === "npm") {
			run("init", dir, "--machine", "isolated", "--yes")
			assert.equal(run("cat", "~/fixture").data.contents, "isolated")
			const prefix = join(temp, "npm-global")
			exec("npm", ["install", "--offline", "--global", "--prefix", prefix, "--ignore-scripts", archive])
			verify(join(prefix, "bin/dote"), temp)("plan")
		} else {
			exec("pnpm", [
				"add",
				"--global",
				"--offline",
				"--ignore-scripts",
				"--store-dir",
				join(temp, "store"),
				archive,
			])
			const globalBin = [join(env.PNPM_HOME, "bin/dote"), join(env.PNPM_HOME, "dote")].find(existsSync)
			assert(globalBin, "pnpm did not expose a binary under the isolated PNPM_HOME")
			verify(globalBin, temp)("plan")
		}
		console.log(tool + " tarball: local and isolated global binaries, API and type checks passed")
	}
	assert(!existsSync(join(temp, ".agents/skills")))
	copyFileSync(archive, join(pack, tar.filename))
	console.log("Tested npm archive: dist/" + tar.filename)
} catch (error) {
	console.error(error.stdout || error.stderr || error.message)
	throw error
} finally {
	rmSync(temp, { recursive: true, force: true })
}
