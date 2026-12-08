import {
  assertKnownOrchestrationKeys,
  type CohortSpec,
  type MemberSlotSpec,
  type StrategySpec,
} from './orchestration-contract.ts'
import { deepCopy, deepFreeze, plainRecord } from './internal/value.ts'

export const SPECIALIST_NAME = /^[a-z][a-z0-9-]*$/
/** Published 1.x no-target materialize/export version. */
export const CURRENT_CONFIG_VERSION = 2 as const
/** Canonical version used by the new current Config interfaces. */
export const CANONICAL_CONFIG_VERSION = 3 as const
export const PUBLISHED_CONFIG_VERSION = CURRENT_CONFIG_VERSION
export const CONFIG_KEY_REMOVAL_VERSION = '2.0.0' as const

/** Current and retired Config Document keys for the 1.x compatibility window. */
export const CONFIG_NAMESPACE_VOCABULARY = Object.freeze({
  specialist: Object.freeze({ current: 'specialists', retired: 'profiles' }),
  defaultSpecialist: Object.freeze({ current: 'defaultSpecialist', retired: 'defaultProfile' }),
  memberSpecialist: Object.freeze({ current: 'specialist', retired: 'profile' }),
  cohort: Object.freeze({ current: 'cohorts', retired: 'teams' }),
  strategyCohort: Object.freeze({ current: 'cohort', retired: 'team' }),
} as const)

export interface ConfigDeprecationDiagnostic {
  readonly code: 'LEGION_CONFIG_KEY_DEPRECATED'
  readonly severity: 'warning'
  readonly path: string
  readonly replacement: string
  readonly removalVersion: typeof CONFIG_KEY_REMOVAL_VERSION
  readonly message: string
}

export type LegacyMemberSlotSpec = Omit<MemberSlotSpec, 'specialist'> & { readonly profile: string }
export type LegacyCohortSpec = Omit<CohortSpec, 'members'> & {
  readonly members: Readonly<Record<string, LegacyMemberSlotSpec>>
}
export type LegacyStrategySpec = Omit<StrategySpec, 'cohort'> & { readonly team: string }

interface SpecialistValidationView {
  readonly description: string
  readonly subagentProvider: string
  readonly agentOptions?: {
    readonly provider?: string
    readonly model?: string
    readonly maxTokens?: number
  }
  readonly routes?: readonly {
    readonly id: string
    readonly provider: string
    readonly model: string
    readonly maxTokens?: number
    readonly constraints?: {
      readonly minContextTokens?: number
      readonly minEffectiveOutputTokens?: number
    }
    readonly instructions?: string
  }[]
  readonly toolFilter?: {
    readonly allow?: readonly string[]
    readonly deny?: readonly string[]
  }
  readonly promptFiles?: readonly {
    readonly root: string
    readonly path: string
  }[]
}

interface CanonicalConfigView<Specialist extends SpecialistValidationView = SpecialistValidationView> {
  readonly toolName: string
  readonly enableRunInBackground: boolean
  readonly enableStrategies: boolean
  readonly enableDurableRuns: boolean
  readonly durableRunPolicy: {
    readonly maxStartsPerActivation: number
    readonly maxConcurrentTasks: number
  }
  readonly resourceRoots: Record<string, string>
  readonly maxResourceBytes: number
  readonly defaultSpecialist?: string
  readonly guidance?: string
  readonly specialists: Record<string, Specialist>
  readonly cohorts: Record<string, CohortSpec>
  readonly strategies: Record<string, StrategySpec>
}

interface ProjectedPublishedV2Config<Specialist> {
  readonly configVersion: typeof PUBLISHED_CONFIG_VERSION
  readonly toolName: string
  readonly enableRunInBackground: boolean
  readonly enableStrategies: boolean
  readonly enableDurableRuns: boolean
  readonly durableRunPolicy: {
    readonly maxStartsPerActivation: number
    readonly maxConcurrentTasks: number
  }
  readonly resourceRoots: Record<string, string>
  readonly maxResourceBytes: number
  readonly defaultProfile?: string
  readonly guidance?: string
  readonly profiles: Record<string, Specialist>
  readonly catalogLayers: []
  readonly teams: Record<string, LegacyCohortSpec>
  readonly strategies: Record<string, LegacyStrategySpec>
}

