import { Context, Service } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent, type AgentStatus } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-compaction'
import { MessageId, type TokenUsage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm-retry'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SqliteSessionQuery from '@deepseek-ai/dsh-session-query-sqlite'
import SubagentRuntime, {
  type SubagentProvider,
  type SubagentResult,
} from '@deepseek-ai/dsh-subagent'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import {
  RunReceiptFeed,
  type RunReceipt,
  type ReceiptPublication,
  type ReceiptPublicationResult,
  type RunReceiptPublisher,
} from 'dsh-legion-receipts'
import { afterEach } from 'vitest'
import { compileCatalog } from '../src/compiler.ts'
import { materializeConfig, type Config } from '../src/config.ts'
import { createStrategyExecutionSnapshot } from '../src/execution.ts'
import { DEFAULT_CATALOG_LAYER } from '../src/default-catalog.ts'
import { compileOrchestrationCatalog, compileStrategy } from '../src/orchestration.ts'

export const contexts: Context[] = []
export const FULL_PROVIDER_CAPABILITIES = {
  agentOptions: true,
  outputSchema: true,
  depthLimit: true,
  toolFilter: true,
  persona: true,
} as const satisfies SubagentProvider['capabilities']

export function registerContextCleanup(): void {
  afterEach(async () => {
    await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  })
}

export class RecordingPublisher extends RunReceiptFeed implements RunReceiptPublisher {
  readonly publications: ReceiptPublication[] = []

  constructor(
    ctx: Context,
    private readonly forcedResult?: ReceiptPublicationResult,
  ) {
    super(ctx)
  }

  override publish(session: Parameters<RunReceiptPublisher['publish']>[0], publication: ReceiptPublication) {
    this.publications.push(publication)
    return this.forcedResult ?? super.publish(session, publication)
  }
}

export class IncompatiblePublisher extends Service {
  constructor(ctx: Context) {
    super(ctx, 'legionReceipts')
  }

  publish(): unknown {
    return { ok: false, code: 'future-publication-result' }
  }
}

export class LegacyTokenMeter extends Service {
  constructor(ctx: Context) {
    super(ctx, 'tokenMeter')
  }

  measure(session: Session): { logRevision: number } {
    const events = (session as unknown as { events?: readonly unknown[] }).events
    if (events === undefined) throw new Error('legacy Session exposes no events snapshot')
    return { logRevision: events.length }
  }
}

export function latestReceipt(publisher: RecordingPublisher): RunReceipt {
  const publication = publisher.publications.findLast(item => item.type === 'replace')
  if (publication?.type !== 'replace') throw new Error('expected a Receipt replacement')
  return publication.receipt
}

export function completed(text = 'done'): SubagentResult {
  return { output: [{ type: 'text', text }], stopReason: 'completed' }
}

export function setStatus(agent: Agent, status: AgentStatus): void {
  ;(agent as { status: AgentStatus }).status = status
}

export function assistantUsage(session: Session, turn: number, step: number, usage: TokenUsage): void {
  session.append('assistant/message', {
    turn,
    step,
    message: {
      id: MessageId(`message-${String(session.seq)}`),
      role: 'assistant',
      content: [{ type: 'text', text: 'done' }],
      source: { kind: 'model', provider: 'test-provider', model: 'test-model' },
    },
    usage,
  }, { surfaceOp: 'append' })
}

export function appendUsageTurn(session: Session, usage: TokenUsage, turn = 1): void {
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step: 1 })
  assistantUsage(session, turn, 1, usage)
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

export function appendRetryTurn(session: Session): void {
  const turn = 1
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step: 1 })
  session.append('assistant/chunk', {
    turn,
    step: 1,
    chunk: {
      type: 'usage',
      usage: { inputTokens: 10, outputTokens: 2, totalTokens: 15, cacheReadTokens: 3, cacheWriteTokens: 0 },
    },
  })
  session.append('assistant/chunk', {
    turn,
    step: 1,
    chunk: { type: 'finish', reason: { kind: 'error', failure: { code: 'TEST', message: 'retry' } } },
  })
  session.append('llm/retry', { turn, step: 1, failure: { code: 'TEST', message: 'retry' } } as never)
  session.append('llm/retry-started', { turn, step: 1, retry: 1 } as never)
  assistantUsage(session, turn, 1, {
    inputTokens: 4,
    outputTokens: 1,
    totalTokens: 7,
    cacheReadTokens: 2,
    cacheWriteTokens: 0,
  })
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

