import z from '@deepseek-ai/schemastery'
import {
  StrategySpecSchema,
  CohortSpecSchema,
  type CatalogLayer,
  type StrategySpec,
  type CohortSpec,
  type MemberSlotSpec,
} from './orchestration-contract.ts'
import { resolveCatalogLayers } from './catalog-layer.ts'
import { deepCopy, deepFreeze } from './internal/value.ts'
import {
  assertAuthoredConfigVersion,
  assertKnownConfigKeys,
  assertNoNull,
  assertPortableRelativePath,
  cloneAuthoredValue,
  copyNamedEntries,
  normalizeConfigNamespaces,
  projectConfigToPublishedV2,
  validateCurrentConfig,
} from './config-dialect.ts'

export const SPECIALIST_NAME = /^[a-z][a-z0-9-]*$/
/** @deprecated Use SPECIALIST_NAME. */
export const PROFILE_NAME = SPECIALIST_NAME
/** Published 1.x no-target materialize/export version. */
export const CURRENT_CONFIG_VERSION = 2 as const
/** Canonical version used by the new current Config interfaces. */
export const CANONICAL_CONFIG_VERSION = 3 as const
export const PUBLISHED_CONFIG_VERSION = CURRENT_CONFIG_VERSION
export type ConfigVersion = 1 | typeof PUBLISHED_CONFIG_VERSION | typeof CANONICAL_CONFIG_VERSION
export type ConfigExportTarget = ConfigVersion | 'legacy-unversioned'
export const RESULT_CONTRACTS = Object.freeze(['text', 'findings-v1', 'review-v1', 'plan-delta-v1'] as const)
export type ResultContract = (typeof RESULT_CONTRACTS)[number]

/** Current and retired Config Document keys for the 1.x compatibility window. */
export const CONFIG_NAMESPACE_VOCABULARY = Object.freeze({
  specialist: Object.freeze({ current: 'specialists', retired: 'profiles' }),
  defaultSpecialist: Object.freeze({ current: 'defaultSpecialist', retired: 'defaultProfile' }),
  memberSpecialist: Object.freeze({ current: 'specialist', retired: 'profile' }),
  cohort: Object.freeze({ current: 'cohorts', retired: 'teams' }),
  strategyCohort: Object.freeze({ current: 'cohort', retired: 'team' }),
} as const)

export const CONFIG_KEY_REMOVAL_VERSION = '2.0.0' as const

export interface ConfigDeprecationDiagnostic {
  readonly code: 'LEGION_CONFIG_KEY_DEPRECATED'
  readonly severity: 'warning'
  readonly path: string
  readonly replacement: string
  readonly removalVersion: typeof CONFIG_KEY_REMOVAL_VERSION
  readonly message: string
}

export interface MaterializedConfigResult {
  readonly config: MaterializedConfig
  readonly diagnostics: readonly ConfigDeprecationDiagnostic[]
}

/**
 * What one composed Legion row contributes.
 *
 * `delegation` is the ordinary agent-plane row: it publishes the delegation
 * tool and the coordinator prompt section into the layer it was mounted in.
 * `settings` is the Host-plane row that owns the process-wide settings
 * namespace and nothing else — no tool, no prompt section, no service — so the
 * configuration surface keeps serving Legion between sessions.
 *
 * The role is a composition fact read from the row's own entry. It is
 * deliberately never taken from the settings layer: a stored section that could
 * flip it would silently withdraw every deployment's delegation tool.
 */
export const LEGION_ROW_ROLES = Object.freeze(['delegation', 'settings'] as const)
export type LegionRowRole = (typeof LEGION_ROW_ROLES)[number]

export interface DurableRunPolicySpec {
  /** Maximum task starts in one single-caller activation. */
  readonly maxStartsPerActivation?: number
  /** Maximum concurrently executing DAG nodes in one activation. */
  readonly maxConcurrentTasks?: number
}

export interface PromptFileReference {
  /** Name of one top-level configured resource root. */
  readonly root: string
  /** Slash-separated relative path below that root. */
  readonly path: string
}

export interface RouteConstraints {
  readonly minContextTokens?: number
  /** Minimum effective request output cap, not a model/provider hard ceiling. */
  readonly minEffectiveOutputTokens?: number
}

export interface RouteCandidate {
  readonly id: string
  readonly provider: string
  readonly model: string
  readonly maxTokens?: number
  readonly constraints?: RouteConstraints
  readonly instructions?: string
}

