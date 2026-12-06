/**
 * Proves what a restart does to a worker that was still running.
 *
 * The result of a worker travels through the activation that started it. A
 * restart destroys that activation, so without reconciliation the board would
 * report work in progress forever: the project never settles and the Boss is
 * told something untrue. This mounts a real storage stack plus a stand-in
 * agent registry, delegates, tears everything down mid-flight, and remounts.
 *
 * Run: node --import tsx verify-restart.ts
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as Executor from '@deepseek-ai/dsh-tool-executor-native'
import * as StorageModule from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as BossNs from './src/index.js'

const Boss = (BossNs as { default?: unknown }).default ?? BossNs
const directory = mkdtempSync(path.join(tmpdir(), 'cb-restart-'))

interface ToolRunner {
  get(name: string): { execute(args: unknown, exec: unknown): Promise<unknown> } | undefined
}

/** Children the fake subagents service started; empty after a restart. */
let liveChildren: string[] = []

function mount(withSubagents: boolean): Promise<Context> {
  return (async () => {
    const app = new Context()
    await app.plugin(SystemPrompt as never, {} as never)
    await app.plugin(Tools, {} as never)
    await app.plugin(Executor as never, {} as never)
    await app.plugin(((StorageModule as { default?: unknown }).default ?? StorageModule) as never, {} as never)
    await app.plugin(StorageJson as never, { root: directory } as never)
    await app.plugin(StorageDomain as never, { backend: 'json' } as never)
    // A stand-in agent registry: the reconciliation asks exactly one question,
    // whether a child id is live right now.
    app.provide('agents' as never, {
      get(id: string) { return liveChildren.includes(id) ? { id } : undefined },
    } as never)
    if (withSubagents) {
      app.provide('subagents' as never, {
        async startActivation() {
          const childId = 'child-that-never-returns'
          liveChildren.push(childId)
          return {
            childId,
            // Never settles: this is the worker that was still running when
            // the process died.
            result: new Promise(() => {}),
            dispose: async () => {},
          }
        },
      } as never)
    }
    await app.plugin(Boss as never, {} as never)
    return app
  })()
}

const call = (app: Context) => {
  const tools = (app as unknown as { tools: ToolRunner }).tools
  return async (name: string, args: unknown): Promise<unknown> => {
    const definition = tools.get(name)
    if (!definition) throw new Error(`tool ${name} is not registered`)
    return definition.execute(args, { signal: new AbortController().signal, agent: undefined })
  }
}

const first = await mount(true)
const firstCall = call(first)
const opened = await firstCall('project_open', { title: 'restart proof' }) as { id: string }
await firstCall('project_delegate', { projectId: opened.id, worker: 'slow', task: 'take your time' })

const before = await firstCall('project_status', { projectId: opened.id }) as {
  projects: { state: string; workers: { id: string; state: string }[] }[]
}
assert.equal(before.projects[0]!.workers[0]!.state, 'running', 'the worker really is running before the restart')
const workerId = before.projects[0]!.workers[0]!.id
assert.equal(workerId, 'work_2')

// The process dies. Nothing will ever settle that activation.
await (first as unknown as { fiber: { dispose(): Promise<void> } }).fiber.dispose()
liveChildren = []

const second = await mount(true)
const secondCall = call(second)

/*
 * A project opened *after* mount must be reconciled too.
 *
 * The first mount only proves the startup path. The board is shared by every
 * session and outlives any one of them, so a project created later can outlive
 * the process that started its worker while nothing remounts. In a real run
 * `project_status` kept reporting a lost worker as `running` for exactly this
 * reason; the read itself has to check.
 */
const late = await secondCall('project_open', { title: 'opened after mount' }) as { id: string }
const lateWorker = await secondCall('project_delegate', {
  projectId: late.id, worker: 'late', task: 'outlive the process',
}) as { workerId: string }
liveChildren = []
const corrected = await secondCall('project_status', { projectId: late.id }) as {
  projects: { workers: { id: string; state: string }[] }[]
}
assert.equal(
  corrected.projects[0]!.workers.find((worker) => worker.id === lateWorker.workerId)!.state,
  'unknown',
  'status reconciles a worker that died after mount',
)

const after = await secondCall('project_status', { projectId: opened.id }) as {
  projects: { state: string; workers: { id: string; state: string; summary: string }[] }[]
}
const lost = after.projects[0]!.workers[0]!
assert.equal(lost.state, 'unknown', 'a worker whose run is gone is not still running')
assert.equal(after.projects[0]!.state, 'open', 'the project still awaits a decision')

/*
 * The id must not be handed out again. Delegating succeeds on this mount, so
 * the new worker's id is the value under test: it must be `work_3`, because
 * `work_2` belongs to the lost run and still appears on the board.
 */
await secondCall('project_delegate', { projectId: opened.id, worker: 'again', task: 'retry' })
const afterFailure = await secondCall('project_status', { projectId: opened.id }) as {
  projects: { workers: { id: string; state: string }[] }[]
}
const workers = afterFailure.projects[0]!.workers
const ids = workers.map((worker) => worker.id)
// The counter never reuses an id. `work_2` is the lost run; the retry must be
// strictly higher, whatever else was opened in between.
assert.equal(ids[0], 'work_2', 'the lost run keeps its record')
assert.ok(
  Number(ids[1]!.slice('work_'.length)) > Number(ids[0]!.slice('work_'.length)),
  `a restart must advance the counter, not reuse an id; saw ${ids.join(',')}`,
)
assert.equal(workers[0]!.state, 'unknown', 'the lost run keeps its record')
assert.equal(workers[1]!.state, 'running', 'the retry is the live one')

await (second as unknown as { fiber: { dispose(): Promise<void> } }).fiber.dispose()
const { rmSync } = await import('node:fs')
rmSync(directory, { recursive: true, force: true })
console.log('PASS: a restart turns a lost running worker into `unknown` and keeps the project open')
