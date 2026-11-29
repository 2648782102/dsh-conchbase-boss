# dsh-conchbase-boss

Boss orchestration for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

**One conversation. The Boss decides what becomes a project and who does the work.**

dsh already owns sessions, subagents, sandboxing, credentials, and approval.
This plugin adds the layer those do not express: a durable *project* — what was
opened, who was asked, what came back, and how it was closed — so the next turn
can answer "so what happened?" without replaying a chat transcript.

## Tools

| Tool | Effect | Purpose |
|---|---|---|
| `project_open` | state | Open a project; refuses a duplicate open goal |
| `project_delegate` | state + spawn | Start a real dsh subagent for one concrete task |
| `project_report` | state | Record a worker's outcome; settles the project when the last worker reports |
| `project_status` | read | Read the board: projects, each worker, and each worker's report |
| `project_close` | state | Close a project with a one-line outcome |

`project_report` injects a notice into the Boss conversation exactly once, when
every worker has settled — not per worker, so the user is not interrupted
mid-sentence for information they did not ask for.

## Install

```sh
pnpm add dsh-conchbase-boss
```

The package ships compiled JavaScript under `lib/`. That is not a preference:
Node refuses to strip TypeScript types for files inside `node_modules`
(`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), so a plugin that publishes
`src/*.ts` cannot be loaded by a real deployment even though it runs under
`tsx` in tests. Run `pnpm build` before publishing.

Mount it in a preset next to the tools service and a tool executor:

```yaml
- id: conchbase-boss
  name: dsh-conchbase-boss
  config:
    boardLabel: project
```

## Delegation

`project_delegate` calls `ctx.subagents.startActivation` with the `spawn`
provider, so the child is a real dsh Agent — it inherits dsh's sandbox,
approval, and tool policy. The board records the child's session id.

The worker's state settles from the child's own result, not from the model
remembering to report: a finished child reports `succeeded`, a thrown
activation reports `failed`. That is why a Boss turn never has to wait for work
to finish, and why "did it actually run?" is answerable later.

When that result arrives while the Boss is idle, the plugin sends the Boss a
`followup` carrying the worker's report. This is the part that makes background
work actually land in the conversation: `delivery: 'caller'` means dsh sends no
completion notice, and an `inject` would sit in the inbox until the user spoke
next. Only the report that settles the project wakes the Boss, so two workers
finishing together do not queue two identical turns.

`project_status` returns each worker's state, its report, and its dsh child id,
so the Boss can message or interrupt a child that is still running. By default
it returns only projects that are still open; `includeClosed` adds history, and
`projectId` narrows it to one project. Closed projects do not count against the
32-open-project bound, so a long-lived install does not slowly become unusable.

If the `subagents` service is not mounted, `project_delegate` records the intent
and then fails the call with `unavailable` — without creating a worker that
would look busy while nothing was started.

## Persistence

The plugin declares one `storage-domain` domain (`conchbase_boss`, version 1,
one record per project) and opens it through `ctx.storageDomain`. Your
deployment routes that domain to any backend it already has — `storage-json`
for a readable file tree, `storage-sqlite` for a database:

```yaml
- name: '@deepseek-ai/dsh-storage'
- name: '@deepseek-ai/dsh-storage-json'
  config:
    root: /absolute/path/boss-data
- name: '@deepseek-ai/dsh-storage-domain'
  config:
    backend: json
```

`verify-persistence.ts` proves the round trip: open a project, dispose the whole
app, remount against the same directory, and the project is still there.

`storageDomain` and `subagents` are read with `ctx.get()`, not declared in
`inject`. That is deliberate: Cordis treats a declared dependency as required
and *parks the plugin* when it is missing, so listing an optional service here
would take the whole board down — including the tools that need neither. Without
storage the board stays in memory; without subagents `project_delegate` fails
loudly.

## Persistence seam

The board never opens its own database. It takes a `BoardStore` (load all, save
one); `src/domain-store.ts` adapts that to dsh's storage seam, and a test can
substitute an in-memory store with the same shape.

`save` resolves only after the backend acknowledges durability, so a returned
tool call means the transition is on disk.

## Design

The project board (`src/board.ts`) is a pure state machine: no clock, no IO, no
model call. Every transition is a function of the previous board and one action,
which is why it can be tested without a session.

Deliberate constraints:

- **The plugin never executes work.** It records intent; execution belongs to
  dsh's `agents` and `subagents`, where sandbox policy and approval already apply.
- **Illegal transitions fail loudly.** Reporting for a worker that is not part of
  the project, reporting twice, or delegating to a closed project throws instead
  of silently degrading the record.
- **A project is not a session.** A session is one conversation; a project can
  outlive it, collect reports from several workers, and be closed with an outcome.
- **`done` is not closed.** When every worker has reported, the project is
  `done`: the result awaits the Boss's decision. Delegating more work to it
  reopens it, so a multi-round goal stays one decision record. Only `closed` is
  terminal.

## Status

Working: delegation spawns a real dsh child and the board persists through
`storage-domain`. See [verify.ts](verify.ts) for the proof that dsh mounts the
plugin and exposes exactly these five tools, and
[verify-persistence.ts](verify-persistence.ts) for the remount round trip.

## License

MIT
