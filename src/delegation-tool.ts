import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { RUN_RECEIPT_TOKEN_FIELDS } from 'dsh-legion-receipts'
import {
  assertDurableMutationAvailable,
  durableActivationAvailable,
  type DurableCapabilitySnapshot,
} from './durable-run/capabilities.ts'
import {
  compileDelegationPlan,
  type DelegationPlan,
} from './compiler.ts'
import { clearRunReceiptTerminal, renderRunReceiptSummary } from './run-receipt.ts'
import { outputText, settleForeground } from './settlement.ts'
import { compileStrategy } from './orchestration.ts'
import {
  COHORT_RUN_OUTCOMES,
  executeStrategyPlan,
  type StrategyExecutionSnapshot,
} from './execution.ts'
import type { StrategyLimits } from './orchestration-contract.ts'
import { RoutePlanError, applyRoutePlan, compileRoutePlan, observeModelRoutes } from './route.ts'
import { plainRecord } from './internal/value.ts'

interface SpecialistToolArgs {
  readonly kind: 'specialist'
  readonly specialist?: string
  readonly description: string
  readonly prompt: string
  readonly run_in_background?: boolean
}

interface StrategyToolArgs {
  readonly kind: 'strategy'
  readonly strategy: string
  readonly objective: string
  readonly limits?: Partial<StrategyLimits>
  readonly execution?: {
    readonly durability: 'ephemeral' | 'journal'
    readonly advancement?: 'continuous' | 'checkpoint'
  }
}

type ToolArgs = SpecialistToolArgs | StrategyToolArgs

function argumentRecord(value: unknown): Record<string, unknown> {
  const record = plainRecord(value)
  if (record === undefined) {
    throw new Error('dsh-legion: REQUEST_INVALID: tool arguments must be a plain object')
  }
  return record
}

function assertAllowedArguments(input: Record<string, unknown>, allowed: readonly string[]): void {
  const known = new Set(allowed)
  const unknown = Object.keys(input).filter(key => !known.has(key))
  if (unknown.length > 0) {
    throw new Error(
      `dsh-legion: REQUEST_INVALID: tool arguments contain unknown field(s): ${unknown.sort().join(', ')}`,
    )
  }
}

function parseStrategyExecution(
  value: unknown,
): NonNullable<StrategyToolArgs['execution']> {
  const source = argumentRecord(value)
  assertAllowedArguments(source, ['durability', 'advancement'])
  if (source.durability !== 'ephemeral' && source.durability !== 'journal') {
    throw new Error('dsh-legion: REQUEST_INVALID: execution.durability must be ephemeral or journal')
  }
  if (source.advancement !== undefined
    && source.advancement !== 'continuous'
    && source.advancement !== 'checkpoint') {
    throw new Error('dsh-legion: REQUEST_INVALID: execution.advancement is invalid')
  }
  return {
    durability: source.durability,
    ...(source.advancement === undefined ? {} : { advancement: source.advancement }),
  }
}