function cloneAuthoredValue(
  value: unknown,
  ancestors: WeakSet<object> = new WeakSet(),
): unknown {
  if (typeof value !== 'object' || value === null) return value
  if (ancestors.has(value)) throw new Error('dsh-legion: config must not contain circular references')
  ancestors.add(value)
  try {
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new Error('dsh-legion: config must not contain symbol properties')
    }
    const descriptors = Object.getOwnPropertyDescriptors(value)
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (descriptor.enumerable && ('get' in descriptor || 'set' in descriptor)) {
        throw new Error(`dsh-legion: config field "${key}" must be plain data, not an accessor`)
      }
    }
    if (Array.isArray(value)) {
      return Array.from({ length: value.length }, (_, index) => {
        const descriptor = descriptors[String(index)]
        return descriptor === undefined ? undefined : cloneAuthoredValue(descriptor.value, ancestors)
      })
    }
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return value
    return Object.fromEntries(Object.entries(descriptors).flatMap(([key, descriptor]) =>
      descriptor.enumerable ? [[key, cloneAuthoredValue(descriptor.value, ancestors)]] : []))
  } finally {
    ancestors.delete(value)
  }
}

type VocabularyKeys = { readonly current: string; readonly retired: string }
type NormalizeEntry = (value: unknown, at: string, diagnostics: ConfigDeprecationDiagnostic[]) => unknown

function appendDeprecationDiagnostic(
  retiredValue: unknown,
  keys: VocabularyKeys,
  at: string,
  diagnostics: ConfigDeprecationDiagnostic[],
): void {
  if (retiredValue === undefined) return
  const path = `${at}.${keys.retired}`
  const replacement = `${at}.${keys.current}`
  diagnostics.push({
    code: 'LEGION_CONFIG_KEY_DEPRECATED',
    severity: 'warning',
    path,
    replacement,
    removalVersion: CONFIG_KEY_REMOVAL_VERSION,
    message: `dsh-legion: ${path} is deprecated; use ${replacement} instead`,
  })
}

function mergeScalarSpelling(
  source: Record<string, unknown>,
  keys: VocabularyKeys,
  at: string,
  diagnostics: ConfigDeprecationDiagnostic[],
): unknown {
  const current = source[keys.current]
  const retired = source[keys.retired]
  appendDeprecationDiagnostic(retired, keys, at, diagnostics)
  if (current !== undefined && retired !== undefined) {
    throw new Error(
      `dsh-legion: ${at} cannot use both "${keys.current}" and retired "${keys.retired}"`,
    )
  }
  return current ?? retired
}

function mergeNamespaceEntries(
  source: Record<string, unknown>,
  keys: VocabularyKeys,
  at: string,
  diagnostics: ConfigDeprecationDiagnostic[],
  normalizeEntry?: NormalizeEntry,
): Record<string, unknown> | undefined {
  const currentValue = source[keys.current]
  const retiredValue = source[keys.retired]
  appendDeprecationDiagnostic(retiredValue, keys, at, diagnostics)
  const current = currentValue === undefined ? undefined : plainRecord(currentValue)
  const retired = retiredValue === undefined ? undefined : plainRecord(retiredValue)
  if (currentValue !== undefined && current === undefined) {
    throw new Error(`dsh-legion: ${at}.${keys.current} must be a plain object`)
  }
  if (retiredValue !== undefined && retired === undefined) {
    throw new Error(`dsh-legion: ${at}.${keys.retired} must be a plain object`)
  }
  const duplicate = Object.keys(current ?? {}).sort().find(name => Object.hasOwn(retired ?? {}, name))
  if (duplicate !== undefined) {
    throw new Error(
      `dsh-legion: ${at} entry "${duplicate}" cannot use both "${keys.current}" and retired "${keys.retired}"`,
    )
  }
  if (current === undefined && retired === undefined) return undefined
  const normalize = (entries: Record<string, unknown> | undefined, key: string) => Object.fromEntries(
    Object.keys(entries ?? {}).sort().map(name => [
      name,
      normalizeEntry?.(entries![name], `${at}.${key}.${name}`, diagnostics) ?? entries![name],
    ]),
  )
  return {
    ...normalize(retired, keys.retired),
    ...normalize(current, keys.current),
  }
}

