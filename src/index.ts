import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-system-prompt'
import {
  Config,
  materializeConfig,
  materializeCompiledConfigWithDiagnostics,
  validateSettingsSection,
  type LegionConfig,
  type CompiledConfig,
} from './config.ts'
import { registerLegionRunProjection, type HostProjectionContext } from './durable-run/projection.ts'
import {
  detectDurableCapabilities,
  type DurableCapabilityContext,
} from './durable-run/capabilities.ts'
import {
  assertCatalogUsable,
  compileSpecialistCatalog,
  type RuntimeSnapshot,
} from './compiler.ts'
import { createCoordinatorCatalog, renderCoordinatorGuidance } from './prompt.ts'
import {
  assertOrchestrationCatalogUsable,
  compileOrchestrationCatalog,
  renderOrchestrationGuidance,
} from './orchestration.ts'
import {
  createStrategyExecutionSnapshot,
  type StrategyExecutionSnapshot,
} from './execution.ts'
import { EMPTY_RESOURCE_SNAPSHOT, loadSpecialistResources, type ResourceSnapshot } from './resources.ts'
import { createSerializedRepublication } from './internal/republication.ts'
import { createToolDefinition, delegatingToolDefinition } from './delegation-tool.ts'
import {
  LEGION_SETTINGS_NAMESPACE,
  detectSettingsCapabilities,
  installSettingsSection,
  registerSettingsNamespace,
  type SettingsCapabilitySnapshot,
  type SettingsDiagnosticCode,
  type SettingsHostContext,
} from './settings.ts'

