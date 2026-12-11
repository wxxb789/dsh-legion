import { Context, Service } from '@deepseek-ai/cordis'
import {
  ToolCallId,
  LlmAdapter,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import type {
  ResolvedSubagentStartRequest,
  SubagentProvider,
  SubagentResult,
  SubagentStartRequest,
} from '@deepseek-ai/dsh-subagent'
import type {
  ReceiptPublication,
  ReceiptPublicationResult,
  RunReceiptPublisher,
} from 'dsh-legion-receipts'
import * as legion from '../src/index.ts'

export const signal = new AbortController().signal
let callSequence = 0


export class RecordingPublisher extends Service implements RunReceiptPublisher {
  readonly publications: ReceiptPublication[] = []

  constructor(
    ctx: Context,
    private readonly result: ReceiptPublicationResult = { ok: true, changed: true, revision: 1 },
  ) {
    super(ctx, 'legionReceipts')
  }

  publish(_session: Parameters<RunReceiptPublisher['publish']>[0], publication: ReceiptPublication) {
    this.publications.push(publication)
    return this.result
  }
}

export class RouteAdapter extends LlmAdapter {
  constructor(
    private readonly models: Readonly<Record<string, LlmResolvedModelInfo | Error>>,
    private readonly onResolve?: () => void,
  ) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    this.onResolve?.()
    const value = this.models[model]
    return value instanceof Error
      ? Promise.reject(value)
      : Promise.resolve(value ?? { provider, id: model, name: model })
  }

  async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export function parent(id = 'parent'): Agent {
  const session = Session.create(SessionId(id))
  return { id: session.id, session } as unknown as Agent
}

export function provider(
  name: string,
  options: {
    reply?: string
    stopReason?: 'completed' | 'error' | 'aborted' | 'max-tokens' | 'refusal'
    capabilities?: SubagentProvider['capabilities']
    continuable?: boolean
    resultError?: Error
    result?: (request: ResolvedSubagentStartRequest) => Promise<SubagentResult> | SubagentResult
    structured?: unknown
    disposeError?: Error
    onDispose?: () => void
    onStart?: (request: ResolvedSubagentStartRequest) => void
  } = {},
): SubagentProvider {
  const result: SubagentProvider = {
    name,
    capabilities: options.capabilities ?? {
      agentOptions: true,
      outputSchema: true,
      depthLimit: true,
      toolFilter: true,
      persona: true,
    },
    inheritsParentContext: false,
    async start(request) {
      options.onStart?.(request)
      return {
        id: SessionId(`${name}-child`),
        localAgent: undefined,
        result: options.resultError === undefined
          ? Promise.resolve(options.result?.(request) ?? {
              output: [{ type: 'text', text: options.reply ?? 'child result' }],
              ...options.structured === undefined ? {} : { structured: options.structured },
              stopReason: options.stopReason ?? 'completed',
            })
          : Promise.reject(options.resultError),
        async dispose() {
          options.onDispose?.()
          if (options.disposeError !== undefined) throw options.disposeError
        },
      }
    },
  }
  if (options.continuable !== false) {
    result.prepareContinuable = async () => ({})
  }
  return result
}

export async function mountAccountingServices(ctx: Context): Promise<void> {
  await ctx.plugin(SessionStore)
}

export async function setup(
  config: unknown,
  providers: SubagentProvider[] = [provider('spawn')],
): Promise<Context> {
  const ctx = new Context()
  await mountAccountingServices(ctx)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(SubagentRuntime)
  for (const item of providers) ctx.subagents.registerProvider(item)
  await ctx.plugin(legion, config as legion.LegionConfig)
  return ctx
}

export function execute(
  ctx: Context,
  args: unknown,
  agent: Agent | null = parent(),
  callSignal: AbortSignal = signal,
) {
  return ctx.tools.execute({
    signal: callSignal,
    callId: ToolCallId(`legion-${++callSequence}`),
    name: 'legion',
    arguments: args,
    ...agent === null ? {} : { agent },
  })
}

export function rendered(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

export function legionParameterProperties(ctx: Context): Record<string, { enum?: string[]; required?: boolean }> {
  const schema = ctx.tools.schemas().find(item => item.name === 'legion')
  if (schema === undefined) throw new Error('expected Legion tool schema')
  const parameters = schema.parameters as {
    properties?: Record<string, { enum?: string[]; required?: boolean }>
    oneOf?: Array<{ properties?: Record<string, { enum?: string[]; required?: boolean }> }>
  }
  if (parameters.properties !== undefined) return parameters.properties
  return Object.assign({}, ...parameters.oneOf?.map(branch => branch.properties ?? {}) ?? [])
}

export const baseConfig = {
  profiles: {
    quick: {
      description: 'Cheap exploration and summaries.',
      subagentProvider: 'spawn',
      agentOptions: { provider: 'fast-route', model: 'fast-model', maxTokens: 2048 },
      persona: 'Work quickly and return concise evidence.',
      toolFilter: { allow: ['read', 'grep'] },
      maxDepth: 2,
      defaultRunInBackground: false,
    },
    deep: {
      description: 'Complex implementation and architecture.',
      subagentProvider: 'spawn',
      agentOptions: { provider: 'sota-route', model: 'sota-model' },
      maxDepth: 3,
      defaultRunInBackground: true,
    },
  },
  defaultProfile: 'quick',
}

export async function capturedForeground(): Promise<{
  request: SubagentStartRequest | undefined
  ctx: Context
  result: Awaited<ReturnType<typeof execute>>
}> {
  let request: SubagentStartRequest | undefined
  const capture = provider('spawn', { onStart: value => { request = value } })
  const ctx = await setup(baseConfig, [capture])
  const result = await execute(ctx, {
    description: 'scan repository',
    prompt: 'Find the relevant modules.',
    run_in_background: false,
  })
  return { request, ctx, result }
}