function mergeNamespaceNames(
  source: Record<string, unknown>,
  keys: VocabularyKeys,
  at: string,
  diagnostics: ConfigDeprecationDiagnostic[],
): readonly unknown[] | undefined {
  const currentValue = source[keys.current]
  const retiredValue = source[keys.retired]
  appendDeprecationDiagnostic(retiredValue, keys, at, diagnostics)
  if (currentValue !== undefined && !Array.isArray(currentValue)) {
    throw new Error(`dsh-legion: ${at}.${keys.current} must be an array`)
  }
  if (retiredValue !== undefined && !Array.isArray(retiredValue)) {
    throw new Error(`dsh-legion: ${at}.${keys.retired} must be an array`)
  }
  const current = currentValue as readonly unknown[] | undefined
  const retired = retiredValue as readonly unknown[] | undefined
  const duplicate = current?.find(name => retired?.includes(name))
  if (duplicate !== undefined) {
    throw new Error(
      `dsh-legion: ${at} entry "${String(duplicate)}" cannot use both "${keys.current}" and retired "${keys.retired}"`,
    )
  }
  if (current === undefined && retired === undefined) return undefined
  return [...retired ?? [], ...current ?? []]
}

function normalizeMemberSlot(
  input: unknown,
  at: string,
  diagnostics: ConfigDeprecationDiagnostic[],
): unknown {
  const source = plainRecord(input)
  if (source === undefined) return input
  const specialist = mergeScalarSpelling(
    source, CONFIG_NAMESPACE_VOCABULARY.memberSpecialist, at, diagnostics,
  )
  const { specialist: _specialist, profile: _profile, ...rest } = source
  return { ...rest, ...specialist === undefined ? {} : { specialist } }
}

function normalizeCohort(
  input: unknown,
  at: string,
  diagnostics: ConfigDeprecationDiagnostic[],
): unknown {
  const source = plainRecord(input)
  if (source === undefined) return input
  const members = plainRecord(source.members)
  if (source.members !== undefined && members === undefined) return input
  return {
    ...source,
    ...members === undefined
      ? {}
      : {
          members: Object.fromEntries(Object.keys(members).sort().map(name => [
            name,
            normalizeMemberSlot(members[name], `${at}.members.${name}`, diagnostics),
          ])),
        },
  }
}

function normalizeStrategy(
  input: unknown,
  at: string,
  diagnostics: ConfigDeprecationDiagnostic[],
): unknown {
  const source = plainRecord(input)
  if (source === undefined) return input
  const cohort = mergeScalarSpelling(source, CONFIG_NAMESPACE_VOCABULARY.strategyCohort, at, diagnostics)
  const { cohort: _cohort, team: _team, ...rest } = source
  return { ...rest, ...cohort === undefined ? {} : { cohort } }
}

function normalizeStrategyMap(
  input: unknown,
  at: string,
  diagnostics: ConfigDeprecationDiagnostic[],
): unknown {
  const strategies = plainRecord(input)
  if (strategies === undefined) return input
  return Object.fromEntries(Object.keys(strategies).sort().map(name => [
    name,
    normalizeStrategy(strategies[name], `${at}.${name}`, diagnostics),
  ]))
}

