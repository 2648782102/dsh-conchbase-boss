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
  reconcileWorkers,
  type ProjectBoard,
} from './board.js'
import type { BoardStore } from './store.js'
import { openBoardStore, type StorageDomainLike } from './domain-store.js'

export const name = 'conchbase-boss'

/**
 * Only `tools` is required.
 *
 * `storageDomain` and `subagents` are read through `ctx.get()`, which does not
 * create a dependency. Declaring them here instead would make them mandatory:
 * Cordis parks a plugin whose declared dependency is missing, so a deployment
 * without storage or subagents would silently lose the whole board — including
 * the tools that need neither. The board degrades to memory without storage and
 * refuses delegation, loudly, without subagents.
 */
export const inject = ['tools'] as const

interface SubagentActivation {
  readonly childId: string
  readonly result: Promise<{
    readonly output: readonly unknown[]
    /**
     * Why the run ended. A child that was interrupted or hit its token ceiling
     * still resolves, so this — not the presence of output — decides success.
     */
    readonly stopReason?: string
    /** Provider-authored failure detail, already sanitized. */
    readonly diagnostic?: string
    /** Validated value when the request asked for a schema. */
    readonly structured?: unknown
  }>
  dispose(): Promise<void>
}

interface SubagentService {
  startActivation(spec: {
    readonly provider: string
    readonly label: string
    readonly request: {
      /** Composition for the child. Omitted inherits the parent's preset. */
      readonly agentPreset?: string
      /**
       * Makes the child answer with this shape instead of prose. A review's
       * verdict must be machine-readable: reading "failed" out of a paragraph
       * would be guessing, and guessing whether work passed is unacceptable.
       */
      readonly outputSchema?: unknown
      readonly prompt: readonly unknown[]
      readonly parent: unknown
    }
    readonly signal: AbortSignal
    readonly delivery: 'parent' | 'caller'
  }): Promise<SubagentActivation>
}

/**
 * Reads every persisted project into one board.
 *
 * `sequence` must resume past the highest number *any* id used, not restart at
 * `projects.length`. Projects and workers share one counter (`proj_<n>` and
 * `work_<n>`), so counting only projects still collides: `proj_1` that delegated
 * `work_2` would restart at 1 and hand the next worker `work_2` again. Both
 * prefixes are parsed; an unparseable id contributes nothing.
 */
async function loadBoard(store: BoardStore): Promise<ProjectBoard> {
  const projects = await store.load()
  const highest = projects.reduce((max, project) => {
    const projectMatch = /^proj_(\d+)$/.exec(project.id)
    const projectMax = projectMatch ? Number(projectMatch[1]) : 0
    const workerMax = project.workers.reduce((workerBest, worker) => {
      const match = /^work_(\d+)$/.exec(worker.id)
      return match ? Math.max(workerBest, Number(match[1])) : workerBest
    }, 0)
    return Math.max(max, projectMax, workerMax)
  }, 0)
  return Object.freeze({ projects: Object.freeze([...projects]), sequence: highest })
}

/** Reads the optional storage facility without declaring a dependency on it. */
function readOptionalFacility(ctx: Context): StorageDomainLike | undefined {
  return ctx.get('storageDomain' as never) as StorageDomainLike | undefined
}

function subagentsOf(ctx: Context): SubagentService | undefined {
  return ctx.get('subagents' as never) as SubagentService | undefined
}

interface AgentLookup {
  get(id: string): unknown
}

/**
 * Live agent lookup, or nothing when the agent registry is not mounted.
 *
 * Absence means "cannot tell", so reconciliation only runs with a registry;
 * a deployment without one keeps whatever the board recorded.
 */
function agentsOf(ctx: Context): AgentLookup | undefined {
  return ctx.get('agents' as never) as AgentLookup | undefined
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'conchbase-boss': { kind: 'conchbase-boss' }
  }
}