export interface SpecialistSpec {
  /** Human-readable routing guidance shown to the coordinator. */
  readonly description: string
  /** Named ctx.subagents backend, for example spawn, fork, codex, or claude-code. */
  readonly subagentProvider: string
  /** Optional child LLM route. Omitted fields inherit from the parent Agent. */
  readonly agentOptions?: {
    readonly provider?: string
    readonly model?: string
    readonly maxTokens?: number
  }
  /** Ordered exact LLM routes evaluated immediately before child start. */
  readonly routes?: RouteCandidate[]
  /** Optional child persona shadowing the preset persona. */
  readonly persona?: string
  /** Optional child tool visibility restriction. */
  readonly toolFilter?: {
    allow?: string[]
    deny?: string[]
  }
  /** Absolute delegation depth cap, or provider-managed for external products. */
  readonly maxDepth: number | 'provider-managed'
  /** Whether an omitted run_in_background starts a continuable child. */
  readonly defaultRunInBackground: boolean
  /** Versioned child result contract; structured contracts are foreground-only. */
  readonly result?: ResultContract
  /** Explicit instruction fragments loaded through configured resource roots. */
  readonly promptFiles?: PromptFileReference[]
}

/** @deprecated Use SpecialistSpec. */
export type LegionProfile = SpecialistSpec

type LegacyMemberSlotSpec = Omit<MemberSlotSpec, 'specialist'> & { readonly profile: string }
export type LegacyCohortSpec = Omit<CohortSpec, 'members'> & {
  readonly members: Readonly<Record<string, LegacyMemberSlotSpec>>
}
export type LegacyStrategySpec = Omit<StrategySpec, 'cohort'> & { readonly team: string }
interface LegacyCatalogDisableSpec {
  readonly profiles?: readonly string[]
  readonly teams?: readonly string[]
  readonly strategies?: readonly string[]
}
interface LegacyCatalogLayer<Specialist> {
  readonly id: string
  readonly profiles?: Readonly<Record<string, Specialist>>
  readonly teams?: Readonly<Record<string, LegacyCohortSpec>>
  readonly strategies?: Readonly<Record<string, LegacyStrategySpec>>
  readonly disable?: LegacyCatalogDisableSpec
}

/** Published 1.x Config materialization shape retained until 2.0. */
export interface Config {
  readonly configVersion?: 1 | typeof PUBLISHED_CONFIG_VERSION
  readonly role?: LegionRowRole
  readonly toolName: string
  readonly profiles: Record<string, SpecialistSpec>
  readonly defaultProfile?: string
  readonly enableRunInBackground: boolean
  readonly enableStrategies?: boolean
  readonly enableDurableRuns?: boolean
  readonly durableRunPolicy?: DurableRunPolicySpec
  readonly guidance?: string
  readonly resourceRoots?: Record<string, string>
  readonly maxResourceBytes?: number
  readonly catalogLayers?: LegacyCatalogLayer<SpecialistSpec>[]
  readonly teams?: Record<string, LegacyCohortSpec>
  readonly strategies?: Record<string, LegacyStrategySpec>
}

/** Canonical Config v3 authored dialect used by new current interfaces. */
export interface CurrentConfig {
  readonly configVersion: typeof CANONICAL_CONFIG_VERSION
  readonly role?: LegionRowRole
  readonly toolName: string
  readonly specialists: Record<string, SpecialistSpec>
  readonly defaultSpecialist?: string
  readonly enableRunInBackground: boolean
  readonly enableStrategies?: boolean
  readonly enableDurableRuns?: boolean
  readonly durableRunPolicy?: DurableRunPolicySpec
  readonly guidance?: string
  readonly resourceRoots?: Record<string, string>
  readonly maxResourceBytes?: number
  readonly catalogLayers?: CatalogLayer<SpecialistSpec>[]
  readonly cohorts?: Record<string, CohortSpec>
  readonly strategies?: Record<string, StrategySpec>
}

