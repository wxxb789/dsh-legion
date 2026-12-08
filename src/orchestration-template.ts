import type { CompiledSpecialistCatalog, EffectiveSpecialist } from './compiler.ts'
import { deepFreeze } from './internal/value.ts'
import type {
  CohortSpec,
  StairStepPolicySpec,
  StrategyLimits,
  StrategySpec,
  StrategyStageSpec,
} from './orchestration-contract.ts'
import {
  ArtifactName,
  CohortName,
  MemberSlotName,
  StrategyName,
  type ArtifactName as ArtifactNameType,
  type SpecialistName,
} from './identity.ts'
import type {
  ArtifactAvailability,
  CompiledArtifact,
  CompiledCohort,
  CompiledMemberSlot,
  CompiledStrategyTemplate,
  DshPrimitive,
  OrchestrationDiagnostic,
  OrchestrationDiagnosticCode,
} from './orchestration.ts'

export function pushOrchestrationDiagnostic(
  diagnostics: OrchestrationDiagnostic[],
  code: OrchestrationDiagnosticCode,
  severity: 'warning' | 'error',
  message: string,
  location: { team?: string; strategy?: string; stage?: string } = {},
): void {
  diagnostics.push({ code, severity, message, ...location })
}

function durableCompatiblePrimitive<Value extends { readonly specialist: SpecialistName }>(
  value: Value,
): Value & { readonly profile: SpecialistName } {
  const primitive = { ...value } as Value & { readonly profile: SpecialistName }
  Object.defineProperty(primitive, 'profile', {
    value: value.specialist,
    enumerable: false,
    configurable: false,
    writable: false,
  })
  return deepFreeze(primitive)
}

export function serializeLegacyPrimitives(primitives: readonly DshPrimitive[]): readonly Record<string, unknown>[] {
  return primitives.map(primitive => primitive.kind === 'dsh-subagent-fanout'
    ? {
        kind: primitive.kind,
        stage: primitive.stage,
        member: primitive.member,
        profile: primitive.specialist,
        inputs: primitive.inputs,
        output: primitive.output,
        prompt: primitive.prompt,
        count: primitive.count,
        minSuccess: primitive.minSuccess,
        allowDegraded: primitive.allowDegraded,
        after: primitive.after,
      }
    : {
        kind: primitive.kind,
        stage: primitive.stage,
        member: primitive.member,
        profile: primitive.specialist,
        inputs: primitive.inputs,
        output: primitive.output,
        prompt: primitive.prompt,
        mode: primitive.mode,
        after: primitive.after,
      })
}

export function compiledCohort(
  name: string,
  spec: CohortSpec,
  profiles: CompiledSpecialistCatalog,
  diagnostics: OrchestrationDiagnostic[],
): CompiledCohort | undefined {
  const startErrors = diagnostics.length
  const members: Record<string, CompiledMemberSlot> = {}
  const entries = Object.entries(spec.members).sort(([left], [right]) => left.localeCompare(right))
  if (entries.length === 0) {
    pushOrchestrationDiagnostic(diagnostics, 'TEAM_EMPTY', 'error', `Cohort "${name}" has no members`, { team: name })
  }
  let sumMin = 0
  let sumMax = 0
  for (const [slot, authored] of entries) {
    const profile: EffectiveSpecialist | undefined = profiles.specialists[authored.specialist]
    if (profile === undefined) {
      pushOrchestrationDiagnostic(
        diagnostics,
        'TEAM_PROFILE_UNKNOWN',
        'error',
        `Cohort "${name}" member "${slot}" references unknown Specialist "${authored.specialist}"`,
        { team: name },
      )
      continue
    }
    const min = authored.minParticipants ?? 1
    const max = authored.maxParticipants ?? 1
    if (min > max) {
      pushOrchestrationDiagnostic(
        diagnostics,
        'TEAM_SLOT_MIN_EXCEEDS_MAX',
        'error',
        `Cohort "${name}" member "${slot}" minParticipants exceeds maxParticipants`,
        { team: name },
      )
      continue
    }
    if (!profile.active) {
      pushOrchestrationDiagnostic(
        diagnostics,
        'TEAM_PROFILE_INACTIVE',
        'warning',
        `Cohort "${name}" member "${slot}" currently uses inactive Specialist "${authored.specialist}"`,
        { team: name },
      )
    }
    sumMin += min
    sumMax += max
    members[slot] = deepFreeze({
      name: MemberSlotName(slot),
      specialist: profile.name,
      minParticipants: min,
      maxParticipants: max,
      tags: [...new Set(authored.tags ?? [])].sort(),
      active: profile.active,
    })
  }
  const maxMembers = spec.limits?.maxMembers ?? sumMax
  const maxConcurrentMembers = spec.limits?.maxConcurrentMembers ?? maxMembers
  if (sumMax > 16 || maxMembers < sumMin || maxMembers > 16) {
    pushOrchestrationDiagnostic(
      diagnostics,
      'TEAM_MEMBER_LIMIT_EXCEEDED',
      'error',
      `Cohort "${name}" maxMembers must contain required members and stay within the compiler ceiling`,
      { team: name },
    )
  }
  if (maxConcurrentMembers > maxMembers) {
    pushOrchestrationDiagnostic(
      diagnostics,
      'TEAM_CONCURRENCY_LIMIT_EXCEEDED',
      'error',
      `Cohort "${name}" maxConcurrentMembers exceeds maxMembers`,
      { team: name },
    )
  }
  if (diagnostics.slice(startErrors).some(item => item.severity === 'error')) return undefined
  return deepFreeze({
    name: CohortName(name),
    description: spec.description,
    members,
    maxMembers,
    maxConcurrentMembers,
  })
}

