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
let settleChild: ((text: string) => void) | undefined
let failChild: ((error: Error) => void) | undefined
const childText = new Promise<string>((resolve, reject) => {
  settleChild = resolve
  failChild = reject
})

/** Children whose settlement the test releases by hand, keyed by label. */
const held = new Map<string, (text: string) => void>()
/** Children released with a full result, for stop reasons other than success. */
const heldAborted = new Map<string, (result: {
  output: { type: string; text: string }[]
  stopReason: string
  diagnostic?: string
  structured?: unknown
}) => void>()
/** Children released with a structured value, for review verdicts. */
const heldStructured = new Map<string, (structured: unknown) => void>()

app.provide('subagents' as never, {
  async startActivation(spec: { label: string; request: { prompt: { text: string }[] } }): Promise<Activation> {
    started.push({ label: spec.label, prompt: spec.request.prompt.map((block) => block.text).join('') })
    // Only the first activation is scripted to settle. Later ones stay pending,
    // so a test can observe a project that is still open.
    const isFirst = started.length === 1
    // A label that starts with the race project's title is held open until the
    // race test releases it; every other child stays pending forever.
    // Label plus ordinal: the same role can be delegated to more than once, and
    // a duplicate key would silently release the wrong child.
    const key = `${spec.label}#${started.length}`
    return {
      childId: isFirst ? 'child-1' : `child-${started.length}`,
      result: isFirst
        ? childText.then((text) => ({ output: [{ type: 'text', text }] }))
        : new Promise<{ text?: string; stopReason?: string; diagnostic?: string; structured?: unknown }>((resolve) => {
          held.set(key, (text) => resolve({ text }))
          heldAborted.set(key, (result) => resolve(result))
          heldStructured.set(key, (structured) => resolve({ structured }))
        }).then((settled) => ({
          output: settled.text === undefined
            ? (settled as { output?: { type: string; text: string }[] }).output ?? []
            : [{ type: 'text' as const, text: settled.text }],
          stopReason: settled.stopReason ?? 'completed',
          diagnostic: settled.diagnostic,
          structured: settled.structured,
        })),
      dispose: async () => {},
    }
  },
} as never)

await app.plugin(Boss as never, {} as never)
const tools = (app as unknown as { tools: { get(name: string): { execute(args: unknown, exec: unknown): Promise<unknown> } } }).tools
const exec = () => ({ signal: new AbortController().signal, agent: undefined })

const openProject = async (title: string) => tools.get('project_open').execute({ title }, exec()) as Promise<{ id: string }>
const closeProject = async (projectId: string) => tools.get('project_close').execute({ projectId }, exec())

const opened = await openProject('Delegation proof')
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

// A long report must survive intact: a real worker's conclusion arrived as a
// multi-paragraph answer and a 500-character cap cut it mid-sentence.
const longReport = `${'a'.repeat(1500)} THE-CONCLUSION-IS-HERE`
settleChild!(longReport)
await new Promise((resolve) => setTimeout(resolve, 50))

const settled = await tools.get('project_status').execute({ projectId: 'proj_1' }, exec()) as {
  projects: { state: string; workers: { id: string; state: string; summary: string }[] }[]
}
assert.equal(settled.projects[0]!.state, 'review', 'a finished worker is unverified, not done')
assert.equal(settled.projects[0]!.workers[0]!.state, 'succeeded')
assert.equal(settled.projects[0]!.workers[0]!.summary, longReport, 'a long report is kept whole')
assert.equal(wakes.length, 1, 'the Boss is woken exactly once when the project needs a decision')
assert.match(wakes[0]!, /review/, 'the wake-up says the project is waiting for verification')
assert.doesNotMatch(wakes[0]!, /THE-CONCLUSION-IS-HERE/,
  'the wake-up carries status, not the whole report: the Boss reads that on demand')