type AuthoredMemberSlotSpec = Omit<MemberSlotSpec, 'specialist'> & (
  | { readonly specialist: string; readonly profile?: never }
  | { readonly specialist?: never; readonly profile: string }
)
type AuthoredCohortSpec = Omit<CohortSpec, 'members'> & {
  readonly members: Readonly<Record<string, AuthoredMemberSlotSpec>>
}
type AuthoredStrategySpec = Omit<StrategySpec, 'cohort'> & (
  | { readonly cohort: string; readonly team?: never }
  | { readonly cohort?: never; readonly team: string }
)
interface AuthoredCatalogDisableSpec {
  readonly specialists?: readonly string[]
  readonly profiles?: readonly string[]
  readonly cohorts?: readonly string[]
  readonly teams?: readonly string[]
  readonly strategies?: readonly string[]
}
interface AuthoredCatalogLayer<Specialist> {
  readonly id: string
  readonly specialists?: Readonly<Record<string, Specialist>>
  readonly profiles?: Readonly<Record<string, Specialist>>
  readonly cohorts?: Readonly<Record<string, AuthoredCohortSpec>>
  readonly teams?: Readonly<Record<string, AuthoredCohortSpec>>
  readonly strategies?: Readonly<Record<string, AuthoredStrategySpec>>
  readonly disable?: AuthoredCatalogDisableSpec
}
interface LegionConfigFields {
  readonly configVersion?: ConfigVersion
  readonly role?: LegionRowRole
  readonly toolName: string
  readonly specialists?: Record<string, SpecialistSpec>
  readonly profiles?: Record<string, SpecialistSpec>
  readonly defaultSpecialist?: string
  readonly defaultProfile?: string
  readonly enableRunInBackground: boolean
  readonly enableStrategies?: boolean
  readonly enableDurableRuns?: boolean
  readonly durableRunPolicy?: DurableRunPolicySpec
  readonly guidance?: string
  readonly resourceRoots?: Record<string, string>
  readonly maxResourceBytes?: number
  readonly catalogLayers?: AuthoredCatalogLayer<SpecialistSpec>[]
  readonly cohorts?: Record<string, AuthoredCohortSpec>
  readonly teams?: Record<string, AuthoredCohortSpec>
  readonly strategies?: Record<string, AuthoredStrategySpec>
}

/** Compatibility ingress for v1, v2, and v3 authored documents. */
export type LegionConfig = LegionConfigFields & (
  | { readonly specialists: Record<string, SpecialistSpec>; readonly profiles?: Record<string, SpecialistSpec> }
  | { readonly specialists?: Record<string, SpecialistSpec>; readonly profiles: Record<string, SpecialistSpec> }
)

const PromptFileReferenceSchema: z<PromptFileReference> = z.object({
  root: z.string().pattern(PROFILE_NAME).required(),
  path: z.string().min(1).required(),
})

const RouteConstraintsSchema: z<RouteConstraints> = z.object({
  minContextTokens: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
  minEffectiveOutputTokens: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
})

const RouteCandidateSchema: z<RouteCandidate> = z.object({
  id: z.string().pattern(PROFILE_NAME).required(),
  provider: z.string().min(1).required(),
  model: z.string().min(1).required(),
  maxTokens: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
  constraints: RouteConstraintsSchema,
  instructions: z.string().min(1),
})

const AgentOptionsSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  maxTokens: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
}).default(undefined as unknown as { provider: string; model: string; maxTokens: number })

const ToolFilterSchema = z.object({
  allow: z.array(z.string().min(1)).default(undefined as unknown as string[]),
  deny: z.array(z.string().min(1)).default(undefined as unknown as string[]),
}).default(undefined as unknown as { allow: string[]; deny: string[] })

export const SpecialistSpecSchema: z<SpecialistSpec> = z.object({
  description: z.string().min(1).required(),
  subagentProvider: z.string().min(1).default('spawn'),
  agentOptions: AgentOptionsSchema,
  routes: z.array(RouteCandidateSchema).default(undefined as unknown as RouteCandidate[]),
  persona: z.string(),
  toolFilter: ToolFilterSchema,
  maxDepth: z.union([
    z.natural().max(Number.MAX_SAFE_INTEGER),
    z.const('provider-managed' as const),
  ]).default(3),
  defaultRunInBackground: z.boolean().default(true),
  result: z.union(RESULT_CONTRACTS).default('text'),
  promptFiles: z.array(PromptFileReferenceSchema).default(undefined as unknown as PromptFileReference[]),
})

/** @deprecated Use SpecialistSpecSchema. */
export const LegionProfileSchema = SpecialistSpecSchema