function stageOutput(
  stage: StrategyStageSpec,
  availability: ArtifactAvailability,
): CompiledArtifact {
  return deepFreeze({
    name: ArtifactName(stage.output.artifact),
    contract: stage.output.contract,
    collection: stage.kind === 'fanout',
    availability,
    producer: stage.id,
  })
}

function hasStrategyDependencyCycle(spec: StrategySpec): boolean {
  const ids = spec.stages.map(stage => stage.id)
  const known = new Set(ids)
  const outgoing = new Map(ids.map(id => [id, new Set<string>()]))
  const indegree = new Map(ids.map(id => [id, 0]))
  const producerByArtifact = new Map(
    spec.stages.map(stage => [stage.output.artifact, stage.id]),
  )
  const addEdge = (from: string, to: string): void => {
    if (!known.has(from) || !known.has(to) || outgoing.get(from)?.has(to)) return
    outgoing.get(from)?.add(to)
    indegree.set(to, (indegree.get(to) ?? 0) + 1)
  }
  for (const stage of spec.stages) {
    for (const dependency of stage.after ?? []) addEdge(dependency, stage.id)
    for (const input of stage.inputs) {
      const producer = producerByArtifact.get(input.artifact)
      if (producer !== undefined) addEdge(producer, stage.id)
    }
  }
  const ready = ids.filter(id => indegree.get(id) === 0).sort()
  let visited = 0
  while (ready.length > 0) {
    const id = ready.shift()!
    visited += 1
    for (const successor of outgoing.get(id) ?? []) {
      const remaining = (indegree.get(successor) ?? 0) - 1
      indegree.set(successor, remaining)
      if (remaining === 0) {
        ready.push(successor)
        ready.sort()
      }
    }
  }
  return visited !== ids.length
}

