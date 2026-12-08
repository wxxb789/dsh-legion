import type { CompiledSpecialistCatalog } from './compiler.ts'
import { deepFreeze, plainRecord, sha256Digest } from './internal/value.ts'
import type {
  ArtifactContract,
  StairStepPolicySpec,
  StrategyLimits,
} from './orchestration-contract.ts'
import {
  StrategyGenerationId,
  StrategyPlanDigest,
  type ArtifactName as ArtifactNameType,
  type CohortName as CohortNameType,
  type MemberSlotName as MemberSlotNameType,
  type SpecialistName,
  type StrategyGenerationId as StrategyGenerationIdType,
  type StrategyName as StrategyNameType,
  type StrategyPlanDigest as StrategyPlanDigestType,
} from './identity.ts'
import {
  compiledCohort,
  compileStrategyTemplate,
  pushOrchestrationDiagnostic,
  serializeLegacyPrimitives,
} from './orchestration-template.ts'

export type OrchestrationDiagnosticCode =
  | 'TEAM_EMPTY'
  | 'TEAM_PROFILE_UNKNOWN'
  | 'TEAM_PROFILE_INACTIVE'
  | 'TEAM_SLOT_MIN_EXCEEDS_MAX'
  | 'TEAM_MEMBER_LIMIT_EXCEEDED'
  | 'TEAM_CONCURRENCY_LIMIT_EXCEEDED'
  | 'STRATEGY_TEAM_UNKNOWN'
  | 'STRATEGY_STAGE_DUPLICATE'
  | 'STRATEGY_STAGE_DEPENDENCY_DUPLICATE'
  | 'STRATEGY_STAGE_DEPENDENCY_UNKNOWN'
  | 'STRATEGY_STAGE_DEPENDENCY_SELF'
  | 'STRATEGY_STAGE_DEPENDENCY_CYCLE'
  | 'STRATEGY_ADVANCEMENT_MEMBER_UNKNOWN'
  | 'STRATEGY_ADVANCEMENT_LIMIT_INVALID'
  | 'STRATEGY_ADVANCEMENT_PAUSE_DUPLICATE'
  | 'STRATEGY_MEMBER_UNKNOWN'
  | 'STRATEGY_MEMBER_CARDINALITY_UNSATISFIED'
  | 'STRATEGY_ARTIFACT_UNKNOWN'
  | 'STRATEGY_ARTIFACT_FORWARD_REFERENCE'
  | 'STRATEGY_ARTIFACT_DUPLICATE'
  | 'STRATEGY_ARTIFACT_CONTRACT_MISMATCH'
  | 'STRATEGY_OBJECTIVE_INVALID'
  | 'STRATEGY_ARTIFACT_AVAILABILITY_MISMATCH'
  | 'STRATEGY_PROFILE_RESULT_MISMATCH'
  | 'STRATEGY_CONTINUABLE_ARTIFACT_UNSUPPORTED'
  | 'STRATEGY_COMPLETION_UNKNOWN_ARTIFACT'
  | 'STRATEGY_COMPLETION_CONTRACT_MISMATCH'
  | 'STRATEGY_AGENT_LIMIT_EXCEEDED'
  | 'STRATEGY_CONCURRENCY_LIMIT_EXCEEDED'
  | 'STRATEGY_UNUSED_ARTIFACT'
  | 'STRATEGY_PARTIAL_POLICY_UNUSED'
  | 'STRATEGY_PARTIAL_POLICY_CONFLICT'
  | 'STRATEGY_LIMIT_WIDENING'
  | 'STRATEGY_LIMIT_UNSATISFIABLE'
  | 'STRATEGY_REQUEST_INVALID'
  | 'STRATEGY_UNKNOWN'

export interface OrchestrationDiagnostic {
  readonly code: OrchestrationDiagnosticCode
  readonly severity: 'warning' | 'error'
  readonly message: string
  readonly team?: string
  readonly strategy?: string
  readonly stage?: string
}

export interface CompiledMemberSlot {
  readonly name: MemberSlotNameType
  readonly specialist: SpecialistName
  readonly minParticipants: number
  readonly maxParticipants: number
  readonly tags: readonly string[]
  readonly active: boolean
}

export interface CompiledCohort {
  readonly name: CohortNameType
  readonly description: string
  readonly members: Readonly<Record<string, CompiledMemberSlot>>
  readonly maxMembers: number
  readonly maxConcurrentMembers: number
}
/** @deprecated Use CompiledCohort. */
export type CompiledTeam = CompiledCohort

export type ArtifactAvailability = 'required' | 'degraded' | 'optional'

export interface CompiledArtifact {
  readonly name: ArtifactNameType
  readonly contract: ArtifactContract
  readonly collection: boolean
  readonly availability: ArtifactAvailability
  readonly producer?: string
}

