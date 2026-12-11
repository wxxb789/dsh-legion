import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { type Agent, type AgentStatus } from '@deepseek-ai/dsh-agent'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import { Session, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { SubagentRunId, type ResolvedSubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import {
  RECEIPT_FEED_LIMITS,
  type ReceiptPublication,
  type ReceiptPublicationResult,
} from 'dsh-legion-receipts'
import { describe, expect, it, vi } from 'vitest'
import { executeStrategyPlan } from '../src/execution.ts'
import { CohortRunId } from '../src/identity.ts'
import {
  clearRunReceiptTerminal, createRunReceipt, observeRunReceiptParticipation,
  publishRunReceipt, setRunReceiptObservation,
  type RunReceiptObservation,
} from '../src/run-receipt.ts'
import {
  FULL_PROVIDER_CAPABILITIES, LegacyTokenMeter, RecordingPublisher,
  appendUsageTurn, completed, executionPlan,
  latestReceipt, registerContextCleanup, setup,
} from './run-receipt-harness.ts'

registerContextCleanup()

describe('Run Receipt observation bounds and compatibility seams', () => {
  it('buffers a pre-bind nested remote lifecycle and marks it unavailable', async () => {
    let runtime!: Awaited<ReturnType<typeof setup>>
    runtime = await setup({
      name: 'remote',
      capabilities: FULL_PROVIDER_CAPABILITIES,
      inheritsParentContext: false,
      async start(request: ResolvedSubagentStartRequest) {
        const session = runtime.ctx.sessions.create(SessionId('nested-root-child'), {
          meta: {
            parentSession: request.parent.session.id,
            origin: 'subagent',
            delegationDepth: 1,
          },
        })
        session.append('subagent/descriptor', request.descriptor)
        const child = { id: session.id, session, status: 'running' } as unknown as Agent
        const remove = runtime.ctx.agents.register(child)
        const nestedResult = Promise.resolve().then(async () => {
          const nested = await runtime.ctx.subagents.start('nested', {
            parent: child,
            prompt: [{ type: 'text', text: 'nested remote' }],
            signal: new AbortController().signal,
          })
          const settled = await nested.result
          await nested.dispose()
          return settled
        })
        return {
          id: child.id,
          localAgent: child,
          result: nestedResult,
          async dispose() { remove() },
        }
      },
    }, true)
    runtime.ctx.subagents.registerProvider({
      name: 'nested',
      capabilities: { agentOptions: false, outputSchema: false, depthLimit: false, toolFilter: false, persona: false },
      inheritsParentContext: false,
      async start() {
        return {
          id: SessionId('nested-remote-child'),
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
    expect(latestReceipt(publisher).participation.rows.map(row => row.childId)).toEqual(['nested-root-child'])
    expect(outcome.receipt).toMatchObject({
      participationCounts: { total: 1, local: 1, remote: 0 },
      unavailableCounts: { participation: 1 },
      coverage: { participation: 'partial' },
    })
  })

  it('disposes the official Session observation lease for an unbound descendant', async () => {
    let runtime!: Awaited<ReturnType<typeof setup>>
    runtime = await setup({
      name: 'remote',
      capabilities: FULL_PROVIDER_CAPABILITIES,
      inheritsParentContext: false,
      async start(request: ResolvedSubagentStartRequest) {
        const session = runtime.ctx.sessions.create(SessionId('cold-root-child'), {
          meta: {
            parentSession: request.parent.session.id,
            origin: 'subagent',
            delegationDepth: 1,
          },
        })
        session.append('subagent/descriptor', request.descriptor)
        const nested = runtime.ctx.sessions.create(SessionId('cold-nested-child'), {
          meta: {
            parentSession: session.id,
            origin: 'subagent',
            delegationDepth: 2,
          },
        })
        nested.append('subagent/descriptor', request.descriptor)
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
    const observe = runtime.ctx.sessionQuery.observeSession.bind(runtime.ctx.sessionQuery)
    let descendantLease: Awaited<ReturnType<typeof observe>> | undefined
    vi.spyOn(runtime.ctx.sessionQuery, 'observeSession').mockImplementation(async (id, options) => {
      const lease = await observe(id, options)
      if (id === SessionId('cold-nested-child')) descendantLease = lease
      return lease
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
    expect(latestReceipt(publisher).participation.rows).toEqual([
      expect.objectContaining({ childId: 'cold-root-child', runId: expect.any(String) }),
      expect.objectContaining({ childId: 'cold-nested-child', runId: null, provider: null, state: 'ended' }),
    ])
    expect(descendantLease).toBeDefined()
    expect(() => descendantLease?.retain()).toThrow(/disposed/)
  })

  it('keeps admitted rows stable when a late lower-sort child arrives after saturation', async () => {
    const runtime = await setup({
      name: 'remote',
      capabilities: FULL_PROVIDER_CAPABILITIES,
      inheritsParentContext: false,
      async start() { throw new Error('not used') },
    })
    const publisher = new RecordingPublisher(runtime.ctx)
    const { plan } = executionPlan()
    let observation: RunReceiptObservation | undefined
    const observer = observeRunReceiptParticipation(
      runtime.ctx,
      runtime.parent,
      ['work'],
      value => { observation = value },
    )
    const emitChild = (childId: string, run: string): void => {
      const id = SessionId(childId)
      runtime.ctx.emit(scopeTarget(runtime.ctx.subagents, runtime.parent), 'subagent/start', {
        runId: SubagentRunId(run),
        provider: 'remote',
        id,
        local: false,
      })
      observer.trackChild(id, undefined, { stage: 'work', member: 'worker', childIndex: 0 })
    }
    for (let index = 0; index < RECEIPT_FEED_LIMITS.participantsPerReceipt; index += 1) {
      emitChild(`zz-admitted-${String(index).padStart(3, '0')}`, `admitted-${String(index)}`)
    }
    if (observation === undefined) throw new Error('expected saturated observation')
    let receipt = setRunReceiptObservation(
      createRunReceipt(
        plan,
        CohortRunId('team-run-00000000-0000-4000-8000-000000000098'),
        runtime.session.id,
        1,
      ),
      observation,
      2,
    )
    expect(publishRunReceipt(runtime.ctx, runtime.session, receipt))
      .toEqual({ status: 'available', failure: null })
    const before = receipt.participation.rows.map(row => row.childId)
    expect(before).toHaveLength(RECEIPT_FEED_LIMITS.participantsPerReceipt)

    emitChild('aa-late-lower-sort', 'late-lower-sort')
    if (observation === undefined) throw new Error('expected overflow observation')
    receipt = setRunReceiptObservation(receipt, observation, 3)
    expect(publishRunReceipt(runtime.ctx, runtime.session, receipt))
      .toEqual({ status: 'available', failure: null })

    const abort = new AbortController()
    const iterator = publisher.follow(String(runtime.session.id), abort.signal)[Symbol.asyncIterator]()
    const frame = await iterator.next()
    abort.abort()
    await iterator.return?.()
    if (frame.done || frame.value.type !== 'baseline') throw new Error('expected Receipt feed baseline')
    const fedReceipt = frame.value.value.receipts[0]
    expect(fedReceipt?.participation.rows.map(row => row.childId)).toEqual(before)
    expect(fedReceipt?.tokenAccount.sessions.map(sample => sample.childId)).toEqual(before)
    expect(fedReceipt?.participation.coverage).toMatchObject({
      total: RECEIPT_FEED_LIMITS.participantsPerReceipt + 1,
      reported: RECEIPT_FEED_LIMITS.participantsPerReceipt,
      unavailable: 0,
      truncated: 1,
    })
    observer.dispose()
  })

  it('reports exact participant truncation in the full Receipt and summary', async () => {
    let runtime!: Awaited<ReturnType<typeof setup>>
    runtime = await setup({
      name: 'remote',
      capabilities: FULL_PROVIDER_CAPABILITIES,
      inheritsParentContext: false,
      async start(request: ResolvedSubagentStartRequest) {
        const session = runtime.ctx.sessions.create(SessionId('truncation-root-child'), {
          meta: {
            parentSession: request.parent.session.id,
            origin: 'subagent',
            delegationDepth: 1,
          },
        })
        session.append('subagent/descriptor', request.descriptor)
        for (let index = 0; index < RECEIPT_FEED_LIMITS.participantsPerReceipt + 1; index += 1) {
          const nested = runtime.ctx.sessions.create(SessionId(`truncation-nested-${String(index).padStart(3, '0')}`), {
            meta: {
              parentSession: session.id,
              origin: 'subagent',
              delegationDepth: 2,
            },
          })
          nested.append('subagent/descriptor', request.descriptor)
        }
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
    const receipt = latestReceipt(publisher)

    expect(outcome.kind).toBe('completed')
    expect(receipt.participation).toMatchObject({
      coverage: {
        status: 'partial',
        total: RECEIPT_FEED_LIMITS.participantsPerReceipt + 2,
        reported: RECEIPT_FEED_LIMITS.participantsPerReceipt,
        truncated: 2,
      },
    })
    expect(receipt.participation.rows).toHaveLength(RECEIPT_FEED_LIMITS.participantsPerReceipt)
    expect(outcome.receipt).toMatchObject({
      participationCounts: { total: RECEIPT_FEED_LIMITS.participantsPerReceipt },
      truncatedCounts: { participation: 2, tokenSessions: 2 },
      coverage: { participation: 'partial', tokens: 'unavailable' },
    })
    expect(Object.values(outcome.receipt).some(Array.isArray)).toBe(false)
  })

  it('reads alpha.2 Session events and seedLength at the compatibility boundary', async () => {
    const seed = Session.create(SessionId('legacy-seed-source'))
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
        const session = runtime.ctx.sessions.create(SessionId('legacy-fork-child'), {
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
        appendUsageTurn(session, {
          inputTokens: 10,
          outputTokens: 2,
          totalTokens: 15,
          cacheReadTokens: 3,
          cacheWriteTokens: 0,
        })
        const legacySession = {
          id: session.id,
          header: { ...session.header, seedLength: inherited.length },
          events: session.snapshotEvents(),
          seq: session.seq,
        } as unknown as Session
        const child = { id: session.id, session: legacySession, status: 'idle' } as unknown as Agent
        const remove = runtime.ctx.agents.register(child)
        return {
          id: child.id,
          localAgent: child,
          result: Promise.resolve(completed()),
          async dispose() { remove() },
        }
      },
    })
    await runtime.ctx.plugin(LegacyTokenMeter)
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
      childId: 'legacy-fork-child',
      totalTokens: { status: 'reported', value: 15, source: 'session-fold' },
      uncachedInputTokens: { status: 'reported', value: 10, source: 'session-fold' },
      outputTokens: { status: 'reported', value: 2, source: 'session-fold' },
      cacheReadTokens: { status: 'reported', value: 3, source: 'session-fold' },
      cacheWriteTokens: { status: 'reported', value: 0, source: 'session-fold' },
    })])
  })

  it('keeps absent provider cache buckets unavailable rather than reporting zero', async () => {
    let runtime!: Awaited<ReturnType<typeof setup>>
    runtime = await setup({
      name: 'remote',
      capabilities: FULL_PROVIDER_CAPABILITIES,
      inheritsParentContext: false,
      async start(request: ResolvedSubagentStartRequest) {
        const session = runtime.ctx.sessions.create(SessionId('cache-absent-child'), {
          meta: {
            parentSession: request.parent.session.id,
            origin: 'subagent',
            delegationDepth: 1,
          },
        })
        session.append('subagent/descriptor', request.descriptor)
        appendUsageTurn(session, { inputTokens: 8, outputTokens: 2, totalTokens: 10 })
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
    expect(latestReceipt(publisher).tokenAccount.sessions[0]).toMatchObject({
      cacheReadTokens: { status: 'unavailable', reason: 'not-reported' },
      cacheWriteTokens: { status: 'unavailable', reason: 'not-reported' },
    })
    expect(outcome.receipt.tokenTotals).toMatchObject({ cacheReadTokens: null, cacheWriteTokens: null })
    expect(outcome.receipt.coverage.tokens).toBe('partial')
  })

  it('accepts Proxy publishers exposing publish via get trap and ignores throwing probes on clear', async () => {
    const { parent } = await setup({
      name: 'remote',
      capabilities: FULL_PROVIDER_CAPABILITIES,
      inheritsParentContext: false,
      async start() { throw new Error('unused') },
    })
    const { plan } = executionPlan()
    const receipt = createRunReceipt(plan, CohortRunId('team-run-123e4567-e89b-42d3-a456-426614174000'), parent.session.id)
    const seen: ReceiptPublication[] = []
    const proxyPublisher = new Proxy({}, {
      has() { return false },
      get(_target, prop) {
        if (prop === 'publish') {
          return (_session: Session, publication: ReceiptPublication): ReceiptPublicationResult => {
            seen.push(publication)
            return { ok: true, changed: true, revision: seen.length }
          }
        }
        return undefined
      },
    })
    const proxyCtx = { get: (key: string) => key === 'legionReceipts' ? proxyPublisher : undefined } as unknown as Pick<Context, 'get'>
    expect(publishRunReceipt(proxyCtx, parent.session, receipt)).toEqual({ status: 'available', failure: null })
    clearRunReceiptTerminal(proxyCtx, parent.session)
    expect(seen.map(item => item.type)).toEqual(['replace', 'clear-terminal'])

    const throwingProxy = new Proxy({}, {
      get() { throw new Error('boom') },
    })
    const throwingCtx = { get: (key: string) => key === 'legionReceipts' ? throwingProxy : undefined } as unknown as Pick<Context, 'get'>
    expect(publishRunReceipt(throwingCtx, parent.session, receipt)).toEqual({
      status: 'incompatible',
      failure: 'publisher-threw',
    })
    expect(() => clearRunReceiptTerminal(throwingCtx, parent.session)).not.toThrow()
  })

  it('snapshots AgentRegistry after Cordis listener registration so synchronously replaced registries are observed', async () => {
    const { ctx, parent } = await setup({
      name: 'remote',
      capabilities: FULL_PROVIDER_CAPABILITIES,
      inheritsParentContext: false,
      async start() { throw new Error('unused') },
    })
    const childSession = ctx.sessions.create(SessionId('late-reg-direct'), {
      meta: { parentSession: parent.session.id, origin: 'subagent', delegationDepth: 1 },
    })
    const nestedSession = ctx.sessions.create(SessionId('late-reg-nested'), {
      meta: { parentSession: childSession.id, origin: 'subagent', delegationDepth: 2 },
    })
    const directAgent = { id: childSession.id, session: childSession, status: 'running' as AgentStatus } as unknown as Agent
    const nestedAgent = { id: nestedSession.id, session: nestedSession, status: 'running' as AgentStatus } as unknown as Agent
    const observations: RunReceiptObservation[] = []
    const initialRegistry = {
      list: () => [directAgent],
      get: (id: SessionId) => id === directAgent.id ? directAgent : undefined,
    } as unknown as AgentRegistry
    const replacementRegistry = {
      list: () => [directAgent, nestedAgent],
      get: (id: SessionId) => id === directAgent.id ? directAgent : id === nestedAgent.id ? nestedAgent : undefined,
    } as unknown as AgentRegistry
    let currentRegistry: AgentRegistry = initialRegistry
    const observerCtx = new Proxy(ctx, {
      get(target, prop, receiver) {
        if (prop === 'get') {
          return (name: string) => name === 'agents' ? currentRegistry : target.get(name as never)
        }
        if (prop === 'on') {
          return (...args: Parameters<Context['on']>) => {
            currentRegistry = replacementRegistry
            return target.on(...args)
          }
        }
        return Reflect.get(target, prop, receiver)
      },
    })
    const observer = observeRunReceiptParticipation(observerCtx, parent, ['stage-a'], observation => {
      observations.push(observation)
    })
    const directRunId = SubagentRunId('run-direct-late')
    const nestedRunId = SubagentRunId('run-nested-late')
    ctx.emit(scopeTarget(ctx.subagents, parent), 'subagent/start', {
      runId: directRunId,
      provider: 'spawn',
      id: childSession.id,
      local: true,
    })
    observer.trackChild(childSession.id, directAgent, { stage: 'stage-a', member: 'worker', childIndex: 0 })
    ctx.emit(scopeTarget(ctx.subagents, directAgent), 'subagent/start', {
      runId: nestedRunId,
      provider: 'spawn',
      id: nestedSession.id,
      local: true,
    })
    observer.dispose()

    const latest = observations.at(-1)
    expect(latest?.participation.rows.map(row => row.childId)).toEqual(['late-reg-direct', 'late-reg-nested'])
  })
})
