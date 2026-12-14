# dsh-conchbase-boss

Boss orchestration for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

**One conversation. The Boss decides what becomes a project and who does the work.**

dsh already owns sessions, subagents, sandboxing, credentials, and approval.
This plugin adds the layer those do not express: a durable *project* — what was
opened, who was asked, what came back, and how it was closed — so the next turn
can answer "so what happened?" without replaying a chat transcript.

It ships as a **bundle**, not only a plugin package. Adding the bundle installs
two agent presets and makes `boss` the default, so the session a person opens
*is* the Boss rather than a coding agent holding a few extra tools. Existing
sessions keep the preset they started with.

## Two identities

The point of the split is that the decision and the change belong to different
agents.

| | Boss | Worker |
|---|---|---|
| Persona | decides, reports, keeps the record | does one bounded task |
| Project tools | yes | **no** |
| read / glob / grep | yes | yes |
| write / edit / bash | **no** | yes |
| delegation | yes | **no** |

### Work is not done until it is checked

A worker finishing is not the end of a task. Anything that produced something
is `unverified`, and the project sits at `review` until a verification pass
runs:

```
project_delegate { projectId, worker: '测试', task: '复现并核对', stage: 'review', reviews: 'work_2' }
```

The reviewer receives the original task and what the other worker claimed, and
is told to reproduce rather than trust. Its verdict is a **structured value**
(`passed` / `failed`), not prose — a reviewer can write "failed" and still
finish normally, so reading a paragraph to decide whether work passed would be
guessing. A `failed` verdict clears the link and sends the work back; only a
`passed` verdict settles the project.

The Boss's own job is the conversation and the decision. It does not carry the
transcript of what every worker wrote: its prompt context is a status line per
project (how many running, unverified, lost), and it reads a report when the
user asks about one.

Neither side is trusted to police itself: a worker cannot open a project
because it has no such tool, and the Boss cannot make a change because its
composition has no write tool and `denyTools` refuses named mutations at call
time. A deployment that mounted additional mutating tools — MCP servers, most
commonly — lists them under `denyTools` so the Boss's read-only promise survives
an upgrade that adds another one.

## Tools

| Tool | Effect | Purpose |
|---|---|---|
| `project_open` | state | Open a project; refuses a duplicate open goal |
| `project_delegate` | state + spawn | Start a real dsh subagent for one concrete task |
| `project_report` | repair | Correct a `failed`/`unknown` record; not part of the normal completion flow |
| `project_status` | read | Read the board: projects, each worker, and each worker's report |
| `project_close` | state | Close a project with a one-line outcome |

Normal results settle automatically from the subagent's own result. Use
`project_report` only to repair a wrong record — for example a lost worker that
later reported, or a `failed` verdict you need to correct deliberately.

## Install

Add the bundle to a profile; dsh composes its patch after the built-in layers:

```sh
dsh plugin --profile web add dsh-conchbase-boss
```

That appends `dsh-conchbase-boss` to `dsh.profile.bundles` in the profile's
`package.json`. The bundle's `cordis.patch.yml` inserts `preset-boss`,
`preset-worker`, and sets `agent-preset-registry`'s `default` to `boss`. Pick a
different mode per session from the preset selector; pick `standard` there to
get the ordinary coding agent back.

