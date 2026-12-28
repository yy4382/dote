import { createHash } from "node:crypto"
import { execFile } from "node:child_process"
import { basename } from "node:path"
import { isDeepStrictEqual, promisify } from "node:util"
import { satisfies, valid, validRange } from "semver"
import which from "which"
import {
	resource,
	problem,
	isSerializable,
	type ApplyContext,
	type Context,
	type Dependency,
	type ExecutionResult,
	type JsonValue,
	type MaybePromise,
	type Resource,
} from "@dote/core"

const execute = promisify(execFile)
const maximumOutput = 1024 * 1024

export type CommandLine = readonly [string, ...string[]]
export type Recipe = CommandLine | ((ctx: ApplyContext) => MaybePromise<void>)
export type MissingPolicy = "warn" | "blocked" | "manual" | "auto"

type CommonCommandOptions = {
	dependsOn?: readonly Dependency[]
	onMissing?: MissingPolicy
	install?: Recipe
	timeout?: number
}

export type CommandOptions = CommonCommandOptions &
	(
		| { version?: never; readVersion?: never; onMismatch?: never; update?: never }
		| {
				version: string
				readVersion: (bin: string) => MaybePromise<string>
				onMismatch?: MissingPolicy
				update?: Recipe
		  }
	)

type CommandObservation =
	| { kind: "missing" }
	| { kind: "present"; bin: string; version?: string }
	| { kind: "mismatch"; bin: string; version: string }
	| { kind: "unknown-version"; bin: string }
	| { kind: "probe-failed"; bin: string }

function validateName(name: string): void {
	if (!/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(name)) {
		throw problem("INVALID_COMMAND", "A command name must be a single executable name")
	}
}

function timeout(value: number | undefined): number {
	if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
		throw problem("INVALID_TIMEOUT", "A command timeout must be a positive integer")
	}
	return value ?? 120_000
}

function validateRecipe(recipe: Recipe | undefined): void {
	if (recipe === undefined || typeof recipe === "function") return
	if (
		!Array.isArray(recipe) ||
		!recipe.length ||
		recipe.some((part) => typeof part !== "string" || part.includes("\0")) ||
		!recipe[0]
	) {
		throw problem("INVALID_COMMAND", "A command recipe needs a nonempty executable and string arguments")
	}
}

function recipeDescription(recipe: Recipe): JsonValue {
	if (typeof recipe === "function") return { kind: "callback" }
	const program = basename(recipe[0])
	const args = recipe.slice(1)
	if (
		/^(?:node(?:js)?|python[0-9.]*|perl|ruby|[a-z]*sh|osascript|powershell|pwsh)$/.test(program) ||
		args.some((arg) => /^(?:--(?:eval|exec|command|script|print)|-[ecp])(?:=|$)/.test(arg))
	) {
		return { kind: "command", executable: program, arguments: "hidden" }
	}
	const privateFlag =
		/token|secret|pass|credential|auth|cookie|header|bearer|key$|^--(?:pin|user)$|^-[pHu]$/i
	let hiddenValue = false
	const shown = args.map((arg) => {
		const hide = hiddenValue
		const option = arg.split("=", 1)[0] ?? ""
		const sensitive = /^--?[a-z][\w-]*$/i.test(option) && privateFlag.test(option)
		hiddenValue = sensitive && option === arg
		if (hide || /^-[Hup].+/.test(arg)) return "[withheld]"
		if (sensitive) return option === arg ? option : option + "=[withheld]"
		if (
			!/^[A-Za-z0-9_@./:+~=-]{1,160}$/.test(arg) ||
			/(:\/\/|(?:^|=)(?:sk-|gh[pousr]_)[A-Za-z0-9_-]+|[A-Za-z0-9_-]{40,}|(?:token|secret|password|passphrase|credential|api[_-]?key))/i.test(
				arg,
			)
		)
			return "[withheld]"
		return arg
	})
	return { kind: "command", executable: recipe[0], arguments: shown }
}

function executable(name: string): string | undefined {
	try {
		return which.sync(name, { nothrow: true }) ?? undefined
	} catch {
		return undefined
	}
}

async function runRecipe(recipe: Recipe, ctx: ApplyContext, limit: number): Promise<void> {
	try {
		if (typeof recipe === "function") await recipe(ctx)
		else {
			if (!recipe[0]) throw new Error("Missing executable")
			await execute(recipe[0], recipe.slice(1), {
				cwd: ctx.repository,
				timeout: limit,
				maxBuffer: maximumOutput,
				windowsHide: true,
			})
		}
	} catch {
		throw problem("COMMAND_FAILED", "The declared command failed; its output was withheld")
	}
}

