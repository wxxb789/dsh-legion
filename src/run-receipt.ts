import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import {
  RUN_RECEIPT_TOKEN_FIELDS,
  ReceiptPublicationResultSchema,
  type RunReceipt as PublishedRunReceipt,
  type RunReceiptEvidenceCoverage,
  type RunReceiptPublisher,
  type RunReceiptStageStatus,
  type RunReceiptTiming,
  type RunReceiptTokenAccount,
  type RunReceiptTokenAggregate,
  type RunReceiptTokenField,
} from 'dsh-legion-receipts'
import type { CohortRunId } from './identity.ts'
import type { CompiledStrategyPlan } from './orchestration.ts'
import { deepFreeze } from './internal/value.ts'
import { buildEvidenceCoverage, observeRunReceiptParticipation } from './run-receipt-observer.ts'

export type { RunReceiptStageStatus } from 'dsh-legion-receipts'
export type RunReceiptOutcome = PublishedRunReceipt['outcome']
export type LiveRunReceipt = PublishedRunReceipt

export type RunReceiptFeedStatus =
  | { readonly status: 'available'; readonly failure: null }
  | { readonly status: 'unavailable'; readonly failure: 'publisher-unavailable' }
  | { readonly status: 'rejected'; readonly failure: string }
  | { readonly status: 'incompatible'; readonly failure: string }

export interface RunReceiptSummary {
  readonly runId: CohortRunId
  readonly outcome: Exclude<RunReceiptOutcome, 'running'>
  readonly elapsedMs: number
  readonly stageCounts: Readonly<{
    readonly total: number
    readonly pending: number
    readonly completed: number
    readonly degraded: number
    readonly cancelled: number
    readonly failed: number
  }>
  readonly participationCounts: Readonly<{
    readonly total: number
    readonly local: number
    readonly remote: number
    readonly running: number
    readonly idle: number
    readonly ended: number
  }>
  readonly tokenTotals: Readonly<Record<RunReceiptTokenField, number | null>>
  readonly unavailableCounts: Readonly<{
    readonly participation: number
    readonly timing: number
    readonly tokenDimensions: number
  }>
  readonly truncatedCounts: Readonly<{
    readonly participation: number
    readonly tokenSessions: number
  }>
  readonly coverage: Readonly<{
    readonly participation: RunReceiptEvidenceCoverage['status']
    readonly timing: RunReceiptEvidenceCoverage['status']
    readonly tokens: RunReceiptTokenAccount['coverage']
  }>
  readonly feed: RunReceiptFeedStatus
}

export interface RunReceiptChildBinding {
  readonly stage: string
  readonly member: string
  readonly childIndex: number
}

export interface RunReceiptObservation {
  readonly participation: PublishedRunReceipt['participation']
  readonly timing: RunReceiptTiming
  readonly tokenAccount: RunReceiptTokenAccount
}

export interface RunReceiptParticipationObserver {
  trackChild(childId: SessionId, agent: Agent | undefined, binding: RunReceiptChildBinding): void
  sample(): void
  finish(signal?: AbortSignal): Promise<void>
  dispose(): void
}

export { observeRunReceiptParticipation }

function emptyTokenAggregate(): RunReceiptTokenAggregate {
  return { value: 0, coverage: buildEvidenceCoverage(0, 0, 0, 0) }
}

function emptyObservation(): RunReceiptObservation {
  return {
    participation: { coverage: buildEvidenceCoverage(0, 0, 0, 0), rows: [] },
    timing: { elapsedMs: 0, source: 'host-wall', coverage: buildEvidenceCoverage(0, 0, 0, 0) },
    tokenAccount: {
      coverage: 'complete',
      totals: {
        totalTokens: emptyTokenAggregate(),
        uncachedInputTokens: emptyTokenAggregate(),
        outputTokens: emptyTokenAggregate(),
        cacheReadTokens: emptyTokenAggregate(),
        cacheWriteTokens: emptyTokenAggregate(),
      },
      sessions: [],
    },
  }
}