function normalizeCatalogDisable(
  input: unknown,
  at: string,
  diagnostics: ConfigDeprecationDiagnostic[],
): unknown {
  const source = plainRecord(input)
  if (source === undefined) return input
  const specialists = mergeNamespaceNames(source, CONFIG_NAMESPACE_VOCABULARY.specialist, at, diagnostics)
  const cohorts = mergeNamespaceNames(source, CONFIG_NAMESPACE_VOCABULARY.cohort, at, diagnostics)
  const { specialists: _specialists, profiles: _profiles, cohorts: _cohorts, teams: _teams, ...rest } = source
  return {
    ...rest,
    ...specialists === undefined ? {} : { specialists },
    ...cohorts === undefined ? {} : { cohorts },
  }
}

function normalizeCatalogLayer(
  input: unknown,
  index: number,
  diagnostics: ConfigDeprecationDiagnostic[],
): unknown {
  const source = plainRecord(input)
  if (source === undefined) return input
  const at = `config.catalogLayers[${String(index)}]`
  const specialists = mergeNamespaceEntries(source, CONFIG_NAMESPACE_VOCABULARY.specialist, at, diagnostics)
  const cohorts = mergeNamespaceEntries(
    source, CONFIG_NAMESPACE_VOCABULARY.cohort, at, diagnostics, normalizeCohort,
  )
  const { specialists: _specialists, profiles: _profiles, cohorts: _cohorts, teams: _teams, strategies, disable, ...rest } = source
  return {
    ...rest,
    ...specialists === undefined ? {} : { specialists },
    ...cohorts === undefined ? {} : { cohorts },
    ...strategies === undefined ? {} : { strategies: normalizeStrategyMap(strategies, `${at}.strategies`, diagnostics) },
    ...disable === undefined ? {} : { disable: normalizeCatalogDisable(disable, `${at}.disable`, diagnostics) },
  }
}

function normalizeConfigNamespaces(
  input: unknown,
  diagnostics: ConfigDeprecationDiagnostic[],
): unknown {
  const source = plainRecord(input)
  if (source === undefined) return input
  const specialists = mergeNamespaceEntries(source, CONFIG_NAMESPACE_VOCABULARY.specialist, 'config', diagnostics)
  const defaultSpecialist = mergeScalarSpelling(
    source, CONFIG_NAMESPACE_VOCABULARY.defaultSpecialist, 'config', diagnostics,
  )
  const cohorts = mergeNamespaceEntries(
    source, CONFIG_NAMESPACE_VOCABULARY.cohort, 'config', diagnostics, normalizeCohort,
  )
  const { configVersion: _configVersion, specialists: _specialists, profiles: _profiles,
    defaultSpecialist: _defaultSpecialist, defaultProfile: _defaultProfile,
    cohorts: _cohorts, teams: _teams, strategies, catalogLayers, ...rest } = source
  return {
    ...rest,
    configVersion: CANONICAL_CONFIG_VERSION,
    ...specialists === undefined ? {} : { specialists },
    ...defaultSpecialist === undefined ? {} : { defaultSpecialist },
    ...cohorts === undefined ? {} : { cohorts },
    ...strategies === undefined ? {} : { strategies: normalizeStrategyMap(strategies, 'config.strategies', diagnostics) },
    ...catalogLayers === undefined
      ? {}
      : {
          catalogLayers: Array.isArray(catalogLayers)
            ? catalogLayers.map((layer, index) => normalizeCatalogLayer(layer, index, diagnostics))
            : catalogLayers,
        },
  }
}

function assertNoNull(value: unknown, at = 'config'): void {
  if (value === null) throw new Error(`dsh-legion: ${at} must not be null`)
  if (Array.isArray(value)) {
    value.forEach((child, index) => assertNoNull(child, `${at}[${String(index)}]`))
    return
  }
  if (typeof value !== 'object') return
  for (const [key, child] of Object.entries(value)) assertNoNull(child, `${at}.${key}`)
}