The package ships compiled JavaScript under `lib/`. That is not a preference:
Node refuses to strip TypeScript types for files inside `node_modules`
(`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), so a plugin that publishes
`src/*.ts` cannot be loaded by a real deployment even though it runs under
`tsx` in tests. Run `pnpm build` before publishing.

To compose the Boss by hand instead of using the bundle, mount the plugin inside
your own preset — never at the profile root, or it would apply to every agent:

```yaml
- id: agent-preset
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: boss
    plugins:
      - name: '@deepseek-ai/dsh-persona'
        config:
          prefix: You are the Boss. ...
      - name: dsh-conchbase-boss
        config:
          boardLabel: project
          workerPreset: worker
          denyTools:
            - 'mcp__github__create_*'
```

| Config | Default | Meaning |
|---|---|---|
| `boardLabel` | `project` | Noun used in tool output |
| `workerPreset` | `worker` | Preset each delegated child composes from; `null` inherits the Boss's own composition, which also gives workers the project tools |
| `maxProjectsInContext` | `10` | Maximum open projects injected into the model's context; excess stays one `project_status` call away |
| `denyTools` | `[]` | Global tool names the Boss must not call. A trailing `*` matches a prefix, so a server adding mutations later stays denied without an edit |

## Delegation

`project_delegate` calls `ctx.subagents.startActivation` with the `spawn`
provider and an explicit `agentPreset`, so the child is a real dsh Agent with
its own composition and inherits dsh's sandbox and approval. The board records
the child's session id.

Selecting the preset is what makes the worker a hand rather than another Boss.
With `workerPreset: null` the child joins the parent's revision instead, which
hands it the project tools too; the plugin says so in the config doc rather
than guessing, because only the deployment knows whether a worker preset exists.

The worker's state settles from the child's own result, not from the model
remembering to report: a finished child reports `succeeded`, a thrown
activation reports `failed`. That is why a Boss turn never has to wait for work
to finish, and why "did it actually run?" is answerable later.

When that result arrives while the Boss is idle, the plugin wakes the Boss with
a short status line: which project changed, what awaits verification, and what
is stuck. The Boss reads a report only when the user asks for it. That keeps
the conversation focused on decisions rather than reciting other agents' prose.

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
- **The Boss is read-only by construction.** Its composition has no write,
  edit, or shell tool, and `denyTools` refuses named mutations from anything
  else that ends up visible (MCP servers especially). Changes go through a
  worker, so every change has an owner and a report.
- **A worker cannot become a Boss.** Selecting a preset for children means they
  never inherit `project_*`, so delegation cannot recurse and the decision
  record has exactly one author.
- **Illegal transitions fail loudly.** Reporting for a worker that is not part of
  the project, reporting twice, or delegating to a closed project throws instead
  of silently degrading the record.
- **A project is not a session.** A session is one conversation; a project can
  outlive it, collect reports from several workers, and be closed with an outcome.
- **`done` is not closed.** When every worker has reported, the project is
  `done`: the result awaits the Boss's decision. Delegating more work to it
  reopens it, so a multi-round goal stays one decision record. Only `closed` is
  terminal.
- **A lost run is `unknown`, not `running`.** A worker's result travels through
  the activation that started it. If the process restarts, nothing will ever
  settle that worker, so the board marks it `unknown` — visible as lost rather
  than as work in progress — and the Boss can report it or delegate again. The
  reconciliation runs once at mount, against the agents that actually exist.
  It also runs before every `project_status`, because the board is shared by
  every session and outlives any one of them: a project opened after mount can
  outlive the process that started its worker, and a read must not quote a
  `running` that nothing is doing.
- **Success means `stopReason: completed`, not "it returned output".** dsh
  resolves an interrupted, refused, or token-capped child normally, with the
  text it had produced so far — often a preamble like "I'll run it". Reading
  only the output recorded an interrupted run as succeeded, so the stop reason
  decides, and a non-`completed` result stores the reason instead of a report.
- **A closed project cannot be closed into a lie.** Closing while a worker runs
  is refused: the outcome would be written without the result the project is
  waiting for. A report that arrives after closing is still recorded, but it
  does not reopen a decision the user was already told was finished.
- **The Boss knows what it is responsible for without being asked.** The open
  board is registered as runtime prompt context, not a static section, so it is
  rebuilt at every assembly. A new session sees the projects and workers that
  are still open — verified by asking a fresh session what is in flight, with
  no tool call — while closed history stays out of the prompt.

## Status

Working: delegation spawns a real dsh child and the board persists through
`storage-domain`, with the Boss and worker as separate presets. Verification:

| File | Proves |
|---|---|
| [verify.ts](verify.ts) | dsh mounts the plugin and exposes exactly five project tools |
| [verify-persistence.ts](verify-persistence.ts) | a project survives a full remount |
| [verify-delegation.ts](verify-delegation.ts) | spawn → bind → settle from the child result → exactly one waking follow-up |
| [verify-guard.ts](verify-guard.ts) | `denyTools` denies exact names and prefixes, and leaves reads alone |
| [verify-restart.ts](verify-restart.ts) | a restart turns a lost running worker into `unknown`, and the id counter does not hand out `work_2` twice |
| [verify-context.ts](verify-context.ts) | open projects reach the model through prompt context; closed ones drop out |

Both restart behaviours were confirmed against the real runtime as well: a
worker was left running, the `dsh` process was killed, and after restart the
record on disk read `unknown`; the Boss then reported it and delegated the same
task again in the same project.

The preset split itself is verified in dsh rather than here: a new session shows
`Boss` in the preset selector, the Boss's own tool list has no `write`/`edit`/
`bash`, the worker's list has no `project_*`, and a denied GitHub mutation
returns `is not available to the Boss`.

## License

MIT
