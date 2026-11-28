import assert from 'node:assert/strict'
import test from 'node:test'
import { applyProjectAction, createProjectBoard } from '../src/board.ts'
import { fromStored, toStored, type BoardStore } from '../src/store.ts'

/** An in-memory backend with the same contract as a real one. */
function memoryStore(): BoardStore & { rows: Map<string, unknown> } {
  const rows = new Map<string, unknown>()
  return {
    rows,
    async load() {
      return [...rows.entries()].map(([id, value]) => fromStored(id, value as never))
    },
    async save(project) {
      rows.set(project.id, toStored(project))
    },
  }
}

test('a board survives a reload through the store', async () => {
  const store = memoryStore()
  let board = applyProjectAction(createProjectBoard(), { type: 'open', title: '发布流程', scope: 'repo' })
  const projectId = board.projects[0]!.id
  board = applyProjectAction(board, { type: 'delegate', projectId, worker: '检索员', task: '找三家竞品' })
  for (const project of board.projects) await store.save(project)

  // Simulate a restart: a fresh board rebuilt from stored rows only.
  const reloaded = Object.freeze({
    projects: Object.freeze(await store.load()),
    sequence: (await store.load()).length,
  })
  assert.equal(reloaded.projects.length, 1)
  assert.equal(reloaded.projects[0]!.title, '发布流程')
  assert.equal(reloaded.projects[0]!.workers[0]!.role, '检索员')
  assert.equal(reloaded.projects[0]!.workers[0]!.state, 'running')
})

test('stored workers keep the child id so a restart can still find the session', async () => {
  const store = memoryStore()
  let board = applyProjectAction(createProjectBoard(), { type: 'open', title: 'x', scope: null })
  const projectId = board.projects[0]!.id
  board = applyProjectAction(board, { type: 'delegate', projectId, worker: 'w', task: 't' })
  const workerId = board.projects[0]!.workers[0]!.id
  board = applyProjectAction(board, { type: 'bind', projectId, workerId, childId: 'session-42' })
  await store.save(board.projects[0]!)

  const [restored] = await store.load()
  assert.equal(restored!.workers[0]!.childId, 'session-42')
})

test('round-tripping preserves every field the board exposes', () => {
  let board = applyProjectAction(createProjectBoard(), { type: 'open', title: 'round', scope: 'dir' })
  const projectId = board.projects[0]!.id
  board = applyProjectAction(board, { type: 'delegate', projectId, worker: 'w', task: 't' })
  const workerId = board.projects[0]!.workers[0]!.id
  board = applyProjectAction(board, { type: 'report', projectId, workerId, state: 'succeeded', summary: 'done' })
  board = applyProjectAction(board, { type: 'close', projectId, outcome: 'shipped' })

  const project = board.projects[0]!
  const restored = fromStored(project.id, toStored(project))
  assert.deepEqual(restored, project)
})