function assertKnownKeys(value: unknown, allowed: readonly string[], at: string): void {
  if (value === undefined || value === null) return
  const source = plainRecord(value)
  if (source === undefined) throw new Error(`dsh-legion: ${at} must be a plain object`)
  const known = new Set(allowed)
  const unknown = Object.keys(source).filter(key => !known.has(key))
  if (unknown.length > 0) {
    throw new Error(`dsh-legion: ${at} contains unknown field(s): ${unknown.sort().join(', ')}`)
  }
}

export function assertPortableRelativePath(path: string, at: string): void {
  const segments = path.split('/')
  if (path.length === 0
    || path.includes('\0')
    || path.includes('\\')
    || path.startsWith('/')
    || /^[A-Za-z]:/.test(path)
    || segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`dsh-legion: ${at} must be a slash-separated relative path without . or .. segments`)
  }
}

function assertAuthoredConfigVersion(input: unknown): void {
  const source = plainRecord(input)
  if (source !== undefined
    && Object.hasOwn(source, 'configVersion')
    && source.configVersion !== undefined
    && source.configVersion !== 1
    && source.configVersion !== PUBLISHED_CONFIG_VERSION
    && source.configVersion !== CANONICAL_CONFIG_VERSION) {
    throw new Error(`dsh-legion: unsupported configVersion ${String(source.configVersion)}`)
  }
  const authoredVersion = source?.configVersion ?? 1
  const durablePolicy = plainRecord(source?.durableRunPolicy)
  const hasNonDefaultDurablePolicy = durablePolicy !== undefined
    && (durablePolicy.maxStartsPerActivation !== undefined
      && durablePolicy.maxStartsPerActivation !== 16
      || durablePolicy.maxConcurrentTasks !== undefined
      && durablePolicy.maxConcurrentTasks !== 4)
  if (authoredVersion === 1
    && (Array.isArray(source?.catalogLayers) && source.catalogLayers.length > 0
      || Object.keys(plainRecord(source?.teams) ?? {}).length > 0
      || Object.keys(plainRecord(source?.cohorts) ?? {}).length > 0
      || Object.keys(plainRecord(source?.strategies) ?? {}).length > 0
      || source?.enableStrategies === true
      || source?.enableDurableRuns === true
      || hasNonDefaultDurablePolicy)) {
    throw new Error(
      'dsh-legion: configVersion 2 is required for catalogLayers, teams, strategies, enableStrategies, or durable runs',
    )
  }
}

function assertKnownSpecialists(value: unknown, at: string): void {
  const specialists = plainRecord(value)
  if (value !== undefined && specialists === undefined) {
    throw new Error(`dsh-legion: ${at} must be a plain object`)
  }
  for (const [name, specialist] of Object.entries(specialists ?? {})) {
    const path = `${at}.${name}`
    assertKnownKeys(
      specialist,
      [
        'description', 'subagentProvider', 'agentOptions', 'routes', 'persona', 'toolFilter',
        'maxDepth', 'defaultRunInBackground', 'result', 'promptFiles',
      ],
      path,
    )
    const specialistRecord = plainRecord(specialist)
    assertKnownKeys(specialistRecord?.agentOptions, ['provider', 'model', 'maxTokens'], `${path}.agentOptions`)
    assertKnownKeys(specialistRecord?.toolFilter, ['allow', 'deny'], `${path}.toolFilter`)
    if (Array.isArray(specialistRecord?.routes)) {
      specialistRecord.routes.forEach((route, index) => {
        assertKnownKeys(
          route,
          ['id', 'provider', 'model', 'maxTokens', 'constraints', 'instructions'],
          `${path}.routes[${String(index)}]`,
        )
        assertKnownKeys(
          plainRecord(route)?.constraints,
          ['minContextTokens', 'minEffectiveOutputTokens'],
          `${path}.routes[${String(index)}].constraints`,
        )
      })
    }
    if (Array.isArray(specialistRecord?.promptFiles)) {
      specialistRecord.promptFiles.forEach((reference, index) => {
        assertKnownKeys(reference, ['root', 'path'], `${path}.promptFiles[${String(index)}]`)
      })
    }
  }
}

