/**
 * Proves `denyTools` denies mutations by exact name and by prefix while leaving
 * reads and the plugin's own tools alone.
 *
 * What this file cannot prove: that the denial is scoped to the Boss preset
 * rather than every agent. Guard visibility follows the mounting scope, and
 * this harness mounts the plugin at the root. The real deployment mounts it
 * inside the `boss` preset, so that half is verified in dsh itself by asking a
 * worker for its tool list.
 *
 * Run: node --import tsx verify-guard.ts
 */
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as BossNs from './src/index.js'

const Boss = (BossNs as { default?: unknown }).default ?? BossNs

async function mount(denyTools: string[]): Promise<Context> {
  const app = new Context()
  await app.plugin(SystemPrompt as never, {} as never)
  await app.plugin(Tools, {} as never)
  await app.plugin(Boss as never, { denyTools } as never)
  return app
}

interface Guarded {
  checkGuards(exec: { name: string; agent?: unknown }): string | undefined
}

const app = await mount(['mcp__github__create_*', 'write'])
const tools = (app as unknown as { tools: Guarded }).tools

// The Boss's own scope is the root scope, where this plugin registered.
assert.match(tools.checkGuards({ name: 'mcp__github__create_pull_request' }) ?? '', /not available to the Boss/)
assert.match(tools.checkGuards({ name: 'write' }) ?? '', /not available to the Boss/)
assert.equal(tools.checkGuards({ name: 'mcp__github__get_commit' }), undefined, 'reads stay allowed')
assert.equal(tools.checkGuards({ name: 'project_delegate' }), undefined, 'its own tools stay allowed')

await (app as unknown as { fiber: { dispose(): Promise<void> } }).fiber.dispose()

const open = await mount([])
const openTools = (open as unknown as { tools: Guarded }).tools
assert.equal(openTools.checkGuards({ name: 'write' }), undefined, 'no list means no guard')
await (open as unknown as { fiber: { dispose(): Promise<void> } }).fiber.dispose()

console.log('PASS: denyTools denies mutations by exact name and prefix; reads and own tools pass')
