import assert from 'node:assert/strict'
import test from 'node:test'
import { applyProjectAction, createProjectBoard } from '../src/board.js'

const open = (title: string, scope: string | null = null) => ({ type: 'open' as const, title, scope })

test('a project is opened once and duplicates are refused', () => {
  const board = applyProjectAction(createProjectBoard(), open('梳理发布流程'))
  assert.equal(board.projects.length, 1)
  assert.equal(board.projects[0]!.state, 'open')
  assert.throws(() => applyProjectAction(board, open('梳理发布流程')), /already tracks this goal/)
})

test('delegation adds a running worker and reporting settles the project', () => {
  let board = applyProjectAction(createProjectBoard(), open('调研竞品'))
  const projectId = board.projects[0]!.id
  board = applyProjectAction(board, { type: 'delegate', projectId, worker: '检索员', task: '找三家竞品' })
  const workerId = board.projects[0]!.workers[0]!.id
  assert.equal(board.projects[0]!.workers[0]!.state, 'running')
  assert.equal(board.projects[0]!.state, 'open', 'a running worker keeps the project open')

  board = applyProjectAction(board, { type: 'report', projectId, workerId, state: 'succeeded', summary: '找到三家' })
  assert.equal(board.projects[0]!.workers[0]!.state, 'succeeded')
  assert.equal(board.projects[0]!.state, 'done', 'the last report settles the project')
})

test('a project stays open while any worker is still running', () => {
  let board = applyProjectAction(createProjectBoard(), open('两个任务'))
  const projectId = board.projects[0]!.id
  board = applyProjectAction(board, { type: 'delegate', projectId, worker: 'a', task: 'one' })
  board = applyProjectAction(board, { type: 'delegate', projectId, worker: 'b', task: 'two' })
  const [first, second] = board.projects[0]!.workers
  board = applyProjectAction(board, { type: 'report', projectId, workerId: first!.id, state: 'succeeded', summary: 'ok' })
  assert.equal(board.projects[0]!.state, 'open')
  board = applyProjectAction(board, { type: 'report', projectId, workerId: second!.id, state: 'failed', summary: 'no' })
  assert.equal(board.projects[0]!.state, 'done')
})

test('illegal transitions fail loudly instead of silently degrading', () => {
  let board = applyProjectAction(createProjectBoard(), open('x'))
  const projectId = board.projects[0]!.id
  assert.throws(() => applyProjectAction(board, { type: 'report', projectId, workerId: 'work_9', state: 'succeeded', summary: 'x' }), /not part of/)
  board = applyProjectAction(board, { type: 'close', projectId, outcome: 'done' })
  assert.equal(board.projects[0]!.state, 'closed')
  assert.throws(() => applyProjectAction(board, { type: 'delegate', projectId, worker: 'a', task: 'b' }), /cannot take work/)
  assert.throws(() => applyProjectAction(board, { type: 'close', projectId, outcome: null }), /already closed/)
})

test('a settled project counts as open work, not as history', () => {
  let board = applyProjectAction(createProjectBoard(), open('settled'))
  const projectId = board.projects[0]!.id
  board = applyProjectAction(board, { type: 'delegate', projectId, worker: 'a', task: 't' })
  const workerId = board.projects[0]!.workers[0]!.id
  board = applyProjectAction(board, { type: 'report', projectId, workerId, state: 'succeeded', summary: 'ok' })
  assert.equal(board.projects[0]!.state, 'done')
  // `done` still needs a decision (deliver, or close), so it is not history yet.
  assert.notEqual(board.projects[0]!.state, 'closed')
})

test('a worker cannot report twice', () => {
  let board = applyProjectAction(createProjectBoard(), open('y'))
  const projectId = board.projects[0]!.id
  board = applyProjectAction(board, { type: 'delegate', projectId, worker: 'a', task: 't' })
  const workerId = board.projects[0]!.workers[0]!.id
  board = applyProjectAction(board, { type: 'report', projectId, workerId, state: 'succeeded', summary: 'a' })
  assert.throws(() => applyProjectAction(board, { type: 'report', projectId, workerId, state: 'succeeded', summary: 'b' }), /already reported/)
})

test('binding a child id does not change the project state', () => {
  let board = applyProjectAction(createProjectBoard(), open('bind'))
  const projectId = board.projects[0]!.id
  board = applyProjectAction(board, { type: 'delegate', projectId, worker: 'w', task: 't' })
  const workerId = board.projects[0]!.workers[0]!.id
  board = applyProjectAction(board, { type: 'bind', projectId, workerId, childId: 'session-abc' })
  assert.equal(board.projects[0]!.workers[0]!.childId, 'session-abc')
  assert.equal(board.projects[0]!.state, 'open', 'binding is bookkeeping, not progress')
})

test('a delegation that already spawned its child binds the id in one transition', () => {
  let board = applyProjectAction(createProjectBoard(), open('atomic'))
  const projectId = board.projects[0]!.id
  board = applyProjectAction(board, {
    type: 'delegate',
    projectId,
    worker: 'w',
    task: 't',
    childId: 'session-xyz',
  })
  const worker = board.projects[0]!.workers[0]!
  assert.equal(worker.childId, 'session-xyz')
  assert.equal(worker.state, 'running')
})

test('a settled project reopens for a second round of work', () => {
  let board = applyProjectAction(createProjectBoard(), open('multi-round'))
  const projectId = board.projects[0]!.id
  board = applyProjectAction(board, { type: 'delegate', projectId, worker: 'a', task: 'round one' })
  const first = board.projects[0]!.workers[0]!
  board = applyProjectAction(board, { type: 'report', projectId, workerId: first.id, state: 'succeeded', summary: 'ok' })
  assert.equal(board.projects[0]!.state, 'done')

  // The same goal needs a follow-up; it must not require a second project.
  board = applyProjectAction(board, { type: 'delegate', projectId, worker: 'b', task: 'round two' })
  assert.equal(board.projects[0]!.state, 'open', 'delegating reopens a settled project')
  assert.equal(board.projects[0]!.workers.length, 2)

  // Closed is still terminal.
  board = applyProjectAction(board, { type: 'close', projectId, outcome: null })
  assert.throws(
    () => applyProjectAction(board, { type: 'delegate', projectId, worker: 'c', task: 'too late' }),
    /closed/,
  )
})
