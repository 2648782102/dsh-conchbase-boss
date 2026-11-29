/**
 * Proves the board survives a plugin remount through dsh's real storage stack:
 * storage-json backend → storage-domain facility → this plugin.
 *
 * Run: node --import tsx verify-persistence.ts
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Tools from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as Executor from '@deepseek-ai/dsh-tool-executor-native'
import * as StorageModule from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as BossNs from './src/index.js'

const Boss = (BossNs as { default?: unknown }).default ?? BossNs
const directory = mkdtempSync(path.join(tmpdir(), 'cb-boss-'))

interface ToolRunner {
  get(name: string): { execute(args: unknown, exec: unknown): Promise<unknown> } | undefined
}

async function mount(): Promise<{ app: Context; call(name: string, args: unknown): Promise<unknown> }> {
  const app = new Context()
  await app.plugin(SystemPrompt as never, {} as never)
  await app.plugin(Tools, {} as never)
  await app.plugin(Executor as never, {} as never)
  await app.plugin(((StorageModule as { default?: unknown }).default ?? StorageModule) as never, {} as never)
  await app.plugin(StorageJson as never, { root: directory } as never)
  await app.plugin(StorageDomain as never, { backend: 'json' } as never)
  await app.plugin(Boss as never, { boardLabel: 'project' } as never)
  const tools = (app as unknown as { tools: ToolRunner }).tools
  return {
    app,
    async call(name, args) {
      const definition = tools.get(name)
      if (!definition) throw new Error(`tool ${name} is not registered`)
      return definition.execute(args, { signal: new AbortController().signal, agent: undefined })
    },
  }
}

try {
  const first = await mount()
  const opened = await first.call('project_open', { title: '持久化验证' }) as { id?: string }
  assert.ok(opened.id, 'an id is returned')

  // Let the durable write settle, then tear the whole app down.
  await new Promise((resolve) => setTimeout(resolve, 50))
  await (first.app as unknown as { fiber: { dispose(): Promise<void> } }).fiber.dispose()

  // Remount against the same directory: a restart in miniature.
  const second = await mount()
  const status = await second.call('project_status', {}) as { projects?: { id: string; title: string }[] }
  const projects = status.projects ?? []
  assert.equal(projects.length, 1, 'the project survived the restart')
  assert.equal(projects[0]!.title, '持久化验证')
  await (second.app as unknown as { fiber: { dispose(): Promise<void> } }).fiber.dispose()
  console.log('PASS: project survived remount through dsh storage-json + storage-domain')
} finally {
  rmSync(directory, { recursive: true, force: true })
}
