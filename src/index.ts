/**
 * Conchbase Boss, as a dsh plugin.
 *
 * One conversation, and behind it a Boss that can open a project and delegate.
 * dsh already owns sessions, subagents, sandboxing, credentials, and approval;
 * this plugin adds only what those do not express: a durable *project* with
 * workers, reports, and a decision record that outlives a single session.
 *
 * Everything the model can do is a registered tool, so policy, approval, and
 * sandboxing stay dsh's job. This plugin never executes work itself: it records
 * intent and asks `ctx.agents`/`ctx.subagents` to run.
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage, HarnessError } from '@deepseek-ai/dsh-llm'
import {
  applyProjectAction,
  createProjectBoard,
  type ProjectBoard,
} from './board.js'
import type { BoardStore } from './store.js'
import { openBoardStore, type StorageDomainLike } from './domain-store.js'

export const name = 'conchbase-boss'

/** dsh services this plugin consumes; nothing is optional here. */
/**
 * `subagents` is optional: the board still works without delegation, so a
 * deployment that mounts only the tools service gets project tracking and a
 * clear refusal instead of a plugin that fails to load.
 */
/** `storageDomain` is declared so the key may be read; its absence still degrades to memory. */
/**
 * Both are required to read them from `ctx`. A deployment that wants an
 * in-memory board passes an explicit `store` and simply does not mount
 * `storage-domain`; the plugin then never touches that key.
 */
/**
 * Required. Cordis treats a declared dependency as required and waits for it, so
 * declaring `storageDomain` here is what makes the facility available at apply
 * time; a deployment without storage mounts the plugin under a preset that does
 * not include this plugin, rather than relying on a silently skipped load.
 */
export const inject = ['tools', 'storageDomain'] as const

interface SubagentActivation {
  readonly childId: string
  readonly result: Promise<{ readonly output: readonly unknown[] }>
  dispose(): Promise<void>
}

interface SubagentService {
  startActivation(spec: {
    readonly provider: string
    readonly label: string
    readonly request: {
      readonly prompt: readonly unknown[]
      readonly parent: unknown
    }
    readonly signal: AbortSignal
    readonly delivery: 'parent' | 'caller'
  }): Promise<SubagentActivation>
}

/** Reads every persisted project into one board. Failures are fatal: a half-loaded board would lie. */
async function loadBoard(store: BoardStore): Promise<ProjectBoard> {
  const projects = await store.load()
  return Object.freeze({ projects: Object.freeze([...projects]), sequence: projects.length })
}

/**
 * Reads the optional storage facility without requiring it.
 *
 * `ctx.storageDomain` is gated on an injection the plugin does not declare as
 * required, so a direct read returns `undefined` even when the service is
 * mounted. The registry lookup is the documented way to ask "is this service
 * present?" without making it mandatory.
 */
function readOptionalFacility(ctx: Context): StorageDomainLike | undefined {
  try {
    return (ctx as unknown as { storageDomain?: StorageDomainLike }).storageDomain
  } catch {
    return undefined
  }
}

function subagentsOf(ctx: Context): SubagentService | undefined {
  return (ctx as unknown as { subagents?: SubagentService }).subagents
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'conchbase-boss': { kind: 'conchbase-boss' }
  }
}

export interface Config {
  /** Display name of the Boss project board in tool output. Default `project`. */
  boardLabel?: string
}

/** Projects are in-memory until a host persists them; bounded so a leak is visible. */
const MAX_PROJECTS = 32

function projectError(code: string, message: string): never {
  throw new HarnessError(message, code)
}