export {
  CANONICAL_CONFIG_VERSION,
  CURRENT_CONFIG_VERSION,
  Config,
  LegionProfileSchema,
  SpecialistSpecSchema,
  SPECIALIST_NAME,
  PROFILE_NAME,
  RESULT_CONTRACTS,
  exportConfigDocument,
  exportCurrentConfigDocument,
  materializeConfig,
  materializeConfigWithDiagnostics,
  materializeCurrentConfig,
  materializeCurrentConfigWithDiagnostics,
  validateConfig,
} from './config.ts'
export type {
  CompiledConfig,
  CompiledConfigResult,
  ConfigDeprecationDiagnostic,
  CurrentConfig,
  LegionConfig,
  LegionProfile,
  ConfigExportTarget,
  ConfigVersion,
  DurableRunPolicySpec,
  MaterializedConfig,
  MaterializedConfigResult,
  MaterializedCurrentConfig,
  MaterializedCurrentConfigResult,
  PromptFileReference,
  ResultContract,
  RouteCandidate,
  RouteConstraints,
  SpecialistSpec,
} from './config.ts'
export {
  CatalogCompileError,
  DelegationPlanError,
  ERROR_DIAGNOSTIC_CODES,
  WARNING_DIAGNOSTIC_CODES,
  assertCatalogUsable,
  compileCatalog,
  compileDelegationPlan,
  compileSpecialistCatalog,
} from './compiler.ts'
export type {
  CompiledCatalog,
  CompiledSpecialistCatalog,
  DelegationInvocation,
  DelegationPlan,
  Diagnostic,
  DiagnosticCode,
  DiagnosticSeverity,
  EffectiveProfile,
  EffectiveSpecialist,
  ErrorDiagnostic,
  ErrorDiagnosticCode,
  ProviderFacts,
  RuntimeSnapshot,
  SpecialistDiagnostic,
  SpecialistDiagnosticCode,
  SpecialistDiagnosticSeverity,
  SpecialistErrorDiagnostic,
  WarningDiagnosticCode,
} from './compiler.ts'
export {
  FINDINGS_V1_SCHEMA,
  REVIEW_V1_SCHEMA,
  materializeStructuredResult,
  outputSchemaFor,
} from './result-contract.ts'
export {
  EMPTY_RESOURCE_SNAPSHOT,
  SpecialistResourceError,
  ProfileResourceError,
  assertResourceSnapshot,
  createResourceSnapshot,
  loadProfileResources,
  loadSpecialistResources,
  promptContentDigest,
  renderPromptFragments,
} from './resources.ts'
export type {
  LoadedPromptFragment,
  ResourceErrorCode,
  ResourceLoadOptions,
  ResourceSnapshot,
} from './resources.ts'
export {
  RoutePlanError,
  applyRoutePlan,
  compileRoutePlan,
  materializeModelFactsObservations,
  observeModelRoutes,
} from './route.ts'
export type {
  EffectiveOutputBudget,
  ExactModelFact,
  MetadataUnknownCause,
  ModelFactsObservations,
  RouteDecision,
  RouteEvidence,
  RoutePlan,
  RouteRejectCode,
  RouteUnknownCode,
  RoutableProfile,
  RoutableSpecialist,
  SelectedRoutePlan,
  UnroutableRoutePlan,
} from './route.ts'
export {
  CatalogDigest,
  PolicyDigest,
  ProfileName,
  SpecialistName,
  ResourceDigest,
  RoutePlanDigest,
  ArtifactName,
  MemberSlotName,
  StrategyGenerationId,
  StrategyName,
  StrategyPlanDigest,
  CohortName,
  CohortRunId,
  TeamName,
  TeamRunId,
} from './identity.ts'
export {
  EXPLAIN_VIEW_V1_SCHEMA,
  assertExplainViewV1,
  compileExplainView,
  explainCatalog,
  materializeExplainViewV1,
  renderExplainHuman,
} from './explain.ts'
export type {
  ExplainOptions,
  ExplainStatus,
  ExplainSummary,
  ExplainViewV1,
  ProfileExplainView,
  ProviderSnapshotSource,
  RenderExplainOptions,
} from './explain.ts'
export {
  ARTIFACT_CONTRACTS,
  ORCHESTRATION_NAME,
  STAIR_STEP_PAUSE_REASONS,
  STRATEGY_LIMIT_FIELDS,
  STRATEGY_STAGE_KINDS,
  StairStepPolicySpecSchema,
  StrategySpecSchema,
  CohortSpecSchema,
  TeamSpecSchema,
  defineStrategy,
  defineStrategyFor,
  defineCohort,
  defineTeam,
} from './orchestration-contract.ts'
export type {
  ArtifactContract,
  ArtifactInputRef,
  ArtifactOutputSpec,
  CatalogDisableSpec,
  CatalogLayer,
  CohortLimits,
  CohortSpec,
  DefinedCohort,
  DefinedTeam,
  DelegateStageSpec,
  FanoutStageSpec,
  MemberSlotSpec,
  StairStepPauseReason,
  StairStepPolicySpec,
  StrategyLimits,
  StrategySpec,
  StrategyStageSpec,
  SynthesizeStageSpec,
  TeamLimits,
  TeamSpec,
} from './orchestration-contract.ts'
export {
  OrchestrationCompileError,
  assertCompiledStrategyPlan,
  assertOrchestrationCatalogUsable,
  compileOrchestrationCatalog,
  compileStrategy,
  renderOrchestrationGuidance,
} from './orchestration.ts'
export type {
  ArtifactAvailability,
  CompiledArtifact,
  CompiledMemberSlot,
  CompiledOrchestrationCatalog,
  CompiledStrategyPlan,
  CompiledStrategyTemplate,
  CompiledCohort,
  CompiledTeam,
  DelegatePrimitive,
  DshPrimitive,
  FanoutPrimitive,
  OrchestrationDiagnostic,
  OrchestrationDiagnosticCode,
  StrategyCompileRequest,
  StrategyCompileResult,
} from './orchestration.ts'
export { DEFAULT_CATALOG_LAYER } from './default-catalog.ts'
export {
  ACP_AGENT_CATALOG,
  ACP_CATALOG_LAYER_ID,
  ACP_ENTRYPOINT_PROVENANCE,
  ACP_PROVIDER_PLUGIN,
  AcpCatalogError,
  acpMountRows,
  acpSpecialist,
  acpSpecialistCatalogLayer,
  assertAcpSpecialistCompatible,
  defineAcpAgent,
  renderAcpFragment,
} from './acp-catalog.ts'
/** @deprecated Use acpSpecialistCatalogLayer. */
export { acpCatalogLayer } from './acp-catalog.ts'
/** @deprecated Use acpSpecialist. */
export { acpProfile } from './acp-catalog.ts'
/** @deprecated Use assertAcpSpecialistCompatible. */
export { assertAcpProfileCompatible } from './acp-catalog.ts'
export type {
  AcpAgentSpec,
  AcpCatalogOptions,
  AcpSpecialistCatalogLayer,
  AcpEntrypointProvenance,
  AcpMountRow,
} from './acp-catalog.ts'
export {
  LEGION_SETTINGS_NAMESPACE,
  LEGION_SETTINGS_SERVICE_KEY,
  SETTINGS_DIAGNOSTIC_CODES,
  detectSettingsCapabilities,
  installSettingsSection,
} from './settings.ts'
export type {
  SettingsCapabilitySnapshot,
  SettingsDiagnosticCode,
  SettingsHostContext,
  SettingsProviderLike,
  SettingsRegisterOptionsLike,
  SettingsScopeLike,
  SettingsSectionHooks,
} from './settings.ts'
export {
  COHORT_RUN_OUTCOMES,
  TEAM_RUN_OUTCOMES,
  createStrategyExecutionSnapshot,
  executeStrategyPlan,
} from './execution.ts'
export type {
  CohortRunOutcome,
  MaterializedStrategyArtifact,
  StrategyExecutionSnapshot,
  StrategyMemberFailure,
  TeamRunOutcome,
} from './execution.ts'