export function executionPlan() {
  const authored: Config = {
    configVersion: 2,
    toolName: 'legion',
    enableRunInBackground: false,
    profiles: {
      worker: {
        description: 'Worker.',
        subagentProvider: 'remote',
        maxDepth: 2,
        defaultRunInBackground: false,
        result: 'text',
      },
    },
    teams: {
      solo: {
        description: 'Solo.',
        members: { worker: { profile: 'worker' } },
        limits: { maxMembers: 1, maxConcurrentMembers: 1 },
      },
    },
    strategies: {
      single: {
        description: 'Single.',
        team: 'solo',
        stages: [{
          kind: 'delegate',
          id: 'work',
          member: 'worker',
          inputs: [{ artifact: 'objective', contract: 'objective-v1' }],
          output: { artifact: 'result', contract: 'text' },
          prompt: 'Work.',
        }],
        completion: { artifact: 'result', contract: 'text' },
        limits: { maxAgents: 1, maxConcurrent: 1, deadlineMs: 60_000, maxOutputBytes: 64_000 },
        memberFailure: 'fail',
      },
    },
  }
  const catalog = compileCatalog(materializeConfig(authored), {
    providers: {
      remote: {
        continuable: false,
        capabilities: FULL_PROVIDER_CAPABILITIES,
      },
    },
  })
  const orchestration = compileOrchestrationCatalog(catalog)
  const compiled = compileStrategy(orchestration, { strategy: 'single', objective: 'Do it.' })
  if (!compiled.ok) throw new Error('expected strategy plan')
  return { snapshot: createStrategyExecutionSnapshot(catalog, orchestration), plan: compiled.plan }
}

export function independentReviewPlan() {
  const catalog = compileCatalog(materializeConfig({
    configVersion: 2,
    toolName: 'legion',
    enableRunInBackground: false,
    catalogLayers: [DEFAULT_CATALOG_LAYER],
    profiles: {
      deep: { description: 'Deep.', subagentProvider: 'remote', maxDepth: 2, defaultRunInBackground: false, result: 'text' },
      quick: { description: 'Quick.', subagentProvider: 'remote', maxDepth: 2, defaultRunInBackground: false, result: 'text' },
      review: { description: 'Review.', subagentProvider: 'remote', maxDepth: 2, defaultRunInBackground: false, result: 'review-v1' },
    },
  }), {
    providers: {
      remote: {
        continuable: false,
        capabilities: FULL_PROVIDER_CAPABILITIES,
      },
    },
  })
  const orchestration = compileOrchestrationCatalog(catalog)
  const compiled = compileStrategy(orchestration, { strategy: 'independent-review', objective: 'Review it.' })
  if (!compiled.ok) throw new Error('expected independent-review plan')
  return { snapshot: createStrategyExecutionSnapshot(catalog, orchestration), plan: compiled.plan }
}

export async function setup(provider: SubagentProvider, observation = false) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  const projectionRow = observation ? ctx.plugin(SessionProjectionRegistry) : undefined
  if (projectionRow !== undefined) await projectionRow
  const tokenMeterRow = observation ? ctx.plugin(TokenMeter) : undefined
  if (tokenMeterRow !== undefined) await tokenMeterRow
  if (observation) await ctx.plugin(SqliteSessionQuery, { path: ':memory:', openAt: 'never' })
  await ctx.plugin(SubagentRuntime)
  ctx.subagents.registerProvider(provider)
  const session = ctx.sessions.create(SessionId(`receipt-parent-${String(contexts.length)}`))
  const parent = { id: session.id, session } as unknown as Agent
  return { ctx, session, parent, projectionRow, tokenMeterRow }
}