async function observeCommand(name: string, options: CommandOptions): Promise<CommandObservation> {
	const bin = executable(name)
	if (!bin) return { kind: "missing" }
	if (options.version === undefined) return { kind: "present", bin }
	let output: string
	try {
		output = await options.readVersion(bin)
	} catch {
		return { kind: "probe-failed", bin }
	}
	const version = typeof output === "string" ? valid(output.trim()) : null
	if (!version) return { kind: "unknown-version", bin }
	return satisfies(version, options.version)
		? { kind: "present", bin, version }
		: { kind: "mismatch", bin, version }
}

function observationSummary(
	name: string,
	observed: CommandObservation,
	options: CommandOptions,
): string {
	switch (observed.kind) {
		case "missing":
			return `${name} is not available in PATH`
		case "present":
			return observed.version
				? `${name} ${observed.version} satisfies ${options.version}`
				: `${name} is available`
		case "mismatch":
			return `${name} ${observed.version} does not satisfy ${options.version}`
		case "unknown-version":
			return `The version reported for ${name} is not valid semver`
		case "probe-failed":
			return `The version probe for ${name} failed`
	}
}

export function command(name: string, options: CommandOptions = {}): Resource {
	validateName(name)
	validateRecipe(options.install)
	validateRecipe(options.update)
	const limit = timeout(options.timeout)
	if (
		options.version !== undefined &&
		(!validRange(options.version) || typeof options.readVersion !== "function")
	) {
		throw problem(
			"INVALID_VERSION_REQUIREMENT",
			"A version requirement needs a valid semver range and readVersion",
		)
	}
	if (
		options.version === undefined &&
		(options.readVersion !== undefined ||
			options.onMismatch !== undefined ||
			options.update !== undefined)
	) {
		throw problem(
			"INVALID_VERSION_REQUIREMENT",
			"Version handling needs an explicit version requirement",
		)
	}
	const manual = options.onMissing === "manual" || options.onMismatch === "manual"
	return resource({
		id: `command:${name}`,
		dependsOn: options.dependsOn,
		...(manual ? { manual: "install" } : {}),
		async plan(ctx) {
			const observed = await observeCommand(name, options)
			const summary = observationSummary(name, observed, options)
			if (observed.kind === "present")
				return {
					kind: "ok",
					summary,
					async recheck() {
						if ((await observeCommand(name, options)).kind !== "present")
							throw problem(
								"COMMAND_NOT_READY",
								name + " is no longer available at the requested version",
							)
					},
				}
			if (observed.kind === "unknown-version" || observed.kind === "probe-failed") {
				return { kind: "blocked", summary }
			}
			const policy =
				observed.kind === "missing" ? (options.onMissing ?? "warn") : (options.onMismatch ?? "warn")
			const recipe = observed.kind === "missing" ? options.install : options.update
			if (ctx.intent === "manual" && policy !== "manual")
				return {
					kind: "blocked",
					summary: "No manual repair is available for the current state of " + name,
				}
			if (policy === "warn") return { kind: "warn", summary, data: { manualAvailable: false } }
			if (policy === "blocked") return { kind: "blocked", summary }
			if (!recipe) return { kind: "blocked", summary: `${summary}; no repair command is declared` }
			if (policy === "manual" && ctx.intent !== "manual") {
				return {
					kind: "warn",
					summary: `${summary}; select this item in dote actions to repair it`,
					data: { manualAvailable: true, command: recipeDescription(recipe) },
				}
			}
			return {
				kind: "change",
				readiness: "afterApply",
				summary: `${observed.kind === "missing" ? "Install" : "Update"} ${name}`,
				data: { command: recipeDescription(recipe) },
				async apply(applyCtx) {
					const current = await observeCommand(name, options)
					if (current.kind === "present") {
						return { verified: true, summary: `${name} is already available` }
					}
					if (!isDeepStrictEqual(current, observed)) {
						throw problem(
							"PRECONDITION_CHANGED",
							`The observed condition of ${name} changed after planning`,
						)
					}
					await runRecipe(recipe, applyCtx, limit)
					const after = await observeCommand(name, options)
					if (after.kind !== "present") {
						throw problem(
							"COMMAND_NOT_READY",
							`${name} still does not meet its requirement in the current PATH`,
						)
					}
					return { verified: true, summary: observationSummary(name, after, options) }
				},
			}
		},
	})
}

export type ActionWhen =
	| "manual"
	| "always"
	| "once"
	| { changed: string | ((ctx: Context) => MaybePromise<string>) }
	| ((ctx: Context) => MaybePromise<boolean>)