const CatalogDisableSchema = z.object({
  [CONFIG_NAMESPACE_VOCABULARY.specialist.current]: z.array(z.string().pattern(PROFILE_NAME)),
  [CONFIG_NAMESPACE_VOCABULARY.specialist.retired]: z.array(z.string().pattern(PROFILE_NAME))
    .description('Deprecated: use "specialists" instead.')
    .deprecated(),
  [CONFIG_NAMESPACE_VOCABULARY.cohort.current]: z.array(z.string().pattern(PROFILE_NAME)),
  [CONFIG_NAMESPACE_VOCABULARY.cohort.retired]: z.array(z.string().pattern(PROFILE_NAME))
    .description('Deprecated: use "cohorts" instead.')
    .deprecated(),
  strategies: z.array(z.string().pattern(PROFILE_NAME)),
}) as unknown as z<AuthoredCatalogDisableSpec>

const CatalogLayerSchema = z.object({
  id: z.string().pattern(PROFILE_NAME).required(),
  [CONFIG_NAMESPACE_VOCABULARY.specialist.current]: z.dict(SpecialistSpecSchema),
  [CONFIG_NAMESPACE_VOCABULARY.specialist.retired]: z.dict(SpecialistSpecSchema)
    .description('Deprecated: use "specialists" instead.')
    .deprecated(),
  [CONFIG_NAMESPACE_VOCABULARY.cohort.current]: z.dict(CohortSpecSchema),
  [CONFIG_NAMESPACE_VOCABULARY.cohort.retired]: z.dict(CohortSpecSchema)
    .description('Deprecated: use "cohorts" instead.')
    .deprecated(),
  strategies: z.dict(StrategySpecSchema),
  disable: CatalogDisableSchema,
}) as unknown as z<AuthoredCatalogLayer<SpecialistSpec>>

export interface MaterializedConfig extends Config {
  readonly configVersion: typeof PUBLISHED_CONFIG_VERSION
  readonly profiles: Record<string, SpecialistSpec>
  readonly resourceRoots: Record<string, string>
  readonly maxResourceBytes: number
  readonly enableStrategies: boolean
  readonly enableDurableRuns: boolean
  readonly durableRunPolicy: Required<DurableRunPolicySpec>
  readonly catalogLayers: []
  readonly teams: Record<string, LegacyCohortSpec>
  readonly strategies: Record<string, LegacyStrategySpec>
}

export interface MaterializedCurrentConfig extends CurrentConfig {
  readonly configVersion: typeof CANONICAL_CONFIG_VERSION
  readonly specialists: Record<string, SpecialistSpec>
  readonly resourceRoots: Record<string, string>
  readonly maxResourceBytes: number
  readonly enableStrategies: boolean
  readonly enableDurableRuns: boolean
  readonly durableRunPolicy: Required<DurableRunPolicySpec>
  readonly catalogLayers: []
  readonly cohorts: Record<string, CohortSpec>
  readonly strategies: Record<string, StrategySpec>
}

export interface MaterializedCurrentConfigResult {
  readonly config: MaterializedCurrentConfig
  readonly diagnostics: readonly ConfigDeprecationDiagnostic[]
}

const DurableRunPolicySchema: z<DurableRunPolicySpec> = z.object({
  maxStartsPerActivation: z.number().step(1).min(1).max(32),
  maxConcurrentTasks: z.number().step(1).min(1).max(16),
})

export const Config = z.object({
  configVersion: z.union([
    z.const(1 as const), z.const(PUBLISHED_CONFIG_VERSION), z.const(CANONICAL_CONFIG_VERSION),
  ]),
  // Hidden from configuration surfaces on purpose: the role is read from the
  // row entry, so a control offering to change it in the stored document would
  // offer a change no row obeys.
  role: z.union(LEGION_ROW_ROLES).default('delegation').hidden(),
  toolName: z.string().min(1).default('legion'),
  [CONFIG_NAMESPACE_VOCABULARY.specialist.current]: z.dict(SpecialistSpecSchema),
  [CONFIG_NAMESPACE_VOCABULARY.specialist.retired]: z.dict(SpecialistSpecSchema)
    .description('Deprecated: use "specialists" instead.')
    .deprecated(),
  defaultSpecialist: z.string().pattern(PROFILE_NAME),
  defaultProfile: z.string().pattern(PROFILE_NAME)
    .description('Deprecated: use "defaultSpecialist" instead.')
    .deprecated(),
  enableRunInBackground: z.boolean().default(true),
  enableStrategies: z.boolean(),
  enableDurableRuns: z.boolean(),
  durableRunPolicy: DurableRunPolicySchema,
  guidance: z.string(),
  resourceRoots: z.dict(z.string().min(1)).default({}),
  maxResourceBytes: z.number().step(1).min(1).max(4 * 1024 * 1024).default(64 * 1024),
  catalogLayers: z.array(CatalogLayerSchema).max(31),
  [CONFIG_NAMESPACE_VOCABULARY.cohort.current]: z.dict(CohortSpecSchema),
  [CONFIG_NAMESPACE_VOCABULARY.cohort.retired]: z.dict(CohortSpecSchema)
    .description('Deprecated: use "cohorts" instead.')
    .deprecated(),
  strategies: z.dict(StrategySpecSchema),
}) as unknown as z<LegionConfig>

