/**
 * Durable storage for the project board.
 *
 * dsh already has a storage seam, so this plugin does not open its own
 * database. It declares one domain (`conchbase-boss`, version 1) with a single
 * table of boards keyed by project id, and the host routes that domain to
 * whichever backend it configured — JSON files or SQLite.
 *
 * The board is small and rewritten whole on each transition: a project has a
 * handful of workers, and an atomic whole-board put is far easier to reason
 * about than a diff. `save` resolves only after the backend acknowledges the
 * write, so a caller may treat resolution as durability.
 */
import type { Project } from './board.js'

/** The persistence seam, as this plugin uses it. Narrow on purpose. */
export interface BoardStore {
  /** Every stored project, in insertion order. */
  load(): Promise<readonly Project[]>
  /** Persist one project at its key. Resolves after durability. */
  save(project: Project): Promise<void>
}

/**
 * The domain declaration, following dsh's `defineDomain` shape.
 *
 * Kept as a plain object plus a factory so this package type-checks without a
 * hard dependency on `@deepseek-ai/dsh-storage-domain` being installed; the
 * host passes the real `defineDomain`/`domainTable` in.
 */
export interface DomainLike {
  readonly open: (spec: unknown) => Promise<{
    readonly table: (name: string) => {
      readonly get: (key: string) => unknown
      readonly put: (key: string, value: unknown) => Promise<void>
      readonly delete: (key: string) => Promise<boolean>
      readonly keys: () => readonly string[]
    }
    readonly close: () => Promise<void>
  }>
}

/** A board recorded as one durable record per project. */
export interface StoredProject {
  readonly title: string
  readonly scope: string | null
  readonly state: string
  readonly workers: readonly {
    readonly id: string
    readonly role: string
    readonly task: string
    readonly state: string
    readonly summary: string | null
    readonly childId: string | null
    readonly stage: string
    readonly reviews: string | null
    readonly reviewedBy: string | null
  }[]
  readonly outcome: string | null
}

export function toStored(project: Project): StoredProject {
  return {
    title: project.title,
    scope: project.scope,
    state: project.state,
    outcome: project.outcome,
    workers: project.workers.map((worker) => ({
      id: worker.id,
      role: worker.role,
      task: worker.task,
      state: worker.state,
      summary: worker.summary,
      childId: worker.childId,
      stage: worker.stage,
      reviews: worker.reviews,
      reviewedBy: worker.reviewedBy,
    })),
  }
}

export function fromStored(id: string, stored: StoredProject): Project {
  return Object.freeze({
    id,
    title: stored.title,
    scope: stored.scope,
    state: stored.state as Project['state'],
    outcome: stored.outcome,
    workers: Object.freeze(stored.workers.map((worker) => Object.freeze({
      id: worker.id,
      role: worker.role,
      task: worker.task,
      state: worker.state as Project['workers'][number]['state'],
      summary: worker.summary,
      childId: worker.childId,
      /*
       * Records written before stages existed carry no `stage`. They were all
       * work, never reviews, so defaulting keeps an old board readable instead
       * of failing the whole load on a schema mismatch.
       */
      stage: (worker.stage ?? 'work') as Project['workers'][number]['stage'],
      reviews: worker.reviews ?? null,
      reviewedBy: worker.reviewedBy ?? null,
    }))),
  })
}