/** Non-enumerable compatibility read used only by the frozen durable V1 adapter. */
interface DurablePrimitiveV1Compatibility {
  readonly profile: SpecialistName
}

interface PrimitiveBase extends DurablePrimitiveV1Compatibility {
  readonly stage: string
  readonly member: MemberSlotNameType
  readonly specialist: SpecialistName
  readonly inputs: readonly ArtifactNameType[]
  readonly output: CompiledArtifact
  readonly prompt: string
  readonly after: readonly string[]
}

export interface DelegatePrimitive extends PrimitiveBase {
  readonly kind: 'dsh-delegate'
  readonly mode: 'foreground' | 'continuable'
}

export interface FanoutPrimitive extends PrimitiveBase {
  readonly kind: 'dsh-subagent-fanout'
  readonly count: number
  readonly minSuccess: number
  readonly allowDegraded: boolean
}

export type DshPrimitive = DelegatePrimitive | FanoutPrimitive

export interface CompiledStrategyTemplate {
  readonly name: StrategyNameType
  readonly description: string
  readonly cohort: CohortNameType
  readonly primitives: readonly DshPrimitive[]
  readonly artifacts: Readonly<Record<string, CompiledArtifact>>
  readonly completion: {
    readonly artifact: ArtifactNameType
    readonly contract: ArtifactContract
  }
  readonly advancement?: Readonly<Required<StairStepPolicySpec>>
  readonly limits: Readonly<StrategyLimits>
  readonly memberFailure: 'fail' | 'allow-partial'
  readonly active: boolean
}

export class OrchestrationCompileError extends Error {
  readonly diagnostics: readonly OrchestrationDiagnostic[]

  constructor(diagnostics: readonly OrchestrationDiagnostic[]) {
    super(
      'dsh-legion: invalid orchestration catalog: '
      + diagnostics.filter(item => item.severity === 'error').map(item => `${item.code}: ${item.message}`).join('; '),
    )
    this.name = 'OrchestrationCompileError'
    this.diagnostics = diagnostics.map(item => ({ ...item }))
  }
}

export interface CompiledOrchestrationCatalog {
  readonly cohorts: Readonly<Record<string, CompiledCohort>>
  readonly strategies: Readonly<Record<string, CompiledStrategyTemplate>>
  readonly diagnostics: readonly OrchestrationDiagnostic[]
  readonly digest: `sha256:${string}`
  readonly generationId: StrategyGenerationIdType
  readonly specialistPolicyDigest: string
  readonly specialistCatalogDigest: string
}

export interface StrategyCompileRequest {
  readonly strategy: string
  readonly objective: string
  readonly limits?: Partial<StrategyLimits>
}

declare const compiledStrategyPlanBrand: unique symbol
const compiledStrategyPlansKey = Symbol.for('dsh-legion.compiled-strategy-plans.v1')
const globalRegistry = globalThis as unknown as Record<PropertyKey, unknown>
const existingCompiledStrategyPlans = globalRegistry[compiledStrategyPlansKey]
const compiledStrategyPlans = existingCompiledStrategyPlans instanceof WeakSet
  ? existingCompiledStrategyPlans as WeakSet<object>
  : new WeakSet<object>()
globalRegistry[compiledStrategyPlansKey] = compiledStrategyPlans

/** Non-enumerable compatibility read used only by the frozen durable V1 adapter. */
interface DurablePlanV1Compatibility {
  readonly team: CohortNameType
}

export interface CompiledStrategyPlan extends DurablePlanV1Compatibility {
  readonly [compiledStrategyPlanBrand]: true
  readonly kind: 'compiled-strategy-plan'
  readonly strategy: StrategyNameType
  readonly cohort: CohortNameType
  readonly objective: string
  readonly objectiveDigest: `sha256:${string}`
  readonly generationId: StrategyGenerationIdType
  readonly planDigest: StrategyPlanDigestType
  readonly primitives: readonly DshPrimitive[]
  readonly artifacts: Readonly<Record<string, CompiledArtifact>>
  readonly completion: CompiledStrategyTemplate['completion']
  readonly advancement?: CompiledStrategyTemplate['advancement']
  readonly limits: Readonly<StrategyLimits>
  readonly memberFailure: 'fail' | 'allow-partial'
}

export type StrategyCompileResult =
  | {
      readonly ok: true
      readonly plan: CompiledStrategyPlan
      readonly diagnostics: readonly OrchestrationDiagnostic[]
    }
  | {
      readonly ok: false
      readonly diagnostics: readonly OrchestrationDiagnostic[]
    }

export function assertOrchestrationCatalogUsable(catalog: CompiledOrchestrationCatalog): void {
  const errors = catalog.diagnostics.filter(item => item.severity === 'error')
  if (errors.length > 0) throw new OrchestrationCompileError(errors)
}

