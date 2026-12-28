import { build } from "esbuild"
import { rollup } from "rollup"
import { dts } from "rollup-plugin-dts"
import { cpSync, chmodSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"

process.chdir(resolve(import.meta.dirname, ".."))

const pkg = "packages/cli"
const out = pkg + "/dist"
rmSync(out, { recursive: true, force: true })
const { metafile } = await build({
	metafile: true,
	entryPoints: [pkg + "/build/bin.js", pkg + "/build/index.js"],
	outdir: out,
	platform: "node",
	mainFields: ["module", "main"],
	target: "node24",
	bundle: true,
	minify: true,
	format: "esm",
	splitting: true,
	legalComments: "eof",
	banner: {
		js: [
			'import { createRequire as doteRequire } from "node:module"',
			'import { fileURLToPath as doteFile } from "node:url"',
			'const require=doteRequire(import.meta.url), __filename=doteFile(import.meta.url), __dirname=doteFile(new URL(".",import.meta.url));',
		].join("\n"),
	},
})
chmodSync(out + "/bin.js", 0o755)

const notices = new Map()
for (const path of Object.keys(metafile.inputs)) {
	const dependency = path.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/)
	if (!dependency || notices.has(dependency[0])) continue
	const directory = dependency[0]
	const info = JSON.parse(readFileSync(directory + "/package.json", "utf8"))
	const files = readdirSync(directory).filter((name) =>
		/^(?:licen[cs]e|copying|notice)(?:$|[.-])/i.test(name),
	)
	const header = [info.name, info.version, info.license].join(" ")
	if (!files.length) console.warn("No license file for " + header)
	notices.set(
		directory,
		[header, ...files.map((name) => readFileSync(directory + "/" + name, "utf8").trim())].join("\n\n"),
	)
}
writeFileSync(out + "/THIRD_PARTY_NOTICES.txt", [...notices.values()].sort().join("\n\n---\n\n") + "\n")
const types = await rollup({
	input: pkg + "/build/index.d.ts",
	plugins: [
		{
			name: "workspace-entries",
			resolveId(id) {
				if (id === "@dote/lib" || id === "@dote/core")
					return resolve("packages", id.slice(6), "build/index.d.ts")
			},
		},
		dts({ respectExternal: true }),
	],
	external: (id) => id.startsWith("node:"),
})
await types.write({ file: out + "/index.d.ts", format: "es" })
await types.close()
cpSync(pkg + "/docs", out + "/docs", { recursive: true })
cpSync("skills/dote", out + "/skills/dote", { recursive: true })

const { devDependencies, ...metadata } = JSON.parse(readFileSync(pkg + "/package.json", "utf8"))
rmSync("dist", { recursive: true, force: true })
cpSync(out, "dist/dist", { recursive: true })
cpSync(pkg + "/tsconfig.json", "dist/tsconfig.json")
cpSync(pkg + "/readme.md", "dist/README.md")
writeFileSync("dist/package.json", JSON.stringify(metadata, null, 2) + "\n")
