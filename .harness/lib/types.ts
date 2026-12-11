export type CheckStatus = 'PASS' | 'FAIL' | 'SKIP' | 'BOUNDARY'

export interface CheckContext {
  readonly root: string
  readonly env: NodeJS.ProcessEnv
}

export interface CommandInvocation {
  readonly program: string
  readonly args?: readonly string[]
  readonly timeoutMs?: number
  readonly env?: NodeJS.ProcessEnv
}

export interface SkipInvocation {
  readonly skip: string
}

export interface BoundaryInvocation {
  readonly boundary: string
}

export type CheckInvocation = CommandInvocation | SkipInvocation | BoundaryInvocation

export interface HarnessCheck {
  readonly id: string
  readonly title: string
  readonly optional?: boolean
  readonly command: (context: CheckContext) => CheckInvocation | Promise<CheckInvocation>
}

export interface RegistryCheck extends HarnessCheck {
  readonly groups: readonly string[]
}

export interface HarnessRegistry {
  readonly title: string
  readonly checks: readonly HarnessCheck[]
  readonly groups: Readonly<Record<string, readonly string[]>>
  readonly defaultGroup: string
  readonly ciGroups: readonly string[]
}

export interface CheckResult {
  readonly id: string
  readonly title: string
  readonly required: boolean
  readonly status: CheckStatus
  readonly detail: string
  readonly output: string
  readonly ms: number
}
