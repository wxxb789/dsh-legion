import { emitAgentEvent, type Agent } from '@deepseek-ai/dsh-agent'
import { Session, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { ResolvedSubagentStartRequest, SubagentResult } from '@deepseek-ai/dsh-subagent'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { RunReceiptFeed, RunReceiptSchema, type ReceiptFeedFrame } from 'dsh-legion-receipts'
import { describe, expect, it } from 'vitest'
import { executeStrategyPlan } from '../src/execution.ts'
import { CohortRunId } from '../src/identity.ts'
import { createRunReceipt, finishRunReceipt } from '../src/run-receipt.ts'
import {
  FULL_PROVIDER_CAPABILITIES, IncompatiblePublisher, RecordingPublisher,
  appendRetryTurn, appendUsageTurn, assistantUsage, completed, executionPlan,
  independentReviewPlan, latestReceipt, registerContextCleanup, setStatus, setup,
} from './run-receipt-harness.ts'

registerContextCleanup()

describe('Run Receipt public publication and degraded execution', () => {
  it('cancels unstarted stages when a multi-stage run fails', () => {
    const { plan } = independentReviewPlan()
    const running = createRunReceipt(
      plan,
      CohortRunId('team-run-00000000-0000-4000-8000-000000000099'),
      SessionId('failed-stage-parent'),
      1,
    )
    const failed = finishRunReceipt(running, 'failed', 2)
    expect(failed.stages.map(stage => stage.status)).toEqual(['cancelled', 'cancelled'])
    expect(RunReceiptSchema.safeParse(failed).success).toBe(true)
  })

  it('derives settlement from the plan without publishing child lastAssistantMessage', async () => {
    const narration = 'MODEL_NARRATION_SENTINEL_claims_failure_and_extra_stage'
    const runtime = await setup({
      name: 'remote',
      capabilities: FULL_PROVIDER_CAPABILITIES,
      inheritsParentContext: false,
      async start() {
        return {
          id: SessionId('narrating-remote-child'),
          localAgent: undefined,
          result: Promise.resolve({
            output: [{ type: 'text', text: narration }],
            stopReason: 'completed',
          }),
          async dispose() {},
        }
      },
    })
    let lifecycleSawSentinel = false
    runtime.ctx.on('subagent/end', (info) => {
      lifecycleSawSentinel ||= JSON.stringify(info.lastAssistantMessage).includes(narration)
    })
    const publisher = new RecordingPublisher(runtime.ctx)
    const { snapshot, plan } = executionPlan()

    const outcome = await executeStrategyPlan(
      runtime.ctx,
      snapshot,
      plan,
      runtime.parent,
      new AbortController().signal,
    )

    expect(outcome.kind).toBe('completed')
    const receipt = latestReceipt(publisher)
    expect(receipt.outcome).toBe('completed')
    expect(receipt.stages).toMatchObject([{ id: 'work', status: 'completed' }])
    expect(receipt.stages).toHaveLength(1)
    expect(receipt.participation.rows[0]?.stopReason).toBe('completed')
    expect(lifecycleSawSentinel).toBe(true)
    expect(JSON.stringify(publisher.publications)).not.toContain(narration)
  })

  it('publishes the complete frozen graph before the first child starts without a Session event', async () => {
    const gate = Promise.withResolvers<SubagentResult>()
    const observed = Promise.withResolvers<void>()
    let preStart!: ReceiptFeedFrame
    let feed!: RunReceiptFeed
    const runtime = await setup({
      name: 'remote',
      capabilities: FULL_PROVIDER_CAPABILITIES,
      inheritsParentContext: false,
      async start() {
        const abort = new AbortController()
        const iterator = feed.follow(String(runtime.session.id), abort.signal)[Symbol.asyncIterator]()
        const next = await iterator.next()
        abort.abort()
        await iterator.return?.()
        if (next.done) throw new Error('expected baseline')
        preStart = next.value
        observed.resolve()
        return {
          id: SessionId('accepted-remote-child'),
          localAgent: undefined,
          result: gate.promise,
          async dispose() {},
        }
      },
    })
    feed = new RunReceiptFeed(runtime.ctx)
    const { snapshot, plan } = executionPlan()

    const pending = executeStrategyPlan(
      runtime.ctx,
      snapshot,
      plan,
      runtime.parent,
      new AbortController().signal,
    )
    await observed.promise
    expect(preStart.type).toBe('baseline')
    if (preStart.type !== 'baseline') throw new Error('expected baseline')
    expect(preStart.value.receipts).toHaveLength(1)
    expect(preStart.value.receipts[0]).toMatchObject({
      outcome: 'running',
      stages: [{
        id: 'work',
        kind: 'dsh-delegate',
        member: 'worker',
        expectedChildren: 1,
        status: 'pending',
        after: [],
      }],
      participation: { rows: [] },
    })
    expect(Object.isFrozen(preStart.value.receipts[0])).toBe(true)
    gate.resolve(completed())
    const outcome = await pending

    if (outcome.kind === 'failed') throw new Error(outcome.failure.message)
    expect(outcome.kind).toBe('completed')
    expect(runtime.session.snapshotEvents().some(event => event.type === ('legion/run-receipt' as never))).toBe(false)
    expect(outcome.receipt.feed).toEqual({ status: 'available', failure: null })
  })

  it('keeps ordinary Strategy execution when the publisher and observation services are missing', async () => {
    const runtime = await setup({
      name: 'remote',
      capabilities: FULL_PROVIDER_CAPABILITIES,
      inheritsParentContext: false,
      async start() {
        return {
          id: SessionId('missing-publisher-child'),
          localAgent: undefined,
          result: Promise.resolve(completed()),
          async dispose() {},
        }
      },
    })
    const { snapshot, plan } = executionPlan()

    const outcome = await executeStrategyPlan(
      runtime.ctx,
      snapshot,
      plan,
      runtime.parent,
      new AbortController().signal,
    )

    expect(outcome.kind).toBe('completed')
    expect(outcome.receipt).toMatchObject({
      participationCounts: { total: 1, local: 0, remote: 1, ended: 1 },
      coverage: { participation: 'partial', timing: 'partial', tokens: 'unavailable' },
      feed: { status: 'unavailable', failure: 'publisher-unavailable' },
    })
    expect(Object.values(outcome.receipt).some(Array.isArray)).toBe(false)
  })

  it('publishes later snapshots without hiding an earlier feed gap', async () => {
    const result = Promise.withResolvers<SubagentResult>()
    let started = false
    const runtime = await setup({
      name: 'remote',
      capabilities: FULL_PROVIDER_CAPABILITIES,
      inheritsParentContext: false,
      async start() {
        started = true
        return {
          id: SessionId('late-publisher-child'),
          localAgent: undefined,
          result: result.promise,
          async dispose() {},
        }
      },
    })
    const { snapshot, plan } = executionPlan()

    const pending = executeStrategyPlan(
      runtime.ctx,
      snapshot,
      plan,
      runtime.parent,
      new AbortController().signal,
    )
    await expect.poll(() => started).toBe(true)
    const publisher = new RecordingPublisher(runtime.ctx)
    result.resolve(completed())
    const outcome = await pending

    expect(outcome.kind).toBe('completed')
    expect(outcome.receipt.feed).toEqual({ status: 'unavailable', failure: 'publisher-unavailable' })
    expect(publisher.publications.some(item => item.type === 'replace')).toBe(true)
  })

  it('records a rejected publication without changing the Strategy outcome', async () => {
    const runtime = await setup({
      name: 'remote',
      capabilities: FULL_PROVIDER_CAPABILITIES,
      inheritsParentContext: false,
      async start() {
        return {
          id: SessionId('rejected-publisher-child'),
          localAgent: undefined,
          result: Promise.resolve(completed()),
          async dispose() {},
        }
      },
    })
    new RecordingPublisher(runtime.ctx, { ok: false, code: 'session-byte-cap' })
    const { snapshot, plan } = executionPlan()

    const outcome = await executeStrategyPlan(
      runtime.ctx,
      snapshot,
      plan,
      runtime.parent,
      new AbortController().signal,
    )

    expect(outcome.kind).toBe('completed')
    expect(outcome.receipt.feed).toEqual({ status: 'rejected', failure: 'session-byte-cap' })
  })

  it('classifies an unknown publication result as incompatible without changing execution', async () => {
    const runtime = await setup({
      name: 'remote',
      capabilities: FULL_PROVIDER_CAPABILITIES,
      inheritsParentContext: false,
      async start() {
        return {
          id: SessionId('incompatible-publisher-child'),
          localAgent: undefined,
          result: Promise.resolve(completed()),
          async dispose() {},
        }
      },
    })
    new IncompatiblePublisher(runtime.ctx)
    const { snapshot, plan } = executionPlan()

    const outcome = await executeStrategyPlan(
      runtime.ctx,
      snapshot,
      plan,
      runtime.parent,
      new AbortController().signal,
    )

    expect(outcome.kind).toBe('completed')
    expect(outcome.receipt.feed).toEqual({ status: 'incompatible', failure: 'publisher-result' })
  })

  it('binds remote lifecycle start and end that both arrive before the returned run is observed', async () => {
    const runtime = await setup({
      name: 'remote',
      capabilities: FULL_PROVIDER_CAPABILITIES,
      inheritsParentContext: false,
      async start() {
        return {
          id: SessionId('already-settled-remote'),
          localAgent: undefined,
          result: Promise.resolve(completed()),
          async dispose() {},
        }
      },
    })
    const publisher = new RecordingPublisher(runtime.ctx)
    const { snapshot, plan } = executionPlan()

    const outcome = await executeStrategyPlan(
      runtime.ctx,
      snapshot,
      plan,
      runtime.parent,
      new AbortController().signal,
    )

    expect(outcome.kind).toBe('completed')
    expect(latestReceipt(publisher).participation.rows).toEqual([expect.objectContaining({
      childId: 'already-settled-remote',
      runId: expect.any(String),
      provider: 'remote',
      source: 'remote',
      state: 'ended',
      stopReason: 'completed',
      timing: { status: 'reported', elapsedMs: expect.any(Number), source: 'host-lifecycle' },
    })])
  })

  it('keeps interleaved Strategy and direct starts isolated by returned child identity', async () => {
    const results = Array.from({ length: 3 }, () => Promise.withResolvers<SubagentResult>())
    let starts = 0
    const runtime = await setup({
      name: 'remote',
      capabilities: FULL_PROVIDER_CAPABILITIES,
      inheritsParentContext: false,
      async start() {
        const index = starts++
        return {
          id: SessionId(`interleaved-${String(index)}`),
          localAgent: undefined,
          result: results[index]!.promise,
          async dispose() {},
        }
      },
    })
    const publisher = new RecordingPublisher(runtime.ctx)
    const { snapshot, plan } = executionPlan()
    const first = executeStrategyPlan(runtime.ctx, snapshot, plan, runtime.parent, new AbortController().signal)
    await expect.poll(() => starts).toBe(1)
    const second = executeStrategyPlan(runtime.ctx, snapshot, plan, runtime.parent, new AbortController().signal)
    await expect.poll(() => starts).toBe(2)
    const direct = await runtime.ctx.subagents.start('remote', {
      parent: runtime.parent,
      prompt: [{ type: 'text', text: 'direct' }],
      signal: new AbortController().signal,
    })
    await expect.poll(() => starts).toBe(3)

    results[2]!.resolve(completed('direct'))
    await direct.result
    await direct.dispose()
    results[1]!.resolve(completed('second'))
    results[0]!.resolve(completed('first'))
    const outcomes = await Promise.all([first, second])

    expect(outcomes.map(outcome => outcome.kind)).toEqual(['completed', 'completed'])
    const terminal = publisher.publications.flatMap(item =>
      item.type === 'replace' && item.receipt.outcome !== 'running' ? [item.receipt] : [])
    expect(terminal).toHaveLength(2)
    expect(terminal.map(receipt => receipt.participation.rows.map(row => row.childId)).sort()).toEqual([
      ['interleaved-0'],
      ['interleaved-1'],
    ])
  })

  it('reuses unchanged token evidence across status edges and recovers from capability loss', async () => {
    const result = Promise.withResolvers<SubagentResult>()
    let runtime!: Awaited<ReturnType<typeof setup>>
    let child!: Agent
    let publisher!: RecordingPublisher
    runtime = await setup({
      name: 'remote',
      capabilities: FULL_PROVIDER_CAPABILITIES,
      inheritsParentContext: false,
      async start(request: ResolvedSubagentStartRequest) {
        const session = runtime.ctx.sessions.create(SessionId('local-status-child'), {
          meta: {
            parentSession: request.parent.session.id,
            origin: 'subagent',
            delegationDepth: 1,
          },
        })
        session.append('turn/start', { turn: 0 })
        session.append('subagent/descriptor', request.descriptor)
        child = { id: session.id, session, status: 'running' } as unknown as Agent
        const remove = runtime.ctx.agents.register(child)
        return {
          id: child.id,
          localAgent: child,
          result: result.promise,
          async dispose() {
            expect(latestReceipt(publisher).participation.rows).toEqual([
              expect.objectContaining({
                childId: child.id,
                runId: expect.any(String),
                provider: 'remote',
                state: 'ended',
                stopReason: 'completed',
              }),
            ])
            expect(runtime.ctx.agents.get(child.id)).toBe(child)
            remove()
          },
        }
      },
    }, true)
    publisher = new RecordingPublisher(runtime.ctx)
    const { snapshot, plan } = executionPlan()

    const pending = executeStrategyPlan(
      runtime.ctx,
      snapshot,
      plan,
      runtime.parent,
      new AbortController().signal,
    )
    await expect.poll(() => latestReceipt(publisher).participation.rows[0]?.state).toBe('running')
    const incompleteSample = latestReceipt(publisher).tokenAccount.sessions[0]
    expect(incompleteSample?.totalTokens).toEqual({
      status: 'unavailable',
      reason: 'incomplete-turn',
    })
    child.session.append('step/start', { turn: 0, step: 1 })
    assistantUsage(child.session, 0, 1, {
      inputTokens: 6,
      outputTokens: 2,
      totalTokens: 10,
      cacheReadTokens: 2,
      cacheWriteTokens: 0,
    })
    child.session.append('step/end', { turn: 0, step: 1 })
    child.session.append('turn/end', { turn: 0, reason: { kind: 'completed' } })
    setStatus(child, 'idle')
    emitAgentEvent(runtime.ctx, child, 'agent/status', { status: 'idle' })
    const reportedSample = latestReceipt(publisher).tokenAccount.sessions[0]
    expect(reportedSample).toMatchObject({
      logRevision: child.session.seq,
      totalTokens: { status: 'reported', value: 10 },
    })
    expect(reportedSample).not.toBe(incompleteSample)
    expect(Object.isFrozen(reportedSample)).toBe(true)
    expect(latestReceipt(publisher).participation.rows).toEqual([
      expect.objectContaining({
        childId: child.id,
        state: 'idle',
        source: 'session',
        timing: { status: 'reported', elapsedMs: expect.any(Number), source: 'subagent-timing' },
      }),
    ])

    setStatus(child, 'running')
    emitAgentEvent(runtime.ctx, child, 'agent/status', { status: 'running' })
    expect(latestReceipt(publisher).tokenAccount.sessions[0]).toBe(reportedSample)

    await runtime.tokenMeterRow?.dispose()
    await runtime.projectionRow?.dispose()
    setStatus(child, 'idle')
    emitAgentEvent(runtime.ctx, child, 'agent/status', { status: 'idle' })
    expect(latestReceipt(publisher)).toMatchObject({
      participation: {
        rows: [{ timing: { status: 'unavailable', reason: 'capability-unavailable' } }],
      },
      tokenAccount: {
        sessions: [{
          logRevision: null,
          totalTokens: { status: 'unavailable', reason: 'capability-unavailable' },
        }],
      },
    })

    const restoredProjection = runtime.ctx.plugin(SessionProjectionRegistry)
    await restoredProjection
    const restoredTokenMeter = runtime.ctx.plugin(TokenMeter)
    await restoredTokenMeter
    setStatus(child, 'running')
    emitAgentEvent(runtime.ctx, child, 'agent/status', { status: 'running' })
    expect(latestReceipt(publisher).tokenAccount.sessions[0]).toBe(reportedSample)
    expect(latestReceipt(publisher).participation.rows[0]?.timing.status).toBe('reported')

    result.resolve(completed())
    const outcome = await pending

    expect(outcome.kind).toBe('completed')
    expect(outcome.receipt.participationCounts).toMatchObject({ local: 1, remote: 0, ended: 1 })
    expect(outcome.receipt.feed).toEqual({ status: 'available', failure: null })
  })

  it('reports mixed local and remote facts with known local token subtotals', async () => {
    let starts = 0
    let runtime!: Awaited<ReturnType<typeof setup>>
    runtime = await setup({
      name: 'remote',
      capabilities: FULL_PROVIDER_CAPABILITIES,
      inheritsParentContext: false,
      async start(request: ResolvedSubagentStartRequest) {
        const index = starts++
        if (index === 1) {
          return {
            id: SessionId('mixed-remote-child'),
            localAgent: undefined,
            result: Promise.resolve({
              output: [{ type: 'text', text: 'review' }],
              structured: { verdict: 'pass', summary: 'Good.', findings: [], verification: ['checked'] },
              stopReason: 'completed',
            }),
            async dispose() {},
          }
        }
        const session = runtime.ctx.sessions.create(SessionId('mixed-local-child'), {
          meta: {
            parentSession: request.parent.session.id,
            origin: 'subagent',
            delegationDepth: 1,
          },
        })
        session.append('subagent/descriptor', request.descriptor)
        appendUsageTurn(session, {
          inputTokens: 10,
          outputTokens: 2,
          totalTokens: 15,
          cacheReadTokens: 3,
          cacheWriteTokens: 0,
        })
        const child = { id: session.id, session, status: 'idle' } as unknown as Agent
        const remove = runtime.ctx.agents.register(child)
        return {
          id: child.id,
          localAgent: child,
          result: Promise.resolve(completed('evidence')),
          async dispose() { remove() },
        }
      },
    }, true)
    const publisher = new RecordingPublisher(runtime.ctx)
    const { snapshot, plan } = independentReviewPlan()

    const outcome = await executeStrategyPlan(
      runtime.ctx,
      snapshot,
      plan,
      runtime.parent,
      new AbortController().signal,
    )

    expect(outcome.kind).toBe('completed')
    expect(latestReceipt(publisher).participation.rows.map(row => row.source)).toEqual(['session', 'remote'])
    expect(outcome.receipt).toMatchObject({
      participationCounts: { total: 2, local: 1, remote: 1, ended: 2 },
      tokenTotals: { totalTokens: 15, uncachedInputTokens: 10, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 0 },
      unavailableCounts: { participation: 0, tokenDimensions: 5 },
      coverage: { participation: 'complete', timing: 'complete', tokens: 'partial' },
    })
  })

  it('accounts only post-seed complete retry attempts plus reported compaction usage', async () => {
    const seed = Session.create(SessionId('seed-source'))
    appendUsageTurn(seed, {
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 150,
      cacheReadTokens: 30,
      cacheWriteTokens: 0,
    })
    let runtime!: Awaited<ReturnType<typeof setup>>
    runtime = await setup({
      name: 'remote',
      capabilities: FULL_PROVIDER_CAPABILITIES,
      inheritsParentContext: false,
      async start(request: ResolvedSubagentStartRequest) {
        const inherited = seed.snapshotEvents()
        const session = runtime.ctx.sessions.create(SessionId('settled-fork-child'), {
          seed: inherited,
          inheritedEventCount: SessionLogOffset(inherited.length),
          meta: {
            parentSession: request.parent.session.id,
            isSeeded: true,
            origin: 'subagent',
            delegationDepth: 1,
          },
        })
        session.append('subagent/descriptor', request.descriptor)
        appendRetryTurn(session)
        session.append('compaction/summary', {
          compactionId: 'compaction-1',
          summary: [{ type: 'text', text: 'summary' }],
          shadowedRange: { start: 0, end: 1 },
          shadowedSeqs: [0, 1],
          shadowedTokenCount: 1,
          provider: 'test-provider',
          model: 'test-model',
          usage: {
            inputTokens: 6,
            outputTokens: 2,
            totalTokens: 10,
            cacheReadTokens: 2,
            cacheWriteTokens: 0,
          },
        } as never)
        const child = { id: session.id, session, status: 'idle' } as unknown as Agent
        const remove = runtime.ctx.agents.register(child)
        return {
          id: child.id,
          localAgent: child,
          result: Promise.resolve(completed()),
          async dispose() { remove() },
        }
      },
    }, true)
    const publisher = new RecordingPublisher(runtime.ctx)
    const { snapshot, plan } = executionPlan()

    const outcome = await executeStrategyPlan(
      runtime.ctx,
      snapshot,
      plan,
      runtime.parent,
      new AbortController().signal,
    )

    expect(outcome.kind).toBe('completed')
    expect(latestReceipt(publisher).tokenAccount.sessions).toEqual([expect.objectContaining({
      childId: 'settled-fork-child',
      totalTokens: { status: 'reported', value: 32, source: 'session-fold' },
      uncachedInputTokens: { status: 'reported', value: 20, source: 'session-fold' },
      outputTokens: { status: 'reported', value: 5, source: 'session-fold' },
      cacheReadTokens: { status: 'reported', value: 7, source: 'session-fold' },
      cacheWriteTokens: { status: 'reported', value: 0, source: 'session-fold' },
    })])
    expect(outcome.receipt.tokenTotals).toEqual({
      totalTokens: 32,
      uncachedInputTokens: 20,
      outputTokens: 5,
      cacheReadTokens: 7,
      cacheWriteTokens: 0,
    })
  })
})