export * from './durable-run/contract.ts'
export * from './durable-run/context.ts'
export * from './durable-run/mailbox.ts'
export * from './durable-run/plan-delta.ts'
export * from './durable-run/continuation.ts'
export * from './durable-run/stair-step.ts'
export * from './durable-run/environment.ts'
export * from './durable-run/attempt-binding.ts'
export * from './durable-run/dispatch.ts'
export * from './durable-run/admission.ts'
export * from './durable-run/reducer.ts'
export * from './durable-run/metrics.ts'
export * from './durable-run/events.ts'
export * from './durable-run/invariant.ts'
export * from './durable-run/projection.ts'
export * from './durable-run/replay.ts'
export {
  compileStaticPlanGraph,
  deriveReadyFrontier,
  deriveTaskReadiness,
  evolvePlanGraph,
  materializePlanGraph,
} from './durable-run/graph.ts'
export type {
  FrontierArtifact,
  FrontierTaskState,
  InvokeTaskSpec,
  PlanEdge,
  PlanEdgeReason,
  PlanGraph,
  TaskArtifactInput,
  TaskArtifactOutput,
  TaskBlockedReason,
  TaskReadiness,
  TaskSpec,
  TaskWaitingReason,
} from './durable-run/graph.ts'
export * from './durable-run/controller.ts'
export * from './durable-run/host.ts'
export * from './durable-run/capabilities.ts'
export * from './durable-run/lease.ts'
export * from './durable-run/recovery.ts'
export * from './durable-run/result-acceptance.ts'
export * from './durable-run/run-control.ts'

export const name = 'dsh-legion'

/**
 * Services a delegation row waits for.
 *
 * They are declared on the delegation half rather than on the package,
 * because a settings row publishes no tool, no prompt section, and starts no
 * child: made a package-level dependency, the Host-plane row would sit PENDING
 * on a composition that serves settings without one of them, and the only
 * symptom would be a card that never appears.
 */
export const DELEGATION_INJECT = Object.freeze([
  'tools',
  'subagents',
  'systemPrompt',
] as const)

function runtimeSnapshot(ctx: Context, config: CompiledConfig): RuntimeSnapshot {
  const providers = Object.fromEntries(
    [...new Set(Object.values(config.specialists).map(profile => profile.subagentProvider))]
      .sort()
      .flatMap((name) => {
        const provider = ctx.subagents.getProvider(name)
        return provider === undefined
          ? []
          : [[name, {
              capabilities: { ...provider.capabilities },
              continuable: provider.prepareContinuable !== undefined,
            }]]
      }),
  )
  return {
    providers,
    llmProviders: ctx.get('llm')?.listProviders().map(provider => provider.id).sort() ?? [],
  }
}

function profileResourceBase(ctx: Context, config: CompiledConfig): string | undefined {
  const hasReferences = Object.values(config.specialists).some(profile => (profile.promptFiles?.length ?? 0) > 0)
  if (!hasReferences) return undefined
  if (ctx.baseUrl === undefined) {
    throw new Error('dsh-legion: prompt file references require a file-based plugin context')
  }
  const url = new URL('.', ctx.baseUrl)
  if (url.protocol !== 'file:') {
    throw new Error('dsh-legion: prompt file references require a file: plugin base URL')
  }
  return fileURLToPath(url)
}

/**
 * One fully materialized configuration input to a published Tool generation.
 * Config and prompt-fragment resources move together because a Specialist's
 * fragments are named by the same document that names the Specialist: publishing
 * one without the other would show a catalog whose prompts belong to a
 * different revision.
 */
interface ConfigGeneration {
  readonly config: CompiledConfig
  readonly resources: ResourceSnapshot
}