export { projectConfigToPublishedV2 }

function materializeCurrentConfigInternal(
  input: unknown,
  diagnostics: ConfigDeprecationDiagnostic[],
): MaterializedCurrentConfig {
  const authored = cloneAuthoredValue(input)
  assertNoNull(authored)
  assertAuthoredConfigVersion(authored)
  const normalized = normalizeConfigNamespaces(authored, diagnostics)
  assertKnownConfigKeys(normalized)
  const parsedDocument = Config(normalized as LegionConfig | null | undefined) as unknown as CurrentConfig
  validateSettingsSection(parsedDocument as LegionConfig)
  const parsedLayers = parsedDocument.catalogLayers ?? []
  const layerIds = new Set(parsedLayers.map(layer => layer.id))
  let deploymentLayerId = 'deployment'
  for (let suffix = 2; layerIds.has(deploymentLayerId); suffix += 1) {
    deploymentLayerId = `deployment-${String(suffix)}`
  }
  const resolved = resolveCatalogLayers([
    ...parsedLayers,
    {
      id: deploymentLayerId,
      specialists: parsedDocument.specialists ?? {},
      cohorts: parsedDocument.cohorts ?? {},
      strategies: parsedDocument.strategies ?? {},
    },
  ])
  const effective: MaterializedCurrentConfig = {
    configVersion: CANONICAL_CONFIG_VERSION,
    toolName: parsedDocument.toolName,
    enableRunInBackground: parsedDocument.enableRunInBackground,
    enableStrategies: parsedDocument.enableStrategies ?? false,
    enableDurableRuns: parsedDocument.enableDurableRuns ?? false,
    durableRunPolicy: {
      maxStartsPerActivation: parsedDocument.durableRunPolicy?.maxStartsPerActivation ?? 16,
      maxConcurrentTasks: parsedDocument.durableRunPolicy?.maxConcurrentTasks ?? 4,
    },
    resourceRoots: { ...parsedDocument.resourceRoots },
    maxResourceBytes: parsedDocument.maxResourceBytes ?? 64 * 1024,
    ...parsedDocument.defaultSpecialist === undefined
      ? {}
      : { defaultSpecialist: parsedDocument.defaultSpecialist },
    ...parsedDocument.guidance === undefined ? {} : { guidance: parsedDocument.guidance },
    specialists: copyNamedEntries(resolved.specialists),
    catalogLayers: [],
    cohorts: copyNamedEntries(resolved.cohorts),
    strategies: copyNamedEntries(resolved.strategies),
  }
  validateCurrentConfig(
    effective,
    diagnostics.some(diagnostic => diagnostic.path === 'config.defaultProfile')
      ? 'defaultProfile'
      : 'defaultSpecialist',
  )
  return deepFreeze(effective)
}

/** Validate and migrate one authored document to the canonical Config v3 model. */
export function materializeCurrentConfigWithDiagnostics(input: unknown): MaterializedCurrentConfigResult {
  const diagnostics: ConfigDeprecationDiagnostic[] = []
  const config = materializeCurrentConfigInternal(input, diagnostics)
  return deepFreeze({ config, diagnostics })
}

export function materializeCurrentConfig(input: unknown): MaterializedCurrentConfig {
  return materializeCurrentConfigWithDiagnostics(input).config
}

/** Published 1.x materialization remains v2 until the 2.0 default switch. */
export function materializeConfigWithDiagnostics(input: unknown): MaterializedConfigResult {
  const current = materializeCurrentConfigWithDiagnostics(input)
  return deepFreeze({
    config: projectConfigToPublishedV2(current.config),
    diagnostics: current.diagnostics,
  })
}

