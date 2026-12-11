import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { LlmError, LlmRuntime } from '@deepseek-ai/dsh-llm'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import type {
  ResolvedSubagentStartRequest,
  SubagentResult,
} from '@deepseek-ai/dsh-subagent'
import * as legion from '../src/index.ts'
import {
  RecordingPublisher, RouteAdapter, baseConfig, capturedForeground, execute,
  legionParameterProperties, mountAccountingServices, parent, provider, rendered, setup,
} from './plugin-harness.ts'

describe('dsh-legion', () => {
  it('rejects self-contained string constraints in the Schemastery Config', () => {
    const profile = { description: 'Focused work.' }
    expect(() => legion.Config({ toolName: '', profiles: { quick: profile } } as never)).toThrow()
    expect(() => legion.Config({ profiles: { quick: { description: '' } } } as never)).toThrow()
    expect(() => legion.Config({ profiles: { quick: profile }, defaultProfile: '../escape' } as never)).toThrow()
    expect(() => legion.Config({
      profiles: { quick: { ...profile, agentOptions: { provider: '', model: 'model' } } },
    } as never)).toThrow()
    expect(() => legion.Config({
      profiles: { quick: { ...profile, toolFilter: { allow: [''] } } },
    } as never)).toThrow()
  })

  it('publishes one semantic-profile tool and generated routing guidance', async () => {
    const ctx = await setup(baseConfig)
    const schema = ctx.tools.schemas().find(item => item.name === 'legion')
    expect(schema).toBeDefined()
    if (schema === undefined) throw new Error('expected Legion tool schema')
    const properties = (schema.parameters as {
      properties: Record<string, { description?: string; enum?: string[]; required?: boolean }>
    }).properties
    expect(schema.description).toContain('configured Legion Specialist')
    expect(schema.description).not.toMatch(/\b(?:profile|team)s?\b/iu)
    expect(properties.specialist?.enum).toEqual(['deep', 'quick'])
    expect(properties.specialist?.required).not.toBe(true)
    expect(properties.specialist?.description).toContain('Configured Specialist')
    expect(Object.keys(properties).sort()).toEqual([
      'description', 'prompt', 'run_in_background', 'specialist',
    ])

    ctx.systemPrompt.section({
      name: 'test:subagent-order',
      order: ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT'),
      text: '',
    })
    ctx.systemPrompt.section({
      name: 'test:report-order',
      order: ctx.systemPrompt.getSectionOrder('TOOL_REPORT'),
      text: '',
    })
    const prompt = await ctx.systemPrompt.assemble()
    const sectionNames = prompt.sections.map(section => section.name)
    expect(sectionNames.indexOf('test:subagent-order')).toBeLessThan(sectionNames.indexOf('tool:legion'))
    expect(sectionNames.indexOf('tool:legion')).toBeLessThan(sectionNames.indexOf('test:report-order'))
    const guidance = prompt.sections.find(section => section.name === 'tool:legion')?.text
    expect(guidance).toContain('`quick`: Cheap exploration and summaries.')
    expect(guidance).toContain('fast-route/fast-model')
    expect(guidance).toContain('Omitting specialist selects `quick`.')
    expect(guidance).not.toMatch(/\b(?:profile|team)s?\b/iu)
  })

  it('keeps Strategy authority fully absent unless explicitly enabled', async () => {
    let starts = 0
    const ctx = await setup(baseConfig, [provider('spawn', { onStart: () => { starts += 1 } })])
    const properties = legionParameterProperties(ctx)
    expect(properties).not.toHaveProperty('kind')
    expect(properties).not.toHaveProperty('strategy')
    expect((await ctx.systemPrompt.assemble()).sections.find(section => section.name === 'tool:legion')?.text)
      .not.toContain('Cohort Strategies')
    const result = await execute(ctx, {
      kind: 'strategy',
      strategy: 'independent-review',
      objective: 'Do not start.',
    })
    expect(result.isError).toBe(true)
    expect(rendered(result)).toContain('invalid arguments')
    expect(starts).toBe(0)
  })

  it('executes explicitly enabled Strategies through the single Legion tool and keeps legacy Profile calls', async () => {
    const starts: ResolvedSubagentStartRequest[] = []
    const review = {
      verdict: 'pass',
      summary: 'Looks good.',
      findings: [],
      verification: ['checked'],
    }
    const ctx = await setup({
      configVersion: 2,
      enableStrategies: true,
      enableRunInBackground: true,
      catalogLayers: [legion.DEFAULT_CATALOG_LAYER],
      profiles: {
        deep: {
          description: 'Deep.', subagentProvider: 'spawn', maxDepth: 2,
          defaultRunInBackground: false, result: 'text',
        },
        quick: {
          description: 'Quick.', subagentProvider: 'spawn', maxDepth: 2,
          defaultRunInBackground: false, result: 'text',
        },
        review: {
          description: 'Review.', subagentProvider: 'spawn', maxDepth: 2,
          defaultRunInBackground: false, result: 'review-v1',
        },
      },
      defaultProfile: 'quick',
    }, [provider('spawn', {
      onStart: request => starts.push(request),
      result: request => request.outputSchema === undefined
        ? { output: [{ type: 'text', text: 'execution evidence' }], stopReason: 'completed' }
        : { output: [{ type: 'text', text: 'reviewed' }], structured: review, stopReason: 'completed' },
    })])
    const rawParameters = ctx.tools.schemas().find(item => item.name === 'legion')?.parameters as {
      oneOf?: Array<{ additionalProperties?: boolean; required?: string[] }>
    }
    expect(rawParameters.oneOf).toMatchObject([
      { additionalProperties: false, required: ['description', 'prompt'] },
      { additionalProperties: false, required: ['kind', 'strategy', 'objective'] },
    ])
    const properties = legionParameterProperties(ctx)
    expect(properties.kind).toBeDefined()
    expect(properties).not.toHaveProperty('profile')
    expect(properties.specialist?.enum).toEqual(['deep', 'quick', 'review'])
    expect(properties.strategy?.enum).toEqual([
      'independent-review', 'plan-execute-review', 'research-panel',
    ])
    expect(properties.description?.required).not.toBe(true)
    const guidance = (await ctx.systemPrompt.assemble()).sections
      .find(section => section.name === 'tool:legion')?.text
    expect(guidance).toContain('Configured bounded Cohort Strategies')
    expect(guidance).toContain('(cohort:')
    expect(guidance).not.toMatch(/\b(?:profile|team)s?\b/iu)
    expect(guidance).toContain('`independent-review`')

    const strategyResult = await execute(ctx, {
      kind: 'strategy',
      strategy: 'independent-review',
      objective: 'Implement and review the change.',
      limits: { deadlineMs: 60_000 },
    })
    expect(strategyResult.isError).toBe(false)
    if (strategyResult.isError) throw new Error(rendered(strategyResult))
    expect(strategyResult.value).toMatchObject({
      kind: 'strategy',
      strategy: 'independent-review',
      outcome: {
        kind: 'completed',
        final: { name: 'review', contract: 'review-v1', value: review },
      },
    })
    expect(starts).toHaveLength(2)

    const specialistResult = await execute(ctx, {
      specialist: 'quick',
      description: 'canonical specialist call',
      prompt: 'Use the model-facing vocabulary.',
      run_in_background: false,
    })
    expect(specialistResult.isError).toBe(false)
    expect(starts).toHaveLength(3)

    const legacyProfileResult = await execute(ctx, {
      profile: 'quick',
      description: 'legacy profile call',
      prompt: 'Remain compatible.',
      run_in_background: false,
    })
    expect(legacyProfileResult.isError).toBe(false)
    expect(starts).toHaveLength(4)

    const ambiguousSpecialist = await execute(ctx, {
      specialist: 'quick',
      profile: 'quick',
      description: 'ambiguous specialist call',
      prompt: 'Reject both names together.',
      run_in_background: false,
    })
    expect(ambiguousSpecialist.isError).toBe(true)
    expect(rendered(ambiguousSpecialist)).toContain('specialist and deprecated profile cannot be combined')
    expect(starts).toHaveLength(4)

    const mixed = await execute(ctx, {
      kind: 'strategy',
      strategy: 'independent-review',
      objective: 'Reject mixed fields.',
      prompt: 'Not allowed.',
    })
    expect(mixed.isError).toBe(true)
    expect(rendered(mixed)).toContain('unknown field(s): prompt')
    const widened = await execute(ctx, {
      kind: 'strategy',
      strategy: 'independent-review',
      objective: 'Reject widening.',
      limits: { maxAgents: 99 },
    })
    expect(widened.isError).toBe(true)
    expect(rendered(widened)).toContain('STRATEGY_LIMIT_WIDENING')
    expect(starts).toHaveLength(4)
  })

  it('returns a fixed-shape Strategy summary through the public tool result', async () => {
    const ctx = await setup({
      configVersion: 2,
      toolName: 'legion',
      enableRunInBackground: true,
      enableStrategies: true,
      catalogLayers: [legion.DEFAULT_CATALOG_LAYER],
      profiles: {
        deep: { description: 'Deep.', subagentProvider: 'spawn', maxDepth: 2, defaultRunInBackground: false, result: 'text' },
        quick: { description: 'Quick.', subagentProvider: 'spawn', maxDepth: 2, defaultRunInBackground: false, result: 'text' },
        review: { description: 'Review.', subagentProvider: 'spawn', maxDepth: 2, defaultRunInBackground: false, result: 'review-v1' },
      },
      defaultProfile: 'quick',
    }, [provider('spawn', {
      result: request => request.outputSchema === undefined
        ? { output: [{ type: 'text', text: 'evidence' }], stopReason: 'completed' }
        : {
            output: [{ type: 'text', text: 'review' }],
            structured: { verdict: 'pass', summary: 'Good.', findings: [], verification: ['checked'] },
            stopReason: 'completed',
          },
    })])
    const publisher = new RecordingPublisher(ctx)

    const result = await execute(ctx, {
      kind: 'strategy',
      strategy: 'independent-review',
      objective: 'Return an honest bounded summary.',
    })

    expect(result.isError).toBe(false)
    if (result.isError) throw new Error(rendered(result))
    expect(result.value).toMatchObject({
      receipt: {
        stageCounts: { total: 2, pending: 0, completed: 2 },
        participationCounts: { total: 2, local: 0, remote: 2, ended: 2 },
        tokenTotals: { totalTokens: null },
        unavailableCounts: { participation: 1 },
        truncatedCounts: { participation: 0, tokenSessions: 0 },
        coverage: { participation: 'partial', timing: 'partial', tokens: 'unavailable' },
        feed: { status: 'available', failure: null },
      },
    })
    expect(Object.values((result.value as { receipt: Record<string, unknown> }).receipt).some(Array.isArray)).toBe(false)
    const receiptText = JSON.stringify((result.value as { receipt: unknown }).receipt)
    const publicationText = JSON.stringify(publisher.publications)
    expect(receiptText).not.toContain('Return an honest bounded summary.')
    expect(publicationText).not.toContain('Return an honest bounded summary.')
    expect(publicationText).not.toContain('evidence')
    expect(publisher.publications.some(item => item.type === 'replace')).toBe(true)
    const outputSchema = ctx.tools.get('legion')?.output.schema
    expect(JSON.stringify(outputSchema)).toContain('unavailableCounts')
    expect(JSON.stringify(outputSchema)).toContain('feed')
  })

  it('clears retained terminal presentation only after successful direct publication', async () => {
    let publisher!: RecordingPublisher
    let rejectStart = false
    const childResult = Promise.withResolvers<SubagentResult>()
    const spawn = provider('spawn', {
      result: () => childResult.promise,
      onStart: () => {
        expect(publisher.publications).toEqual([])
        if (rejectStart) throw new Error('provider rejected start')
      },
    })
    const ctx = await setup({
      configVersion: 2,
      toolName: 'legion',
      enableRunInBackground: true,
      profiles: {
        quick: {
          description: 'Quick.',
          subagentProvider: 'spawn',
          maxDepth: 2,
          defaultRunInBackground: false,
          result: 'text',
        },
      },
      defaultProfile: 'quick',
    }, [spawn])
    publisher = new RecordingPublisher(ctx)
    const caller = parent('direct-clear-parent')

    const malformed = await execute(ctx, {
      specialist: 'quick',
      description: 'Missing prompt.',
    }, caller)
    expect(malformed.isError).toBe(true)
    expect(publisher.publications).toEqual([])

    const aborted = new AbortController()
    aborted.abort('cancelled before admission')
    const cancelled = await execute(ctx, {
      specialist: 'quick',
      description: 'Cancelled direct call.',
      prompt: 'Never start.',
      run_in_background: false,
    }, caller, aborted.signal)
    expect(cancelled.isError).toBe(true)
    expect(publisher.publications).toEqual([])

    const pending = execute(ctx, {
      specialist: 'quick',
      description: 'Valid direct call.',
      prompt: 'Start once.',
      run_in_background: false,
    }, caller)
    await vi.waitFor(() => expect(publisher.publications).toEqual([{
      type: 'clear-terminal',
      sessionId: 'direct-clear-parent',
    }]))
    childResult.resolve({
      output: [{ type: 'text', text: 'child result' }],
      stopReason: 'completed',
    })
    const result = await pending

    if (result.isError) throw new Error(rendered(result))
    expect(result.isError).toBe(false)

    publisher.publications.length = 0
    rejectStart = true
    const rejected = await execute(ctx, {
      specialist: 'quick',
      description: 'Rejected direct call.',
      prompt: 'Reject after admission.',
      run_in_background: false,
    }, caller)
    expect(rejected.isError).toBe(true)
    expect(publisher.publications).toEqual([])

    rejectStart = false
    ;(spawn.capabilities as { depthLimit: boolean }).depthLimit = false
    const unsupported = await execute(ctx, {
      specialist: 'quick',
      description: 'Unsupported direct call.',
      prompt: 'Reject unsupported depth.',
      run_in_background: false,
    }, caller)
    expect(unsupported.isError).toBe(true)
    expect(publisher.publications).toEqual([])

    ;(spawn.capabilities as { depthLimit: boolean }).depthLimit = true
    const rejectedContinuable = await execute(ctx, {
      specialist: 'quick',
      description: 'Rejected continuable call.',
      prompt: 'Reject unavailable continuation.',
      run_in_background: true,
    }, caller)
    expect(rejectedContinuable.isError).toBe(true)
    expect(publisher.publications).toEqual([])
  })

  it('does not clear terminal presentation for an unroutable direct call', async () => {
    const ctx = await setup({
      configVersion: 2,
      toolName: 'legion',
      enableRunInBackground: true,
      profiles: {
        routed: {
          description: 'Routed.',
          subagentProvider: 'spawn',
          routes: [{ id: 'missing', provider: 'missing-llm', model: 'missing-model' }],
          maxDepth: 2,
          defaultRunInBackground: false,
          result: 'text',
        },
      },
      defaultProfile: 'routed',
    })
    const publisher = new RecordingPublisher(ctx)

    const result = await execute(ctx, {
      specialist: 'routed',
      description: 'Cannot route.',
      prompt: 'Do not clear.',
      run_in_background: false,
    }, parent('unroutable-clear-parent'))

    expect(result.isError).toBe(true)
    expect(publisher.publications).toEqual([])
  })

  it('publishes Strategy schema, guidance, and snapshot from one provider lifecycle generation', async () => {
    const config = {
      configVersion: 2 as const,
      enableStrategies: true,
      catalogLayers: [legion.DEFAULT_CATALOG_LAYER],
      profiles: {
        deep: {
          description: 'Deep.', subagentProvider: 'deep-provider', maxDepth: 2,
          defaultRunInBackground: false, result: 'text' as const,
        },
        quick: {
          description: 'Quick.', subagentProvider: 'spawn', maxDepth: 2,
          defaultRunInBackground: false, result: 'text' as const,
        },
        review: {
          description: 'Review.', subagentProvider: 'review-provider', maxDepth: 2,
          defaultRunInBackground: false, result: 'review-v1' as const,
        },
      },
      defaultProfile: 'quick',
    }
    const ctx = await setup(config)
    const register = vi.spyOn(ctx.tools, 'register')
    const properties = () => legionParameterProperties(ctx)
    expect(properties()).not.toHaveProperty('strategy')
    expect((await ctx.systemPrompt.assemble()).sections.find(section => section.name === 'tool:legion')?.text)
      .not.toContain('Cohort Strategies')

    const removeDeep = ctx.subagents.registerProvider(provider('deep-provider'))
    expect(properties().strategy?.enum).toEqual(['research-panel'])
    const removeReview = ctx.subagents.registerProvider(provider('review-provider'))
    expect(properties().strategy?.enum).toEqual([
      'independent-review', 'plan-execute-review', 'research-panel',
    ])
    expect((await ctx.systemPrompt.assemble()).sections.find(section => section.name === 'tool:legion')?.text)
      .toContain('`plan-execute-review`')

    removeReview()
    expect(properties().strategy?.enum).toEqual(['research-panel'])
    removeDeep()
    expect(properties()).not.toHaveProperty('strategy')
    expect((await ctx.systemPrompt.assemble()).sections.find(section => section.name === 'tool:legion')?.text)
      .not.toContain('Cohort Strategies')
    expect(register).not.toHaveBeenCalled()
  })

  it('rejects unknown model tool arguments at the trust boundary', async () => {
    const ctx = await setup(baseConfig)
    const result = await execute(ctx, {
      description: 'bad args',
      prompt: 'Work.',
      typo: true,
    })
    expect(result.isError).toBe(true)
    expect(rendered(result)).toContain('unknown field(s): typo')
  })

  it('maps a foreground profile to the existing SubagentStartRequest seam', async () => {
    const { request, result } = await capturedForeground()
    expect(result.isError).toBe(false)
    expect(request?.agentOptions).toEqual({
      provider: 'fast-route', model: 'fast-model', maxTokens: 2048,
    })
    expect(request?.persona).toBe('Work quickly and return concise evidence.')
    expect(request?.toolFilter).toEqual({ allow: ['read', 'grep'] })
    expect(request?.maxDepth).toBe(2)
    expect(rendered(result)).toBe('child result')
    if (result.isError) throw new Error('expected foreground success')
    expect(result.value).toMatchObject({
      kind: 'foreground',
      profile: 'quick',
      resultContract: 'text',
      policyDigest: expect.stringMatching(/^sha256:/),
      catalogDigest: expect.stringMatching(/^sha256:/),
      resourceDigest: expect.stringMatching(/^sha256:/),
    })
  })

  it('freezes one exact route before start and never replays another route', async () => {
    const ctx = new Context()
    await mountAccountingServices(ctx)
    await ctx.plugin(AgentRegistry)
    let starts = 0
    let request: ResolvedSubagentStartRequest | undefined
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter(['models'], new RouteAdapter({
      small: {
        provider: 'models', id: 'small', name: 'Small',
        context: { contextWindow: 16_000 }, defaultMaxTokens: 2_000,
      },
      strong: {
        provider: 'models', id: 'strong', name: 'Strong',
        context: { contextWindow: 128_000 }, defaultMaxTokens: 32_000,
      },
    }))
    ctx.subagents.registerProvider(provider('spawn', {
      onStart: (value) => {
        starts += 1
        request = value
      },
    }))
    await ctx.plugin(legion, {
      toolName: 'legion',
      enableRunInBackground: true,
      profiles: {
        deep: {
          description: 'Route-planned work.',
          subagentProvider: 'spawn',
          routes: [
            {
              id: 'small', provider: 'models', model: 'small',
              constraints: { minContextTokens: 64_000, minEffectiveOutputTokens: 8_000 },
            },
            {
              id: 'strong', provider: 'models', model: 'strong', maxTokens: 16_000,
              constraints: { minContextTokens: 64_000, minEffectiveOutputTokens: 8_000 },
              instructions: 'Use strong-route evidence.',
            },
          ],
          persona: 'Base route persona.',
          maxDepth: 2,
          defaultRunInBackground: false,
        },
      },
      defaultProfile: 'deep',
    })

    const guidance = (await ctx.systemPrompt.assemble()).sections
      .find(section => section.name === 'tool:legion')?.text
    expect(guidance).toContain('small=models/small -> strong=models/strong')
    const result = await execute(ctx, { description: 'route work', prompt: 'Work.' })
    if (result.isError) throw new Error(rendered(result))
    expect(result.isError).toBe(false)
    expect(starts).toBe(1)
    expect(rendered(result)).toContain('selected Legion route strong')
    expect(request?.agentOptions).toEqual({ provider: 'models', model: 'strong', maxTokens: 16_000 })
    expect(request?.persona).toBe('Base route persona.\n\nUse strong-route evidence.')
    if (result.isError) throw new Error('expected route success')
    expect(result.value).toMatchObject({
      routePlan: {
        kind: 'selected-route-plan',
        selected: { id: 'strong', provider: 'models', model: 'strong' },
        decisions: [
          { kind: 'rejected', reasons: ['CONTEXT_CAPACITY_TOO_SMALL', 'EFFECTIVE_OUTPUT_BUDGET_TOO_SMALL'] },
          { kind: 'selected' },
        ],
        liveAvailability: { auth: 'unknown', quota: 'unknown', health: 'unknown' },
      },
    })
  })

  it('rechecks the selected LLM adapter at the child start edge', async () => {
    const ctx = new Context()
    await mountAccountingServices(ctx)
    await ctx.plugin(AgentRegistry)
    let starts = 0
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(LlmRuntime)
    let disposeAdapter: (() => void) | undefined
    const adapter = new RouteAdapter({}, () => disposeAdapter?.())
    disposeAdapter = ctx.llm.registerAdapter(['models'], adapter)
    ctx.subagents.registerProvider(provider('spawn', { onStart: () => { starts += 1 } }))
    await ctx.plugin(legion, {
      toolName: 'legion',
      enableRunInBackground: true,
      profiles: {
        deep: {
          description: 'Drifting route work.',
          subagentProvider: 'spawn',
          routes: [{ id: 'exact', provider: 'models', model: 'model' }],
          maxDepth: 2,
          defaultRunInBackground: false,
        },
      },
      defaultProfile: 'deep',
    })

    const result = await execute(ctx, { description: 'drift check', prompt: 'Work.' })
    expect(result.isError).toBe(true)
    expect(rendered(result)).toContain('disappeared before child start')
    expect(starts).toBe(0)
  })

  it('fails before child start when every exact route has a known static rejection', async () => {
    let starts = 0
    const ctx = new Context()
    await mountAccountingServices(ctx)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter(['models'], new RouteAdapter({
      model: new LlmError('unknown model', 'UNKNOWN_MODEL'),
    }))
    ctx.subagents.registerProvider(provider('spawn', { onStart: () => { starts += 1 } }))
    await ctx.plugin(legion, {
      toolName: 'legion',
      enableRunInBackground: true,
      profiles: {
        deep: {
          description: 'Unroutable work.',
          subagentProvider: 'spawn',
          routes: [{ id: 'missing', provider: 'models', model: 'model' }],
          maxDepth: 2,
          defaultRunInBackground: false,
        },
      },
      defaultProfile: 'deep',
    })

    const result = await execute(ctx, { description: 'unroutable', prompt: 'Work.' })
    expect(result.isError).toBe(true)
    expect(rendered(result)).toContain('no exact model route passed static preflight')
    expect(starts).toBe(0)
  })

  it('does not replay another route after a selected child fails', async () => {
    const ctx = new Context()
    await mountAccountingServices(ctx)
    await ctx.plugin(AgentRegistry)
    let starts = 0
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter(['models'], new RouteAdapter({}))
    ctx.subagents.registerProvider(provider('spawn', {
      stopReason: 'error',
      onStart: () => { starts += 1 },
    }))
    await ctx.plugin(legion, {
      toolName: 'legion',
      enableRunInBackground: true,
      profiles: {
        deep: {
          description: 'No replay work.',
          subagentProvider: 'spawn',
          routes: [
            { id: 'first', provider: 'models', model: 'first' },
            { id: 'second', provider: 'models', model: 'second' },
          ],
          maxDepth: 2,
          defaultRunInBackground: false,
        },
      },
      defaultProfile: 'deep',
    })

    const result = await execute(ctx, { description: 'no replay', prompt: 'Work.' })
    expect(result.isError).toBe(true)
    expect(starts).toBe(1)
    expect(rendered(result)).toContain('Legion child run failed')
  })

  it('surfaces the provider diagnostic beside the stop reason when the Host supplies one', async () => {
    const ctx = new Context()
    await mountAccountingServices(ctx)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter(['models'], new RouteAdapter({}))
    ctx.subagents.registerProvider(provider('spawn', {
      // `diagnostic` arrived in DSH 0.1.0-rc.8 and is absent below the declared
      // floor, so the literal is asserted rather than declared — the same
      // validated read settlement.ts performs on an untyped member.
      result: () => ({
        output: [],
        stopReason: 'error',
        diagnostic: 'provider gateway returned 502 after 3 attempts',
      } as SubagentResult),
    }))
    await ctx.plugin(legion, {
      toolName: 'legion',
      enableRunInBackground: false,
      profiles: {
        deep: {
          description: 'Diagnostic carrier.',
          subagentProvider: 'spawn',
          routes: [{ id: 'first', provider: 'models', model: 'first' }],
          maxDepth: 2,
          defaultRunInBackground: false,
        },
      },
      defaultProfile: 'deep',
    })

    const result = await execute(ctx, { description: 'diagnostic', prompt: 'Work.' })
    expect(result.isError).toBe(true)
    const text = rendered(result)
    // The stable stop-reason phrasing survives; the provider account is appended.
    expect(text).toContain('Legion child run failed')
    expect(text).toContain('provider gateway returned 502 after 3 attempts')
  })

  it('keeps the stop reason alone when the provider supplies no diagnostic', async () => {
    const ctx = new Context()
    await mountAccountingServices(ctx)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter(['models'], new RouteAdapter({}))
    ctx.subagents.registerProvider(provider('spawn', { stopReason: 'refusal' }))
    await ctx.plugin(legion, {
      toolName: 'legion',
      enableRunInBackground: false,
      profiles: {
        deep: {
          description: 'No diagnostic.',
          subagentProvider: 'spawn',
          routes: [{ id: 'first', provider: 'models', model: 'first' }],
          maxDepth: 2,
          defaultRunInBackground: false,
        },
      },
      defaultProfile: 'deep',
    })

    const result = await execute(ctx, { description: 'no diagnostic', prompt: 'Work.' })
    expect(result.isError).toBe(true)
    expect(rendered(result)).toContain('Legion child declined the task')
    expect(rendered(result)).not.toContain('provider diagnostic')
  })
})