export type ActionOptions = {
	title?: string
	run: Recipe
	when?: ActionWhen
	dependsOn?: readonly Dependency[]
	report?: (ctx: ApplyContext) => MaybePromise<JsonValue>
	timeout?: number
}

type ActionRecord = {
	success?: { at: string; key?: string }
	pending?: { at: string }
}

export function action(id: string, options: ActionOptions): Resource {
	if (!id.trim() || id.includes("\0"))
		throw problem("INVALID_RESOURCE_ID", "An action needs a nonempty resource ID")
	validateRecipe(options.run)
	const limit = timeout(options.timeout)
	const when = options.when ?? "manual"
	const title = options.title ?? id
	return resource({
		id,
		manual: "run",
		dependsOn: options.dependsOn,
		async plan(ctx) {
			const previous = ctx.state.get<ActionRecord>("action") ?? {}
			let key: string | undefined
			let due: boolean
			try {
				if (typeof when === "object") {
					const trigger = typeof when.changed === "function" ? await when.changed(ctx) : when.changed
					if (typeof trigger !== "string") throw new Error("Expected a string trigger")
					key = createHash("sha256").update(trigger).digest("hex")
					due = !!previous.pending || !previous.success || key !== previous.success.key
				} else if (typeof when === "function") due = await when(ctx)
				else if (when === "once") due = !!previous.pending || !previous.success
				else due = when === "always"
			} catch {
				return { kind: "blocked", summary: `Cannot determine whether ${title} should run` }
			}
			const data = {
				lastSuccess: previous.success?.at ?? null,
				incomplete: !!previous.pending,
				command: recipeDescription(options.run),
			}
			if (ctx.intent !== "manual" && !due) {
				const summary = previous.pending
					? `${title} has an incomplete attempt; select it in dote actions`
					: `${title} is skipped by its policy`
				if (previous.success && !previous.pending && (when === "once" || typeof when === "object")) {
					return { kind: "ok", summary: `${title} has a matching successful execution record`, data }
				}
				return { kind: "skip", summary, data }
			}
			return {
				kind: "run",
				readiness: "unknown",
				summary: `Run ${title}; resulting file changes are unknown`,
				warnings: previous.pending
					? ["A previous attempt is incomplete and may have partial results"]
					: undefined,
				data,
				async apply(applyCtx): Promise<ExecutionResult> {
					applyCtx.state.set("action", { ...previous, pending: { at: new Date().toISOString() } })
					await runRecipe(options.run, applyCtx, limit)
					applyCtx.state.set("action", {
						success: { at: new Date().toISOString(), ...(key === undefined ? {} : { key }) },
					})
					if (!options.report)
						return {
							verified: false,
							summary: `${title} completed; installation state was not verified`,
						}
					try {
						const data = await options.report(applyCtx)
						if (!isSerializable(data)) throw new TypeError("Expected JSON from the report")
						return {
							verified: false,
							summary: `${title} completed; the report does not establish a managed condition`,
							data,
						}
					} catch {
						return {
							verified: false,
							summary: `${title} completed`,
							warnings: ["The action report failed; execution remains recorded as successful"],
						}
					}
				},
			}
		},
	})
}

export type BrewOptions = {
	onMissing?: MissingPolicy
	update?: "never" | "manual" | "auto"
	dependsOn?: readonly Dependency[]
	timeout?: number
}

type BrewObservation =
	| { kind: "missing-brew" }
	| { kind: "missing"; bin: string }
	| { kind: "present" | "outdated"; bin: string }
	| { kind: "probe-failed" }

const brewEnvironment = () => ({
	...process.env,
	HOMEBREW_NO_AUTO_UPDATE: "1",
	HOMEBREW_NO_ANALYTICS: "1",
	HOMEBREW_NO_INSTALL_CLEANUP: "1",
})

