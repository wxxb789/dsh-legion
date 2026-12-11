import { setDefaultTimeout } from 'bun:test'

// Harness tests drive subprocesses, tarball packing, and temporary Git repositories.
setDefaultTimeout(10 * 60 * 1000)