// A verification pass is what settles it.
const workId = settled.projects[0]!.workers[0]!.id
const reviewWorker = await tools.get('project_delegate').execute(
  { projectId: 'proj_1', worker: 'qa', task: 'verify the result', stage: 'review', reviews: workId },
  { signal: new AbortController().signal, agent: boss },
) as { workerId: string }
await new Promise((resolve) => setTimeout(resolve, 20))
const verified = await tools.get('project_status').execute({ projectId: 'proj_1' }, exec()) as {
  projects: { state: string; workers: { id: string; state: string; stage: string; reviewedBy: string }[] }[]
}
assert.equal(verified.projects[0]!.state, 'open', 'the review is running, so the project is open again')
const reviewedWork = verified.projects[0]!.workers.find((worker) => worker.id === workId)!
assert.equal(reviewedWork.reviewedBy, reviewWorker.workerId, 'the work item names its checker')

/*
 * The verdict is what advances the project. Before this existed, a worker
 * saying "done" was the last word; a check that says "broken" has to send the
 * work back, and a check that passes is the only thing that finishes it.
 */
const reviewActivation = heldAborted.get('Delegation proof: qa#2')
assert.ok(reviewActivation, 'the review child was started')
reviewActivation!({ output: [], stopReason: 'completed', structured: { verdict: 'failed', detail: 'the output does not match the request' } })
await new Promise((resolve) => setTimeout(resolve, 60))
const afterFailedReview = await tools.get('project_status').execute({ projectId: 'proj_1' }, exec()) as {
  projects: { state: string; workers: { id: string; state: string }[] }[]
}
assert.equal(afterFailedReview.projects[0]!.state, 'open',
  'a failed review sends the work back instead of finishing the project')

// A reviewer that answers with a passing verdict is what finishes it.
const secondReview = await tools.get('project_delegate').execute(
  { projectId: 'proj_1', worker: 'qa', task: 'check again', stage: 'review', reviews: workId },
  { signal: new AbortController().signal, agent: boss },
) as { workerId: string }
// The same role is delegated more than once here, so take the most recent.
const approve = [...heldStructured.entries()]
  .filter(([key]) => key.startsWith('Delegation proof: qa'))
  .at(-1)?.[1]
assert.ok(approve, 'the second review child was started')
approve!({ verdict: 'passed', detail: 'reproduced the check; output matches the request' })
await new Promise((resolve) => setTimeout(resolve, 60))
const afterPass = await tools.get('project_status').execute({ projectId: 'proj_1' }, exec()) as {
  projects: { state: string; workers: { id: string; state: string }[] }[]
}
assert.equal(afterPass.projects[0]!.state, 'done', 'a passing verdict settles the project')
assert.equal(
  afterPass.projects[0]!.workers.find((worker) => worker.id === secondReview.workerId)!.state,
  'succeeded',
)

// Closed history must not consume the open-project budget, or a long-lived
// install would eventually refuse all new work at 32 projects.
for (let index = 0; index < 40; index += 1) {
  const project = await openProject(`history ${index}`)
  await closeProject(project.id)
}
const nextProject = await openProject('after history')
assert.match(nextProject.id, /^proj_\d+$/, 'opening still works after 40 closed projects')

const active = await tools.get('project_status').execute({}, exec()) as {
  projects: { id: string; state: string }[]
}
assert.ok(
  active.projects.every((project) => project.state !== 'closed'),
  'status omits closed history by default',
)
const withHistory = await tools.get('project_status').execute({ includeClosed: true }, exec()) as {
  projects: { id: string; state: string }[]
}
assert.ok(withHistory.projects.length > active.projects.length, 'includeClosed returns the history')

/*
 * A second round through the real tool surface, not just the board.
 *
 * The board has always allowed delegating to a `done` project; an extra
 * `state !== 'open'` check in the tool refused it first, so the capability
 * existed only in tests. Going through `project_delegate` is the only way to
 * catch a rule that is stated twice and disagrees once.
 */
const settledProject = active.projects[0]!.id
const second = await tools.get('project_delegate').execute(
  { projectId: settledProject, worker: 'second round', task: 'follow-up' },
  { signal: new AbortController().signal, agent: boss },
) as { workerId: string; state: string }
assert.equal(second.state, 'running')
const reopened = await tools.get('project_status').execute({ projectId: settledProject }, exec()) as {
  projects: { state: string; workers: { id: string }[] }[]
}
assert.equal(reopened.projects[0]!.state, 'open', 'delegating reopens a settled project through the tool')

