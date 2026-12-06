/**
 * The project board: a pure state machine, no IO.
 *
 * This is the part of Conchbase's Boss that dsh does not already express. dsh's
 * `team` owns task ownership and dependencies inside a subagent tree; a project
 * here owns something different — the durable *decision record*: what was
 * opened, who was asked, what came back, and how it was closed. That record is
 * what lets the next turn answer "so what happened?" without replaying a chat.
 *
 * Pure on purpose: every transition is a function of the previous board and one
 * action, so it can be tested without a session, a clock, or a model.
 */

/**
 * `review` means every worker has reported but at least one result has not
 * been verified: there is a next step, and the Boss should assign it rather
 * than tell the user the job is finished.
 */
export type ProjectState = 'open' | 'review' | 'done' | 'closed'
/**
 * `unknown` is what a `running` worker becomes when the run that would have
 * reported it is gone: the process restarted, or the child was disposed
 * without settling. The board refuses to keep claiming work in progress that
 * nothing is actually doing, and the Boss can see it needs a decision.
 */
export type WorkerState = 'running' | 'succeeded' | 'failed' | 'blocked' | 'unknown'

/**
 * What the next step on this worker is, as far as the Boss is concerned.
 *
 * `review` is the one that matters for a real job: work that produced something
 * is not done, it is *awaiting verification*. Recording that explicitly is what
 * stops "the worker said it finished" from being treated as "the thing works".
 */
export type WorkerStage = 'work' | 'review'

export interface Worker {
  readonly id: string
  readonly role: string
  readonly task: string
  readonly state: WorkerState
  readonly summary: string | null
  /** dsh child session id once the delegation actually started. */
  readonly childId: string | null
  /** `work` produced something; `review` is checking whether it is any good. */
  readonly stage: WorkerStage
  /** The worker whose output this one verifies, when `stage` is `review`. */
  readonly reviews: string | null
  /** The worker that should verify this one's output, when one was assigned. */
  readonly reviewedBy: string | null
}

export interface Project {
  readonly id: string
  readonly title: string
  readonly scope: string | null
  readonly state: ProjectState
  readonly workers: readonly Worker[]
  readonly outcome: string | null
}

export interface ProjectBoard {
  readonly projects: readonly Project[]
  readonly sequence: number
}

export type ProjectAction =
  | { readonly type: 'open'; readonly title: string; readonly scope: string | null }
  | {
    readonly type: 'delegate'
    readonly projectId: string
    readonly worker: string
    readonly task: string
    /** Set when the dsh child already exists, so delegation and binding are one transition. */
    readonly childId?: string | null
    /** `review` for a verification pass over an existing worker's output. */
    readonly stage?: WorkerStage
    /** The worker being verified; required for `review`. */
    readonly reviews?: string | null
    /** Worker that will verify this one's output, when known up front. */
    readonly reviewedBy?: string | null
  }
  | { readonly type: 'report'; readonly projectId: string; readonly workerId: string; readonly state: string; readonly summary: string }
  | { readonly type: 'bind'; readonly projectId: string; readonly workerId: string; readonly childId: string }
  | { readonly type: 'close'; readonly projectId: string; readonly outcome: string | null }

/**
 * Reconcile every `running` worker against the children that actually exist.
 *
 * A worker's result arrives through the activation created in this process. If
 * that process is gone, nothing will ever settle the worker, so leaving it
 * `running` is a permanent lie: the project stays open, the board says work is
 * in flight, and no future turn can change it. Marking it `unknown` keeps the
 * record true and gives the Boss something to act on.
 *
 * Pure: the caller supplies a lookup of the child ids that are alive now.
 */
export function reconcileWorkers(
  board: ProjectBoard,
  isLive: (childId: string) => boolean,
): ProjectBoard {
  let changed = false
  const projects = board.projects.map((project) => {
    let projectChanged = false
    const workers = project.workers.map((worker) => {
      if (worker.state !== 'running') return worker
      // A worker that never got a child id never started; it is also lost.
      if (worker.childId !== null && isLive(worker.childId)) return worker
      projectChanged = true
      return Object.freeze({
        ...worker,
        state: 'unknown' as const,
        summary: 'the run that would have reported this worker is gone (process restart or disposal)',
      })
    })
    if (!projectChanged) return project
    changed = true
    return Object.freeze({ ...project, workers: Object.freeze(workers) })
  })
  return changed ? Object.freeze({ ...board, projects: Object.freeze(projects) }) : board
}

export function createProjectBoard(): ProjectBoard {
  return Object.freeze({ projects: Object.freeze([]), sequence: 0 })
}

function fail(message: string): never {
  throw new Error(message)
}

