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
| `project_delegate` | state | Hand one concrete task to a named worker |
| `project_report` | state | Record a worker's outcome; settles the project when the last worker reports |
| `project_status` | read | Read the board: projects, worker counts, states |
| `project_close` | state | Close a project with a one-line outcome |

`project_report` injects a notice into the Boss conversation exactly once, when
every worker has settled — not per worker, so the user is not interrupted
mid-sentence for information they did not ask for.

## Install

```sh
pnpm add dsh-conchbase-boss
```

Mount it in a preset next to the tools service and a tool executor:

```yaml
- id: conchbase-boss
  name: dsh-conchbase-boss
  config:
    boardLabel: project
```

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

## Status

Early. The board is in memory; persistence and real subagent dispatch are the
next steps. See [verify.ts](verify.ts) for the end-to-end proof that dsh mounts
the plugin and exposes exactly these five tools.

## License

MIT