export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  const label = config.boardLabel ?? 'project'
  /*
   * Storage resolution, in order: an explicit store (tests, embedded hosts), the
   * host's storage-domain facility, then memory. The third case is honest about
   * losing projects on restart rather than failing to mount.
   */
  const explicitStore = (config as { store?: BoardStore }).store
  /*
   * Optional facility. Cordis only allows reading a context key that the plugin
   * declares, and a key may be declared without being required; a deployment
   * that mounts no storage gets the in-memory board instead of a plugin that
   * refuses to start.
   */
  const facility = explicitStore ? undefined : readOptionalFacility(ctx)
  const opened = explicitStore ? null : facility ? await openBoardStore(facility) : null
  const store: BoardStore | undefined = explicitStore ?? opened?.store
  // `effect` takes a factory that returns the disposer, not the disposer itself.
  if (opened) ctx.effect(() => () => opened.close())
  // Reassigned on each transition; the board is an immutable value, not a mutable map.
  let board: ProjectBoard = store
    ? await loadBoard(store)
    : createProjectBoard()

  /** Writes only the projects that changed, then swaps the in-memory board. */
  const commit = async (next: ProjectBoard): Promise<void> => {
    if (store) {
      const known = new Set(board.projects.map((project) => project.id))
      for (const project of next.projects) {
        if (!known.has(project.id)) await store.save(project)
        else if (board.projects.find((entry) => entry.id === project.id) !== project) await store.save(project)
      }
    }
    board = next
  }

  ctx.tools.register(defineTool({
    name: 'project_open',
    description: [
      'Open a project: a durable unit of work the Boss tracks across turns.',
      'Use it when the user states a goal that needs multiple steps or separate workers.',
      'Reuse an open project instead of opening a second one for the same goal.',
    ].join(' '),
    parameters: {
      title: { type: 'string', required: true, description: 'Short, human-readable goal.' },
      scope: { type: 'string', description: 'Where the work happens, e.g. a repository or folder.' },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          state: { type: 'string' },
        },
        additionalProperties: false,
      },
      render: (_args, value) => [{
        type: 'text',
        text: `opened ${label} ${value.id}: ${value.title} (${value.state})`,
      }],
    },
    async execute(args) {
      const title = args.title.trim()
      if (title.length === 0) projectError('invalid', 'title must not be empty')
      if (board.projects.length >= MAX_PROJECTS) projectError('conflict', `at most ${MAX_PROJECTS} projects may be open`)
      const next = applyProjectAction(board, { type: 'open', title, scope: args.scope ?? null })
      await commit(next)
      return { id: next.projects.at(-1)!.id, title, state: next.projects.at(-1)!.state }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'project_delegate',
    description: [
      'Hand one concrete task to a worker inside an open project.',
      'The Boss keeps talking while the worker runs; the report comes back as durable project state.',
    ].join(' '),
    parameters: {
      projectId: { type: 'string', required: true },
      worker: { type: 'string', required: true, description: 'Role name, e.g. 检索员 or reviewer.' },
      task: { type: 'string', required: true, description: 'One concrete deliverable.' },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          workerId: { type: 'string' },
          state: { type: 'string' },
          childId: { type: 'string' },
        },
        additionalProperties: false,
      },
      render: (_args, value) => [{
        type: 'text',
        text: `delegated ${value.projectId} → ${value.workerId} (${value.state}, child ${value.childId})`,
      }],
    },
    async execute(args, exec) {
      const task = args.task.trim()
      if (task.length === 0) projectError('invalid', 'task must not be empty')
      const delegated = applyProjectAction(board, {
        type: 'delegate',
        projectId: args.projectId,
        worker: args.worker,
        task,
      })
      const worker = delegated.projects.find((project) => project.id === args.projectId)!.workers.at(-1)!
      const project = delegated.projects.find((entry) => entry.id === args.projectId)!

      const subagents = subagentsOf(ctx)
      if (!subagents) {
        // Record the intent, then fail the call: a silent no-op would look like
        // work in progress on the board while nothing was ever started.
        await commit(delegated)
        projectError('unavailable', 'delegation needs the dsh subagents service (mount dsh-subagent and a provider)')
      }

      let activation
      try {
        activation = await subagents.startActivation({
          provider: 'spawn',
          label: `${project.title}: ${worker.role}`,
          request: { prompt: [{ type: 'text', text: `${project.title}

${task}` }], parent: exec.agent },
          signal: exec.signal,
          // The Boss already reports progress to the user; a per-child parent
          // notice would duplicate it, so the caller collects the result instead.
          delivery: 'caller',
        })
      } catch (cause) {
        await commit(delegated)
        projectError('conflict', `delegation failed: ${cause instanceof Error ? cause.message : 'unknown'}`)
      }

      await commit(applyProjectAction(delegated, {
        type: 'bind', projectId: args.projectId, workerId: worker.id, childId: activation.childId,
      }))

      // Settle the board from the child's real result, so a finish does not
      // depend on the model remembering to report.
      /*
       * The settlement handler must read the *current* board, not the one
       * captured when delegation started: other turns may have opened projects
       * in between, and reporting against a stale board would drop them.
       */
      const settle = (state: 'succeeded' | 'failed', summary: string): void => {
        const reported = applyProjectAction(board, {
          type: 'report',
          projectId: args.projectId,
          workerId: worker.id,
          state,
          summary: summary.slice(0, 500),
        })
        void commit(reported)
      }
      void activation.result.then((result) => {
        const text = Array.isArray(result.output)
          ? result.output.map((block) => (block as { text?: string }).text ?? '').join(' ').trim()
          : ''
        settle('succeeded', text)
      }).catch((cause: unknown) => {
        settle('failed', cause instanceof Error ? cause.message : 'delegation failed')
      })

      return { projectId: args.projectId, workerId: worker.id, state: worker.state, childId: activation.childId }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'project_status',
    description: 'Read the current project board: projects, workers, and their states.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        properties: {
          projects: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                state: { type: 'string' },
                workers: { type: 'integer' },
              },
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
      render: (_args, value) => {
        const projects = value.projects ?? []
        return [{
          type: 'text',
          text: projects.length === 0
            ? `no open ${label}`
            : projects.map((project) =>
              `${project.id} ${project.title} — ${project.state}, ${project.workers} worker(s)`).join('\n'),
        }]
      },
    },
    async execute() {
      return {
        projects: board.projects.map((project) => ({
          id: project.id,
          title: project.title,
          state: project.state,
          workers: project.workers.length,
        })),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'project_report',
    description: 'Record what a worker produced, so the Boss can summarize and decide the next step.',
    parameters: {
      projectId: { type: 'string', required: true },
      workerId: { type: 'string', required: true },
      state: { type: 'string', required: true, description: 'succeeded, failed, or blocked.' },
      summary: { type: 'string', required: true, description: 'Bounded result summary.' },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          workersDone: { type: 'integer' },
          state: { type: 'string' },
        },
        additionalProperties: false,
      },
      render: (_args, value) => [{
        type: 'text',
        text: `${value.projectId}: ${value.workersDone} worker(s) settled (${value.state})`,
      }],
    },
    async execute(args, exec) {
      const next = applyProjectAction(board, {
        type: 'report',
        projectId: args.projectId,
        workerId: args.workerId,
        state: args.state,
        summary: args.summary.slice(0, 500),
      })
      await commit(next)
      const project = next.projects.find((entry) => entry.id === args.projectId)!
      // Nudge the Boss only when the whole project settles: a per-worker wake-up
      // would interrupt the user mid-sentence for information they did not ask for.
      if (project.state === 'done') {
        try {
          exec.agent?.inject(createUserMessage({
            content: [{ type: 'text', text: `Conchbase: ${project.title} settled; all workers reported.` }],
            source: { kind: 'conchbase-boss' },
          }))
        } catch {
          // A disposed agent is not an error worth failing the report for.
        }
      }
      return {
        projectId: project.id,
        workersDone: project.workers.filter((worker) => worker.state !== 'running').length,
        state: project.state,
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'project_close',
    description: 'Close a project once its outcome is delivered.',
    parameters: {
      projectId: { type: 'string', required: true },
      outcome: { type: 'string', description: 'One-line result the user should remember.' },
    },
    output: {
      schema: {
        type: 'object',
        properties: { projectId: { type: 'string' }, state: { type: 'string' } },
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: `closed ${value.projectId} (${value.state})` }],
    },
    async execute(args) {
      const next = applyProjectAction(board, {
        type: 'close',
        projectId: args.projectId,
        outcome: args.outcome ?? null,
      })
      await commit(next)
      return { projectId: args.projectId, state: next.projects.find((entry) => entry.id === args.projectId)!.state }
    },
  }))
}
