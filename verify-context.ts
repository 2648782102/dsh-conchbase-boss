/**
 * Proves the Boss's board reaches the model without being asked.
 *
 * A new session starts with an empty context window. If the board were only
 * reachable through `project_status`, the Boss would greet the user as if the
 * work it is responsible for did not exist.
 *
 * Run: node --import tsx verify-context.ts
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
await app.plugin(Boss as never, {} as never)

const prompt = (app as unknown as {
  systemPrompt: { assemble(context?: unknown): Promise<{ contexts: { name: string; text: string }[] }> }
}).systemPrompt
const read = async (): Promise<string> => {
  const assembly = await prompt.assemble()
  return assembly.contexts.find((entry) => entry.name === 'conchbase:board')?.text ?? ''
}

assert.equal(await read(), '', 'an empty board contributes nothing')

const tools = (app as unknown as { tools: { get(name: string): { execute(args: unknown, exec: unknown): Promise<unknown> } } }).tools
const exec = { signal: new AbortController().signal, agent: undefined }
const opened = await tools.get('project_open').execute({ title: '记住这件事' }, exec) as { id: string }

const text = await read()
assert.match(text, /proj_1/, 'the open project is in the prompt without a tool call')
assert.match(text, /记住这件事/)
assert.match(text, /your projects/i, 'it is framed as the Boss\'s own state')
assert.match(text, /unverified/, 'the prompt names the step that is actually outstanding')

// The prompt is a status line, not a transcript: a worker's report belongs on
// the board, one tool call away, so the conversation has room for the user.
assert.doesNotMatch(text, /summary/i, 'the prompt does not quote worker reports')

await tools.get('project_close').execute({ projectId: opened.id, outcome: 'done' }, exec)
assert.equal(await read(), '', 'closed projects are history, not a growing prompt')

await (app as unknown as { fiber: { dispose(): Promise<void> } }).fiber.dispose()
console.log('PASS: open projects reach the model through prompt context, and closed ones drop out')