export function createRunReceipt(
  plan: CompiledStrategyPlan,
  runId: CohortRunId,
  sessionId: SessionId,
  startedAt = Date.now(),
): LiveRunReceipt {
  const producerByArtifact = new Map(
    plan.primitives.map(primitive => [String(primitive.output.name), primitive.stage]),
  )
  const observation = emptyObservation()
  return deepFreeze({
    schemaVersion: 1,
    sessionId: String(sessionId),
    runId: String(runId),
    strategy: String(plan.strategy),
    cohort: String(plan.cohort),
    planDigest: String(plan.planDigest),
    startedAt,
    outcome: 'running',
    timing: observation.timing,
    stages: plan.primitives.map(primitive => ({
      id: primitive.stage,
      kind: primitive.kind,
      member: String(primitive.member),
      expectedChildren: primitive.kind === 'dsh-subagent-fanout' ? primitive.count : 1,
      after: [...new Set([
        ...primitive.after,
        ...primitive.inputs.flatMap(input => producerByArtifact.get(String(input)) ?? []),
      ])].sort(),
      status: 'pending' as const,
    })),
    participation: observation.participation,
    tokenAccount: observation.tokenAccount,
  })
}

function elapsed(receipt: LiveRunReceipt, now: number): number {
  return Math.max(receipt.timing.elapsedMs, Math.max(0, now - receipt.startedAt))
}

export function setRunReceiptObservation(
  receipt: LiveRunReceipt,
  observation: RunReceiptObservation,
  now = Date.now(),
): LiveRunReceipt {
  return deepFreeze({
    ...receipt,
    timing: { ...observation.timing, elapsedMs: elapsed(receipt, now) },
    participation: observation.participation,
    tokenAccount: observation.tokenAccount,
  })
}

export function settleRunReceiptStage(
  receipt: LiveRunReceipt,
  stage: string,
  status: Exclude<RunReceiptStageStatus, 'pending'>,
  now = Date.now(),
): LiveRunReceipt {
  let found = false
  const stages = receipt.stages.map((item) => {
    if (item.id !== stage) return item
    if (item.status !== 'pending') {
      throw new Error(`dsh-legion: Run Receipt stage ${JSON.stringify(stage)} already settled`)
    }
    found = true
    return { ...item, status }
  })
  if (!found) throw new Error(`dsh-legion: unknown Run Receipt stage ${JSON.stringify(stage)}`)
  return deepFreeze({
    ...receipt,
    timing: { ...receipt.timing, elapsedMs: elapsed(receipt, now) },
    stages,
  })
}

export function finishRunReceipt(
  receipt: LiveRunReceipt,
  outcome: Exclude<RunReceiptOutcome, 'running'>,
  now = Date.now(),
): LiveRunReceipt {
  return deepFreeze({
    ...receipt,
    timing: { ...receipt.timing, elapsedMs: elapsed(receipt, now) },
    outcome,
    stages: outcome === 'failed' || outcome === 'cancelled'
      ? receipt.stages.map(stage => stage.status === 'pending' ? { ...stage, status: 'cancelled' as const } : stage)
      : receipt.stages,
  })
}

function asPublisher(value: unknown): RunReceiptPublisher | undefined {
  return typeof value === 'object' && value !== null
    && typeof (value as { publish?: unknown }).publish === 'function'
    ? value as RunReceiptPublisher
    : undefined
}

export function publishRunReceipt(
  ctx: Pick<Context, 'get'>,
  session: Session,
  receipt: LiveRunReceipt,
): RunReceiptFeedStatus {
  let target: RunReceiptPublisher | undefined
  try {
    const candidate: unknown = ctx.get('legionReceipts')
    if (candidate === undefined) return { status: 'unavailable', failure: 'publisher-unavailable' }
    target = asPublisher(candidate)
  } catch {
    return { status: 'incompatible', failure: 'publisher-threw' }
  }
  if (target === undefined) return { status: 'incompatible', failure: 'publisher-interface' }
  let result: unknown
  try {
    result = target.publish(session, {
      type: 'replace',
      sessionId: String(session.id),
      runId: receipt.runId,
      receipt,
    })
  } catch {
    return { status: 'incompatible', failure: 'publisher-threw' }
  }
  const parsed = ReceiptPublicationResultSchema.safeParse(result)
  if (!parsed.success) return { status: 'incompatible', failure: 'publisher-result' }
  return parsed.data.ok
    ? { status: 'available', failure: null }
    : { status: 'rejected', failure: parsed.data.code }
}

