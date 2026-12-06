import assert from 'node:assert/strict'
import test from 'node:test'
import { applyProjectAction, createProjectBoard } from '../src/board.js'
import { fromStored, toStored, type BoardStore } from '../src/store.js'
import { openBoardStore, type StorageDomainLike } from '../src/domain-store.js'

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

test('a restart resumes ids past the highest persisted project', async () => {
  const store = memoryStore()
  // Simulate a long-lived runtime: three projects, the first closed.
  let board = applyProjectAction(createProjectBoard(), { type: 'open', title: 'one', scope: null })
  board = applyProjectAction(board, { type: 'open', title: 'two', scope: null })
  board = applyProjectAction(board, { type: 'open', title: 'three', scope: null })
  for (const project of board.projects) await store.save(project)
  assert.deepEqual(board.projects.map((p) => p.id), ['proj_1', 'proj_2', 'proj_3'])

  const restored = Object.freeze({
    projects: Object.freeze(await store.load()),
    sequence: Math.max(...(await store.load()).map((p) => Number(/^proj_(\d+)$/.exec(p.id)?.[1] ?? 0))),
  })
  const next = applyProjectAction(restored, { type: 'open', title: 'four', scope: null })
  assert.equal(next.projects.at(-1)!.id, 'proj_4', 'a restart must not reuse proj_1')
  assert.doesNotMatch(next.projects.at(-1)!.id, /NaN/)
})

test('the domain adapter reads a table whose keys() is a one-shot iterator', async () => {
  // dsh's real KvTable.keys() returns an IterableIterator, not an array. A fake
  // that answers arrays hides the bug where the iterator is consumed twice and
  // every restart comes back empty.
  const rows = new Map<string, unknown>([
    ['proj_1', { title: 'kept', scope: null, state: 'open', outcome: null, workers: [] }],
  ])
  const facility: StorageDomainLike = {
    async open() {
      return {
        table: () => ({
          get: (key: string) => rows.get(key),
          put: async (key: string, value: unknown) => { rows.set(key, value) },
          delete: async (key: string) => rows.delete(key),
          keys: () => rows.keys(),
        }),
        close: async () => {},
      }
    },
  }
  const { store } = await openBoardStore(facility)
  const loaded = await store.load()
  assert.equal(loaded.length, 1)
  assert.equal(loaded[0]!.title, 'kept')
})

test('a restart does not reuse a worker id', async () => {
  // `work_<n>` shares the board counter with `proj_<n>`. Restoring only the
  // project maximum would hand the next worker an id that a prior one used.
  const store = memoryStore()
  let board = applyProjectAction(createProjectBoard(), { type: 'open', title: 'one', scope: null })
  const projectId = board.projects[0]!.id
  board = applyProjectAction(board, { type: 'delegate', projectId, worker: 'first', task: 't' })
  const workerId = board.projects[0]!.workers[0]!.id
  assert.equal(workerId, 'work_2')
  for (const project of board.projects) await store.save(project)

  const loaded = await store.load()
  const highest = loaded.reduce((max, project) => Math.max(
    max,
    Number(/^proj_(\d+)$/.exec(project.id)?.[1] ?? 0),
    ...project.workers.map((worker) => Number(/^work_(\d+)$/.exec(worker.id)?.[1] ?? 0)),
  ), 0)
  const restored = Object.freeze({ projects: Object.freeze(loaded), sequence: highest })
  const next = applyProjectAction(restored, { type: 'delegate', projectId, worker: 'second', task: 't' })
  const second = next.projects[0]!.workers[1]!
  assert.notEqual(second.id, workerId, 'a restart must not reuse work_2')
  assert.equal(second.id, 'work_3')
})

test('review links survive a round trip', () => {
  let board = applyProjectAction(createProjectBoard(), { type: 'open', title: 'links', scope: null })
  const projectId = board.projects[0]!.id
  board = applyProjectAction(board, { type: 'delegate', projectId, worker: 'dev', task: 'build' })
  const devId = board.projects[0]!.workers[0]!.id
  board = applyProjectAction(board, {
    type: 'delegate', projectId, worker: 'qa', task: 'check', stage: 'review', reviews: devId,
  })
  const project = board.projects[0]!
  const restored = fromStored(project.id, toStored(project))
  assert.deepEqual(restored, project)
  assert.equal(restored.workers[0]!.reviewedBy, restored.workers[1]!.id)
  assert.equal(restored.workers[1]!.reviews, devId)
  assert.equal(restored.workers[1]!.stage, 'review')
})

test('a record written before stages existed still loads', () => {
  // Real boards on disk predate these fields; refusing the whole load would
  // lose every project over a schema addition.
  const legacy = {
    title: 'old',
    scope: null,
    state: 'open',
    outcome: null,
    workers: [{
      id: 'work_2', role: 'a', task: 't', state: 'running', summary: null, childId: 'c',
    }],
  } as never
  const restored = fromStored('proj_1', legacy)
  assert.equal(restored.workers[0]!.stage, 'work', 'missing stage reads as work, never as review')
  assert.equal(restored.workers[0]!.reviewedBy, null)
})