async function observeBrew(
	kind: "formula" | "cask",
	name: string,
	checkUpdate: boolean,
): Promise<BrewObservation> {
	const bin = executable("brew")
	if (!bin) return { kind: "missing-brew" }
	try {
		const { stdout } = await execute(bin, ["list", `--${kind}`, "--full-name", "--versions"], {
			env: brewEnvironment(),
			timeout: 30_000,
			maxBuffer: maximumOutput,
			windowsHide: true,
		})
		const installed = stdout.split(/\r?\n/).some((line) => line.trim().split(/\s+/)[0] === name)
		if (!installed) return { kind: "missing", bin }
		if (!checkUpdate) return { kind: "present", bin }
		let output: string
		try {
			output = (
				await execute(bin, ["outdated", `--${kind}`, "--quiet", name], {
					env: brewEnvironment(),
					timeout: 30_000,
					maxBuffer: maximumOutput,
					windowsHide: true,
				})
			).stdout
		} catch (failure) {
			if (
				typeof failure !== "object" ||
				failure === null ||
				!("code" in failure) ||
				failure.code !== 1 ||
				!("stdout" in failure) ||
				typeof failure.stdout !== "string" ||
				!failure.stdout.trim()
			) {
				return { kind: "probe-failed" }
			}
			output = failure.stdout
		}
		return { kind: output.trim() ? "outdated" : "present", bin }
	} catch {
		return { kind: "probe-failed" }
	}
}

function brewPackage(kind: "formula" | "cask", name: string, options: BrewOptions = {}): Resource {
	if (!/^(?:[A-Za-z0-9][A-Za-z0-9._+@-]*\/){0,2}[A-Za-z0-9][A-Za-z0-9._+@-]*$/.test(name)) {
		throw problem("INVALID_PACKAGE", "A Homebrew package needs a valid formula or cask token")
	}
	const limit = timeout(options.timeout ?? 15 * 60_000)
	const updates = options.update ?? "never"
	return resource({
		id: `brew:${kind}:${name}`,
		dependsOn: options.dependsOn,
		...(options.onMissing === "manual" || updates === "manual" ? { manual: "install" } : {}),
		async plan(ctx) {
			const observed = await observeBrew(kind, name, updates !== "never")
			if (observed.kind === "probe-failed")
				return { kind: "blocked", summary: `Cannot inspect Homebrew ${kind} ${name}` }
			if (observed.kind === "missing-brew")
				return {
					kind: "warn",
					summary: `Homebrew is unavailable; cannot inspect ${name}`,
					data: { manualAvailable: false },
				}
			if (observed.kind === "present")
				return {
					kind: "ok",
					summary: `Homebrew ${kind} ${name} is installed`,
					async recheck() {
						if ((await observeBrew(kind, name, updates !== "never")).kind !== "present")
							throw problem("COMMAND_NOT_READY", name + " is no longer available")
					},
				}
			const operation = observed.kind === "missing" ? "install" : "upgrade"
			const policy = operation === "install" ? (options.onMissing ?? "warn") : updates
			if (ctx.intent === "manual" && policy !== "manual")
				return { kind: "blocked", summary: "No manual " + operation + " is available for " + name }
			if (policy === "warn")
				return {
					kind: "warn",
					summary: `Homebrew ${kind} ${name} is not installed`,
					data: { manualAvailable: false },
				}
			if (policy === "blocked")
				return { kind: "blocked", summary: `Homebrew ${kind} ${name} is not installed` }
			if (policy === "manual" && ctx.intent !== "manual") {
				return {
					kind: "warn",
					summary: `Select ${name} in dote actions to ${operation}`,
					data: { manualAvailable: true },
				}
			}
			return {
				kind: "change",
				readiness: "afterApply",
				summary: `${operation === "install" ? "Install" : "Upgrade"} Homebrew ${kind} ${name}`,
				data: { command: recipeDescription([observed.bin, operation, `--${kind}`, name]) },
				async apply(applyCtx) {
					const current = await observeBrew(kind, name, updates !== "never")
					if (current.kind === "present")
						return { verified: true, summary: `${name} is already installed` }
					if (!isDeepStrictEqual(current, observed))
						throw problem(
							"PRECONDITION_CHANGED",
							`The installed state of ${name} changed after planning`,
						)
					try {
						await execute(observed.bin, [operation, `--${kind}`, name], {
							cwd: applyCtx.repository,
							env: brewEnvironment(),
							timeout: limit,
							maxBuffer: maximumOutput,
							windowsHide: true,
						})
					} catch {
						throw problem(
							"COMMAND_FAILED",
							`Homebrew could not ${operation} ${name}; its output was withheld`,
						)
					}
					if ((await observeBrew(kind, name, updates !== "never")).kind !== "present") {
						throw problem(
							"COMMAND_NOT_READY",
							`Homebrew ${kind} ${name} still does not meet its declared condition`,
						)
					}
					return { verified: true, summary: `Homebrew ${kind} ${name} is installed` }
				},
			}
		},
	})
}

export const brew = {
	formula: (name: string, options?: BrewOptions): Resource => brewPackage("formula", name, options),
	cask: (name: string, options?: BrewOptions): Resource => brewPackage("cask", name, options),
}