function assertKnownConfigKeys(input: unknown): void {
  const source = plainRecord(input)
  assertKnownKeys(
    input,
    [
      'configVersion', 'role', 'toolName', 'specialists', 'defaultSpecialist',
      'enableRunInBackground', 'enableStrategies', 'enableDurableRuns', 'durableRunPolicy',
      'guidance', 'resourceRoots', 'maxResourceBytes', 'catalogLayers', 'cohorts', 'strategies',
    ],
    'config',
  )
  assertKnownKeys(source?.durableRunPolicy, ['maxStartsPerActivation', 'maxConcurrentTasks'], 'durableRunPolicy')
  assertKnownSpecialists(source?.specialists, 'config.specialists')
  assertKnownOrchestrationKeys(source?.cohorts, source?.strategies, 'config')
  if (Array.isArray(source?.catalogLayers)) {
    source.catalogLayers.forEach((layer, index) => {
      const at = `config.catalogLayers[${String(index)}]`
      const layerRecord = plainRecord(layer)
      assertKnownKeys(layer, ['id', 'specialists', 'cohorts', 'strategies', 'disable'], at)
      assertKnownKeys(layerRecord?.disable, ['specialists', 'cohorts', 'strategies'], `${at}.disable`)
      assertKnownSpecialists(layerRecord?.specialists, `${at}.specialists`)
      assertKnownOrchestrationKeys(layerRecord?.cohorts, layerRecord?.strategies, at)
    })
  }
}

/**
 * Clone, validate version/null invariants, normalize v1/v2 retired keys to v3,
 * and reject unknown keys across one authored Config document in a single pass.
 */
export function normalizeAuthoredConfigDialect(
  input: unknown,
  diagnostics: ConfigDeprecationDiagnostic[],
): unknown {
  const authored = cloneAuthoredValue(input)
  assertNoNull(authored)
  assertAuthoredConfigVersion(authored)
  const normalized = normalizeConfigNamespaces(authored, diagnostics)
  assertKnownConfigKeys(normalized)
  return normalized
}

export function copyNamedEntries<Value>(
  entries: Readonly<Record<string, Value>>,
): Record<string, Value> {
  return Object.fromEntries(Object.keys(entries).sort().map(name => [
    name,
    deepCopy(entries[name]!),
  ]))
}

function legacyCohort(spec: CohortSpec): LegacyCohortSpec {
  return {
    description: spec.description,
    members: Object.fromEntries(Object.keys(spec.members).sort().map(name => {
      const { specialist, ...member } = spec.members[name]!
      return [name, { ...deepCopy(member), profile: specialist }]
    })),
    ...spec.limits === undefined ? {} : { limits: deepCopy(spec.limits) },
  }
}

function legacyStrategy(spec: StrategySpec): LegacyStrategySpec {
  const { cohort, ...rest } = spec
  return { ...deepCopy(rest), team: cohort }
}

/** Project canonical v3 data to the published v2 spelling without re-entering validation. */
export function projectCanonicalToPublishedV2<Specialist extends SpecialistValidationView>(
  config: CanonicalConfigView<Specialist>,
): ProjectedPublishedV2Config<Specialist> {
  return deepFreeze({
    configVersion: PUBLISHED_CONFIG_VERSION,
    toolName: config.toolName,
    enableRunInBackground: config.enableRunInBackground,
    enableStrategies: config.enableStrategies,
    enableDurableRuns: config.enableDurableRuns,
    durableRunPolicy: { ...config.durableRunPolicy },
    resourceRoots: { ...config.resourceRoots },
    maxResourceBytes: config.maxResourceBytes,
    ...config.defaultSpecialist === undefined ? {} : { defaultProfile: config.defaultSpecialist },
    ...config.guidance === undefined ? {} : { guidance: config.guidance },
    profiles: copyNamedEntries(config.specialists),
    catalogLayers: [],
    teams: Object.fromEntries(Object.keys(config.cohorts).sort().map(name => [
      name,
      legacyCohort(config.cohorts[name]!),
    ])),
    strategies: Object.fromEntries(Object.keys(config.strategies).sort().map(name => [
      name,
      legacyStrategy(config.strategies[name]!),
    ])),
  })
}