export function compileStrategyTemplate(
  name: string,
  spec: StrategySpec,
  team: CompiledCohort | undefined,
  profiles: CompiledSpecialistCatalog,
  diagnostics: OrchestrationDiagnostic[],
): CompiledStrategyTemplate | undefined {
  const startErrors = diagnostics.length
  if (team === undefined) {
    pushOrchestrationDiagnostic(
      diagnostics,
      'STRATEGY_TEAM_UNKNOWN',
      'error',
      `Strategy "${name}" references unavailable Cohort "${spec.cohort}"`,
      { strategy: name },
    )
    return undefined
  }
  if (spec.advancement !== undefined) {
    if (team.members[spec.advancement.plannerMember] === undefined) {
      pushOrchestrationDiagnostic(
        diagnostics,
        'STRATEGY_ADVANCEMENT_MEMBER_UNKNOWN',
        'error',
        `strategy "${name}" advancement references unavailable planner member "${spec.advancement.plannerMember}"`,
        { strategy: name },
      )
    }
    if (team.members[spec.advancement.verifierMember] === undefined) {
      pushOrchestrationDiagnostic(
        diagnostics,
        'STRATEGY_ADVANCEMENT_MEMBER_UNKNOWN',
        'error',
        `strategy "${name}" advancement references unavailable verifier member "${spec.advancement.verifierMember}"`,
        { strategy: name },
      )
    }
    if (spec.advancement.maxNoProgressMilestones! > spec.advancement.maxMilestones!) {
      pushOrchestrationDiagnostic(
        diagnostics,
        'STRATEGY_ADVANCEMENT_LIMIT_INVALID',
        'error',
        `strategy "${name}" maxNoProgressMilestones exceeds maxMilestones`,
        { strategy: name },
      )
    }
    if (new Set(spec.advancement.pauseOn).size !== spec.advancement.pauseOn!.length) {
      pushOrchestrationDiagnostic(
        diagnostics,
        'STRATEGY_ADVANCEMENT_PAUSE_DUPLICATE',
        'error',
        `strategy "${name}" advancement pauseOn contains duplicate reasons`,
        { strategy: name },
      )
    }
  }
  if (hasStrategyDependencyCycle(spec)) {
    pushOrchestrationDiagnostic(
      diagnostics,
      'STRATEGY_STAGE_DEPENDENCY_CYCLE',
      'error',
      `strategy "${name}" contains a dependency cycle`,
      { strategy: name },
    )
  }
  const effectiveLimits: StrategyLimits = {
    ...spec.limits,
    maxConcurrent: Math.min(
      spec.limits.maxConcurrent,
      spec.limits.maxAgents,
      team.maxConcurrentMembers,
    ),
  }
  const allOutputs = new Map(spec.stages.map((stage, index) => [stage.output.artifact, index]))
  const allStageIds = new Set(spec.stages.map(stage => stage.id))
  const artifacts: Record<string, CompiledArtifact> = {
    objective: deepFreeze({
      name: ArtifactName('objective'),
      contract: 'objective-v1',
      collection: false,
      availability: 'required',
    }),
  }
  const stageIds = new Set<string>()
  const primitives: DshPrimitive[] = []
  const memberDemand = new Map(Object.keys(team.members).map(member => [member, 0]))
  let agents = 0
  let largestParallel = 1
  let hasDegraded = false
  for (const [index, stage] of spec.stages.entries()) {
    const location = { strategy: name, stage: stage.id }
    const stageDiagnosticStart = diagnostics.length
    if (stageIds.has(stage.id)) {
      pushOrchestrationDiagnostic(diagnostics, 'STRATEGY_STAGE_DUPLICATE', 'error', `strategy "${name}" repeats stage "${stage.id}"`, location)
      continue
    }
    stageIds.add(stage.id)
    const after = [...(stage.after ?? [])].sort()
    if (new Set(after).size !== after.length) {
      pushOrchestrationDiagnostic(diagnostics, 'STRATEGY_STAGE_DEPENDENCY_DUPLICATE', 'error', `strategy "${name}" stage "${stage.id}" repeats an after dependency`, location)
    }
    for (const dependency of after) {
      if (dependency === stage.id) {
        pushOrchestrationDiagnostic(diagnostics, 'STRATEGY_STAGE_DEPENDENCY_SELF', 'error', `strategy "${name}" stage "${stage.id}" cannot depend on itself`, location)
      } else if (!allStageIds.has(dependency)) {
        pushOrchestrationDiagnostic(diagnostics, 'STRATEGY_STAGE_DEPENDENCY_UNKNOWN', 'error', `strategy "${name}" stage "${stage.id}" references unknown stage "${dependency}"`, location)
      }
    }
    const member = team.members[stage.member]
    if (member === undefined) {
      pushOrchestrationDiagnostic(
        diagnostics,
        'STRATEGY_MEMBER_UNKNOWN',
        'error',
        `strategy "${name}" stage "${stage.id}" references unknown member "${stage.member}"`,
        location,
      )
      continue
    }
    const inputNames: ArtifactNameType[] = []
    for (const input of stage.inputs) {
      const artifact = artifacts[input.artifact]
      if (artifact === undefined) {
        const producerIndex = allOutputs.get(input.artifact)
        pushOrchestrationDiagnostic(
          diagnostics,
          producerIndex !== undefined && producerIndex > index
            ? 'STRATEGY_ARTIFACT_FORWARD_REFERENCE'
            : 'STRATEGY_ARTIFACT_UNKNOWN',
          'error',
          `strategy "${name}" stage "${stage.id}" cannot consume artifact "${input.artifact}"`,
          location,
        )
        continue
      }
      if (artifact.contract !== input.contract
        || artifact.collection !== (input.collection ?? false)) {
        pushOrchestrationDiagnostic(
          diagnostics,
          'STRATEGY_ARTIFACT_CONTRACT_MISMATCH',
          'error',
          `strategy "${name}" stage "${stage.id}" input "${input.artifact}" has incompatible contract or cardinality`,
          location,
        )
      }
      if (artifact.availability === 'degraded' && input.optional !== true
        || artifact.availability === 'required' && input.optional === true) {
        pushOrchestrationDiagnostic(
          diagnostics,
          'STRATEGY_ARTIFACT_AVAILABILITY_MISMATCH',
          'error',
          `strategy "${name}" stage "${stage.id}" optionality disagrees with artifact "${input.artifact}" availability`,
          location,
        )
      }
      inputNames.push(artifact.name)
    }
    if (artifacts[stage.output.artifact] !== undefined) {
      pushOrchestrationDiagnostic(
        diagnostics,
        'STRATEGY_ARTIFACT_DUPLICATE',
        'error',
        `strategy "${name}" repeats artifact "${stage.output.artifact}"`,
        location,
      )
      continue
    }
    const profile = profiles.specialists[member.specialist]
    if (profile === undefined || profile.result !== stage.output.contract) {
      pushOrchestrationDiagnostic(
        diagnostics,
        'STRATEGY_PROFILE_RESULT_MISMATCH',
        'error',
        `Strategy "${name}" stage "${stage.id}" output ${stage.output.contract} does not match Specialist "${member.specialist}" result`,
        location,
      )
    }
    if (stage.kind === 'delegate' && stage.mode === 'continuable') {
      pushOrchestrationDiagnostic(
        diagnostics,
        'STRATEGY_CONTINUABLE_ARTIFACT_UNSUPPORTED',
        'error',
        `strategy "${name}" stage "${stage.id}" cannot await a continuable artifact`,
        location,
      )
    }
    if (stage.kind !== 'fanout' && member.minParticipants > 1) {
      pushOrchestrationDiagnostic(
        diagnostics,
        'STRATEGY_MEMBER_CARDINALITY_UNSATISFIED',
        'error',
        `strategy "${name}" stage "${stage.id}" selects one participant from a multi-participant slot`,
        location,
      )
    }
    if (stage.kind === 'fanout') {
      if (stage.count > member.maxParticipants || stage.count < member.minParticipants) {
        pushOrchestrationDiagnostic(
          diagnostics,
          'STRATEGY_MEMBER_CARDINALITY_UNSATISFIED',
          'error',
          `strategy "${name}" stage "${stage.id}" fanout count is outside member capacity`,
          location,
        )
      }
      if (stage.minSuccess > stage.count || !stage.allowDegraded && stage.minSuccess !== stage.count) {
        pushOrchestrationDiagnostic(
          diagnostics,
          'STRATEGY_MEMBER_CARDINALITY_UNSATISFIED',
          'error',
          `strategy "${name}" stage "${stage.id}" has invalid minSuccess`,
          location,
        )
      }
      largestParallel = Math.max(largestParallel, stage.count)
      hasDegraded ||= stage.allowDegraded && stage.minSuccess < stage.count
    }
    if (diagnostics.slice(stageDiagnosticStart).some(item => item.severity === 'error')) continue
    const stageAgentCount = stage.kind === 'fanout' ? stage.count : 1
    memberDemand.set(
      stage.member,
      Math.max(memberDemand.get(stage.member) ?? 0, stageAgentCount),
    )
    const availability: ArtifactAvailability = stage.kind === 'fanout'
      && stage.allowDegraded
      && stage.minSuccess < stage.count
      ? 'degraded'
      : 'required'
    const output = stageOutput(stage, availability)
    artifacts[stage.output.artifact] = output
    agents += stageAgentCount
    if (stage.kind === 'fanout') {
      primitives.push(durableCompatiblePrimitive({
        kind: 'dsh-subagent-fanout',
        stage: stage.id,
        member: member.name,
        specialist: member.specialist,
        inputs: inputNames,
        output,
        prompt: stage.prompt,
        count: stage.count,
        minSuccess: stage.minSuccess,
        allowDegraded: stage.allowDegraded,
        after,
      }))
    } else {
      primitives.push(durableCompatiblePrimitive({
        kind: 'dsh-delegate',
        stage: stage.id,
        member: member.name,
        specialist: member.specialist,
        inputs: inputNames,
        output,
        prompt: stage.prompt,
        mode: stage.kind === 'delegate' ? stage.mode ?? 'foreground' : 'foreground',
        after,
      }))
    }
  }
  for (const member of Object.values(team.members)) {
    if ((memberDemand.get(String(member.name)) ?? 0) < member.minParticipants) {
      pushOrchestrationDiagnostic(
        diagnostics,
        'STRATEGY_MEMBER_CARDINALITY_UNSATISFIED',
        'error',
        `strategy "${name}" does not satisfy required participation for member "${member.name}"`,
        { strategy: name },
      )
    }
  }
  const participatingMembers = [...memberDemand.values()].reduce((total, demand) => total + demand, 0)
  if (participatingMembers > team.maxMembers) {
    pushOrchestrationDiagnostic(
      diagnostics,
      'STRATEGY_MEMBER_CARDINALITY_UNSATISFIED',
      'error',
      `Strategy "${name}" requires ${String(participatingMembers)} Cohort participants but maxMembers is ${String(team.maxMembers)}`,
      { strategy: name },
    )
  }
  if (agents > spec.limits.maxAgents) {
    pushOrchestrationDiagnostic(
      diagnostics,
      'STRATEGY_AGENT_LIMIT_EXCEEDED',
      'error',
      `strategy "${name}" worst-case agents ${String(agents)} exceeds a hard limit`,
      { strategy: name },
    )
  }
  if (largestParallel > effectiveLimits.maxConcurrent) {
    pushOrchestrationDiagnostic(
      diagnostics,
      'STRATEGY_CONCURRENCY_LIMIT_EXCEEDED',
      'error',
      `Strategy "${name}" concurrency cannot satisfy its fanout/Cohort limits`,
      { strategy: name },
    )
  }
  const completion = artifacts[spec.completion.artifact]
  if (completion === undefined) {
    pushOrchestrationDiagnostic(
      diagnostics,
      'STRATEGY_COMPLETION_UNKNOWN_ARTIFACT',
      'error',
      `strategy "${name}" completion references unknown artifact "${spec.completion.artifact}"`,
      { strategy: name },
    )
  } else if (completion.contract !== spec.completion.contract || completion.collection) {
    pushOrchestrationDiagnostic(
      diagnostics,
      'STRATEGY_COMPLETION_CONTRACT_MISMATCH',
      'error',
      `strategy "${name}" completion contract does not match artifact`,
      { strategy: name },
    )
  }
  if (spec.memberFailure === 'fail' && hasDegraded) {
    pushOrchestrationDiagnostic(
      diagnostics,
      'STRATEGY_PARTIAL_POLICY_CONFLICT',
      'error',
      `strategy "${name}" has degraded fanout but memberFailure is fail`,
      { strategy: name },
    )
  }
  if (spec.memberFailure === 'allow-partial' && !hasDegraded) {
    pushOrchestrationDiagnostic(
      diagnostics,
      'STRATEGY_PARTIAL_POLICY_UNUSED',
      'warning',
      `strategy "${name}" allows partial failure but has no degraded fanout`,
      { strategy: name },
    )
  }
  const consumed = new Set(spec.stages.flatMap(stage => stage.inputs.map(input => input.artifact)))
  for (const artifact of Object.keys(artifacts)) {
    if (artifact !== 'objective'
      && artifact !== spec.completion.artifact
      && !consumed.has(artifact)) {
      pushOrchestrationDiagnostic(
        diagnostics,
        'STRATEGY_UNUSED_ARTIFACT',
        'warning',
        `strategy "${name}" artifact "${artifact}" is unused`,
        { strategy: name },
      )
    }
  }
  if (diagnostics.slice(startErrors).some(item => item.severity === 'error') || completion === undefined) {
    return undefined
  }
  return deepFreeze({
    name: StrategyName(name),
    description: spec.description,
    cohort: team.name,
    primitives,
    artifacts,
    completion: { artifact: completion.name, contract: completion.contract },
    ...spec.advancement === undefined ? {} : { advancement: spec.advancement as Required<StairStepPolicySpec> },
    limits: effectiveLimits,
    memberFailure: spec.memberFailure,
    active: primitives.every(primitive => team.members[primitive.member]?.active === true),
  })
}