/** Compile layered Cohort/Strategy data against one already-compiled Specialist catalog. */
export function compileOrchestrationCatalog(
  profiles: CompiledSpecialistCatalog,
): CompiledOrchestrationCatalog {
  const diagnostics: OrchestrationDiagnostic[] = []
  const cohorts: Record<string, CompiledCohort> = {}
  for (const name of Object.keys(profiles.cohorts).sort()) {
    const team = compiledCohort(name, profiles.cohorts[name]!, profiles, diagnostics)
    if (team !== undefined) cohorts[name] = team
  }
  const strategies: Record<string, CompiledStrategyTemplate> = {}
  for (const name of Object.keys(profiles.strategies).sort()) {
    const spec = profiles.strategies[name]!
    const strategy = compileStrategyTemplate(name, spec, cohorts[spec.cohort], profiles, diagnostics)
    if (strategy !== undefined) strategies[name] = strategy
  }
  const identity = {
    version: 1,
    kind: 'legion-orchestration-catalog',
    profilePolicyDigest: profiles.policyDigest,
    profileCatalogDigest: profiles.catalogDigest,
    teams: cohorts,
    strategies,
  }
  const catalogDigest = sha256Digest(identity)
  return deepFreeze({
    cohorts,
    strategies,
    diagnostics,
    digest: catalogDigest,
    generationId: StrategyGenerationId(catalogDigest),
    specialistPolicyDigest: profiles.policyDigest,
    specialistCatalogDigest: profiles.catalogDigest,
  })
}

function narrowedLimits(
  authored: StrategyLimits,
  requested: Partial<StrategyLimits> | undefined,
  diagnostics: OrchestrationDiagnostic[],
  strategy: string,
): StrategyLimits | undefined {
  if (requested === undefined) return { ...authored }
  const result = { ...authored }
  const allowed = new Set<keyof StrategyLimits>([
    'maxAgents', 'maxConcurrent', 'deadlineMs', 'maxOutputBytes',
  ])
  const unknown = Object.keys(requested).filter(key => !allowed.has(key as keyof StrategyLimits))
  if (unknown.length > 0) {
    pushOrchestrationDiagnostic(
      diagnostics,
      'STRATEGY_REQUEST_INVALID',
      'error',
      `strategy "${strategy}" invocation limits contain unknown field(s): ${unknown.sort().join(', ')}`,
      { strategy },
    )
    return undefined
  }
  for (const key of Object.keys(requested) as Array<keyof StrategyLimits>) {
    const value = requested[key]
    if (value === undefined) continue
    if (!Number.isSafeInteger(value) || value < 1 || value > authored[key]) {
      pushOrchestrationDiagnostic(
        diagnostics,
        'STRATEGY_LIMIT_WIDENING',
        'error',
        `strategy "${strategy}" invocation limit "${key}" must narrow the catalog limit`,
        { strategy },
      )
      return undefined
    }
    result[key] = value
  }
  return result
}

export function renderOrchestrationGuidance(catalog: CompiledOrchestrationCatalog): string {
  const strategies = Object.values(catalog.strategies)
    .filter(strategy => strategy.active)
    .sort((left, right) => String(left.name).localeCompare(String(right.name)))
  if (strategies.length === 0) return ''
  return [
    'Configured bounded Cohort Strategies (use the strategy argument instead of specialist):',
    ...strategies.map(strategy =>
      `- \`${strategy.name}\`: ${strategy.description} `
      + `(cohort: ${strategy.cohort}; max agents: ${String(strategy.limits.maxAgents)}; foreground)`),
    'Strategy calls are foreground and return completed, degraded, cancelled, or failed outcomes.',
  ].join('\n')
}

export function assertCompiledStrategyPlan(plan: CompiledStrategyPlan): void {
  if (typeof plan !== 'object'
    || plan === null
    || !compiledStrategyPlans.has(plan)) {
    throw new Error('dsh-legion: Strategy Plan was not produced by this compiler generation')
  }
  const objectiveDigest = sha256Digest({ version: 1, kind: 'legion-objective', objective: plan.objective })
  const identity = {
    version: 1,
    kind: 'legion-strategy-plan',
    generationId: plan.generationId,
    strategy: plan.strategy,
    team: plan.cohort,
    objectiveDigest,
    primitives: serializeLegacyPrimitives(plan.primitives),
    artifacts: plan.artifacts,
    completion: plan.completion,
    ...plan.advancement === undefined ? {} : { advancement: plan.advancement },
    limits: plan.limits,
    memberFailure: plan.memberFailure,
  }
  if (plan.objectiveDigest !== objectiveDigest
    || StrategyPlanDigest(sha256Digest(identity)) !== plan.planDigest) {
    throw new Error('dsh-legion: compiled Strategy Plan digest does not match its policy')
  }
}