// Closing while that second worker runs must be refused: the outcome would be
// written without the very result the project is waiting for.
const premature = await tools.get('project_close').execute({ projectId: settledProject }, exec())
  .then(() => null, (error: unknown) => error) as Error | null
assert.ok(premature, 'closing a project with a running worker is refused')
assert.match(premature!.message, /running worker/)

/*
 * One wake per round, not per worker and not per project lifetime.
 *
 * Two workers settling together is still one round: the Boss must hear once,
 * with both reports. A second delegation opens a new round, and its settlement
 * must wake the Boss again — suppressing that would leave the user never told.
 */
const race = await openProject('race proof')
const raceBoss = { followup: (message: { content: { text: string }[] }) => { raceWakes.push(message) } }
const raceWakes: unknown[] = []
for (const role of ['first', 'second']) {
  await tools.get('project_delegate').execute(
    { projectId: race.id, worker: role, task: 'work' },
    { signal: new AbortController().signal, agent: raceBoss },
  )
}
const raceKeys = [...held.keys()].filter((key) => key.startsWith('race proof:'))
assert.equal(raceKeys.length, 2, 'both race workers are held open')
/*
 * Release both inside one synchronous turn. `Promise.all` would serialize the
 * continuations behind each awaited write and hide the race; starting both and
 * yielding once keeps both settlement callbacks inside the same read of the
 * board, which is exactly what produced two turns in the real run.
 */
for (const key of raceKeys) held.get(key)!('done')
await new Promise((resolve) => setTimeout(resolve, 120))

const raced = await tools.get('project_status').execute({ projectId: race.id }, exec()) as {
  projects: { state: string; workers: { state: string }[] }[]
}
assert.equal(raced.projects[0]!.state, 'review', 'two finished workers await verification')
assert.equal(raceWakes.length, 1, `two workers in one round wake the Boss once, not ${raceWakes.length} times`)
assert.match(JSON.stringify(raceWakes[0]), /first|second/, 'the wake names the workers that need a decision')

/*
 * A second round is a new event, not a duplicate: delegating again must let the
 * next settlement wake the Boss, or the user would never hear about round two.
 */
const beforeSecondRound = new Set(held.keys())
await tools.get('project_delegate').execute(
  { projectId: race.id, worker: 'third', task: 'another round' },
  { signal: new AbortController().signal, agent: raceBoss },
)
const thirdKey = [...held.keys()].find((key) => !beforeSecondRound.has(key))
assert.ok(thirdKey, 'the third worker was started')
held.get(thirdKey!)!('third done')
await new Promise((resolve) => setTimeout(resolve, 120))
assert.equal(raceWakes.length, 2, 'a second round wakes the Boss again')
const secondWake = JSON.stringify(raceWakes[1])
assert.match(secondWake, /third/, 'the second wake reports the new round')

/*
 * An interrupted run must not be recorded as success.
 *
 * dsh resolves an interrupted child normally, with `stopReason: 'aborted'` and
 * whatever the model had said so far — often a preamble like "I'll run it".
 * Reading only the output recorded that as `succeeded` in a real run, which is
 * the worst possible lie: the board said the task was done.
 */
const aborted = await openProject('aborted proof')
await tools.get('project_delegate').execute(
  { projectId: aborted.id, worker: 'interrupted', task: 'long job' },
  { signal: new AbortController().signal, agent: boss },
)
const abortedKey = [...held.keys()].find((key) => key.startsWith('aborted proof:'))
assert.ok(abortedKey, 'the interrupted worker started')
heldAborted.get(abortedKey!)!({
  output: [{ type: 'text', text: "I'll run the command and time it." }],
  stopReason: 'aborted',
})
await new Promise((resolve) => setTimeout(resolve, 120))

const abortedState = await tools.get('project_status').execute({ projectId: aborted.id }, exec()) as {
  projects: { workers: { state: string; summary: string }[] }[]
}
const interrupted = abortedState.projects[0]!.workers[0]!
assert.equal(interrupted.state, 'failed', 'an interrupted run did not succeed')
assert.match(interrupted.summary, /aborted/, 'the record says why it ended')

await (app as unknown as { fiber: { dispose(): Promise<void> } }).fiber.dispose()
console.log('PASS: delegate → bind → settle from the child result → one follow-up wakes the Boss')