function parseToolArgs(
  value: unknown,
  enableStrategies: boolean,
  enableDurableRuns: boolean,
): ToolArgs {
  const input = argumentRecord(value)
  const strategySignal = input.kind === 'strategy'
    || Object.hasOwn(input, 'strategy')
    || Object.hasOwn(input, 'objective')
    || Object.hasOwn(input, 'limits')
    || Object.hasOwn(input, 'execution')
  if (strategySignal) {
    if (!enableStrategies) throw new Error('dsh-legion: STRATEGIES_DISABLED: model Strategy calls are disabled')
    assertAllowedArguments(input, [
      'kind', 'strategy', 'objective', 'limits',
      ...(enableDurableRuns ? ['execution'] : []),
    ])
    if (input.kind !== 'strategy') {
      throw new Error('dsh-legion: REQUEST_INVALID: Strategy calls require kind "strategy"')
    }
    if (typeof input.strategy !== 'string' || input.strategy.trim().length === 0) {
      throw new Error('dsh-legion: REQUEST_INVALID: strategy must be a non-empty string')
    }
    if (typeof input.objective !== 'string' || input.objective.trim().length === 0) {
      throw new Error('dsh-legion: REQUEST_INVALID: objective must be a non-empty string')
    }
    if (input.limits !== undefined) argumentRecord(input.limits)
    return {
      kind: 'strategy',
      strategy: input.strategy,
      objective: input.objective,
      ...input.limits === undefined ? {} : { limits: input.limits as Partial<StrategyLimits> },
      ...input.execution === undefined
        ? {}
        : { execution: parseStrategyExecution(input.execution) },
    }
  }
  assertAllowedArguments(input, enableStrategies
    ? ['kind', 'specialist', 'profile', 'description', 'prompt', 'run_in_background']
    : ['specialist', 'profile', 'description', 'prompt', 'run_in_background'])
  if (input.kind !== undefined && input.kind !== 'specialist' && input.kind !== 'profile') {
    throw new Error('dsh-legion: REQUEST_INVALID: kind must be "specialist" or "strategy"')
  }
  if (typeof input.description !== 'string' || input.description.trim().length === 0) {
    throw new Error('dsh-legion: REQUEST_INVALID: description must be a non-empty string')
  }
  if (typeof input.prompt !== 'string' || input.prompt.trim().length === 0) {
    throw new Error('dsh-legion: REQUEST_INVALID: prompt must be a non-empty string')
  }
  if (input.specialist !== undefined && typeof input.specialist !== 'string') {
    throw new Error('dsh-legion: REQUEST_INVALID: specialist must be a string')
  }
  if (input.profile !== undefined && typeof input.profile !== 'string') {
    throw new Error('dsh-legion: REQUEST_INVALID: profile must be a string')
  }
  if (input.specialist !== undefined && input.profile !== undefined) {
    throw new Error('dsh-legion: REQUEST_INVALID: specialist and deprecated profile cannot be combined')
  }
  if (input.run_in_background !== undefined && typeof input.run_in_background !== 'boolean') {
    throw new Error('dsh-legion: REQUEST_INVALID: run_in_background must be a boolean')
  }
  const specialist = input.specialist ?? input.profile
  return {
    kind: 'specialist',
    description: input.description,
    prompt: input.prompt,
    ...specialist === undefined ? {} : { specialist },
    ...input.run_in_background === undefined ? {} : { run_in_background: input.run_in_background },
  }
}

function requireSelectedLlmAdapter(ctx: Context, plan: DelegationPlan): void {
  const selected = plan.routePlan?.selected
  if (selected === undefined) return
  const registered = ctx.get('llm')?.listProviders().some(provider => provider.id === selected.provider) === true
  if (!registered) {
    throw new Error(
      `dsh-legion: selected LLM adapter "${selected.provider}" disappeared before child start`,
    )
  }
}

function requestFor(
  parent: SubagentStartRequest['parent'],
  plan: DelegationPlan,
): Omit<SubagentStartRequest, 'signal'> {
  return {
    label: plan.label,
    prompt: [{ type: 'text', text: plan.prompt }] as ContentBlock[],
    parent,
    ...plan.agentOptions === undefined ? {} : { agentOptions: plan.agentOptions },
    ...plan.persona === undefined ? {} : { persona: plan.persona },
    ...plan.toolFilter === undefined ? {} : { toolFilter: plan.toolFilter },
    ...plan.maxDepth === undefined ? {} : { maxDepth: plan.maxDepth },
    ...plan.outputSchema === undefined ? {} : { outputSchema: plan.outputSchema },
  }
}

function renderStrategyOutcome(value: JsonValue): string {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'invalid Strategy outcome'
  const kind = typeof value.kind === 'string' ? value.kind : 'unknown'
  let detail: unknown
  if (kind === 'completed' || kind === 'degraded') {
    const final = typeof value.final === 'object' && value.final !== null && !Array.isArray(value.final)
      ? value.final
      : undefined
    detail = final?.value
  } else if (kind === 'failed') {
    detail = value.failure
  } else {
    detail = value.reason
  }
  const rendered = typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2)
  const bounded = rendered === undefined
    ? ''
    : rendered.length <= 16_000 ? rendered : `${rendered.slice(0, 15_997)}...`
  return `Strategy outcome: ${kind}${bounded.length === 0 ? '' : `\n${bounded}`}`
}

function selectedRouteId(value: JsonValue | undefined): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const selected = value.selected
  if (typeof selected !== 'object' || selected === null || Array.isArray(selected)) return undefined
  return typeof selected.id === 'string' ? selected.id : undefined
}

