import assert from 'node:assert/strict'
import test from 'node:test'
import { applyProjectAction, createProjectBoard, reconcileWorkers } from '../src/board.js'

const open = (title: string, scope: string | null = null) => ({ type: 'open' as const, title, scope })

test('a project is opened once and duplicates are refused', () => {
  const board = applyProjectAction(createProjectBoard(), open('梳理发布流程'))
  assert.equal(board.projects.length, 1)
  assert.equal(board.projects[0]!.state, 'open')
  assert.throws(() => applyProjectAction(board, open('梳理发布流程')), /already tracks this goal/)
})

test('delegation adds a running worker, and a finished one awaits review', () => {
  let board = applyProjectAction(createProjectBoard(), open('调研竞品'))
  const projectId = board.projects[0]!.id
  board = applyProjectAction(board, { type: 'delegate', projectId, worker: '检索员', task: '找三家竞品' })
  const workerId = board.projects[0]!.workers[0]!.id
  assert.equal(board.projects[0]!.workers[0]!.state, 'running')
  assert.equal(board.projects[0]!.state, 'open', 'a running worker keeps the project open')

  board = applyProjectAction(board, { type: 'report', projectId, workerId, state: 'succeeded', summary: '找到三家' })
  assert.equal(board.projects[0]!.workers[0]!.state, 'succeeded')
  assert.equal(board.projects[0]!.state, 'review', 'producing something is not the same as it being checked')
  assert.equal(board.projects[0]!.workers[0]!.reviewedBy, null)

  // A verification pass over that output is what settles the project.
  board = applyProjectAction(board, {
    type: 'delegate',
    projectId,
    worker: '测试',
    task: '复现三家竞品并核对',
    stage: 'review',
    reviews: workerId,
  })
  const reviewerId = board.projects[0]!.workers[1]!.id
  assert.equal(board.projects[0]!.workers[0]!.reviewedBy, reviewerId)
  assert.equal(board.projects[0]!.state, 'open', 'the review is doing work, so the project is open again')

  board = applyProjectAction(board, { type: 'report', projectId, workerId: reviewerId, state: 'succeeded', summary: 'passed' })
  assert.equal(board.projects[0]!.state, 'done', 'a verified result settles the project')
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
  // The failed one needs no review; the succeeded one still does.
  assert.equal(board.projects[0]!.state, 'review')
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

test('an unverified project counts as open work, not as history', () => {
  let board = applyProjectAction(createProjectBoard(), open('settled'))
  const projectId = board.projects[0]!.id
  board = applyProjectAction(board, { type: 'delegate', projectId, worker: 'a', task: 't' })
  const workerId = board.projects[0]!.workers[0]!.id
  board = applyProjectAction(board, { type: 'report', projectId, workerId, state: 'succeeded', summary: 'ok' })
  assert.equal(board.projects[0]!.state, 'review')
  // `review` still needs a decision (assign a checker, or state it is unverified).
  assert.notEqual(board.projects[0]!.state, 'closed')
})

test('a restart marks workers whose activation is gone as unknown, not still running', () => {
  let board = applyProjectAction(createProjectBoard(), open('survivor'))
  const projectId = board.projects[0]!.id
  board = applyProjectAction(board, { type: 'delegate', projectId, worker: 'a', task: 't', childId: 'alive' })
  board = applyProjectAction(board, { type: 'delegate', projectId, worker: 'b', task: 't', childId: 'gone' })

  const reconciled = reconcileWorkers(board, (id) => id === 'alive')
  const [kept, lost] = reconciled.projects[0]!.workers
  assert.equal(kept!.state, 'running', 'a live child is still running')
  assert.equal(lost!.state, 'unknown', 'a child with no live agent cannot still be running')
  assert.match(lost!.summary ?? '', /gone/)
  assert.equal(reconciled.projects[0]!.state, 'open', 'the project still needs a decision')
})

test('reconciliation leaves a settled board untouched', () => {
  let board = applyProjectAction(createProjectBoard(), open('already done'))
  const projectId = board.projects[0]!.id
  board = applyProjectAction(board, { type: 'delegate', projectId, worker: 'a', task: 't', childId: 'c' })
  const workerId = board.projects[0]!.workers[0]!.id
  board = applyProjectAction(board, { type: 'report', projectId, workerId, state: 'succeeded', summary: 'ok' })
  assert.equal(reconcileWorkers(board, () => false), board, 'nothing changed means the same object')
})

test('a lost worker can still report what happened, but not twice', () => {
  let board = applyProjectAction(createProjectBoard(), open('recovered'))
  const projectId = board.projects[0]!.id
  board = applyProjectAction(board, { type: 'delegate', projectId, worker: 'a', task: 't', childId: 'gone' })
  const workerId = board.projects[0]!.workers[0]!.id
  board = reconcileWorkers(board, () => false)

  board = applyProjectAction(board, { type: 'report', projectId, workerId, state: 'succeeded', summary: 'it finished before the restart' })
  assert.equal(board.projects[0]!.workers[0]!.state, 'succeeded')
  assert.equal(board.projects[0]!.state, 'review', 'a recovered result is still unverified')
  assert.throws(
    () => applyProjectAction(board, { type: 'report', projectId, workerId, state: 'failed', summary: 'again' }),
    /already reported/,
  )
})

test('a worker cannot report twice', () => {
  let board = applyProjectAction(createProjectBoard(), open('y'))
  const projectId = board.projects[0]!.id
  board = applyProjectAction(board, { type: 'delegate', projectId, worker: 'a', task: 't' })
  const workerId = board.projects[0]!.workers[0]!.id
  board = applyProjectAction(board, { type: 'report', projectId, workerId, state: 'succeeded', summary: 'a' })
  assert.throws(() => applyProjectAction(board, { type: 'report', projectId, workerId, state: 'succeeded', summary: 'b' }), /already reported/)
})

test('work stops at review until a verification pass runs', () => {
  let board = applyProjectAction(createProjectBoard(), open('verify me'))
  const projectId = board.projects[0]!.id
  board = applyProjectAction(board, { type: 'delegate', projectId, worker: 'dev', task: 'build it' })
  const devId = board.projects[0]!.workers[0]!.id
  board = applyProjectAction(board, { type: 'report', projectId, workerId: devId, state: 'succeeded', summary: 'built' })
  assert.equal(board.projects[0]!.state, 'review')

  // A failed review sends the project back to open work, not to done.
  board = applyProjectAction(board, {
    type: 'delegate', projectId, worker: 'tester', task: 'verify', stage: 'review', reviews: devId,
  })
  const testerId = board.projects[0]!.workers[1]!.id
  board = applyProjectAction(board, { type: 'report', projectId, workerId: testerId, state: 'failed', summary: 'broken' })
  assert.equal(board.projects[0]!.state, 'open', 'a failed review leaves the work outstanding')
  assert.equal(board.projects[0]!.workers[0]!.reviewedBy, null, 'a failed check does not count as verification')
})

test('a review must name what it verifies', () => {
  let board = applyProjectAction(createProjectBoard(), open('needs a target'))
  const projectId = board.projects[0]!.id
  board = applyProjectAction(board, { type: 'delegate', projectId, worker: 'a', task: 't' })
  assert.throws(
    () => applyProjectAction(board, { type: 'delegate', projectId, worker: 'q', task: 'check', stage: 'review' }),
    /must name the worker/,
  )
  assert.throws(
    () => applyProjectAction(board, {
      type: 'delegate', projectId, worker: 'q', task: 'check', stage: 'review', reviews: 'work_999',
    }),
    /not part of/,
  )
})

test('creating a work item with a pre-assigned reviewer links it', () => {
  let board = applyProjectAction(createProjectBoard(), open('pre-linked'))
  const projectId = board.projects[0]!.id
  // A checker has to exist before it can be named as someone's reviewer.
  board = applyProjectAction(board, { type: 'delegate', projectId, worker: 'qa', task: 'stand by' })
  const qaId = board.projects[0]!.workers[0]!.id
  board = applyProjectAction(board, {
    type: 'delegate', projectId, worker: 'dev', task: 'build', reviewedBy: qaId,
  })
  const dev = board.projects[0]!.workers[1]!
  assert.equal(dev.reviewedBy, qaId, 'the work item remembers who will check it')
  // A review created later closes the loop from the other side.
  const devId = dev.id
  board = applyProjectAction(board, {
    type: 'delegate', projectId, worker: 'qa', task: 'check', stage: 'review', reviews: devId,
  })
  const after = board.projects[0]!.workers
  const workItem = after.find((worker) => worker.id === devId)!
  const reviewItem = after.at(-1)!
  assert.equal(workItem.reviewedBy, reviewItem.id, 'the work item now points at the review that checks it')
  assert.equal(reviewItem.reviews, devId)
  assert.equal(reviewItem.stage, 'review')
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
  assert.equal(board.projects[0]!.state, 'review')

  // The same goal needs a follow-up; it must not require a second project.
  board = applyProjectAction(board, { type: 'delegate', projectId, worker: 'b', task: 'round two' })
  assert.equal(board.projects[0]!.state, 'open', 'delegating reopens a settled project')
  assert.equal(board.projects[0]!.workers.length, 2)

  // A project cannot be closed while its worker runs: that would freeze the
  // record before the result exists, and the later report would have to
  // resurrect a decision the user already saw finished.
  assert.throws(
    () => applyProjectAction(board, { type: 'close', projectId, outcome: null }),
    /still has 1 running worker/,
  )
  const second = board.projects[0]!.workers[1]!
  board = applyProjectAction(board, { type: 'report', projectId, workerId: second.id, state: 'succeeded', summary: 'ok' })

  // Closed is still terminal.
  board = applyProjectAction(board, { type: 'close', projectId, outcome: null })
  assert.throws(
    () => applyProjectAction(board, { type: 'delegate', projectId, worker: 'c', task: 'too late' }),
    /closed/,
  )
})

test('a report arriving after the project closed does not resurrect it', () => {
  let board = applyProjectAction(createProjectBoard(), open('closed while lost'))
  const projectId = board.projects[0]!.id
  board = applyProjectAction(board, { type: 'delegate', projectId, worker: 'a', task: 't', childId: 'gone' })
  const workerId = board.projects[0]!.workers[0]!.id
  // The restart loses the run; closing is how the Boss moves on.
  board = reconcileWorkers(board, () => false)
  board = applyProjectAction(board, { type: 'close', projectId, outcome: 'abandoned' })

  // A late report is still recorded — the fact is worth keeping — but the
  // project the user was told is finished stays finished.
  board = applyProjectAction(board, { type: 'report', projectId, workerId, state: 'succeeded', summary: 'it actually worked' })
  assert.equal(board.projects[0]!.workers[0]!.state, 'succeeded')
  assert.equal(board.projects[0]!.state, 'closed', 'a closed decision is not reopened by a late report')
  assert.equal(board.projects[0]!.outcome, 'abandoned')
})