export function materializeConfig(input: unknown): MaterializedConfig {
  return materializeConfigWithDiagnostics(input).config
}

/** Canonical configuration consumed after the authored compatibility boundary. */
export type CompiledConfig = MaterializedCurrentConfig
export type CompiledConfigResult = MaterializedCurrentConfigResult

export function materializeCompiledConfigWithDiagnostics(input: unknown): CompiledConfigResult {
  return materializeCurrentConfigWithDiagnostics(input)
}

export function materializeCompiledConfig(input: unknown): CompiledConfig {
  return materializeCurrentConfig(input)
}

export function exportConfigDocument(input: unknown, target: typeof CANONICAL_CONFIG_VERSION): MaterializedCurrentConfig
export function exportConfigDocument(
  input: unknown,
  target?: 1 | typeof PUBLISHED_CONFIG_VERSION | 'legacy-unversioned',
): Config
export function exportConfigDocument(
  input: unknown,
  target: ConfigExportTarget = PUBLISHED_CONFIG_VERSION,
): Config | MaterializedCurrentConfig {
  if (target !== CANONICAL_CONFIG_VERSION
    && target !== PUBLISHED_CONFIG_VERSION
    && target !== 1
    && target !== 'legacy-unversioned') {
    throw new Error(`dsh-legion: unsupported config export target ${String(target)}`)
  }
  const current = materializeCurrentConfig(input)
  if (target === CANONICAL_CONFIG_VERSION) return deepCopy(current)
  const document = deepCopy(projectConfigToPublishedV2(current))
  if (target === PUBLISHED_CONFIG_VERSION) return document
  if (current.enableStrategies
    || current.enableDurableRuns
    || current.durableRunPolicy.maxStartsPerActivation !== 16
    || current.durableRunPolicy.maxConcurrentTasks !== 4
    || Object.keys(current.cohorts).length > 0
    || Object.keys(current.strategies).length > 0) {
    throw new Error(
      'dsh-legion: config v2 Strategy exposure or Cohorts/Strategies cannot be rolled back to config v1',
    )
  }
  const {
    configVersion: _configVersion,
    catalogLayers: _catalogLayers,
    enableStrategies: _enableStrategies,
    enableDurableRuns: _enableDurableRuns,
    durableRunPolicy: _durableRunPolicy,
    teams: _teams,
    strategies: _strategies,
    ...v1
  } = document
  return target === 1 ? { ...v1, configVersion: 1 } : v1
}

export function exportCurrentConfigDocument(input: unknown): MaterializedCurrentConfig {
  return exportConfigDocument(input, CANONICAL_CONFIG_VERSION)
}

/**
 * Validate the cross-field facts that hold for any Legion row, whatever
 * Profiles it composes.
 *
 * The settings namespace is process-wide while a Profile catalog belongs to one
 * row, so this is exactly the judgement a namespace owner may make about a
 * stored section: a `defaultProfile` naming a Profile is valid for the row that
 * defines it and invalid for the row next to it, and refusing the write on
 * behalf of one catalog would refuse it for every other. Catalog cross-checks
 * therefore stay in {@link validateConfig}, which each row runs against its own
 * effective catalog.
 * @param config - a schema-resolved section or entry.
 */
export function validateSettingsSection(config: LegionConfig): void {
  if (config.durableRunPolicy?.maxConcurrentTasks !== undefined
    && config.durableRunPolicy.maxStartsPerActivation !== undefined
    && config.durableRunPolicy.maxConcurrentTasks > config.durableRunPolicy.maxStartsPerActivation) {
    throw new Error(
      'dsh-legion: durableRunPolicy.maxConcurrentTasks cannot exceed maxStartsPerActivation',
    )
  }
  if (config.toolName.trim().length === 0) {
    throw new Error('dsh-legion: toolName must not be blank')
  }

  for (const [name, root] of Object.entries(config.resourceRoots ?? {})) {
    if (!SPECIALIST_NAME.test(name)) {
      throw new Error(`dsh-legion: resource root name "${name}" must match ${String(SPECIALIST_NAME)}`)
    }
    if (root.trim().length === 0) throw new Error(`dsh-legion: resource root "${name}" must not be blank`)
    assertPortableRelativePath(root, `resource root "${name}"`)
  }
}

/** Validate a published v2 Config through the canonical compatibility boundary. */
export function validateConfig(config: Config): void {
  materializeCurrentConfig(config)
}