export interface Config {
  /** Display name of the Boss project board in tool output. Default `project`. */
  boardLabel?: string
  /**
   * Preset a delegated worker is composed from. Default `worker`.
   *
   * Set to `null` to let children inherit the Boss's own composition — which
   * also hands them the project tools, so a worker could open projects and
   * delegate in turn. That is only correct for a deployment with no worker
   * preset to select.
   */
  workerPreset?: string | null
  /**
   * Global tool names this composition removes.
   *
   * A Boss decides and delegates; it must not be able to change the world
   * itself. Naming the mutations explicitly is what keeps that true, because
   * the alternative — allowing every global tool — silently grants whatever a
   * mounted server happens to expose, today and after an upgrade.
   *
   * The restriction is scoped to this preset, so a worker preset in the same
   * deployment still has the tools the Boss lacks.
   */
  denyTools?: string[]
  /**
   * Maximum number of open projects injected into the prompt. Default 10.
   *
   * This is a status line, not a transcript, but a line per open project still
   * grows without bound on a busy install. The rest stay one tool call away.
   */
  maxProjectsInContext?: number
}

/**
 * A bound on *live* projects, so a leak is visible without one long-running
 * install eventually refusing all new work.
 *
 * Closed projects do not count: they are history, and counting them would turn
 * a normal decade of use into a hard stop at 32. They are still bounded by disk.
 */
const MAX_OPEN_PROJECTS = 32

/**
 * A worker's report is a summary, not a transcript, but 500 characters cut a
 * real answer mid-sentence (observed in production: the conclusion was the part
 * that got dropped). This bound keeps one record small enough to rewrite cheaply
 * while still carrying a full paragraph plus its reasoning.
 */
const MAX_SUMMARY = 4000

function boundedSummary(summary: string): string {
  const trimmed = summary.trim()
  return trimmed.length <= MAX_SUMMARY ? trimmed : `${trimmed.slice(0, MAX_SUMMARY)}…`
}

function projectError(code: string, message: string): never {
  throw new HarnessError(message, code)
}

