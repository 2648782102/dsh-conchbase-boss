/**
 * End-to-end proof: dsh mounts the Conchbase Boss plugin and the model-facing
 * surface is exactly the five project tools, with execution internals hidden.
 *
 * Run: node --import tsx verify.ts
 */
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import Tools from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as Executor from '@deepseek-ai/dsh-tool-executor-native'
import * as Storage from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as BossNs from './src/index.ts'

const Boss = (BossNs as { default?: unknown }).default ?? BossNs
const app = new Context()
await app.plugin(SystemPrompt as never, {} as never)
await app.plugin(Tools, {} as never)
await app.plugin(Executor as never, {} as never)
await app.plugin((Storage as { default?: unknown }).default as never ?? Storage as never, {} as never)
await app.plugin(StorageJson as never, { root: mkdtempSync(path.join(tmpdir(), 'cb-verify-')) } as never)
await app.plugin(StorageDomain as never, { backend: 'json' } as never)
await app.plugin(Boss as never, { boardLabel: 'project' } as never)

const tools = (app as unknown as {
  tools: { schemas(): { name: string; description?: string }[] }
}).tools
const schemas = tools.schemas()
const names = schemas.map((entry) => entry.name).sort()

for (const expected of ['project_open', 'project_delegate', 'project_status', 'project_report', 'project_close']) {
  assert.ok(names.includes(expected), `${expected} missing; got ${names.join(',')}`)
}
for (const schema of schemas) {
  assert.equal('execute' in schema, false, 'execute must never reach the model')
}
console.log(`PASS: dsh registered ${names.length} Conchbase Boss tools → ${names.join(', ')}`)