/**
 * Serve the Legion settings namespace for the lifetime of this composition and
 * contribute nothing else.
 *
 * A settings namespace is process-wide, but a Specialist catalog belongs to the
 * row that composed it, so this row registers the namespace and publishes no
 * tool, no prompt section, no projection, and no service. Mounting it from the
 * Host composition is what keeps the configuration surface offering Legion
 * between sessions: registration is an effect on the registering fiber, so the
 * same namespace registered from an Agent Preset is served exactly while a
 * session using that preset is alive.
 * @param ctx - the settings row plugin context.
 * @param config - the row entry, layered under the stored user section.
 */
async function applySettingsRow(ctx: Context, config: LegionConfig): Promise<void> {
  const declared = Object.keys(config.profiles ?? {}).length
    + Object.keys(config.specialists ?? {}).length
    + Object.keys(config.teams ?? {}).length
    + Object.keys(config.cohorts ?? {}).length
    + Object.keys(config.strategies ?? {}).length
  if (declared > 0) {
    // Catalog data on this row would be silently unreachable, which is exactly
    // the kind of quiet misconfiguration a coordinator must not keep to itself.
    ctx.logger.warn(
      'dsh-legion: a role: settings row publishes no delegation surface, so the '
      + `${String(declared)} Specialist, Cohort, and Strategy entries it declares are ignored; `
      + 'move them to the delegation row that publishes the tool',
    )
  }
  // Attached unconditionally, awaited only when a provider is already there.
  // The attach is an injected scope, so a provider composed after this row —
  // Host rows activate on service availability, not in file order — still
  // reaches it; awaiting that wait instead would leave the row PENDING for the
  // whole life of a deployment that composes no settings provider at all.
  const attached = registerSettingsNamespace(
    ctx as unknown as SettingsHostContext,
    LEGION_SETTINGS_NAMESPACE,
    Config,
    config,
    {
      // Only the facts that hold for any catalog: this row owns a namespace
      // several rows read, and each of those judges its own cross-references.
      validate: (value) => { validateSettingsSection(value) },
      onError: (error) => {
        ctx.logger.warn(
          `dsh-legion: ${'LEGION_SETTINGS_REGISTRATION_REJECTED' satisfies SettingsDiagnosticCode}`
          + ': the settings namespace is not served by this row',
        )
        ctx.logger.warn(error)
      },
    },
  )
  if (detectSettingsCapabilities(ctx as unknown as SettingsHostContext).liveReconfiguration) {
    await attached
  }
}

/**
 * The delegation half, as its own plugin so it can declare the services it
 * actually uses. Mounted by {@link apply} for every row that is not a settings
 * row; the child fiber derives from the row context, so its tool and prompt
 * section land in the same layer and unwind with the row.
 */
const delegationRow = {
  name: `${name}:delegation`,
  inject: [...DELEGATION_INJECT],
  apply: applyDelegationRow,
}

export async function apply(ctx: Context, config: LegionConfig): Promise<void> {
  if (config.role === 'settings') return applySettingsRow(ctx, config)
  await ctx.plugin(delegationRow, config)
}

