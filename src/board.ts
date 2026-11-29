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

export type ProjectState = 'open' | 'done' | 'closed'
export type WorkerState = 'running' | 'succeeded' | 'failed' | 'blocked'

export interface Worker {
  readonly id: string
  readonly role: string
  readonly task: string
  readonly state: WorkerState
  readonly summary: string | null
  /** dsh child session id once the delegation actually started. */
  readonly childId: string | null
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
  }
  | { readonly type: 'report'; readonly projectId: string; readonly workerId: string; readonly state: string; readonly summary: string }
  | { readonly type: 'bind'; readonly projectId: string; readonly workerId: string; readonly childId: string }
  | { readonly type: 'close'; readonly projectId: string; readonly outcome: string | null }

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
      const worker: Worker = Object.freeze({
        id: `work_${sequence}`,
        role: action.worker,
        task: action.task,
        state: 'running' as const,
        summary: null,
        childId: action.childId ?? null,
      })
      return replace(board, project.id, Object.freeze({
        ...project,
        state: 'open' as const,
        workers: Object.freeze([...project.workers, worker]),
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
      if (worker!.state !== 'running') fail(`worker ${worker!.id} already reported`)
      const state = action.state === 'succeeded' || action.state === 'failed' || action.state === 'blocked'
        ? action.state
        : fail(`unknown worker state ${action.state}`)
      const workers = project.workers.map((entry) => entry.id === worker!.id
        ? Object.freeze({ ...entry, state, summary: action.summary })
        : entry)
      const settled = workers.every((entry) => entry.state !== 'running')
      return replace(board, project.id, Object.freeze({
        ...project,
        workers: Object.freeze(workers),
        state: settled ? 'done' as const : project.state,
      }), sequence)
    }
    case 'close': {
      const project = find(action.projectId)
      if (project.state === 'closed') fail(`project ${project.id} is already closed`)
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
