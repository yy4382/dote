import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import {
	access,
	chmod,
	lstat,
	mkdtemp,
	readFile,
	readdir,
	readlink,
	rename,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import test from "node:test"
import { declaredInputs, git, inputKey, resolveInput } from "../packages/lib/build/inputs.js"

async function fixture(t, objectFormat = "sha1") {
	const root = await mkdtemp(join(tmpdir(), "dote-inputs-"))
	t.after(() => rm(root, { recursive: true, force: true }))
	const origin = join(root, "source")
	const cache = join(root, "cache")
	const env = {
		...process.env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_COUNT: "0",
	}
	const run = (...args) =>
		execFileSync("git", args, {
			cwd: root,
			env,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim()
	run("init", "--template=", "--initial-branch=main", `--object-format=${objectFormat}`, origin)
	const commit = async (value) => {
		await writeFile(join(origin, "SKILL.md"), value)
		run("-C", origin, "add", ".")
		run(
			"-C",
			origin,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.invalid",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"-m",
			"fixture",
		)
		return run("-C", origin, "rev-parse", "HEAD")
	}
	return { root, origin, cache, run, commit }
}

test("Git declarations are pure, validate selections and deduplicate their registry", async (t) => {
	const { root, origin } = await fixture(t)
	const before = await readdir(root)
	const a = git(pathToFileURL(origin), { ref: "main" })
	const b = git(origin, { ref: "main" })
	assert.deepEqual(a, b)
	assert.deepEqual(git(pathToFileURL(origin).href, { ref: "main" }), b)
	assert.equal(inputKey(a), inputKey(b))
	assert.equal(declaredInputs().filter((input) => inputKey(input) === inputKey(a)).length, 1)
	assert.deepEqual(await readdir(root), before)
	assert.throws(() => git(origin, { ref: "main", version: "latest" }))
	assert.throws(() => git(origin, { commit: "1234" }))
	assert.throws(() => git(origin, { ref: "main~1" }))
	assert.throws(() => git(origin, { ref: "--upload-pack=malicious" }))
	assert.throws(() => git(origin, { version: "newest" }))
	assert.throws(() => git("\nmalformed", { version: "latest" }))
	assert.equal(
		git("git@example.invalid:owner/repository.git", { ref: "main" }).url,
		"git@example.invalid:owner/repository.git",
	)
	assert.equal(
		git("example.invalid:owner/repository.git", { ref: "main" }).url,
		"example.invalid:owner/repository.git",
	)
})

test("a floating input resolves a clean tree while a selected commit stays fixed", async (t) => {
	const { origin, cache, root, run, commit } = await fixture(t)
	const first = await commit("first\n")
	const input = git(origin, { ref: "main" })
	const a = await resolveInput({ input, cache })
	assert.equal(a.commit, first)
	assert.equal(await readFile(join(a.path, "SKILL.md"), "utf8"), "first\n")
	assert.deepEqual(await readdir(a.path), ["SKILL.md"])
	const second = await commit("second\n")
	const before = run("-C", origin, "status", "--porcelain=v1", "--untracked-files=all")
	const refLog = await readFile(join(origin, ".git", "logs", "HEAD"), "utf8")
	const fixed = await resolveInput({ input, cache, selected: first })
	assert.deepEqual(fixed, a)
	const fresh = await resolveInput({ input, cache })
	assert.equal(fresh.commit, second)
	assert.equal(await readFile(join(fresh.path, "SKILL.md"), "utf8"), "second\n")
	assert.equal(run("-C", origin, "status", "--porcelain=v1", "--untracked-files=all"), before)
	assert.equal(await readFile(join(origin, ".git", "logs", "HEAD"), "utf8"), refLog)
	await rename(origin, join(root, "offline-origin"))
	assert.deepEqual(await resolveInput({ input, cache, selected: first }), a)
	await assert.rejects(resolveInput({ input, cache }), /could not be fetched/)
})

test("clearing a cache refetches the selected old commit instead of the latest branch", async (t) => {
	const { origin, cache, commit } = await fixture(t)
	const selected = await commit("selected\n")
	const input = git(origin, { version: "latest" })
	await resolveInput({ input, cache })
	await commit("latest\n")
	await rm(cache, { recursive: true })
	const result = await resolveInput({ input, cache, selected })
	assert.equal(result.commit, selected)
	assert.equal(await readFile(join(result.path, "SKILL.md"), "utf8"), "selected\n")
})

test("pinned commits and tags resolve while executable files and links survive", async (t) => {
	const { origin, cache, run, commit } = await fixture(t)
	await writeFile(join(origin, "run.sh"), "#!/bin/sh\nexit 0\n")
	await chmod(join(origin, "run.sh"), 0o755)
	await symlink("SKILL.md", join(origin, "entry.md"))
	const first = await commit("version one\n")
	run(
		"-C",
		origin,
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.invalid",
		"tag",
		"-a",
		"v1",
		"-m",
		"version one",
	)
	await commit("version two\n")
	const pinned = git(origin, { commit: first })
	const a = await resolveInput({ input: pinned, cache })
	assert.equal(a.commit, first)
	assert.equal(await readlink(join(a.path, "entry.md")), "SKILL.md")
	assert.equal((await lstat(join(a.path, "run.sh"))).mode & 0o111, 0o111)
	const b = await resolveInput({ input: git(origin, { tag: "v1" }), cache })
	assert.deepEqual(a, b)
	await assert.rejects(resolveInput({ input: pinned, cache, selected: "f".repeat(40) }), /pinned commit/)
	await assert.rejects(resolveInput({ input: pinned, cache, selected: "main" }), /full commit/)
})

test("cache content and identity are checked before offline reuse", async (t) => {
	const { origin, cache, commit } = await fixture(t)
	const selected = await commit("source\n")
	const input = git(origin, { ref: "main" })
	const a = await resolveInput({ input, cache, selected })
	await writeFile(join(a.path, "SKILL.md"), "changed\n")
	await assert.rejects(resolveInput({ input, cache, selected }), /incomplete or changed/)
	await rm(dirname(a.path), { recursive: true })
	const b = await resolveInput({ input, cache, selected })
	const manifestPath = join(dirname(b.path), "manifest.json")
	const manifest = JSON.parse(await readFile(manifestPath, "utf8"))
	await writeFile(manifestPath, JSON.stringify({ ...manifest, source: "wrong-source" }))
	await assert.rejects(resolveInput({ input, cache, selected }), /incomplete or changed/)
	assert.equal(basename(b.path), "tree")
})

test("different selectors share a commit tree and concurrent misses publish complete entries", async (t) => {
	const { origin, cache, run, commit } = await fixture(t)
	const selected = await commit("same\n")
	run("-C", origin, "tag", "v1")
	const branch = git(origin, { ref: "main" })
	const tag = git(origin, { tag: "v1" })
	assert.notEqual(inputKey(branch), inputKey(tag))
	const results = await Promise.all(
		Array.from({ length: 4 }, () => resolveInput({ input: branch, cache, selected })),
	)
	assert(results.every((value) => value.path === results[0].path))
	assert.equal(await readFile(join(results[0].path, "SKILL.md"), "utf8"), "same\n")
	assert.deepEqual(await readdir(dirname(dirname(results[0].path))), [selected])
})

test("failed resolution is sanitized and cleans its own temporary workspace", async (t) => {
	const { origin, cache, commit } = await fixture(t)
	await commit("exists\n")
	const input = git(origin, { ref: "missing-sensitive-ref" })
	await assert.rejects(resolveInput({ input, cache }), (error) => {
		assert.match(error.message, /could not be fetched/)
		assert(!error.message.includes(origin))
		assert(!error.message.includes("missing-sensitive-ref"))
		return true
	})
	const sources = await readdir(join(cache, "git"))
	assert.equal(sources.length, 1)
	assert.deepEqual(await readdir(join(cache, "git", sources[0])), [])
	await access(join(origin, ".git"))
})

test("SHA-256 repositories work for both pinned and floating inputs", async (t) => {
	const { origin, cache, commit } = await fixture(t, "sha256")
	const selected = await commit("sha256\n")
	assert.equal(selected.length, 64)
	const fixed = await resolveInput({ input: git(origin, { commit: selected }), cache })
	const fresh = await resolveInput({ input: git(origin, { ref: "main" }), cache })
	assert.deepEqual(fixed, fresh)
	assert.equal(await readFile(join(fresh.path, "SKILL.md"), "utf8"), "sha256\n")
})

test("submodules require their own declared input instead of silently becoming empty directories", async (t) => {
	const { origin, cache, run, commit } = await fixture(t)
	const selected = await commit("parent\n")
	run("-C", origin, "update-index", "--add", "--cacheinfo", `160000,${selected},vendor`)
	run(
		"-C",
		origin,
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.invalid",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-m",
		"submodule",
	)
	await assert.rejects(
		resolveInput({ input: git(origin, { ref: "main" }), cache }),
		/submodules require an explicit separate input/,
	)
})