/** Clear only companion-retained terminal presentation; execution ignores the result. */
export function clearRunReceiptTerminal(ctx: Pick<Context, 'get'>, session: Session): void {
  try {
    const target = asPublisher(ctx.get('legionReceipts'))
    if (target === undefined) return
    target.publish(session, { type: 'clear-terminal', sessionId: String(session.id) })
  } catch {
    // Observation cannot change direct delegation behavior.
  }
}

export function summarizeRunReceipt(
  receipt: LiveRunReceipt,
  feed: RunReceiptFeedStatus,
): RunReceiptSummary {
  if (receipt.outcome === 'running') throw new Error('dsh-legion: cannot summarize a running Receipt')
  const stageCounts = {
    total: receipt.stages.length,
    pending: 0,
    completed: 0,
    degraded: 0,
    cancelled: 0,
    failed: 0,
  }
  for (const stage of receipt.stages) stageCounts[stage.status] += 1
  const rows = receipt.participation.rows
  const participationCounts = {
    total: rows.length,
    local: rows.filter(row => row.source === 'session').length,
    remote: rows.filter(row => row.source === 'remote').length,
    running: rows.filter(row => row.state === 'running').length,
    idle: rows.filter(row => row.state === 'idle').length,
    ended: rows.filter(row => row.state === 'ended').length,
  }
  return deepFreeze({
    runId: receipt.runId as CohortRunId,
    outcome: receipt.outcome,
    elapsedMs: receipt.timing.elapsedMs,
    stageCounts,
    participationCounts,
    tokenTotals: Object.fromEntries(
      RUN_RECEIPT_TOKEN_FIELDS.map(field => [field, receipt.tokenAccount.totals[field].value]),
    ) as Readonly<Record<RunReceiptTokenField, number | null>>,
    unavailableCounts: {
      participation: receipt.participation.coverage.unavailable,
      timing: receipt.timing.coverage.unavailable,
      tokenDimensions: RUN_RECEIPT_TOKEN_FIELDS.reduce(
        (sum, field) => sum + receipt.tokenAccount.totals[field].coverage.unavailable,
        0,
      ),
    },
    truncatedCounts: {
      participation: receipt.participation.coverage.truncated,
      tokenSessions: Math.max(...RUN_RECEIPT_TOKEN_FIELDS.map(field => receipt.tokenAccount.totals[field].coverage.truncated)),
    },
    coverage: {
      participation: receipt.participation.coverage.status,
      timing: receipt.timing.coverage.status,
      tokens: receipt.tokenAccount.coverage,
    },
    feed,
  })
}

export function renderRunReceiptSummary(summary: {
  readonly outcome: string
  readonly elapsedMs: number
  readonly stageCounts: { readonly total: number; readonly pending: number }
  readonly participationCounts: {
    readonly local: number
    readonly remote: number
    readonly running: number
    readonly idle: number
    readonly ended: number
  }
  readonly tokenTotals: { readonly totalTokens: number | null }
  readonly coverage: { readonly participation: string; readonly timing: string; readonly tokens: string }
  readonly feed: { readonly status: string; readonly failure: string | null }
}): string {
  const settled = summary.stageCounts.total - summary.stageCounts.pending
  const participation = summary.participationCounts
  const tokenTotal = summary.tokenTotals.totalTokens
  return `Run receipt: ${summary.outcome} in ${String(summary.elapsedMs)}ms; stages ${String(settled)}/${String(summary.stageCounts.total)} settled; participation ${String(participation.local)} local, ${String(participation.remote)} remote, ${String(participation.running)} running, ${String(participation.idle)} idle, ${String(participation.ended)} ended; known tokens ${tokenTotal === null ? 'unavailable' : String(tokenTotal)}; coverage ${summary.coverage.participation}/${summary.coverage.timing}/${summary.coverage.tokens}; feed ${summary.feed.status}${summary.feed.failure === null ? '' : ` (${summary.feed.failure})`}`
}
