/**
 * The `storage-domain` adapter for the project board.
 *
 * This is the wiring the plugin needs in a real deployment: declare the domain
 * once, open it through `ctx.storageDomain`, and expose the two operations the
 * board uses as a `BoardStore`. The plugin itself never imports a storage
 * backend, so a test can substitute an in-memory store with the same shape.
 *
 * Records are validated by dsh on open and on every write, which is why the
 * schema here is deliberately strict: a board that fails validation should stop
 * the plugin, not silently lose a project on the next restart.
 */
import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { Project } from './board.js'
import { fromStored, toStored, type BoardStore, type StoredProject } from './store.js'

/**
 * Every persisted worker; nullable fields are explicit so a round-trip is
 * lossless. `stage` and the review links are optional because records written
 * before verification existed do not carry them — reading such a board must
 * keep working, not reject the whole project.
 */
const workerSchema = z.object({
  id: z.string(),
  role: z.string(),
  task: z.string(),
  state: z.enum(['running', 'succeeded', 'failed', 'blocked', 'unknown']),
  summary: z.string().nullable(),
  childId: z.string().nullable(),
  stage: z.enum(['work', 'review']).optional(),
  reviews: z.string().nullable().optional(),
  reviewedBy: z.string().nullable().optional(),
})

/** One project. `state` mirrors the board's closed union. */
export const projectSchema = z.object({
  title: z.string(),
  scope: z.string().nullable(),
  state: z.enum(['open', 'review', 'done', 'closed']),
  workers: z.array(workerSchema),
  outcome: z.string().nullable(),
})

/**
 * The domain declaration. `layout: 'per-record'` because projects are sparse and
 * a closed project should not be rewritten when another one changes.
 */
export const projectDomain = defineDomain({
  // Domain names are `[a-z][a-z0-9_]*`; a hyphen fails at module load.
  name: 'conchbase_boss',
  version: 1,
  layout: 'per-record',
  tables: { projects: domainTable<string, z.infer<typeof projectSchema>>(projectSchema) },
})

/** The slice of `ctx.storageDomain` this adapter uses. */
export interface StorageDomainLike {
  open(spec: typeof projectDomain): Promise<{
    table(name: 'projects'): {
      get(key: string): unknown
      put(key: string, value: unknown): Promise<void>
      delete(key: string): Promise<boolean>
      /** A dsh table exposes a snapshot *iterator*, not an array. */
      keys(): Iterable<string>
    }
    close(): Promise<void>
  }>
}

/**
 * Opens the domain and returns a store plus a disposer.
 *
 * The caller owns the handle: `close()` releases the domain on plugin unmount.
 * Reads come from validated memory, so `load` is not a database round-trip.
 */
export async function openBoardStore(domain: StorageDomainLike): Promise<{
  store: BoardStore
  close: () => Promise<void>
}> {
  const handle = await domain.open(projectDomain)
  const table = handle.table('projects')
  return {
    store: {
      async load(): Promise<readonly Project[]> {
        // Materialize before deriving: `keys()` is a one-shot iterator, and
        // consuming it twice (map/filter here, spread by the caller) yields an
        // empty board on restart with no error at all.
        return Array.from(table.keys())
          .map((key) => {
            const value = table.get(key)
            return value === undefined ? null : fromStored(key, value as StoredProject)
          })
          .filter((project): project is Project => project !== null)
      },
      async save(project: Project): Promise<void> {
        await table.put(project.id, toStored(project))
      },
    },
    close: () => handle.close(),
  }
}
