/**
 * Proves the delegation lifecycle against a fake subagents service:
 * spawn → bind the child id → settle from the child's real result → wake the
 * Boss with a follow-up (not an inject, which would never start a turn).
 *
 * Run: node --import tsx verify-delegation.ts
 */
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as Executor from '@deepseek-ai/dsh-tool-executor-native'
import * as BossNs from './src/index.js'

const Boss = (BossNs as { default?: unknown }).default ?? BossNs
const app = new Context()
await app.plugin(SystemPrompt as never, {} as never)
await app.plugin(Tools, {} as never)
await app.plugin(Executor as never, {} as never)

interface Activation {
  childId: string
  result: Promise<{ output: { type: string; text: string }[] }>
  dispose(): Promise<void>
}
const started: { label: string; prompt: string }[] = []
let release: (() => void) | undefined
const gate = new Promise<void>((resolve) => { release = resolve })

app.provide('subagents' as never, {
  async startActivation(spec: { label: string; request: { prompt: { text: string }[] } }): Promise<Activation> {
    started.push({ label: spec.label, prompt: spec.request.prompt.map((block) => block.text).join('') })
    return {
      childId: 'child-1',
      result: gate.then(() => ({ output: [{ type: 'text', text: 'the worker did the thing' }] })),
      dispose: async () => {},
    }
  },
} as never)

await app.plugin(Boss as never, {} as never)
const tools = (app as unknown as { tools: { get(name: string): { execute(args: unknown, exec: unknown): Promise<unknown> } } }).tools
const exec = () => ({ signal: new AbortController().signal, agent: undefined })

const opened = await tools.get('project_open').execute({ title: 'Delegation proof' }, exec()) as { id: string }
assert.equal(opened.id, 'proj_1', 'the first project id is proj_1, never proj_NaN')

const wakes: string[] = []
const boss = {
  followup(message: { content: { text: string }[] }) { wakes.push(message.content[0]!.text) },
  inject() { throw new Error('an inject would never start a turn; the Boss must be woken by followup') },
}

const delegated = await tools.get('project_delegate').execute(
  { projectId: 'proj_1', worker: 'worker', task: 'do the thing' },
  { signal: new AbortController().signal, agent: boss },
) as { workerId: string; childId: string }
assert.equal(delegated.childId, 'child-1')
assert.equal(started.length, 1, 'a real activation was requested')

const running = await tools.get('project_status').execute({ projectId: 'proj_1' }, exec()) as {
  projects: { state: string; workers: { childId: string; state: string }[] }[]
}
assert.equal(running.projects[0]!.state, 'open')
assert.equal(running.projects[0]!.workers[0]!.childId, 'child-1')
assert.equal(running.projects[0]!.workers[0]!.state, 'running')

release!()
await new Promise((resolve) => setTimeout(resolve, 50))

const settled = await tools.get('project_status').execute({ projectId: 'proj_1' }, exec()) as {
  projects: { state: string; workers: { state: string; summary: string }[] }[]
}
assert.equal(settled.projects[0]!.state, 'done', 'the child result settles the project')
assert.equal(settled.projects[0]!.workers[0]!.state, 'succeeded')
assert.equal(settled.projects[0]!.workers[0]!.summary, 'the worker did the thing')
assert.equal(wakes.length, 1, 'the Boss is woken exactly once with the result')
assert.match(wakes[0]!, /the worker did the thing/, 'the wake-up carries the worker report')

await (app as unknown as { fiber: { dispose(): Promise<void> } }).fiber.dispose()
console.log('PASS: delegate → bind → settle from the child result → one follow-up wakes the Boss')