async function applyDelegationRow(ctx: Context, config: LegionConfig): Promise<void> {
  registerLegionRunProjection(ctx as unknown as HostProjectionContext)
  const durableCapabilities = detectDurableCapabilities(
    ctx as unknown as DurableCapabilityContext,
  )
  const settingsCapabilities: SettingsCapabilitySnapshot = detectSettingsCapabilities(
    ctx as unknown as SettingsHostContext,
  )

  // The composition entry is the authoritative source until a settings service
  // attaches, and becomes authoritative again the moment one detaches.
  let configSource: () => LegionConfig = () => config
  let warnedDurableGap = false
  // These guards are read by `republish`, which the settings attach can call
  // before the publication state below exists, so they are bound first.
  let requestRepublication: (() => Promise<void>) | undefined
  let prepublishPending = false
  // Republication is armed only once the first generation is published: the
  // initial materialization already reads through the attached settings scope,
  // so an attach-time notification has nothing left to re-derive.
  let published = false
  let stopped = false

  const materializeGeneration = async (authored: LegionConfig): Promise<ConfigGeneration> => {
    const materialized = materializeCompiledConfigWithDiagnostics(authored)
    for (const diagnostic of materialized.diagnostics) {
      ctx.logger.warn(`${diagnostic.code}: ${diagnostic.message}`)
    }
    const resolved = materialized.config
    const resourceBase = profileResourceBase(ctx, resolved)
    const resources: ResourceSnapshot = resourceBase === undefined
      ? EMPTY_RESOURCE_SNAPSHOT
      : await loadSpecialistResources(authored, { baseDirectory: resourceBase })
    return { config: resolved, resources }
  }

  // Legion is a development coordinator, and PTC mode is what makes coordination
  // efficient: one program starts several delegations together and reduces their
  // results without a model round trip per child. The TypeScript runtime that
  // mode needs is host-plane — a preset can select the presentation but cannot
  // supply the runtime — so when a deployment composes none, the actionable fact
  // is which package to add, not that Legion is broken. Legion keeps working in
  // the native presentation; this is a notice, never a refusal.
  //
  // Read-only probe, never an `inject`: taking the runtime as a dependency would
  // make the Legion row itself unmountable exactly on the deployments this notice
  // exists to help. Probed once at activation, after the Host bundle has booted.
  const announceCodeRuntimeGap = (): void => {
    if (ctx.get?.('codeRuntime') !== undefined) return
    ctx.logger.warn(
      'dsh-legion: no ctx.codeRuntime in this deployment, so delegation runs in the native '
      + 'tool presentation. Install @deepseek-ai/dsh-code-runtime-worker-thread and add '
      + "'- id: code-runtime' / \"name: '@deepseek-ai/dsh-code-runtime-worker-thread'\" to the "
      + 'Host composition to enable PTC mode. The shipped dsh bundles compose it already.',
    )
  }

  const announceDurableGap = (resolved: CompiledConfig): void => {
    const gap = resolved.enableDurableRuns && !durableCapabilities.durableMutation
    if (!gap || warnedDurableGap) {
      warnedDurableGap = gap
      return
    }
    warnedDurableGap = true
    ctx.logger.warn(
      `dsh-legion: durable runs disabled: ${durableCapabilities.diagnostics.join(', ')}`,
    )
  }

  // Wiring the settings source can only widen where configuration comes from,
  // so it happens before the first generation is materialized: the initial
  // publish then already reflects a stored user section instead of publishing
  // the entry and immediately republishing over it.
  //
  // The wiring is attached unconditionally and awaited only when a provider is
  // already there. There is nothing stored to wait for otherwise, and the
  // injected scope still catches a provider that attaches later — awaiting that
  // wait instead would hold the row PENDING for the life of a deployment that
  // composes no settings provider at all.
  {
    const attached = installSettingsSection(
      ctx as unknown as SettingsHostContext,
      LEGION_SETTINGS_NAMESPACE,
      Config,
      config,
      {
        setSource: (current) => { configSource = current },
        onChange: () => { republish() },
        // Owning the namespace, this refuses the write while the caller is
        // still there to read why. Consuming one, the same check runs on the
        // committed section instead: a catalog cross-reference is judged per
        // row, so the owner cannot refuse it for everyone (see ADR 0023) and a
        // row that cannot materialize a section keeps its last generation.
        validate: (value) => { materializeConfig(value) },
        onError: (error) => {
          ctx.logger.warn(
            `dsh-legion: ${'LEGION_SETTINGS_REGISTRATION_REJECTED' satisfies SettingsDiagnosticCode}`
            + ': using the composition entry',
          )
          ctx.logger.warn(error)
        },
      },
    )
    if (settingsCapabilities.liveReconfiguration) await attached
  }
  // The attach notification is already reflected by the source read below;
  // only later commits during asynchronous initial materialization need replay.
  prepublishPending = false

  let generation = await materializeGeneration(configSource())
  ctx.fiber.assertActive()
  announceCodeRuntimeGap()
  announceDurableGap(generation.config)
  let activeSnapshot: StrategyExecutionSnapshot | undefined
  let activeDefinition: ToolDefinition | undefined
  let disposeTool: (() => void) | undefined
  let refreshing = false
  let registrationFailed = false

  let publishedToolName: string | undefined

  const refresh = (): void => {
    if (refreshing) return
    refreshing = true
    registrationFailed = false
    try {
      const { config: resolved, resources } = generation
      const nextProfiles = compileSpecialistCatalog(resolved, runtimeSnapshot(ctx, resolved), resources)
      assertCatalogUsable(nextProfiles)
      const nextOrchestration = compileOrchestrationCatalog(nextProfiles)
      assertOrchestrationCatalogUsable(nextOrchestration)
      const nextSnapshot = createStrategyExecutionSnapshot(nextProfiles, nextOrchestration)
      const nextDefinition = Object.keys(nextProfiles.activeSpecialists).length === 0
        ? undefined
        : createToolDefinition(ctx, nextSnapshot, {
            enabled: resolved.enableDurableRuns,
            capabilities: durableCapabilities,
          })
      // A renamed tool cannot be swapped in place: the Host keys registrations
      // by name, so the old name has to be withdrawn before the new one exists.
      if (disposeTool !== undefined && publishedToolName !== nextProfiles.toolName) {
        disposeTool()
        disposeTool = undefined
        publishedToolName = undefined
      }
      if (nextDefinition === undefined) {
        activeSnapshot = nextSnapshot
        activeDefinition = undefined
        disposeTool?.()
        disposeTool = undefined
        publishedToolName = undefined
      } else if (disposeTool === undefined) {
        const previousSnapshot = activeSnapshot
        activeSnapshot = nextSnapshot
        activeDefinition = nextDefinition
        try {
          disposeTool = ctx.tools.register(delegatingToolDefinition(
            nextProfiles.toolName,
            () => {
              if (activeDefinition === undefined) throw new Error('dsh-legion: no published tool generation')
              return activeDefinition
            },
          ))
          publishedToolName = nextProfiles.toolName
        } catch (error: unknown) {
          registrationFailed = true
          activeSnapshot = previousSnapshot
          activeDefinition = undefined
          throw error
        }
      } else {
        activeSnapshot = nextSnapshot
        activeDefinition = nextDefinition
        ctx.emit('tools/change')
      }
    } finally {
      refreshing = false
    }
  }

  const republication = createSerializedRepublication({
    active: () => published && !stopped,
    publishLatest: async () => {
      const next = await materializeGeneration(configSource())
      if (stopped) return
      generation = next
      announceDurableGap(next.config)
      refresh()
    },
    onError: (error) => {
      // The last published generation is still a working catalog, so a bad
      // reload degrades to staleness rather than to no delegation surface.
      ctx.logger.warn('dsh-legion: configuration republication failed; keeping the published generation')
      ctx.logger.warn(error)
    },
  })
  requestRepublication = () => republication.request()

  /**
   * Request configuration-sourced republication. Loading prompt fragments is
   * asynchronous, so the serializer keeps one in-flight pass and one latest
   * pending follow-up; a failed pass reports independently and cannot consume
   * a newer committed generation.
   */
  function republish(): void {
    if (stopped) return
    if (!published) {
      prepublishPending = true
      return
    }
    void requestRepublication?.()
  }

  ctx.on('subagent/provider-added', (provider) => {
    if (Object.values(generation.config.specialists).some(profile => profile.subagentProvider === provider.name)) refresh()
  })
  ctx.on('subagent/provider-removed', (providerName) => {
    if (Object.values(generation.config.specialists).some(profile => profile.subagentProvider === providerName)) refresh()
  })
  ctx.on('llm/adapters-updated', refresh)
  ctx.on('tools/change', () => {
    if (registrationFailed && !refreshing) refresh()
  })
  ctx.effect(() => () => {
    stopped = true
    disposeTool?.()
    disposeTool = undefined
    publishedToolName = undefined
    activeDefinition = undefined
    activeSnapshot = undefined
  }, 'dsh-legion.activeTool()')

  ctx.systemPrompt.section({
    name: `tool:${generation.config.toolName}`,
    order: (
      ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT')
      + ctx.systemPrompt.getSectionOrder('TOOL_REPORT')
    ) / 2,
    text: () => {
      if (activeSnapshot === undefined
        || Object.keys(activeSnapshot.specialists.activeSpecialists).length === 0) return ''
      const catalog = activeSnapshot.specialists
      const profileGuidance = renderCoordinatorGuidance(createCoordinatorCatalog({
        toolName: catalog.toolName,
        enableRunInBackground: catalog.enableRunInBackground,
        specialists: catalog.activeSpecialists,
        ...catalog.defaultSpecialist === undefined ? {} : { defaultSpecialist: catalog.defaultSpecialist },
        ...catalog.guidance === undefined ? {} : { guidance: catalog.guidance },
      }))
      const strategyGuidance = catalog.enableStrategies
        ? renderOrchestrationGuidance(activeSnapshot.orchestration)
        : ''
      return [profileGuidance, strategyGuidance].filter(Boolean).join('\n\n')
    },
  })
  refresh()
  published = true
  if (prepublishPending) {
    prepublishPending = false
    republish()
  }
}