/** Bind one objective and optional narrowing limits to a compiled Strategy template. */
export function compileStrategy(
  catalog: CompiledOrchestrationCatalog,
  input: unknown,
): StrategyCompileResult {
  const diagnostics: OrchestrationDiagnostic[] = []
  const source = plainRecord(input)
  if (source === undefined) {
    pushOrchestrationDiagnostic(diagnostics, 'STRATEGY_REQUEST_INVALID', 'error', 'strategy request must be a plain object')
    return deepFreeze({ ok: false, diagnostics })
  }
  const unknown = Object.keys(source).filter(key => !['strategy', 'objective', 'limits'].includes(key))
  if (unknown.length > 0
    || typeof source.strategy !== 'string'
    || typeof source.objective !== 'string'
    || source.limits !== undefined && plainRecord(source.limits) === undefined) {
    pushOrchestrationDiagnostic(diagnostics, 'STRATEGY_REQUEST_INVALID', 'error', 'strategy request has invalid or unknown fields')
    return deepFreeze({ ok: false, diagnostics })
  }
  const request: StrategyCompileRequest = {
    strategy: source.strategy,
    objective: source.objective,
    ...source.limits === undefined ? {} : { limits: source.limits as Partial<StrategyLimits> },
  }
  const strategy = catalog.strategies[request.strategy]
  if (strategy === undefined) {
    pushOrchestrationDiagnostic(
      diagnostics,
      'STRATEGY_UNKNOWN',
      'error',
      `unknown or invalid strategy "${request.strategy}"`,
      { strategy: request.strategy },
    )
    return deepFreeze({ ok: false, diagnostics })
  }
  if (!strategy.active) {
    pushOrchestrationDiagnostic(
      diagnostics,
      'TEAM_PROFILE_INACTIVE',
      'error',
      `Strategy "${request.strategy}" currently requires an inactive Specialist`,
      { strategy: request.strategy },
    )
    return deepFreeze({ ok: false, diagnostics })
  }
  const objective = request.objective.trim()
  if (objective.length === 0 || objective.length > 100_000) {
    pushOrchestrationDiagnostic(
      diagnostics,
      'STRATEGY_OBJECTIVE_INVALID',
      'error',
      'strategy objective must be a non-empty bounded string',
      { strategy: request.strategy },
    )
    return deepFreeze({ ok: false, diagnostics })
  }
  const limits = narrowedLimits(strategy.limits, request.limits, diagnostics, request.strategy)
  if (limits === undefined) return deepFreeze({ ok: false, diagnostics })
  const requiredAgents = strategy.primitives.reduce(
    (total, primitive) => total + (primitive.kind === 'dsh-subagent-fanout' ? primitive.count : 1),
    0,
  )
  const requiredConcurrent = strategy.primitives.reduce(
    (largest, primitive) => Math.max(
      largest,
      primitive.kind === 'dsh-subagent-fanout' ? primitive.count : 1,
    ),
    1,
  )
  if (limits.maxAgents < requiredAgents
    || limits.maxConcurrent < requiredConcurrent) {
    pushOrchestrationDiagnostic(
      diagnostics,
      'STRATEGY_LIMIT_UNSATISFIABLE',
      'error',
      `strategy "${request.strategy}" invocation limits cannot execute the compiled primitive graph`,
      { strategy: request.strategy },
    )
    return deepFreeze({ ok: false, diagnostics })
  }
  const objectiveDigest = sha256Digest({ version: 1, kind: 'legion-objective', objective })
  const planIdentity = {
    version: 1,
    kind: 'legion-strategy-plan',
    generationId: catalog.generationId,
    strategy: strategy.name,
    team: strategy.cohort,
    objectiveDigest,
    primitives: serializeLegacyPrimitives(strategy.primitives),
    artifacts: strategy.artifacts,
    completion: strategy.completion,
    ...strategy.advancement === undefined ? {} : { advancement: strategy.advancement },
    limits,
    memberFailure: strategy.memberFailure,
  }
  const plan = {
    kind: 'compiled-strategy-plan',
    strategy: strategy.name,
    cohort: strategy.cohort,
    objective,
    objectiveDigest,
    generationId: catalog.generationId,
    planDigest: StrategyPlanDigest(sha256Digest(planIdentity)),
    primitives: strategy.primitives,
    artifacts: strategy.artifacts,
    completion: strategy.completion,
    ...strategy.advancement === undefined ? {} : { advancement: strategy.advancement },
    limits,
    memberFailure: strategy.memberFailure,
  } as unknown as CompiledStrategyPlan
  Object.defineProperty(plan, 'team', {
    value: strategy.cohort,
    enumerable: false,
    configurable: false,
    writable: false,
  })
  compiledStrategyPlans.add(plan)
  deepFreeze(plan)
  return deepFreeze({ ok: true, plan, diagnostics })
}
