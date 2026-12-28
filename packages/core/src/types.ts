export type JsonValue =
	string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue }
export type MaybePromise<T> = T | Promise<T>
export type GitInput = { kind: "git"; url: string } & (
	{ ref: string } | { version: "latest" } | { commit: string } | { tag: string }
)
export type Target =
	{ kind: "file"; path: string } | { kind: "directory"; path: string; mode: "merge" | "exclusive" }
export type Dependency = Resource | { resource: Resource; optional: true }

export interface Resource {
	readonly id: string
	readonly dependsOn?: readonly Dependency[]
	readonly targets?: readonly Target[]
	readonly source?: URL
	readonly manual?: "install" | "run"
	plan(ctx: Context): MaybePromise<Plan>
}

export interface ExecutionResult {
	warnings?: readonly string[]
	verified?: boolean
	summary?: string
	data?: JsonValue
}
export type Apply = (ctx: ApplyContext) => MaybePromise<ExecutionResult | void>
export type Readiness = "now" | "afterApply" | "unknown"
type Description = { data?: unknown; diff?: string }
type Observation =
	| { kind: "ok"; summary?: string; warnings?: readonly string[] }
	| { kind: "skip" | "warn" | "blocked"; summary: string; warnings?: never }
type Operation = {
	kind: "change" | "run"
	readiness: Readiness
	summary: string
	warnings?: readonly string[]
}
export type PlanView = Readonly<Description & (Observation | Operation)>
export type Plan = Description & { recheck?: () => MaybePromise<void> } & (
		(Observation & { apply?: never; readiness?: never }) | (Operation & { apply: Apply })
	)

export interface ReadState {
	get<T = JsonValue>(key: string): T | undefined
}
export interface State extends ReadState {
	set(key: string, value: unknown): void
	delete(key: string): void
}

export interface Environment {
	readonly repository: string
	readonly home: string
	readonly machine: string
	readonly vars: Readonly<Record<string, unknown>>
	readonly platform: string
	readonly arch: string
}

export interface Context extends Environment {
	readonly intent: "normal" | "manual"
	readonly force: boolean
	readonly state: ReadState
	dependency(resource: Resource): PlanView
	fetch(input: GitInput): Promise<string>
	secret(ref: string): string
	tempDir(): string
	claim(target: Target): void
}
export interface ApplyContext extends Context {
	readonly state: State
}

export function resource<T extends Resource>(definition: T): T {
	return definition
}
export function optional(resource: Resource): { resource: Resource; optional: true } {
	return { resource, optional: true }
}
export function readyNow(plan: PlanView): boolean {
	return (
		plan.kind === "ok" || ((plan.kind === "change" || plan.kind === "run") && plan.readiness === "now")
	)
}
