export interface PackageManifest {
  readonly version: string
  readonly scripts: Readonly<Record<string, string>>
  readonly files: readonly string[]
}

function stringRecord(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('package.json scripts must be an object')
  }
  const scripts: Record<string, string> = {}
  for (const [name, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') throw new Error(`package.json script ${name} must be a string`)
    scripts[name] = entry
  }
  return scripts
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('package.json files must be an array')
  const entries: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') throw new Error('package.json files entries must be strings')
    entries.push(entry)
  }
  return entries
}

/** Validate the manifest fields the harness reads instead of trusting a bare JSON cast. */
export function parsePackageManifest(source: string): PackageManifest {
  const value: unknown = JSON.parse(source)
  if (typeof value !== 'object' || value === null) throw new Error('package.json must contain a JSON object')
  if (!('version' in value) || typeof value.version !== 'string') {
    throw new Error('package.json version must be a string')
  }
  return {
    version: value.version,
    scripts: stringRecord('scripts' in value ? value.scripts : undefined),
    files: stringArray('files' in value ? value.files : undefined),
  }
}