export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  const label = config.boardLabel ?? 'project'
  const maxProjectsInContext = config.maxProjectsInContext ?? 10
  /*
   * `workerPreset` decides whether a child is a *worker* or another Boss.
   * Selecting a preset makes the child's composition independent of its parent:
   * separate persona, separate tools. Inheriting would hand each worker the
   * project tools, so a worker could open projects and delegate in turn — a
   * recursion with no bound and no clear owner of the decision record.
   */
  const workerPreset = config.workerPreset === undefined ? 'worker' : config.workerPreset

  /*
   * `denyTools` is enforced by a guard, not by `restrict`. A restriction names
   * tools that must already exist and rejects the whole list if one does not,
   * so a deployment whose MCP servers are still connecting would fail to mount
   * the Boss. A guard matches at call time, tolerates `*` prefixes, and denies
   * anything that appears later — including a mutation an upgraded server adds.
   */
  const denied = (config.denyTools ?? []).filter((name) => name.length > 0)
  if (denied.length > 0) {
    const matches = (name: string): boolean => denied.some((pattern) =>
      pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern)
    ctx.tools.guard((execution) => matches(execution.name)
      ? `"${execution.name}" is not available to the Boss: decisions stay here, changes belong to a worker`
      : undefined)
  }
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

  /*
   * A worker's result arrives through the activation its own process created.
   * After a restart those activations are gone, so every `running` worker would
   * stay `running` forever: the project never settles and the board claims work
   * that nothing is doing. Reconcile once, against the agents that actually
   * exist now, before any tool can read the board.
   */
  const agents = agentsOf(ctx)

  /**
   * Mark workers whose run is gone as `unknown`, and persist that.
   *
   * Called at mount *and* before every board read. Mount alone is not enough:
   * this plugin's board is shared by every session in the deployment and
   * outlives any one of them, so a project opened after startup would never be
   * reconciled. Reading liveness is a map lookup per running worker, which is
   * far cheaper than being told work is in progress when nobody is doing it.
   *
   * @returns whether anything changed.
   */
  const reconcile = async (): Promise<boolean> => {
    if (!agents) return false
    const previous = board
    board = reconcileWorkers(board, (id) => agents.get(id) !== undefined)
    if (board === previous) return false
    // A real state change: persist it, so the next restart need not rediscover
    // the same lost workers, and a later turn reads what this turn decided.
    const changed = board.projects.filter((project) =>
      previous.projects.find((entry) => entry.id === project.id) !== project)
    if (store) for (const project of changed) await store.save(project)
    return true
  }
  await reconcile()

  /*
   * The in-memory board is swapped synchronously, before any write awaits, and
   * writes are serialized on one chain. Both parts matter: a delegation binding
   * its child id and that same child reporting a moment later must not each read
   * the pre-binding board and write the other's change away. Swapping first also
   * means a read in the same turn sees the transition that was just accepted.
   */
  let writes: Promise<void> = Promise.resolve()

  const commit = (next: ProjectBoard): Promise<void> => {
    const previous = board
    board = next
    if (!store) return Promise.resolve()
    const changed = next.projects.filter((project) =>
      previous.projects.find((entry) => entry.id === project.id) !== project)
    const queued = writes.then(async () => {
      for (const project of changed) await store.save(project)
    })
    writes = queued.catch(() => {
      // One failed write must not poison every later transition; the caller of
      // that transition still sees the rejection on its own promise.
    })
    return queued
  }

  /**
   * Records a worker's real outcome and, when that finishes the project, wakes
   * the Boss with the result.
   *
   * The wake is a `followup`, not an `inject`: only a follow-up starts a turn on
   * an idle agent. An injected context would sit in the inbox until the user
   * happened to speak, which is exactly the case this exists to cover — the Boss
   * answered the user and ended its turn while the worker was still running.
   */
  const settleWorker = async (
    projectId: string,
    workerId: string,
    state: 'succeeded' | 'failed',
    summary: string,
    boss: { followup(message: unknown): void } | undefined,
  ): Promise<void> => {
    // A worker that already reported (the Boss reported by hand, or a repeated
    // activation callback) must not be reported twice.
    const previousProject = board.projects.find((entry) => entry.id === projectId)
    const current = previousProject?.workers.find((entry) => entry.id === workerId)
    if (!current || current.state !== 'running') return

    const next = applyProjectAction(board, {
      type: 'report',
      projectId,
      workerId,
      state,
      summary: boundedSummary(summary),
    })

    /*
     * Wake the Boss when the project needs a decision, not when every worker is
     * silent.
     *
     * `commit` swaps the in-memory board before it awaits the write, so two
     * workers settling in the same turn already see each other's report by the
     * time the later callback runs. The guard is about `done`/`review` being a
     * *transition*, not about mutual exclusion: a project that settles, reopens
     * for another round and settles again is news twice, and must be.
     */
    const project = next.projects.find((entry) => entry.id === projectId)
    const settledNow = project !== undefined
      && (project.state === 'done' || project.state === 'review')
      && previousProject?.state !== project.state

    await commit(next)
    if (!settledNow || !project || !boss) return
    /*
     * The Boss's job is to decide and to talk to the user, not to be a filing
     * cabinet. Hand it the shape of the outcome — what ran, how it ended, which
     * item still needs a decision — and let it read a report only when the user
     * asks what was actually said.
     */
    const needsReview = project.workers.filter((worker) =>
      worker.stage === 'work' && worker.state === 'succeeded' && worker.reviewedBy === null)
    const lines = project.workers.map((worker) =>
      `${worker.id} ${worker.role} [${worker.stage}] — ${worker.state}`)
    const action = project.state === 'review'
      ? [
        `${needsReview.length === 0 ? 'All' : `${needsReview.length} item(s)`} await verification: `
        + needsReview.map((worker) => `${worker.id} (${worker.role})`).join(', '),
        'Decide who checks it (`project_delegate` with `reviews`), or tell the user plainly that it is unverified.',
      ]
      : ['Every item is verified. Tell the user the outcome, then close the project if it is delivered.']
    try {
      boss.followup(createUserMessage({
        content: [{
          type: 'text',
          text: [
            `Conchbase: project ${project.id} ${project.title} — ${project.state}.`,
            ...lines,
            ...action,
          ].join('\n'),
        }],
        source: { kind: 'conchbase-boss' },
      }))
    } catch {
      // A disposed Boss cannot be woken; the durable board still has the result.
    }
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
      const open = board.projects.filter((project) => project.state !== 'closed').length
      if (open >= MAX_OPEN_PROJECTS) {
        projectError('conflict', `${open} projects are still open; close one before opening another`)
      }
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
      'Work that produces something is not finished: pass `reviews` to run a verification pass',
      'over another worker output, or `reviewedBy` to pre-assign who will check this one.',
      'A project whose workers succeeded without review stops at `review`, not `done`.',
    ].join(' '),
    parameters: {
      projectId: { type: 'string', required: true },
      worker: { type: 'string', required: true, description: 'Role name, e.g. 检索员 or 测试.' },
      task: { type: 'string', required: true, description: 'One concrete deliverable.' },
      stage: {
        type: 'string',
        description: 'work (default) produces the deliverable; review verifies an existing worker output.',
      },
      reviews: {
        type: 'string',
        description: 'Worker id whose output this task verifies. Required when stage is review.',
      },
      reviewedBy: {
        type: 'string',
        description: 'Worker id that will verify this task output, if you know it now.',
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          workerId: { type: 'string' },
          state: { type: 'string' },
          childId: { type: 'string' },
          stage: { type: 'string' },
        },
        additionalProperties: false,
      },
      render: (_args, value) => [{
        type: 'text',
        text: `delegated ${value.projectId} → ${value.workerId} (${value.stage}, ${value.state}, child ${value.childId})`,
      }],
    },
    async execute(args, exec) {
      const task = args.task.trim()
      if (task.length === 0) projectError('invalid', 'task must not be empty')

      /*
       * Refuse an impossible delegation before doing any work, but do not commit
       * yet: `startActivation` awaits, and other transitions may land meanwhile
       * (the parent may open a second project, or an earlier worker may report).
       * Committing a board captured before that await would write those changes
       * away. So the real transition — with the child id already in it — is
       * applied to the board that exists when the child actually starts.
       */
      const checked = board.projects.find((project) => project.id === args.projectId)
      if (!checked) projectError('not_found', `project ${args.projectId} does not exist`)
      /*
       * Only `closed` is terminal. This must match the board's own rule: an
       * earlier `state !== 'open'` here refused `done` before the transition
       * that reopens it could ever run, so a settled project was silently
       * unable to take a second round even though the state machine allowed it.
       */
      if (checked!.state === 'closed') {
        projectError('conflict', `project ${checked!.id} is closed; it cannot take work`)
      }
      const stage = args.stage === 'review' ? 'review' as const : 'work' as const
      if (args.stage !== undefined && args.stage !== 'work' && args.stage !== 'review') {
        projectError('invalid', `stage must be "work" or "review", not "${args.stage}"`)
      }
      if (stage === 'review' && !args.reviews) {
        projectError('invalid', 'a review must name the worker whose output it verifies (`reviews`)')
      }
      const reviewed = args.reviews
        ? checked!.workers.find((worker) => worker.id === args.reviews)
        : undefined
      if (args.reviews && !reviewed) {
        projectError('not_found', `worker ${args.reviews} is not part of ${checked!.id}`)
      }

      /*
       * A review task carries the original task and what the worker reported,
       * so the reviewer judges the actual requirement rather than a summary the
       * Boss made up. The reviewer is told to reproduce, not to trust.
       */
      const reviewSchema = {
        type: 'object',
        properties: {
          verdict: {
            type: 'string',
            enum: ['passed', 'failed'],
            description: 'passed only if the original request is actually satisfied.',
          },
          detail: {
            type: 'string',
            description: 'What you ran or read, and what you saw. Name anything missing or wrong.',
          },
        },
        required: ['verdict', 'detail'],
        additionalProperties: false,
      } as const

      const prompt = stage === 'review'
        ? `${checked!.title}

You are the review pass. Another worker was asked to:

${reviewed!.task}

It reported:

${reviewed!.summary ?? '(nothing)'}

Verify the result against the original request. Reproduce the check yourself where you can; do not take the report as evidence. Reply with a verdict first (passed / failed), then what you ran or read and what you saw. Name anything the original task asked for that is missing or wrong.`
          /*
           * Ask for prose *and* the shape: the schema is what decides, and the
           * prose is what a human reads when asking why.
           */
          + '\n\nAnswer with the structured verdict this run asks for.'
        : `${checked!.title}

${task}`

      const subagents = subagentsOf(ctx)
      if (!subagents) {
        projectError('unavailable', 'delegation needs the dsh subagents service (mount dsh-subagent and a provider)')
      }

      let activation
      try {
        activation = await subagents.startActivation({
          provider: 'spawn',
          label: `${checked!.title}: ${args.worker}`,
          request: {
            ...workerPreset === null ? {} : { agentPreset: workerPreset },
            ...stage === 'review' ? { outputSchema: reviewSchema } : {},
            prompt: [{ type: 'text', text: prompt }],
            parent: exec.agent,
          },
          signal: exec.signal,
          // The Boss already reports progress to the user; a per-child parent
          // notice would duplicate it, so the caller collects the result instead.
          delivery: 'caller',
        })
      } catch (cause) {
        projectError('conflict', `delegation failed: ${cause instanceof Error ? cause.message : 'unknown'}`)
      }

      const delegated = applyProjectAction(board, {
        type: 'delegate',
        projectId: args.projectId,
        worker: args.worker,
        task,
        stage,
        reviews: args.reviews ?? null,
        reviewedBy: args.reviewedBy ?? null,
        childId: activation.childId,
      })
      const worker = delegated.projects.find((entry) => entry.id === args.projectId)!.workers.at(-1)!
      await commit(delegated)

      /*
       * Settle the board from the child's real result, so a finish does not
       * depend on the model remembering to report, and wake the Boss with it.
       *
       * `delivery: 'caller'` buys a clean result here, but it also means dsh
       * sends no completion notice. The Boss usually answers the user and ends
       * its turn long before a worker finishes, so without this wake-up the
       * report would sit on the board unseen. `followup` (not `inject`) is what
       * starts a turn on an idle agent; `inject` would park the text until the
       * user happened to speak next.
       */
      const boss = exec.agent
      void activation.result.then((result) => {
        const text = Array.isArray(result.output)
          ? result.output.map((block) => (block as { text?: string }).text ?? '').join(' ').trim()
          : ''
        /*
         * A child that was interrupted, refused, or ran out of tokens still
         * resolves — it just stops for a reason other than `completed`. Reading
         * only its output recorded an aborted run as `succeeded`, with a
         * summary that was the model clearing its throat before the work. The
         * stop reason is what says whether the task actually finished.
         */
        const finished = result.stopReason === undefined || result.stopReason === 'completed'
        if (!finished) {
          const why = result.diagnostic?.trim() || `the run ended with \`${result.stopReason}\``
          void settleWorker(args.projectId, worker.id, 'failed', why, boss)
          return
        }
        if (stage === 'review') {
          /*
           * A review's prose is not a verdict. A reviewer can write "failed"
           * and still finish normally, so the structured value is the only safe
           * source — and a review that never produced one did not verify
           * anything.
           */
          const verdict = (result.structured as { verdict?: string; detail?: string } | undefined)
          if (verdict?.verdict === 'passed' || verdict?.verdict === 'failed') {
            const body = verdict.detail?.trim() || text
            void settleWorker(
              args.projectId,
              worker.id,
              verdict.verdict === 'passed' ? 'succeeded' : 'failed',
              `verdict: ${verdict.verdict}\n${body}`,
              boss,
            )
            return
          }
          void settleWorker(
            args.projectId,
            worker.id,
            'failed',
            'the review finished without a structured verdict, so nothing was actually verified',
            boss,
          )
          return
        }
        void settleWorker(args.projectId, worker.id, 'succeeded', text, boss)
      }).catch((cause: unknown) => {
        void settleWorker(args.projectId, worker.id, 'failed', cause instanceof Error ? cause.message : 'delegation failed', boss)
      })

      return {
        projectId: args.projectId,
        workerId: worker.id,
        state: worker.state,
        stage: worker.stage,
        childId: activation.childId,
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'project_status',
    description: [
      'Read the project board: projects, each worker, and what each worker reported.',
      'By default only projects that are still open (open or done) are returned;',
      'pass projectId for one project, or includeClosed to see history.',
    ].join(' '),
    parameters: {
      projectId: { type: 'string', description: 'Read only this project.' },
      includeClosed: { type: 'boolean', description: 'Include projects that are already closed.' },
    },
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
                outcome: { type: 'string' },
                workers: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      role: { type: 'string' },
                      state: { type: 'string' },
                      summary: { type: 'string' },
                      stage: { type: 'string' },
                      /** The worker whose output this one checks, for a review pass. */
                      reviews: { type: 'string' },
                      /** The worker that will check this one, once assigned. */
                      reviewedBy: { type: 'string' },
                      /** Present once the dsh child exists; use it to message or interrupt. */
                      childId: { type: 'string' },
                    },
                    additionalProperties: false,
                  },
                },
              },
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
      render: (_args, value) => {
        const projects = value.projects ?? []
        if (projects.length === 0) return [{ type: 'text', text: `no ${label} recorded` }]
        return [{
          type: 'text',
          text: projects.map((project) => {
            const workers = project.workers ?? []
            const line = (worker: {
              id?: string
              role?: string
              state?: string
              stage?: string
              summary?: string
              childId?: string
            }) => {
              const tag = worker.stage === 'review' ? 'review' : 'work'
              // The head of a report is what a reader needs to decide; the rest
              // is available on the record, but quoting all of it here makes the
              // board unreadable and crowds the Boss's context.
              const head = worker.summary ? `: ${worker.summary.split('\n')[0]!.slice(0, 200)}` : ''
              return `  ${worker.id ?? '?'} ${worker.role ?? '?'} [${tag}] — ${worker.state ?? '?'}${head}`
                + `${worker.childId ? ` [child ${worker.childId}]` : ''}`
            }
            const awaiting = project.state === 'review'
              ? ['  every worker reported; this project is waiting for a review pass (`project_delegate` with `reviews`)']
              : workers.some((worker) => worker.state === 'unknown')
                ? ['  an unknown worker is lost, not running: report what you know, or delegate the task again']
                : []
            return [
              `${project.id} ${project.title} — ${project.state}`,
              ...(project.outcome ? [`  outcome: ${project.outcome}`] : []),
              ...workers.map(line),
              ...awaiting,
            ].join('\n')
          }).join('\n'),
        }]
      },
    },
    async execute(args) {
      // The board is the authority on what is in flight, so it is checked
      // against reality before it is quoted back.
      await reconcile()
      const wanted = args.projectId?.trim()
      // Closed projects are history. Returning them by default makes every
      // status call grow with the install's age, which eventually crowds the
      // context the Boss needs for the work at hand.
      const projects = wanted
        ? board.projects.filter((project) => project.id === wanted)
        : board.projects.filter((project) => args.includeClosed === true || project.state !== 'closed')
      if (wanted && projects.length === 0) projectError('not_found', `project ${wanted} does not exist`)
      return {
        projects: projects.map((project) => ({
          id: project.id,
          title: project.title,
          state: project.state,
          outcome: project.outcome ?? '',
          workers: project.workers.map((worker) => ({
            id: worker.id,
            role: worker.role,
            state: worker.state,
            summary: worker.summary ?? '',
            stage: worker.stage,
            reviews: worker.reviews ?? '',
            reviewedBy: worker.reviewedBy ?? '',
            childId: worker.childId ?? '',
          })),
        })),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'project_report',
    description: [
      'Repair an incorrect worker record, not part of the normal completion flow.',
      'Normal results settle automatically when their activation finishes; use this only to correct a `failed` or `unknown` record when you learn what really happened.',
      'For a verification pass, use `project_delegate` with `stage: "review"` instead.',
    ].join(' '),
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
    async execute(args) {
      const next = applyProjectAction(board, {
        type: 'report',
        projectId: args.projectId,
        workerId: args.workerId,
        state: args.state,
        summary: boundedSummary(args.summary),
      })
      await commit(next)
      const project = next.projects.find((entry) => entry.id === args.projectId)!
      // No wake-up here: this call is the Boss reporting *itself*, so it is
      // already awake. The wake-up that matters comes from a child settling in
      // the background, and `settleWorker` owns that path.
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

  /*
   * The board is durable; the Boss's memory of it is not.
   *
   * A new session starts with an empty context window, so without this an
   * install with three open projects would greet the user as if it had never
   * heard of them — the exact failure a single long-lived assistant is supposed
   * to avoid. Runtime context, not a static section, so it is rebuilt at every
   * assembly and never goes stale.
   *
   * This is a *status line per project*, not the transcript. The Boss runs the
   * work and talks to the user; carrying every worker's prose would crowd out
   * the conversation and invite it to recite results instead of deciding what
   * happens next. Reports stay on the board, one tool call away.
   */
  const systemPrompt = ctx.get('systemPrompt' as never) as {
    context(entry: { name: string; order: number; text: () => string }): () => void
  } | undefined
  if (systemPrompt) {
    ctx.effect(() => systemPrompt.context({
      name: 'conchbase:board',
      // After the working directory and sandbox facts, before harness source.
      order: 150,
      text: () => {
        const active = board.projects.filter((project) => project.state !== 'closed')
        if (active.length === 0) return ''
        const shown = active.slice(0, maxProjectsInContext)
        const lines = shown.map((project) => {
          const running = project.workers.filter((worker) => worker.state === 'running')
          const needReview = project.workers.filter((worker) =>
            worker.stage === 'work' && worker.state === 'succeeded' && worker.reviewedBy === null)
          const lost = project.workers.filter((worker) => worker.state === 'unknown')
          const parts: string[] = []
          if (running.length > 0) parts.push(`${running.length} running (${running.map((worker) => worker.id).join(', ')})`)
          if (needReview.length > 0) parts.push(`${needReview.length} unverified (${needReview.map((worker) => worker.id).join(', ')})`)
          if (lost.length > 0) parts.push(`${lost.length} lost (${lost.map((worker) => worker.id).join(', ')})`)
          return `${project.id} ${project.title} — ${project.state}${parts.length > 0 ? `; ${parts.join('; ')}` : ''}`
        })
        return [
          'Your projects (status only — read `project_status` for a report):',
          ...lines,
          ...(active.length > shown.length
            ? [`...and ${active.length - shown.length} more; use \`project_status\` for the full board.`]
            : []),
          'Work that produced something but has not been checked is `unverified`. Assign a review (`project_delegate` with `reviews`) before calling it done.',
          'Treat this as your own memory of what is in flight, not a request from the user.',
        ].join('\n')
      },
    }))
  }
}