export function validateCurrentConfig(
  config: CanonicalConfigView,
  defaultKey: 'defaultSpecialist' | 'defaultProfile',
): void {
  const entries = Object.entries(config.specialists)
  if (entries.length === 0) {
    throw new Error('dsh-legion: specialists must define at least one specialist')
  }

  for (const [name, specialist] of entries) {
    if (!SPECIALIST_NAME.test(name)) {
      throw new Error(`dsh-legion: Specialist name "${name}" must match ${String(SPECIALIST_NAME)}`)
    }
    if (specialist.description.trim().length === 0) {
      throw new Error(`dsh-legion: Specialist "${name}" description must not be blank`)
    }
    if (specialist.subagentProvider.trim().length === 0) {
      throw new Error(`dsh-legion: Specialist "${name}" subagentProvider must not be blank`)
    }
    if (specialist.routes !== undefined && specialist.agentOptions !== undefined) {
      throw new Error(`dsh-legion: Specialist "${name}" cannot combine routes with legacy agentOptions`)
    }
    if (specialist.routes !== undefined) {
      if (specialist.routes.length === 0 || specialist.routes.length > 8) {
        throw new Error(`dsh-legion: Specialist "${name}" routes must contain between 1 and 8 candidates`)
      }
      const routeIds = new Set<string>()
      for (const route of specialist.routes) {
        if (routeIds.has(route.id)) {
          throw new Error(`dsh-legion: Specialist "${name}" repeats route id "${route.id}"`)
        }
        routeIds.add(route.id)
        if (route.provider.trim().length === 0 || route.model.trim().length === 0) {
          throw new Error(`dsh-legion: Specialist "${name}" route "${route.id}" needs an exact provider and model`)
        }
        if (route.instructions !== undefined && route.instructions.trim().length === 0) {
          throw new Error(`dsh-legion: Specialist "${name}" route "${route.id}" instructions must not be blank`)
        }
        if (route.maxTokens !== undefined
          && route.constraints?.minEffectiveOutputTokens !== undefined
          && route.maxTokens < route.constraints.minEffectiveOutputTokens) {
          throw new Error(
            `dsh-legion: Specialist "${name}" route "${route.id}" maxTokens is below minEffectiveOutputTokens`,
          )
        }
      }
    }
    if (specialist.toolFilter !== undefined
      && specialist.toolFilter.allow === undefined
      && specialist.toolFilter.deny === undefined) {
      throw new Error(
        `dsh-legion: Specialist "${name}" toolFilter names neither allow nor deny`,
      )
    }
    if ((specialist.promptFiles?.length ?? 0) > 32) {
      throw new Error(`dsh-legion: Specialist "${name}" promptFiles exceeds the limit of 32`)
    }
    const references = new Set<string>()
    for (const reference of specialist.promptFiles ?? []) {
      if (config.resourceRoots?.[reference.root] === undefined) {
        throw new Error(
          `dsh-legion: Specialist "${name}" prompt file references unknown root "${reference.root}"`,
        )
      }
      assertPortableRelativePath(reference.path, `Specialist "${name}" prompt file path`)
      const key = `${reference.root}:${reference.path}`
      if (references.has(key)) {
        throw new Error(`dsh-legion: Specialist "${name}" repeats prompt file "${key}"`)
      }
      references.add(key)
    }
  }

  if (config.defaultSpecialist !== undefined
    && config.specialists[config.defaultSpecialist] === undefined) {
    throw new Error(`dsh-legion: ${defaultKey} "${config.defaultSpecialist}" does not exist`)
  }
}