export function applyProjectAction(board: ProjectBoard, action: ProjectAction): ProjectBoard {
  const sequence = board.sequence + 1
  const find = (id: string): Project => {
    const project = board.projects.find((entry) => entry.id === id)
    if (!project) fail(`project ${id} does not exist`)
    return project!
  }
  switch (action.type) {
    case 'open': {
      const duplicate = board.projects.find((project) =>
        project.state !== 'closed' && project.title === action.title)
      if (duplicate) fail(`project ${duplicate.id} already tracks this goal`)
      const project: Project = Object.freeze({
        id: `proj_${sequence}`,
        title: action.title,
        scope: action.scope,
        state: 'open',
        workers: Object.freeze([]),
        outcome: null,
      })
      return Object.freeze({ projects: Object.freeze([...board.projects, project]), sequence })
    }
    case 'delegate': {
      const project = find(action.projectId)
      /*
       * A project that settled (`done`) reopens when new work is delegated: real
       * goals take more than one round, and forcing a second project for round
       * two would split one decision record into two. Only `closed` is terminal.
       */
      if (project.state === 'closed') fail(`project ${project.id} is closed; it cannot take work`)
      const stage = action.stage ?? 'work'
      if (stage === 'review' && !action.reviews) {
        fail('a review must name the worker whose output it verifies')
      }
      if (action.reviews && !project.workers.some((entry) => entry.id === action.reviews)) {
        fail(`worker ${action.reviews} is not part of ${project.id}`)
      }
      const worker: Worker = Object.freeze({
        id: `work_${sequence}`,
        role: action.worker,
        task: action.task,
        state: 'running' as const,
        summary: null,
        childId: action.childId ?? null,
        stage,
        reviews: action.reviews ?? null,
        /*
         * `reviewedBy` answers "who will check me?", so it can only be set on a
         * work item, and naming one should name a real worker.
         */
        reviewedBy: null,
      })
      if (action.reviewedBy && !project.workers.some((entry) => entry.id === action.reviewedBy)) {
        fail(`worker ${action.reviewedBy} is not part of ${project.id}`)
      }
      const linked: Worker = action.reviewedBy && stage === 'work'
        ? Object.freeze({ ...worker, reviewedBy: action.reviewedBy })
        : worker
      /*
       * A review links itself to its target from both sides, so the record
       * answers "who was supposed to check this?" even if the check never runs.
       */
      const workers = project.workers.map((entry) => entry.id === (action.reviews ?? '')
        // The link stores an id, never a role name: two workers can share a
        // role, and a rename must not silently point at nobody.
        ? Object.freeze({ ...entry, reviewedBy: worker.id })
        : entry)
      return replace(board, project.id, Object.freeze({
        ...project,
        state: 'open' as const,
        workers: Object.freeze([...workers, linked]),
      }), sequence)
    }
    case 'bind': {
      const project = find(action.projectId)
      const worker = project.workers.find((entry) => entry.id === action.workerId)
      if (!worker) fail(`worker ${action.workerId} is not part of ${project.id}`)
      return replace(board, project.id, Object.freeze({
        ...project,
        workers: Object.freeze(project.workers.map((entry) => entry.id === action.workerId
          ? Object.freeze({ ...entry, childId: action.childId })
          : entry)),
      }), sequence)
    }
    case 'report': {
      const project = find(action.projectId)
      const worker = project.workers.find((entry) => entry.id === action.workerId)
      if (!worker) fail(`worker ${action.workerId} is not part of ${project.id}`)
      /*
       * `unknown` is reportable: it is a running worker whose result was lost,
       * so a late or recovered report is the only way to learn what happened.
       * Anything already settled still rejects a second report.
       */
      if (worker!.state !== 'running' && worker!.state !== 'unknown') {
        fail(`worker ${worker!.id} already reported`)
      }
      const state = action.state === 'succeeded' || action.state === 'failed' || action.state === 'blocked'
        ? action.state
        : fail(`unknown worker state ${action.state}`)
      /*
       * A failed review sends the work back. Clearing the link is what makes
       * the original item `unverified` again, so the project cannot be reported
       * as finished on the strength of a check that said it was broken.
       */
      const target = worker!.stage === 'review' ? worker!.reviews : null
      const workers = project.workers.map((entry) => {
        if (entry.id === worker!.id) return Object.freeze({ ...entry, state, summary: action.summary })
        if (target !== null && entry.id === target && state !== 'succeeded') {
          return Object.freeze({ ...entry, reviewedBy: null })
        }
        return entry
      })
      const active = workers.every((entry) => entry.state !== 'running' && entry.state !== 'unknown')
      /*
       * Work that produced something is not finished — it is awaiting review.
       * Only a verification pass, or the Boss explicitly saying no review is
       * needed, advances the project. This is the difference between "the
       * worker said it was done" and "someone checked".
       */
      const unverified = workers.filter((entry) =>
        entry.stage === 'work' && entry.state === 'succeeded' && entry.reviewedBy === null)
      const settled = active && unverified.length === 0
      const needsReview = active && unverified.length > 0
      /*
       * A review that failed sends the item back: the work is outstanding again
       * and needs someone to look at it, which is `open`, not `review` — there
       * is nothing to verify, the thing being verified was reported broken.
       */
      const reviewFailed = worker!.stage === 'review' && state === 'failed'
      return replace(board, project.id, Object.freeze({
        ...project,
        workers: Object.freeze(workers),
        /*
         * A closed project stays closed. `unknown` workers are reportable, so a
         * late report can arrive after the Boss closed the project to move on;
         * settling it to `done` there would quietly resurrect a decision the
         * user already saw finished.
         */
        state: project.state === 'closed'
          ? 'closed' as const
          : reviewFailed
            ? 'open' as const
          : settled
            ? 'done' as const
            : needsReview
              ? 'review' as const
              : project.state,
      }), sequence)
    }
    case 'close': {
      const project = find(action.projectId)
      if (project.state === 'closed') fail(`project ${project.id} is already closed`)
      /*
       * Closing while a worker runs would freeze the record mid-flight: the
       * worker's later report has nowhere to go, and the outcome would have to
       * be written without its result. `unknown` is deliberately allowed —
       * that worker is already lost, and closing is how the Boss moves on.
       */
      const live = project.workers.filter((worker) => worker.state === 'running')
      if (live.length > 0) {
        fail(`project ${project.id} still has ${live.length} running worker(s); wait for them or interrupt them first`)
      }
      return replace(board, project.id, Object.freeze({
        ...project,
        state: 'closed' as const,
        outcome: action.outcome,
      }), sequence)
    }
    default:
      return fail('unknown action')
  }
}

function replace(board: ProjectBoard, projectId: string, next: Project, sequence: number): ProjectBoard {
  return Object.freeze({
    projects: Object.freeze(board.projects.map((project) => project.id === projectId ? next : project)),
    sequence,
  })
}
