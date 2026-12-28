export { machine, vars, platform, arch, home, repository, doteSkillSource } from "./environment.js"
export { readyNow, resource, optional, problem } from "@dote/core"
export type {
	Apply,
	ApplyContext,
	Context,
	Dependency,
	Environment,
	ExecutionResult,
	GitInput,
	JsonValue,
	MaybePromise,
	Plan,
	PlanView,
	ReadState,
	Readiness,
	Resource,
	State,
	Target,
} from "@dote/core"
export { file, directory, remove, git, command, action, brew } from "@dote/lib"
export type {
	ActionOptions,
	ActionWhen,
	BrewOptions,
	CommandLine,
	CommandOptions,
	DirectoryLimits,
	DirectoryOptions,
	Fields,
	FileOptions,
	FileResource,
	Format,
	MissingPolicy,
	Recipe,
} from "@dote/lib"
