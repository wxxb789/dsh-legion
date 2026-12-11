import { describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime, MessageId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import SubagentRuntime, { NO_START_CAPABILITIES } from '@deepseek-ai/dsh-subagent'
import type { SubagentProvider, SubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import * as legion from '../src/index.ts'
import {
  RecordingPublisher, RouteAdapter, baseConfig, execute, legionParameterProperties,
  mountAccountingServices, parent, provider, rendered, setup,
} from './plugin-harness.ts'

describe('dsh-legion lifecycle and boundaries', () => {
  it('loads confined prompt fragments before registration and installs them as child persona', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-legion-plugin-resources-'))
    mkdirSync(join(root, 'resources', 'prompts'), { recursive: true })
    writeFileSync(join(root, 'resources', 'prompts', 'review.md'), 'Follow the resource instruction.')
    const ctx = new Context()
    await mountAccountingServices(ctx)
    await ctx.plugin(AgentRegistry)
    let request: SubagentStartRequest | undefined
    try {
      ctx.baseUrl = pathToFileURL(root).href + '/'
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(SubagentRuntime)
      ctx.subagents.registerProvider(provider('spawn', { onStart: value => { request = value } }))
      await ctx.plugin(legion, {
        toolName: 'legion',
        enableRunInBackground: true,
        resourceRoots: { local: 'resources' },
        maxResourceBytes: 65536,
        profiles: {
          review: {
            description: 'Resource review.',
            subagentProvider: 'spawn',
            maxDepth: 2,
            defaultRunInBackground: false,
            promptFiles: [{ root: 'local', path: 'prompts/review.md' }],
          },
        },
        defaultProfile: 'review',
      })
      const guidance = (await ctx.systemPrompt.assemble()).sections
        .find(section => section.name === 'tool:legion')?.text
      expect(guidance).toContain('instructions: 1 fragment(s)')
      const result = await execute(ctx, {
        description: 'resource review',
        prompt: 'Review the change.',
      })
      expect(result.isError).toBe(false)
      expect(request?.persona).toContain('## Legion profile instruction: local:prompts/review.md')
      expect(request?.persona).toContain('Follow the resource instruction.')
      if (result.isError) throw new Error('expected resource profile success')
      expect(result.value).toMatchObject({ resourceDigest: expect.stringMatching(/^sha256:/) })
    } finally {
      await ctx.fiber.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('passes a versioned output schema and returns detached structured review data', async () => {
    let request: SubagentStartRequest | undefined
    const structured = {
      verdict: 'needs-changes',
      summary: 'One issue.',
      findings: [{
        severity: 'high',
        title: 'Unsafe retry',
        detail: 'Replay may repeat mutation.',
        evidence: [{ source: 'src/retry.ts:9', detail: 'Starts another child.' }],
        recommendation: 'Use one recovery owner.',
      }],
      verification: ['reproduction test'],
    }
    const ctx = await setup({
      profiles: {
        review: {
          description: 'Structured review.',
          subagentProvider: 'spawn',
          maxDepth: 2,
          defaultRunInBackground: false,
          result: 'review-v1',
        },
      },
      defaultProfile: 'review',
    }, [provider('spawn', {
      structured,
      onStart: value => { request = value },
    })])

    const result = await execute(ctx, {
      description: 'review change',
      prompt: 'Review the change.',
    })

    expect(result.isError).toBe(false)
    expect(request?.outputSchema).toMatchObject({
      type: 'object',
      required: ['verdict', 'summary', 'findings', 'verification'],
    })
    if (result.isError) throw new Error('expected structured foreground success')
    expect(result.value).toMatchObject({
      kind: 'foreground',
      profile: 'review',
      resultContract: 'review-v1',
      structured,
    })
    expect((result.value as { structured: unknown }).structured).not.toBe(structured)
    expect(rendered(result)).toContain('"verdict": "needs-changes"')
  })

  it('rejects malformed provider-owned structured data and still disposes', async () => {
    let disposed = false
    const ctx = await setup({
      profiles: {
        review: {
          description: 'Structured review.',
          subagentProvider: 'spawn',
          maxDepth: 2,
          defaultRunInBackground: false,
          result: 'review-v1',
        },
      },
      defaultProfile: 'review',
    }, [provider('spawn', {
      structured: { verdict: 'maybe' },
      onDispose: () => { disposed = true },
    })])

    const result = await execute(ctx, {
      description: 'review change',
      prompt: 'Review the change.',
    })
    expect(result.isError).toBe(true)
    expect(rendered(result)).toContain('violated review-v1')
    expect(disposed).toBe(true)
  })

  it('starts the selected profile as a continuable child by default', async () => {
    const ctx = await setup(baseConfig)
    const publisher = new RecordingPublisher(ctx)
    const start = vi.spyOn(ctx.subagents, 'startContinuable').mockImplementation(async () => {
      expect(publisher.publications).toEqual([])
      return {
        childId: SessionId('durable-child'),
        messageId: MessageId('initial-message'),
      }
    })

    const result = await execute(ctx, {
      profile: 'deep',
      description: 'design architecture',
      prompt: 'Design the migration.',
    })

    expect(result.isError).toBe(false)
    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'spawn',
      request: expect.objectContaining({
        agentOptions: { provider: 'sota-route', model: 'sota-model' },
        maxDepth: 3,
      }),
    }))
    expect(rendered(result)).toContain('started Legion Specialist deep as subagent durable-child')
    expect(publisher.publications).toEqual([{
      type: 'clear-terminal',
      sessionId: 'parent',
    }])

    publisher.publications.length = 0
    start.mockRejectedValueOnce(new Error('continuable start rejected'))
    const rejected = await execute(ctx, {
      profile: 'deep',
      description: 'reject architecture',
      prompt: 'Do not clear.',
    })
    expect(rejected.isError).toBe(true)
    expect(publisher.publications).toEqual([])
  })

  it('passes Agent options, depth, persona, and tool filtering through an advertising continuable provider', async () => {
    const continuable = provider('continuable-only', {
      capabilities: { agentOptions: true, outputSchema: true, depthLimit: true, toolFilter: true, persona: true },
      continuable: true,
    })
    const ctx = await setup({
      profiles: {
        managed: {
          description: 'Continuable manager-owned composition.',
          subagentProvider: 'continuable-only',
          agentOptions: { model: 'managed-model' },
          persona: 'Use the child-scoped persona.',
          toolFilter: { deny: ['write'] },
          maxDepth: 2,
          defaultRunInBackground: true,
        },
      },
      defaultProfile: 'managed',
    }, [continuable])
    const start = vi.spyOn(ctx.subagents, 'startContinuable').mockResolvedValue({
      childId: SessionId('managed-child'),
      messageId: MessageId('managed-message'),
    })

    const result = await execute(ctx, {
      description: 'managed composition',
      prompt: 'Complete the delegated task.',
    })

    expect(result.isError).toBe(false)
    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'continuable-only',
      request: expect.objectContaining({
        agentOptions: { model: 'managed-model' },
        persona: 'Use the child-scoped persona.',
        toolFilter: { deny: ['write'] },
        maxDepth: 2,
      }),
    }))
  })

  it('fails loud with current Specialist copy when a foreground capability is unavailable', async () => {
    const external = provider('external', {
      capabilities: NO_START_CAPABILITIES,
      continuable: false,
    })
    await expect(setup({
      configVersion: 3,
      specialists: {
        product: {
          description: 'External product worker.',
          subagentProvider: 'external',
          maxDepth: 3,
          defaultRunInBackground: false,
        },
      },
      defaultSpecialist: 'product',
    }, [external])).rejects.toThrow(/PROFILE_DEPTH_UNSUPPORTED: provider "external"/)
  })

  it('treats abnormal child settlement as an error and preserves partial output', async () => {
    const ctx = await setup(baseConfig, [provider('spawn', {
      reply: 'partial evidence',
      stopReason: 'max-tokens',
    })])
    const result = await execute(ctx, {
      description: 'bounded work',
      prompt: 'Try until the limit.',
      run_in_background: false,
    })
    expect(result.isError).toBe(true)
    expect(rendered(result)).toContain('token limit')
    expect(rendered(result)).toContain('partial evidence')
  })

  it('preserves a result rejection and still disposes the foreground run', async () => {
    let disposed = false
    const ctx = await setup(baseConfig, [provider('spawn', {
      resultError: new Error('result channel failed'),
      onDispose: () => { disposed = true },
    })])
    const result = await execute(ctx, {
      description: 'failing result',
      prompt: 'Return a result.',
      run_in_background: false,
    })
    expect(result.isError).toBe(true)
    expect(rendered(result)).toContain('result channel failed')
    expect(disposed).toBe(true)
  })

  it('propagates foreground cancellation and still disposes the run', async () => {
    let started = false
    let observedAbort = false
    let disposed = false
    const cancelProvider: SubagentProvider = {
      name: 'cancel-aware',
      capabilities: { agentOptions: true, outputSchema: true, depthLimit: true, toolFilter: true, persona: true },
      inheritsParentContext: false,
      async start(request) {
        started = true
        const result = Promise.withResolvers<{
          output: Array<{ type: 'text'; text: string }>
          stopReason: 'aborted'
        }>()
        request.signal.addEventListener('abort', () => {
          observedAbort = true
          result.resolve({ output: [], stopReason: 'aborted' })
        }, { once: true })
        return {
          id: SessionId('cancelled-child'),
          localAgent: undefined,
          result: result.promise,
          async dispose() { disposed = true },
        }
      },
    }
    const ctx = await setup({
      profiles: {
        cancellable: {
          description: 'Cancellation-aware worker.',
          subagentProvider: 'cancel-aware',
          maxDepth: 2,
          defaultRunInBackground: false,
        },
      },
      defaultProfile: 'cancellable',
    }, [cancelProvider])
    const controller = new AbortController()
    const pending = execute(ctx, {
      description: 'cancel work',
      prompt: 'Wait for cancellation.',
    }, parent(), controller.signal)
    await vi.waitFor(() => { expect(started).toBe(true) })
    controller.abort('test cancellation')
    const result = await pending
    expect(result.isError).toBe(true)
    expect(observedAbort).toBe(true)
    expect(disposed).toBe(true)
  })

  it('bounds foreground cancellation even when child result ignores AbortSignal', async () => {
    let started = false
    let disposed = false
    const ctx = await setup(baseConfig, [provider('spawn', {
      onStart: () => { started = true },
      result: () => ({
        output: [],
        stopReason: 'completed',
      }),
      onDispose: () => { disposed = true },
    })])
    const original = ctx.subagents.getProvider('spawn')
    if (original === undefined) throw new Error('missing provider')
    const start = original.start.bind(original)
    vi.spyOn(original, 'start').mockImplementation(async request => {
      const child = await start(request)
      return { ...child, result: new Promise(() => {}) }
    })
    const controller = new AbortController()
    const pending = execute(ctx, {
      description: 'ignored cancellation',
      prompt: 'Never settle voluntarily.',
      run_in_background: false,
    }, parent(), controller.signal)
    await vi.waitFor(() => { expect(started).toBe(true) })
    controller.abort('bounded cancellation')
    await expect(pending).resolves.toMatchObject({ isError: true })
    expect(disposed).toBe(true)
  })

  it('reports a foreground disposal rejection after successful execution', async () => {
    const ctx = await setup(baseConfig, [provider('spawn', {
      disposeError: new Error('dispose channel failed'),
    })])
    const result = await execute(ctx, {
      description: 'failing dispose',
      prompt: 'Return a result.',
      run_in_background: false,
    })
    expect(result.isError).toBe(true)
    expect(rendered(result)).toContain('dispose channel failed')
  })

  it('retains both foreground execution and disposal failures', async () => {
    const ctx = await setup(baseConfig, [provider('spawn', {
      resultError: new Error('execution exploded'),
      disposeError: new Error('cleanup exploded'),
    })])
    const result = await execute(ctx, {
      description: 'double failure',
      prompt: 'Return a result.',
      run_in_background: false,
    })
    expect(result.isError).toBe(true)
    expect(rendered(result)).toContain('execution exploded')
    expect(rendered(result)).toContain('cleanup exploded')
  })

  it('exposes only profiles whose subagent provider is currently registered', async () => {
    const ctx = await setup({
      profiles: {
        local: {
          description: 'Available local worker.',
          subagentProvider: 'spawn',
          maxDepth: 2,
          defaultRunInBackground: false,
        },
        remote: {
          description: 'Unavailable remote worker.',
          subagentProvider: 'remote-provider',
          maxDepth: 'provider-managed',
          defaultRunInBackground: false,
        },
      },
      defaultProfile: 'remote',
    })
    const schema = ctx.tools.schemas().find(item => item.name === 'legion')
    const parameters = schema?.parameters as {
      properties: Record<string, { enum?: string[] }>
      required?: string[]
    }
    expect(parameters.properties.specialist?.enum).toEqual(['local'])
    expect(parameters.required).toContain('specialist')
    const guidance = (await ctx.systemPrompt.assemble()).sections
      .find(section => section.name === 'tool:legion')?.text
    expect(guidance).toContain('`local`')
    expect(guidance).not.toContain('`remote`')
  })

  it('tracks provider lifecycle and hides dead profiles from tool and prompt surfaces', async () => {
    const ctx = await setup({
      profiles: {
        delayed: {
          description: 'Late provider worker.',
          subagentProvider: 'delayed-provider',
          maxDepth: 2,
          defaultRunInBackground: false,
        },
      },
      defaultProfile: 'delayed',
    }, [])
    expect(ctx.tools.schemas().some(schema => schema.name === 'legion')).toBe(false)
    expect((await ctx.systemPrompt.assemble()).sections
      .find(section => section.name === 'tool:legion')?.text).toBe('')

    const remove = ctx.subagents.registerProvider(provider('delayed-provider'))
    expect(ctx.tools.schemas().some(schema => schema.name === 'legion')).toBe(true)
    expect((await ctx.systemPrompt.assemble()).sections
      .find(section => section.name === 'tool:legion')?.text).toContain('`delayed`')

    remove()
    expect(ctx.tools.schemas().some(schema => schema.name === 'legion')).toBe(false)
    expect((await ctx.systemPrompt.assemble()).sections
      .find(section => section.name === 'tool:legion')?.text).toBe('')
  })

  it('tracks LLM adapter lifecycle for routed profile activation', async () => {
    const ctx = new Context()
    await mountAccountingServices(ctx)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(LlmRuntime)
    ctx.subagents.registerProvider(provider('spawn'))
    await ctx.plugin(legion, {
      toolName: 'legion',
      enableRunInBackground: true,
      profiles: {
        deep: {
          description: 'Routed lifecycle work.',
          subagentProvider: 'spawn',
          routes: [{ id: 'exact', provider: 'models', model: 'model' }],
          maxDepth: 2,
          defaultRunInBackground: false,
        },
      },
      defaultProfile: 'deep',
    })
    expect(ctx.tools.schemas().some(schema => schema.name === 'legion')).toBe(false)

    const dispose = ctx.llm.registerAdapter(['models'], new RouteAdapter({}))
    expect(ctx.tools.schemas().some(schema => schema.name === 'legion')).toBe(true)
    await dispose()
    expect(ctx.tools.schemas().some(schema => schema.name === 'legion')).toBe(false)
  })

  it('recovers routed tool registration after a transient same-name conflict', async () => {
    const ctx = new Context()
    await mountAccountingServices(ctx)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(LlmRuntime)
    ctx.subagents.registerProvider(provider('spawn'))
    await ctx.plugin(legion, {
      toolName: 'legion',
      enableRunInBackground: true,
      profiles: {
        deep: {
          description: 'Conflict recovery work.',
          subagentProvider: 'spawn',
          routes: [{ id: 'exact', provider: 'models', model: 'model' }],
          maxDepth: 2,
          defaultRunInBackground: false,
        },
      },
      defaultProfile: 'deep',
    })
    const disposeConflict = ctx.tools.register(defineTool({
      name: 'legion',
      description: 'conflicting tool',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { conflict: { type: 'boolean', required: true } },
        },
        render: () => [{ type: 'text', text: 'conflict' }],
      },
      execute: async () => ({ conflict: true }),
    }))
    ctx.llm.registerAdapter(['models'], new RouteAdapter({}))
    expect(ctx.tools.schemas().find(schema => schema.name === 'legion')?.description)
      .toBe('conflicting tool')

    disposeConflict()
    expect(ctx.tools.schemas().find(schema => schema.name === 'legion')?.description)
      .toContain('configured Legion Specialist')
  })

  it('omits and enforces run_in_background when disabled', async () => {
    const ctx = await setup({ ...baseConfig, enableRunInBackground: false })
    const schema = ctx.tools.schemas().find(item => item.name === 'legion')
    if (schema === undefined) throw new Error('expected Legion tool schema')
    const properties = (schema.parameters as { properties: Record<string, unknown> }).properties
    expect(properties).not.toHaveProperty('run_in_background')

    const forced = await execute(ctx, {
      description: 'force background',
      prompt: 'Work.',
      run_in_background: true,
    })
    expect(forced.isError).toBe(true)
    expect(rendered(forced)).toContain('run_in_background is disabled')
  })

  it('rejects unknown config fields before publishing tool or prompt effects', async () => {
    const ctx = new Context()
    await mountAccountingServices(ctx)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(SubagentRuntime)
    ctx.subagents.registerProvider(provider('spawn'))
    await expect(ctx.plugin(legion, {
      toolName: 'legion',
      enableRunInBackground: true,
      profiles: {
        quick: {
          description: 'Quick work.',
          subagentProvider: 'spawn',
          maxDepth: 1,
          defaultRunInBackground: false,
          typo: true,
        },
      },
    } as never)).rejects.toThrow(/unknown field.*typo/)
    expect(ctx.tools.schemas().some(schema => schema.name === 'legion')).toBe(false)
    expect((await ctx.systemPrompt.assemble()).sections
      .find(section => section.name === 'tool:legion')).toBeUndefined()
  })

  it('fails closed on a missing prompt fragment before publishing effects', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-legion-missing-resource-'))
    mkdirSync(join(root, 'resources'))
    const ctx = new Context()
    await mountAccountingServices(ctx)
    await ctx.plugin(AgentRegistry)
    ctx.baseUrl = pathToFileURL(root).href + '/'
    try {
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(SubagentRuntime)
      ctx.subagents.registerProvider(provider('spawn'))
      await expect(ctx.plugin(legion, {
        toolName: 'legion',
        enableRunInBackground: true,
        resourceRoots: { local: 'resources' },
        profiles: {
          quick: {
            description: 'Quick work.',
            subagentProvider: 'spawn',
            maxDepth: 1,
            defaultRunInBackground: false,
            promptFiles: [{ root: 'local', path: 'missing.md' }],
          },
        },
      })).rejects.toThrow(/does not exist/)
      expect(ctx.tools.schemas().some(schema => schema.name === 'legion')).toBe(false)
    } finally {
      await ctx.fiber.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects invalid cross-field configuration during activation', async () => {
    await expect(setup({
      profiles: {
        quick: {
          description: 'Quick work.',
          subagentProvider: 'spawn',
          maxDepth: 1,
          defaultRunInBackground: false,
        },
      },
      defaultProfile: 'unknown',
    })).rejects.toThrow('defaultProfile "unknown" does not exist')
  })

  it('fails closed durable mutation while preserving the ephemeral path on rc.6', async () => {
    let starts = 0
    const ctx = await setup({
      ...baseConfig,
      configVersion: 2,
      enableStrategies: true,
      enableDurableRuns: true,
      teams: {
        fallback: {
          description: 'Ephemeral fallback team.',
          members: { worker: { profile: 'quick' } },
        },
      },
      strategies: {
        fallback: {
          description: 'One-stage fallback.',
          team: 'fallback',
          stages: [{
            kind: 'delegate',
            id: 'execute',
            member: 'worker',
            inputs: [{ artifact: 'objective', contract: 'objective-v1' }],
            output: { artifact: 'result', contract: 'text' },
            prompt: 'Execute once.',
          }],
          completion: { artifact: 'result', contract: 'text' },
          limits: {
            maxAgents: 1, maxConcurrent: 1, deadlineMs: 60_000,
            maxOutputBytes: 65_536,
          },
          memberFailure: 'fail',
        },
      },
    }, [provider('spawn', { onStart() { starts += 1 } })])
    try {
      expect(legion.durableActivationAvailable(
        legion.detectDurableCapabilities(ctx as never),
      )).toBe(false)
      expect(Object.keys(legionParameterProperties(ctx))).not.toContain('execution')
      const result = await execute(ctx, {
        profile: 'quick',
        description: 'Ephemeral fallback.',
        prompt: 'Run through the existing ephemeral path.',
      })
      if (result.isError) throw new Error(rendered(result))
      expect(result.isError).toBe(false)
      expect(starts).toBe(1)
      const durable = await execute(ctx, {
        kind: 'strategy',
        strategy: 'fallback',
        objective: 'Must not start without Host coordination.',
        execution: { durability: 'journal', advancement: 'checkpoint' },
      })
      expect(durable.isError).toBe(true)
      expect(rendered(durable)).toContain('LEGION_DURABLE_COORDINATION_UNAVAILABLE')
      expect(starts).toBe(1)
      expect(legion.detectDurableCapabilities(ctx as never).durableMutation).toBe(false)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('requires a calling Agent', async () => {
    const ctx = await setup(baseConfig)
    const result = await execute(ctx, {
      description: 'orphan call',
      prompt: 'Work.',
    }, null)
    expect(result.isError).toBe(true)
    expect(rendered(result)).toContain('requires a calling agent')
  })
})