export function createToolDefinition(
  ctx: Context,
  snapshot: StrategyExecutionSnapshot,
  durable: {
    readonly enabled: boolean
    readonly capabilities: DurableCapabilitySnapshot
  },
): ToolDefinition {
  const { specialists: catalog, orchestration } = snapshot
  const specialistNames = Object.keys(catalog.activeSpecialists)
  const strategyNames = catalog.enableStrategies
    ? Object.values(orchestration.strategies)
        .filter(strategy => strategy.active)
        .map(strategy => String(strategy.name))
        .sort()
    : []
  const hasStrategySurface = strategyNames.length > 0
  const durableExecutionExposed = durable.enabled
    && durableActivationAvailable(durable.capabilities)
  const specialistRequired = catalog.defaultSpecialist === undefined && !hasStrategySurface
  const specialistDescription = catalog.defaultSpecialist === undefined
    ? 'Configured Specialist. Choose by task fit, not by raw model preference.'
    : `Configured Specialist. Defaults to ${catalog.defaultSpecialist}.`

  const definition = defineTool({
    name: catalog.toolName,
    description: (hasStrategySurface
      ? 'Delegate through a configured Legion Specialist or execute an explicitly enabled bounded Cohort Strategy. '
      : 'Delegate focused work through a configured Legion Specialist. Each Specialist fixes child policy. ')
      + (catalog.enableRunInBackground
        ? 'Background execution returns a durable child id immediately; foreground execution waits for the final result.'
        : 'This instance only allows foreground execution.'),
    parameters: {
      ...hasStrategySurface ? {
        kind: {
          type: 'string' as const,
          enum: ['specialist', 'strategy'],
          description: 'Request discriminator. Strategy calls must set strategy; Specialist calls may omit it.',
        },
      } : {},
      specialist: {
        type: 'string',
        enum: specialistNames,
        description: specialistDescription,
      },
      description: {
        type: 'string',
        ...hasStrategySurface ? {} : { required: true as const },
        description: 'A short 3-5 word label for the delegated task.',
      },
      prompt: {
        type: 'string',
        ...hasStrategySurface ? {} : { required: true as const },
        description: 'A complete standalone task for a fresh Specialist, or focused follow-up context for an inheriting backend.',
      },
      ...hasStrategySurface ? {
        strategy: {
          type: 'string' as const,
          enum: strategyNames,
          description: 'Explicit configured Strategy name. Requires kind strategy.',
        },
        objective: {
          type: 'string' as const,
          description: 'Complete bounded objective for the Cohort Strategy.',
        },
        limits: {
          type: 'json' as const,
          description: 'Optional positive-integer narrowing limits: maxAgents, maxConcurrent, deadlineMs, maxOutputBytes.',
        },
        ...durableExecutionExposed ? {
          execution: {
            type: 'json' as const,
            description: 'Optional { durability: ephemeral | journal, advancement?: continuous | checkpoint }. Omission runs the ephemeral executor.',
          },
        } : {},
      } : {},
      ...catalog.enableRunInBackground ? {
        run_in_background: {
          type: 'boolean' as const,
          description: 'Whether to return a durable child id immediately. When omitted, the selected Specialist decides.',
        },
      } : {},
    },
    output: {
      schema: {
        oneOf: [
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { type: 'string', required: true, const: 'continuable' },
              profile: { type: 'string', required: true },
              subagentId: { type: 'string', required: true },
              policyDigest: { type: 'string', required: true },
              catalogDigest: { type: 'string', required: true },
              resourceDigest: { type: 'string', required: true },
              routePlan: { type: 'json' },
            },
          },
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { type: 'string', required: true, const: 'foreground' },
              profile: { type: 'string', required: true },
              runId: { type: 'string', required: true },
              resultContract: { type: 'string', required: true },
              policyDigest: { type: 'string', required: true },
              catalogDigest: { type: 'string', required: true },
              resourceDigest: { type: 'string', required: true },
              routePlan: { type: 'json' },
              output: { type: 'array', required: true, items: { type: 'json' } },
              structured: { type: 'json' },
            },
          },
          ...hasStrategySurface ? [{
            type: 'object' as const,
            additionalProperties: false,
            properties: {
              kind: { type: 'string' as const, required: true as const, const: 'strategy' },
              strategy: { type: 'string' as const, required: true as const },
              planDigest: { type: 'string' as const, required: true as const },
              outcome: { type: 'json' as const, required: true as const },
              receipt: {
                type: 'object' as const,
                required: true as const,
                additionalProperties: false,
                properties: {
                  runId: { type: 'string' as const, required: true as const },
                  outcome: {
                    type: 'string' as const,
                    required: true as const,
                    enum: COHORT_RUN_OUTCOMES,
                  },
                  elapsedMs: { type: 'number' as const, required: true as const },
                  stageCounts: {
                    type: 'object' as const,
                    required: true as const,
                    additionalProperties: false,
                    properties: {
                      total: { type: 'number' as const, required: true as const },
                      pending: { type: 'number' as const, required: true as const },
                      completed: { type: 'number' as const, required: true as const },
                      degraded: { type: 'number' as const, required: true as const },
                      cancelled: { type: 'number' as const, required: true as const },
                      failed: { type: 'number' as const, required: true as const },
                    },
                  },
                  participationCounts: {
                    type: 'object' as const,
                    required: true as const,
                    additionalProperties: false,
                    properties: {
                      total: { type: 'number' as const, required: true as const },
                      local: { type: 'number' as const, required: true as const },
                      remote: { type: 'number' as const, required: true as const },
                      running: { type: 'number' as const, required: true as const },
                      idle: { type: 'number' as const, required: true as const },
                      ended: { type: 'number' as const, required: true as const },
                    },
                  },
                  tokenTotals: {
                    type: 'object' as const,
                    required: true as const,
                    additionalProperties: false,
                    properties: Object.fromEntries(RUN_RECEIPT_TOKEN_FIELDS.map(field => [
                      field,
                      {
                        required: true as const,
                        oneOf: [{ type: 'number' as const }, { type: 'null' as const }] as const,
                      },
                    ])) as Record<(typeof RUN_RECEIPT_TOKEN_FIELDS)[number], {
                      readonly required: true
                      readonly oneOf: readonly [
                        { readonly type: 'number' },
                        { readonly type: 'null' },
                      ]
                    }>,
                  },
                  unavailableCounts: {
                    type: 'object' as const,
                    required: true as const,
                    additionalProperties: false,
                    properties: {
                      participation: { type: 'number' as const, required: true as const },
                      timing: { type: 'number' as const, required: true as const },
                      tokenDimensions: { type: 'number' as const, required: true as const },
                    },
                  },
                  truncatedCounts: {
                    type: 'object' as const,
                    required: true as const,
                    additionalProperties: false,
                    properties: {
                      participation: { type: 'number' as const, required: true as const },
                      tokenSessions: { type: 'number' as const, required: true as const },
                    },
                  },
                  coverage: {
                    type: 'object' as const,
                    required: true as const,
                    additionalProperties: false,
                    properties: {
                      participation: { type: 'string' as const, required: true as const, enum: ['complete', 'partial', 'unavailable'] },
                      timing: { type: 'string' as const, required: true as const, enum: ['complete', 'partial', 'unavailable'] },
                      tokens: { type: 'string' as const, required: true as const, enum: ['complete', 'partial', 'unavailable'] },
                    },
                  },
                  feed: {
                    type: 'object' as const,
                    required: true as const,
                    additionalProperties: false,
                    properties: {
                      status: {
                        type: 'string' as const,
                        required: true as const,
                        enum: ['available', 'unavailable', 'rejected', 'incompatible'],
                      },
                      failure: {
                        required: true as const,
                        oneOf: [{ type: 'string' as const }, { type: 'null' as const }] as const,
                      },
                    },
                  },
                },
              },
            },
          }] : [],
        ],
      },
      render: (_args, value) => [{
        type: 'text',
        text: 'strategy' in value
          ? `Legion Strategy ${value.strategy}\n${renderStrategyOutcome(value.outcome)}\n${renderRunReceiptSummary(value.receipt)}`
          : 'subagentId' in value
            ? `started Legion Specialist ${value.profile}`
              + `${selectedRouteId(value.routePlan) === undefined ? '' : ` via route ${selectedRouteId(value.routePlan)}`}`
              + ` as subagent ${value.subagentId}`
            : `${selectedRouteId(value.routePlan) === undefined ? '' : `selected Legion route ${selectedRouteId(value.routePlan)}\n`}`
              + (value.structured === undefined
                ? outputText(value.output)
                : JSON.stringify(value.structured, null, 2)),
      }],
    },
    isConcurrencySafe: () => true,
    async execute(rawArgs, exec) {
      const args = parseToolArgs(
        rawArgs,
        catalog.enableStrategies,
        durable.enabled,
      )
      const parent = exec.agent
      if (parent === undefined) {
        throw new Error('dsh-legion: tool requires a calling agent')
      }
      if (args.kind === 'strategy') {
        if (!strategyNames.includes(args.strategy)) {
          throw new Error('dsh-legion: STRATEGY_UNAVAILABLE: unknown or inactive Strategy')
        }
        const compiled = compileStrategy(orchestration, {
          strategy: args.strategy,
          objective: args.objective,
          ...args.limits === undefined ? {} : { limits: args.limits },
        })
        if (!compiled.ok) {
          const details = compiled.diagnostics.map(item => `${item.code}: ${item.message}`).join('; ')
          throw new Error(`dsh-legion: STRATEGY_COMPILE_FAILED: ${details}`)
        }
        if (args.execution?.durability === 'journal') {
          assertDurableMutationAvailable(durable.capabilities)
          throw new Error(
            'dsh-legion: LEGION_DURABLE_EXECUTION_ADAPTER_UNAVAILABLE: '
            + 'this build binds no durable Strategy activation adapter, so journal mode cannot start',
          )
        }
        const { receipt, ...outcome } = await executeStrategyPlan(
          ctx, snapshot, compiled.plan, parent, exec.signal,
        )
        return {
          kind: 'strategy' as const,
          strategy: args.strategy,
          planDigest: compiled.plan.planDigest,
          outcome: outcome as unknown as JsonValue,
          receipt,
        }
      }

      let plan = compileDelegationPlan(catalog, {
        ...args.specialist === undefined ? {} : { specialist: args.specialist },
        description: args.description,
        prompt: args.prompt,
        ...args.run_in_background === undefined ? {} : { runInBackground: args.run_in_background },
      })
      const profile = catalog.activeSpecialists[plan.specialist]!
      if (profile.routes !== undefined) {
        const facts = await observeModelRoutes(ctx.get('llm'), profile.routes, exec.signal)
        const routePlan = compileRoutePlan(
          { ...profile, routes: profile.routes },
          catalog.policyDigest,
          facts,
        )
        if (routePlan.kind === 'unroutable-route-plan') throw new RoutePlanError(routePlan)
        plan = applyRoutePlan(plan, routePlan)
      }
      const request = requestFor(parent, plan)
      requireSelectedLlmAdapter(ctx, plan)

      if (plan.mode === 'continuable') {
        exec.signal.throwIfAborted()
        const started = await ctx.subagents.startContinuable({
          provider: plan.subagentProvider,
          label: plan.label,
          request,
          signal: exec.signal,
        })
        clearRunReceiptTerminal(ctx, parent.session)
        return {
          kind: 'continuable' as const,
          profile: plan.specialist,
          subagentId: started.childId,
          policyDigest: plan.policyDigest,
          catalogDigest: plan.catalogDigest,
          resourceDigest: plan.resourceDigest,
          ...plan.routePlan === undefined
            ? {}
            : { routePlan: plan.routePlan as unknown as JsonValue },
        }
      }

      return settleForeground(
        plan,
        async () => {
          const run = await ctx.subagents.start(plan.subagentProvider, {
            ...request,
            signal: exec.signal,
          })
          clearRunReceiptTerminal(ctx, parent.session)
          return run
        },
        exec.signal,
        cleanup => {
          if (cleanup.kind !== 'quiescent') {
            ctx.logger.warn(`dsh-legion: late foreground cleanup ended ${cleanup.kind}`)
          }
        },
      )
    },
  })
  const flat = definition.parameters as {
    properties: Record<string, unknown>
  }
  const specialistProperties = Object.fromEntries(
    ['kind', 'specialist', 'description', 'prompt', 'run_in_background']
      .flatMap(key => flat.properties[key] === undefined ? [] : [[key, flat.properties[key]]]),
  )
  if (hasStrategySurface) {
    specialistProperties.kind = { type: 'string', const: 'specialist' }
  }
  const specialistRequiredFields = [
    ...(specialistRequired ? ['specialist'] : []),
    'description',
    'prompt',
  ]
  if (!hasStrategySurface) {
    return {
      ...definition,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: specialistProperties,
        required: specialistRequiredFields,
      },
    }
  }
  const strategyProperties = Object.fromEntries(
    ['kind', 'strategy', 'objective', 'execution']
      .flatMap(key => flat.properties[key] === undefined ? [] : [[key, flat.properties[key]]]),
  )
  strategyProperties.kind = { type: 'string', const: 'strategy' }
  strategyProperties.limits = {
    type: 'object',
    additionalProperties: false,
    properties: {
      maxAgents: { type: 'integer', minimum: 1 },
      maxConcurrent: { type: 'integer', minimum: 1 },
      deadlineMs: { type: 'integer', minimum: 1 },
      maxOutputBytes: { type: 'integer', minimum: 1 },
    },
  }
  return {
    ...definition,
    parameters: {
      type: 'object',
      oneOf: [
        {
          type: 'object',
          additionalProperties: false,
          properties: specialistProperties,
          required: specialistRequiredFields,
        },
        {
          type: 'object',
          additionalProperties: false,
          properties: strategyProperties,
          required: ['kind', 'strategy', 'objective'],
        },
      ],
    },
  }
}

export function delegatingToolDefinition(
  name: string,
  current: () => ToolDefinition,
): ToolDefinition {
  return {
    name,
    get description() { return current().description },
    get parameters() { return current().parameters },
    get output() { return current().output },
    isConcurrencySafe(args) { return current().isConcurrencySafe?.(args) ?? false },
    execute(args, execution) {
      const definition = current()
      return definition.execute(args, execution)
    },
  }
}
