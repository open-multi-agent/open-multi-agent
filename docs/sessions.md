# Sessions

> **Experimental.** Everything on this page is imported from `@open-multi-agent/core/next` and may change in any release, minor ones included. That does not go for files: what a session has stored can be opened by every later version, see [Storage](#storage). The main entry point is not affected: `runAgent()`, `runTasks()`, and `runTeam()` work as before, and none of them is deprecated.

This page answers one question: how do I keep a conversation with an agent open for as long as it is needed, let it work in the background, have people agree to what it does, and go on where it was when the program is started again?

The functions of the main entry point take something in, work, and return a result. A session stays. You say something to it and it answers in its own time, you can interrupt it, and what it does is stored step by step, so that a crash costs at most the step at hand.

- [The shortest example](#the-shortest-example)
- [Talking to a session](#talking-to-a-session)
- [Going on after a crash](#going-on-after-a-crash)
- [Having people agree](#having-people-agree)
- [What to write on tools](#what-to-write-on-tools)
- [Work in the background](#work-in-the-background)
- [One job and its result](#one-job-and-its-result)
- [Lists of steps](#lists-of-steps)
- [A goal for a team](#a-goal-for-a-team)
- [Budgets and limits](#budgets-and-limits)
- [Showing a session on a screen](#showing-a-session-on-a-screen)
- [Keeping a journal](#keeping-a-journal)
- [Storage](#storage)
- [Coming from the main entry point](#coming-from-the-main-entry-point)
- [Known limits](#known-limits)

## The shortest example

```typescript
import { OpenMultiAgent } from '@open-multi-agent/core/next'

const oma = new OpenMultiAgent({ store: './sessions.db' })
const chat = oma.openSession('customer-a', {
  name: 'assistant',
  provider: 'anthropic',
  model: 'claude-sonnet-4-6',
  systemPrompt: 'You help with contracts.',
})
chat.on((event) => {
  if (event.type === 'text') process.stdout.write(event.piece)
  if (event.type === 'error') console.error(event.error.message)
})
await chat.say('What should I look for in a lease?')
```

`'customer-a'` is the name of the session, which you choose. The same name is the same conversation, also the next time the program runs: say something else then, and the model knows what was said before. The `name` of the agent is what it is called in errors. The key comes from the same environment variable as elsewhere, here `ANTHROPIC_API_KEY`, or from `apiKey`. For Claude, also run `npm install @anthropic-ai/sdk`. See [Providers](providers.md).

`say()` returns when the words are stored, and the answer arrives as events.

This `OpenMultiAgent` shares its name with the class of the main entry point and nothing else. A program that uses both renames one of them when it imports it.

An agent is the [`AgentConfig`](../packages/core/README.md) you know, with the same providers and keys. A few fields mean nothing in a session and are refused with `SESSION_AGENT_UNSUPPORTED`, which says what to use instead. `agent` can also be a function. It is asked before every model call, so a change of model, prompt, or tools needs no new session.

A session without a name, `oma.openSession(agent)`, is kept in memory and is gone when nobody holds it any more. It needs no `store`.

## Talking to a session

| Call | What it does |
|---|---|
| `say(words)` | The model is told at the next chance. While it is being asked, it is asked again with these words. While a tool runs, the tool ends first. |
| `say(words, { after: true })` | The words wait until the work at hand is done. |
| `note(words)` | Only takes it down. The model reads it with the next words, and is not asked because of it. |
| `stop()` | Cancels the model call, tells tools to stop, and waits for them, for five seconds at most. Returns what the model has not read yet. The session stays stopped, also after a restart, until somebody says something or calls `goOn()`. |
| `goOn()` | Goes on after a stop or a failure. |
| `startOver()` | The model starts from nothing. The history stays. |
| `state()`, `history()`, `on()` | See [showing a session on a screen](#showing-a-session-on-a-screen). |
| `close()` | Puts this one session down and frees its memory. What is left goes on when it is opened again. |

`words` is a string or an array of [content blocks](structured-input.md), so it can have pictures.

`say()` and `note()` take two more options. With an `id`, the same words can be sent again after a broken connection and count once. `data` is for your own program: it is stored with the words, comes back from `history()` as it was, and is not shown to the model.

What goes from the first words to their answer is a *round*. Words that are put in on the way belong to the same round.

## Going on after a crash

Open what has something left to do when the program starts:

```typescript
for (const name of await oma.unfinished()) oma.openSession(name, agentOf(name))
```

Each step is stored before the next one begins. So these hold however a program ends, be it a crash, `kill -9`, or a restart of the computer:

- Words are on the disk when `say()` returns. They are neither lost nor answered twice.
- A tool call whose result is stored is not made again. Only what was under way is, and of that only what does no harm, see [what to write on tools](#what-to-write-on-tools).
- A call that is made again has the same `callId` as before.
- What people were asked is still there, and so is every answer they gave.
- What was spent stays spent, calls that failed or were cut off included.
- A stopped session stays stopped.

When a program dies five times at the same step, the session stops trying and fails with `SESSION_KEEPS_CRASHING`, so that a program that is restarted automatically does not pay for the same call for ever. Only `goOn()` or new words set it going again. The same words with the same `id` do not.

A model call that fails for a reason that may pass is made again after about 1, 2, 4, and 8 seconds, or when the provider says. That goes for a broken connection, an overloaded provider, and two minutes without a sign of life. After that the session has failed, tells its listeners with an `error` event, and waits for somebody to speak or call `goOn()`.

Call `await oma.close()` before the program ends, if you can. It is no requirement, but tools are told to stop and what they still return is kept.

## Having people agree

The `onToolCall` of an agent decides about each call, as in the [main entry point](tool-configuration.md#per-call-gating-with-ontoolcall). When it returns `{ action: 'suspend' }`, the call is not made. It becomes an *ask*, the model is told that it was handed in, and the conversation goes on. People answer at any later time.

```typescript
const oma = new OpenMultiAgent({
  store: './sessions.db',
  onAsk: (ask) => inbox.show(ask), // when it is new, and each time it changes
})
oma.openSession('customer-a', {
  ...agent,
  customTools: [sendMail, readMail],
  onToolCall: async (call) => call.toolName === 'send_mail'
    ? { action: 'suspend', reason: 'It goes to a customer.', plan: await freeze(call.input) }
    : { action: 'allow' },
})

// At the start, after `onAsk` is in place: all that is still open from before.
let before: string | undefined
do {
  const page = await oma.asks({ before })
  for (const ask of page.items) inbox.show(ask)
  before = page.earlier
} while (before !== undefined)

// When somebody has decided:
await oma.approve(ask.id, { by: { id: 'u-17', name: 'Ann' } })
await oma.reject(ask.id, { by: { id: 'u-17' }, note: 'Not in that tone.' })
```

**What people see is what is done.** `plan` is what you show them, and the `carryOut` of the tool is given exactly that, word for word. Without a `plan` it is the input of the call, and `execute` does it. A plan that the tool has no `carryOut` for fails the call right away, and nobody is asked.

| Answer | What it means |
|---|---|
| `approve(id)` | It is done, once. The model hears what came of it. |
| `reject(id, { note })` | It is not done. The model hears the note. |
| `cancel(id)` | Withdraws an ask that waits, or tells what is being done to stop. |
| `alreadyDone(id)` | For an ask that is `unsure`: somebody has looked, and it was done. |

All four return whether the answer counts. It does not when somebody else was faster. Every answer that counted is in `ask.answers`, with `by`, `note`, and the time.

**When the model hears of it.** With its next model call, if it is still at what it had handed that in for, and otherwise in a round of its own. A model call that is under way is not cut short. What was handed in for one [job](#one-job-and-its-result) waits while the session is at another. A withdrawal does not begin a round, and neither does `unsure`. The model hears of both when it is asked the next time.

Until then it need not wait, and is told so when the ask is handed in: an answer can take days, sleeping does not bring it any sooner, and it is to say what it is waiting for and end its turn.

**`unsure`.** When the program dies after a tool has begun and before its result is stored, nobody knows whether the letter went out. It is not sent again. The ask becomes `unsure` and waits for a person who finds out, and then either approves it once more or says `alreadyDone()`. A tool that can find out by itself has a [`lookBack`](#what-to-write-on-tools).

**When nobody can be asked,** because there is no `onAsk`, a call that needs somebody is not made, and the model is told why.

Some things to know:

- A yes can be stored and the program die before `approve()` returns. When the same person clicks again, they get `false`, although it was their own answer that counted. Look at `ask.answers` before you tell them that somebody else was faster.
- `true` from `cancel()` means that the answer was stored. What was being done may still have finished. The `state` of the ask says how it ended.
- `asks()` returns 100 at a time, the newest first. The ones that have waited longest are on the last page, so read them all, as above. `asks({ all: true })` has those that are settled as well.
- The session of an ask has to be open for it to be answered, because its agent has the tool. Otherwise the answer fails with `SESSION_NOT_OPEN`. `unfinished()` lists the sessions with open asks, also when they are stopped.
- To wait for a person, return `suspend`. An `onToolCall` that itself waits for somebody to click looks like work at hand, and restarts in the meantime count as crashes.

**Without an `onToolCall`, somebody has to agree to every call of a tool that does not say `consequential: false`.** Of the built-in tools, `file_read`, `grep`, and `glob` say so. Tools from [MCP servers](mcp.md) do not, and a server that marks them as read-only makes no difference. So give the agent an `onToolCall` that lets those through that only read.

## What to write on tools

A tool that says nothing about itself is the safest and the most tiresome: somebody has to agree to every call, and one that a crash cut off is not made again by itself. Begin by writing `consequential: false` on those that only read.

```typescript
import { defineTool } from '@open-multi-agent/core/next'

const sendMail = defineTool({
  name: 'send_mail',
  description: 'Sends a letter.',
  inputSchema: z.object({ to: z.string(), body: z.string() }),
  execute: async (input, { callId }) => ({ data: await mail.send({ ...input, key: callId }) }),
  // What somebody has agreed to, when `onToolCall` gave a plan.
  carryOut: async (plan, { callId }) => ({ data: await mail.send({ ...plan, key: callId }) }),
  // After a crash: was it sent?
  lookBack: async (_plan, { callId }) => {
    const sent = await mail.find(callId)
    return sent ? { done: true, result: { data: sent.id } } : { done: false }
  },
})
```

Use the `defineTool` of this entry point. The one in the main entry point does not know the fields that only sessions have, and drops them.

| Field | Say it when | Without it |
|---|---|---|
| `consequential: false` | The tool changes nothing. | Without an `onToolCall`, a person has to agree to each call. A call that a crash cut off is not made again, unless the tool is `repeatable`. |
| `repeatable: true` | A second call does no harm, for example because the other side recognizes the `callId`. | A call that a crash cut off is not made again. The model is told that nobody knows how far it got, and the history marks the call as `unsure`. |
| `carryOut` | `onToolCall` shows people something else than the input. | Only the input itself can be agreed to. |
| `lookBack` | The tool can find out whether a call went through. Return `undefined` when it cannot tell. | A person has to find out, or the model is told that it is not known. |

Leaving `consequential` out is not the same as `false` here. It means that nobody has said what the tool does.

A tool is told more than in the main entry point. Its `context` has the name of the `session`, the `round`, a `callId` that is the same when the call is made again after a crash and is never given to another call, and `progress(text)` for whoever watches. Use the `callId` and not the `toolCallId`, which comes from the provider and can come twice.

Return `{ data, modelOutput }` to show people something else than the model: `data` is kept in the history for your program, and `modelOutput` is what the model reads.

When a call is told to stop, the `reason` of its `context.abortSignal` says why: an error with the code `SESSION_STOPPED` when it is not wanted any more, or `SESSION_CLOSED` when the session is only being closed, and may go on with it later. A tool that does not react is left alone after five seconds and may still be at work when the session goes on.

## Work in the background

```typescript
const prices = await chat.start('prices', 'Look up the prices of these three suppliers.')
await chat.say('Meanwhile, tell me about the first one.') // does not wait
await prices.say('Only the ones from today.')
await prices.stop() // only this one
```

`start()` opens another session, under a name of its own below this one: `customer-a/prices`. It is a session like any other. When it comes to an end, be it an answer or a failure, that is reported to the one that started it, as soon as that one is done with what it has at hand, and the model goes on with it. Nobody has to speak for that. Starting the same name again says more to the same session, which hears it at the next chance. When somebody stops it, nothing is reported.

A tool can do the same with `context.start()`, so that the model decides when to start something:

```typescript
const startJob = defineTool({
  name: 'start_job',
  description: 'Has something done in the background. A new message tells you when it is done, once you have ended your turn.',
  inputSchema: z.object({ name: z.string(), words: z.string() }),
  repeatable: true, // or a crash in the wrong moment leaves it unknown whether it was started
  execute: async ({ name, words }, { start }) => {
    await start(name, words)
    return { data: `Started ${name}. Do not wait for it or sleep: you only hear of it once you have ended your turn.` }
  },
})
```

- Say in the result that the model is not to wait, as above. It only hears of a background session when its round is over, so one that has a shell and sleeps until then waits for nothing.
- A tool that only starts something, or that waits for a session it has started, should be `repeatable`. The `callId` makes sure that nothing is started twice.
- A tool that says two things to the same session in one call has to give the second one an `id` of its own. Otherwise both have the `callId` for an `id`, and count as one.
- Without an `agent` in the options, it has the agent of the session that started it, but without the `outputSchema`, which is for the answers of that one.
- Sessions can be three levels deep below the first one. After that, `start()` fails with `SESSION_TOO_DEEP`.
- They go on by themselves after a restart, once they are opened. `unfinished()` lists them, and in front of each those that have started it.
- A program that runs for a long time should `close()` those that are done. They are not put down by themselves.
- How many run at the same time is up to you. There is no queue.

## One job and its result

`say()` is for conversations. To hand in one job and wait for its result, use `do()`:

```typescript
const planner = {
  ...agent,
  outputSchema: z.object({ desk: z.string(), total: z.number() }),
}
const { ok, structured, error } = await oma.openSession(planner).do('Find desks for 6 people.')
if (ok) console.log(structured!.total)
else console.error(error!.message)
```

It returns when the model has answered and nothing that belongs to the job is open any more: its asks are settled, the sessions it has started have come to an end, and the model has heard of all that and had its last word. What was open before does not count.

| Field | What it has |
|---|---|
| `ok` | Whether it was done. |
| `output` | What the model said in the end. |
| `structured` | What the [`outputSchema`](structured-output.md) of the agent makes of it, if there is one. |
| `tokens` | What was used from the moment the job was handed in, by this session and all that it has started. |
| `error` | Why it was not done. It is there exactly when `ok` is `false`. |
| `doneBefore` | When it was done, if that was before this call. See [the same job again](#the-same-job-again). |

**Several jobs for one session are done one after the other,** each in rounds of its own and with an answer of its own. A job that only waits for a person does not hold up the next one. When somebody says something while a job is under way, its result is the answer after that.

**When there is nothing left to wait for,** because somebody has withdrawn the ask or stopped the background session, the model is told to finish the job with what it has.

### When it is not done

What goes wrong is in the result and is not thrown:

| What happened | `error.code` |
|---|---|
| Somebody stopped the session | `SESSION_STOPPED` |
| Somebody started it over | `SESSION_STARTED_OVER` |
| `onTurn` said to stop, or let the model answer one last time | `SESSION_HALTED` |
| The answer does not fit the `outputSchema` | `STRUCTURED_OUTPUT_VALIDATION_FAILED` |
| The budget is used up | `TOKEN_BUDGET_EXCEEDED` |
| The `maxTurns` of the agent are reached | `SESSION_MAX_TURNS` |
| The program died five times at the same step | `SESSION_KEEPS_CRASHING` |
| The `abortSignal` was aborted | `error` is the `reason` of the signal |
| The provider or the disk failed | `error` is that error |

`output` is empty then, except for an answer that did not fit and for the last one that `onTurn` allowed.

`do()` only throws for words it cannot take, for an `id` that `say()` or `note()` has used already (`SESSION_ID_TAKEN`), and when the session is closed (`SESSION_CLOSED`), also while it waits.

**An answer that does not fit the `outputSchema`** is asked for once more, and the model is told what is wrong with it. If that does not fit either, the session has failed. This goes for a session that you only talk to as well. In a session with a name the result has to be stored, so a schema that turns a text into a `Date` does not work there. The `cause` of the error says so, and the model is not asked again.

### The same job again

In a script that is restarted until it is done, give the job an `id` and the session a name:

```typescript
for (const name of await oma.unfinished()) oma.openSession(name, agentOf(name))
const report = await oma.openSession('week-12', agent).do('Write the report of week 12.', { id: 'report' })
```

Then it is done once, however often the script is started:

| The last time | Now |
|---|---|
| It was done, also if nobody waited for it any more | Returns the same result at once, with `doneBefore`. No model is asked. |
| It is under way | Waits for it along with the others. |
| It failed or was stopped | Goes on with it, like `goOn()`. |
| The same, but somebody has said something else since, or has started the session over | Says the words again and begins anew. |
| The program died five times at the same step | Returns `ok: false` with `SESSION_KEEPS_CRASHING` at once, as often as it is asked. Only `goOn()` or something new sets it going again. |

Open everything that `unfinished()` lists, as above. A job may wait for a session in the background, and that one only goes on when it is open. Without an `id`, every call is another job, and nothing notices that it crashes each time.

### When it is not wanted any more

Give `do()` an `abortSignal` for that, and not for a pause:

- The model and the tools are told to stop, and so are the steps and the sessions that were started for the job. Asks that wait are withdrawn. What somebody has agreed to is still done.
- `do()` returns when all of that has come to rest. It stays that way, even if the program ends right after that.
- The session goes on with what else there is to do, such as the next job or something that somebody has said. If there is nothing, it is stopped.
- While somebody else waits for the same job, nothing happens to it. Only the one who has given up gets a result, which is not `ok`.

To go on with the job later, `close()` the session or the program instead. If you do not want to wait for the result, use `say()`.

### Helpers

A tool can hand a part of its work to another agent and wait for the result:

```typescript
const readContract = defineTool({
  name: 'read_contract',
  description: 'Reads a contract and lists its terms of payment.',
  inputSchema: z.object({ path: z.string() }),
  repeatable: true, // or the work of the helper is lost when the program dies
  execute: async ({ path }, context) => {
    const helper = await context.start(`reader-${context.callId}`, { agent: reader })
    const { ok, output, error } = await helper.do(`List the terms of payment in ${path}.`)
    return ok ? { data: output } : { data: error!.message, isError: true }
  },
})
```

`start()` without words only opens the session. Nothing is said, and it costs nothing. What comes of a `do()` is for whoever waits for it, here the tool, and is not reported to the session that the tool belongs to.

- **When the call is told to stop, so is the helper,** and what it has asked is withdrawn.
- **After a crash, the tool is called again and gets hold of the same job,** which has gone on by itself or is done by then. This works without an `id`, because the first `do()` of a call has its `callId`, the second one `callId/2`, and so on. So a tool has to ask for the same things in the same order. If somebody has stopped the helper in the meantime, the tool hears that it is not done, and the helper stays stopped.
- **A helper can ask people** like any other session, and the tool waits for the answer. However often the program is restarted while all of them wait for a person, that does not count as crashes.
- **Calls in the same answer run side by side,** so give each a helper with a name of its own, as above. Under the same name it is one session, which does one job after the other.
- **Do not `do()` something in the session that the tool belongs to.** That waits for the tool, and the tool for that, for ever. The same goes for `onTurn`.

While a helper waits for a person, the call of the tool still looks like work, and so does the [step](#lists-of-steps) it belongs to. To show more, have the tool pass on what the helper is doing as its progress:

```typescript
helper.on((event) => {
  if (event.type === 'state') context.progress(`${helper.name} is ${event.state.doing}`)
})
```

## Lists of steps

Open a session with a team instead of an agent, and give it a list of steps:

```typescript
const release = oma.openSession('release-1.4', { agents: [analyst, auditor, writer], maxAtOnce: 3 })
release.on((event) => { if (event.type === 'step') board.show(event.step) })
const { ok, output, steps, error } = await release.do([
  { id: 'changes', title: 'Changes', assignee: 'analyst', description: 'List what has changed since 1.3.' },
  { id: 'compat', title: 'Compatibility', assignee: 'auditor', description: 'Find what breaks for users.' },
  { id: 'notes', title: 'Notes', assignee: 'writer', description: 'Write the release notes.', dependsOn: ['changes', 'compat'] },
])
```

Each step is a conversation of its own with the agent that it is for. Steps that do not wait for one another are done at the same time, five of them unless `maxAtOnce` says otherwise.

| Field | What it means |
|---|---|
| `id` | What the step goes by. Without it, the step goes by its title, which cannot change then. |
| `title` | A short name for it. |
| `description` | What there is to do. |
| `assignee` | The `name` of the agent that does it. |
| `dependsOn` | The `id`s of the steps that come before it. Its agent is given their results. |
| `retries` | How often the step is done over from the start when it fails. Without it, not at all. A model call that fails for a reason that may pass is made again before that. |
| `verify` | `{ by, quorum }`: names of agents who look at the result, and how many of them have to accept it, which is half of them without a `quorum`. When they do not, the agent is told why and improves its result once. |
| `pass` | `'structured'` gives the steps after it what the `outputSchema` of its agent made of the answer, and not the text. |

`do()` returns when all steps are done, or when that has come to an end before. What it returns is like the result of [one job](#one-job-and-its-result), with two differences. `output` has the results of the steps that no other step comes after. `steps` says how each of them stands:

| `state` | What it means |
|---|---|
| `waiting` | It has not begun. |
| `working` | It has begun and is not done. |
| `asking` | It waits for a person. |
| `done` | It is done, and `output` is its result. |
| `failed` | `error.code` says how: `STEP_FAILED`, `STEP_MAX_TURNS`, or `STEP_REJECTED` by those who were to verify it. |
| `skipped` | It has not begun, because a step that it comes after has failed. |

A step that fails does not stop the others, apart from those that come after it. The result is not `ok` then, and its `error` has the code `SESSION_STEPS_FAILED` and a message with the reason of each step that failed.

The history has an entry of the kind `failed` for each time a step failed: which `step`, the reason in `words`, the `code`, and the `output` if that was not accepted. It stays there when the step is done later, and when another list takes the place of this one. A try that is followed by another one because of `retries` has no entry, and neither has a step that was skipped.

**When somebody has to agree to something,** only the step that wants it waits, and it does not count for `maxAtOnce` meanwhile. The ask says which `step` it is for. The model is not told that it was handed in, as it is in a conversation: the call goes on when somebody has answered, and its result is what came of it.

**Sessions that a step starts in the background** do not hold up the step, but the list is only done when they are. What they report is in the history.

### The same list again

Hand in the same list after a crash, a stop, or a failure, and it goes on. Steps that are done stay done. Those that were under way go on from where they were. Those that failed are done from the start, and so are the ones that were skipped. `goOn()` does the same without a list.

A session does one list at a time. So when another one is handed in, it has to be clear whether it is the same. Without an `id` for the list, the two are compared:

| The list | The last one is being done | It was stopped or has failed | It is done |
|---|---|---|---|
| Is the same | Waits for it | Goes on with it | Returns its result, with `doneBefore` |
| Says something else in steps that have not begun, or that failed | `STEPS_CHANGED` | Goes on with what they say now | `STEPS_CHANGED` |
| Says something else in a step that has begun or is done | `STEPS_CHANGED` | `STEPS_CHANGED` | `STEPS_CHANGED` |
| Has other steps | `STEPS_CHANGED` | `STEPS_CHANGED` | Is a new list |

Steps are recognized by their `id`. Their order, their titles, and their `retries` may change. New titles are taken over when the list was stopped or has failed, and not while it is being done or when it is done.

With `do(steps, { id })` the `id` says which list it is:

| The `id` | The last one is being done | It was stopped or has failed | It is done |
|---|---|---|---|
| Is the same | Waits for it, whatever the list says | Goes on, and what is new counts for steps that have not begun or that failed | Returns its result, with `doneBefore` |
| Is the same, but the list has other steps | `STEPS_CHANGED` | `STEPS_CHANGED` | Returns its result |
| Is another one | `STEPS_UNDER_WAY` | Gives up the last list, withdraws what it has asked, and begins the new one | Begins the new one |

What is refused fails with one of these codes and a message that says what is different and what you can do. Nothing is stored or done then. The result of a list that had an `id` can be had for good, also after other lists.

When the program died five times at the same step, handing in the list returns `SESSION_KEEPS_CRASHING` at once, like [any other job](#the-same-job-again). To mend it, change what that step says and hand in the list once more. This is kept, and `goOn()` begins with it.

**A step that begins from the start** does not know what it did before. So it is told: each call that was made for it, unless the tool says `consequential: false`, and what came of it. What it had asked and nobody has answered is withdrawn first. That is not so for a result that was not accepted. It is improved in the same conversation.

### Who can be in a team

Agents of a team can have a [`backend`](external-agents.md), which the agent of a session cannot. Such an agent is a program of its own, and that makes a difference:

- Its tools are not seen. They are not in the history, and nobody is asked about them.
- It does not go on in the middle of a step. After a crash it begins with the step from the start. When its result was not accepted, it begins a new conversation with the task, its last answer, and what was said against it.
- Nobody knows whether it still does something, so give it a `timeoutMs`. Other agents have `callTimeoutMs`, because their steps may wait for a person.

A list whose `assignee` or `verify.by` names somebody who is not in the team is refused with `STEPS_INVALID`. Steps that are done do not need their agents any more.

## A goal for a team

With words instead of a list, the model decides who does what:

```typescript
const quarter = oma.openSession('q1', { agents: [analyst, writer], lead })
const { output } = await quarter.do('Compare the three offers and recommend one.', { id: 'offers' })
await quarter.say('And what about the second one?')
```

`lead` is the agent that listens. It is the agent of a session like any other, with two more tools:

- `start_steps` has the others do some steps, up to 200. It returns when they have begun, and the lead is told to end its turn and not to wait. When all of them are over, it is told what came of each, and answers or starts more.
- `check_steps` says how far the steps are, or all that came of one of them.

Nobody has to agree to either of them. While the steps are done, the lead can be talked to. Who is in the team and what each can do is in the description of `start_steps`. It is taken from the `name` of each agent, its `description` or else the first line of its prompt, its `capabilities`, and the names of its tools. So you do not have to repeat that in the prompt of the lead.

`do()` returns what the lead says after all its steps are over, or right away when it needs none. That is `ok` when the lead has answered, also when a step has failed. What to do about such a step is up to the lead, which can have that one done again.

**Without a `lead`, one is made.** It asks the model of the first agent that has no `backend`, with the same key, address, and [egress policy](egress-policy.md), and has no tools but these two. When all agents have a `backend`, nobody listens: lists of steps are done, and `say()`, `note()`, and `do()` with words fail with `SESSION_NOBODY_LISTENS`.

**To see the plan first,** have somebody agree to it:

```typescript
oma.openSession('q2', {
  agents: [analyst, writer],
  lead: {
    ...lead,
    onToolCall: ({ toolName }) => toolName === 'start_steps'
      ? { action: 'suspend', reason: 'This is the plan.' }
      : { action: 'allow' },
  },
})
```

The `plan` of the ask is `{ steps }`, and that is what is done when somebody agrees.

**Nothing is done twice because the lead says it twice.** When it starts the steps of a list again that was stopped or in which some have failed, those that are done stay done, even if it describes them in other words now. In any other list, a step that has been done before is not done again as long as it says the same, and so does everything that it comes after. The lead is told which steps that were, and that it takes another `id` to have one done once more.

**One list is done at a time.** When a second goal needs steps while others are under way, it waits for its turn, and its `do()` returns when its own steps are over. It also waits for a list that your program has handed in. The other way round nothing waits: while steps of the lead are under way, `do()` with a list that is not the same is [refused](#the-same-list-again).

**After a `stop()`,** the lead and the steps stand still.

- `goOn()` sets both going, and so does the goal that the steps are for, handed in again with the same `id`. The same steps, handed in again, go on as well.
- Another goal does not set the steps going, also when it is one that was handed in before, and neither do words. Only the lead goes on, and is told where the steps stand. It can go on with them, or start others in their place.
- `startOver()` drops the steps.

Steps that stand still because the budget is used up go on by themselves once it is raised.

Some things to know:

- **What the steps come to is sent to the provider of the lead.** If your agents use different providers on purpose, give the team a `lead` of your own.
- Like any agent of a session, the lead has no limit on how often it is asked unless it has `maxTurns`. That and `onTurn` are only about the lead. The budget is for all of them together.
- A goal with an `id` is the same job for as long as its steps are not over, also when somebody has said something else since.
- When the steps as a whole cannot go on, because the budget is used up or the program died five times at the same one, the session fails with that error. When only the lead has failed, the steps go on.
- When the program died five times at the same step, the goal that it is for returns `SESSION_KEEPS_CRASHING` at once when it is handed in again, like [any other job](#the-same-job-again). Only `goOn()` or the lead sets those steps going.
- The lead cannot stop or change steps that are under way.
- A list that your program hands in does not wake the lead, and neither does what a step has sent out in the background. It hears of both when somebody speaks the next time.
- A conversation with one agent can be opened with a team later, and the lead goes on with it.

## Budgets and limits

| Limit | Where | What happens |
|---|---|---|
| `maxTokenBudget` | Options of `openSession()` | Input and output tokens for the whole life of the session and of all that it has started. Once it is used up, the session fails with `TOKEN_BUDGET_EXCEEDED` before the next model call. It is stored. Open the session with a higher one to go on, or with `Infinity` to lift it. |
| `maxTurns` | The agent | Model calls in a round. Without it there is no limit, unlike in the main entry point. |
| `onTurn` | Options of `openSession()` | Your own function. It is asked after every answer and can add something, make the next answer the last, or stop. |

Calls that are under way at the same moment can go beyond the budget, because it is checked before each call.

```typescript
oma.openSession('customer-a', agent, {
  maxTokenBudget: 2_000_000,
  onTurn: ({ turns, calls }) => {
    if (turns > 50) return { stop: 'Fifty turns without an answer.' }
    if (sameCallThreeTimes(calls)) return { say: 'You are going in circles. Say where you are stuck.', last: true }
  },
})
```

`turns` counts from when somebody last spoke. Reports of background sessions do not begin the count again, and neither does what came of an ask while the model is still at work. So a model that starts one job after another by itself, or asks for the same thing each time somebody says no, is noticed. Lists of steps have no `onTurn`. `maxTurns` and the budget are what stops a step that goes in circles.

## Showing a session on a screen

Listen first, then read the history, and go by the `id` of the entries. Then nothing is missing and nothing is there twice:

```typescript
const entries = new Map<number, Entry>()
let unfinished = ''
chat.on((event) => {
  if (event.type === 'state') {
    unfinished = event.state.text ?? ''
    showState(event.state)
  }
  if (event.type === 'text') unfinished += event.piece
  if (event.type === 'cut') unfinished = '' // it does not count: somebody spoke, or it is asked again
  if (event.type === 'entry') {
    entries.set(event.entry.id, event.entry)
    // The answers of steps are entries, too, and come while the lead is still speaking.
    if (event.entry.kind === 'answer' && event.entry.step === undefined) unfinished = ''
  }
  draw(entries, unfinished)
})
const { items, earlier } = await chat.history({ limit: 50 })
for (const entry of items) entries.set(entry.id, entry)
```

| Event | When |
|---|---|
| `text` | A piece of the answer has arrived. |
| `cut` | What had arrived of an answer does not count. |
| `entry` | There is something new in the history: words, an answer, a tool call, an ask, a list of steps, a step that has failed, a report, a summary. |
| `answer` | The round is over, or all steps of a list are done. |
| `state` | `working`, `waiting` for people, `idle`, `stopped`, or `failed`, with the calls at hand and the words that are not read yet. A call that waits for a person has the `askId`. |
| `step` | A step of a list is new, or has another `state` or `title`. Or something in it failed and is tried again at `retryAt`, which is a model call, or all of it when it has `retries`. |
| `progress` | What a tool said with `context.progress()`. It is not stored. |
| `usage` | What one model call cost, also one that failed or was cancelled. |
| `error` | The session has failed. |
| `unrecorded` | Something is missing in the [journal](#keeping-a-journal). |

Everything that can be stored is stored before you are told. `history({ before: earlier })` returns the page before. The `id` of an entry stays the same for good, and so does what is in it. Only in an entry for an ask, the `ask` is always how it stands by now, and `onAsk` tells you when that changes.

For a [list of steps](#lists-of-steps), `state().steps` says how each step stands, until another list takes its place. The first event after `on()` is a `state` that has them, and after that a `step` tells of each change. What belongs to a step has its `id` in `step`: entries, calls, asks, and the events `progress` and `usage`. The steps of a list do not tell their answers piece by piece. A list that the [lead](#a-goal-for-a-team) has started is in the history as an entry of the kind `steps` with the `callId` of the call that did it, and what came of it as a `report` whose `steps` is that same id.

When steps stand still after a `stop()` and somebody gives the lead something else to do, `state().doing` is `working` while the lead is at it. After that it is `stopped` again, until somebody has the steps go on.

An `Error` loses its `message` in `JSON.stringify()`. When you send events or states on to a browser, take along `message` and `code` yourself.

## Keeping a journal

With a `journal`, a session writes a [run journal](run-journal.md) that `verifyRun()` can check:

```typescript
import { JsonlRunJournal, verifyRun } from '@open-multi-agent/core'

oma.openSession('customer-a', agent, {
  journal: (session) => new JsonlRunJournal(`./journals/${encodeURIComponent(session)}.jsonl`),
})
```

- A journal holds one session, with the steps of its lists. Give a function, as above, when a session starts others, so that each gets its own. A journal that is not a function is only used for the session itself.
- The journal is never in the way. What cannot be written is told as an `unrecorded` event, and the session goes on.
- After a crash the journal may lack what was done last. Those parts of the conversation are entered once more with `origin: 'seed'`, which marks the gap.
- You close the journal. The session does not do it for you.

## Storage

- A file is for one program at a time. A second one that opens it fails with `SESSION_STORE_IN_USE`, and the first is not affected. Share the sessions of one program through your own server, not through the file.
- Files need Node 22.13 or later, which has SQLite built in. On an older version, opening one fails with `SESSION_STORE_UNSUPPORTED`, and sessions in memory still work. Node 22 prints that SQLite is experimental the first time a file is opened. Programs that open no file never see that.
- The file says which format it has. Every later version of the package can open it, and brings it up to date then. An older version leaves a newer file alone and fails with `SESSION_STORE_TOO_NEW`.
- There can be a file with the same name and `-wal` beside it, with what was stored last. They belong together. Copy them only while no program has them open. Code that reads or copies it with `node:fs` in the same process makes the lock go away on macOS and Linux.
- A new file can only be read by its owner. What is in it is not encrypted, and has everything that was said and every tool result.
- Nothing is ever removed from the history.

## Coming from the main entry point

| There | In a session |
|---|---|
| `runAgent()` | `oma.openSession(agent).do(words)` |
| `runTasks()` | `oma.openSession(name, { agents }).do(steps)` |
| `runTeam()` | `oma.openSession(name, { agents, lead }).do(goal)` |
| `coordinator` options | The `lead` agent, with a prompt, a model, and tools of its own. |
| `onPlanReady` | The `onToolCall` of the `lead`, which [suspends `start_steps`](#a-goal-for-a-team). |
| `sharedMemory` | Results go from step to step through `dependsOn`. Write what others need into the result of the step. |
| `delegate_to_agent` | A tool that starts a [helper](#helpers) and returns its result. |
| `checkpoint`, `restore()` | A name and a `store`. |
| `onApproval` and the durable approval gates | `onToolCall` with `suspend`, and [asks](#having-people-agree). |

## Known limits

**Conversations that get long**

- A session does not know how much its model can take. Give the agent a [`contextStrategy`](context-management.md) with a limit below the window of the model, and below that of the `summaryModel` if there is one.
- When the last message alone is too long for the model, the provider refuses it, and saying more does not help. Only `startOver()` does.
- `compact` never shortens what people have said, so it is not enough by itself for hundreds of rounds. Conversations of fewer than four messages are never shortened.
- With tools that return pictures, turn on `compressToolResults`. Otherwise a large picture is counted by its bytes, and a summary is written at almost every step.

**Crashes**

- A disk that is pulled out within a tenth of a second after something has begun, and put back without a restart of the computer, can lead to it being done twice.
- A tool that ignores its `abortSignal` can still be at work when the same program opens the session again, and a call of it that is made again then runs beside the first.
- When several sessions are at work and one of them takes the program down, it counts as a crash for all of them.

**Providers**

- The AWS SDK tries again by itself up to three times below the tries of a session, and that cannot be turned off from here.
- Thinking is not shown while it arrives.

**Background and lists**

- There is no limit on how many sessions run at the same time, no queue, and no timer.
- A goal that was refused steps because others are under way waits for those to end, even if the lead could answer without any by then. When they wait for a person, that can take days.
- When somebody agrees to `start_steps` after a `stop()`, the steps are done, but the session still says that it is stopped, and the lead only hears of it when somebody speaks.
- After `startOver()`, a background session from before still wakes the lead or the agent when it reports.
- A `do()` that waits for a background session waits until that one is open. This matters after a restart, so open everything `unfinished()` lists, and when you have closed it yourself.
- The list does not see the tools of an agent with a `backend`, and cannot stop one that ignores a request to exit. An [egress policy](egress-policy.md) does not apply to them.
- A step that only repeats a model call keeps its [shell executor](sandbox-and-shell.md#shell-executors). A step that begins again gets a new one.
- An agent function that returns a new `shellExecutor` each time makes the session take it for another agent each time. Create it once, outside of the function.

**Journal**

- Of the answers of people, only yes and no have an event of their own. Withdrawals and `alreadyDone` are only found in what the model was told. An answer without `by` has the reviewer `(not given)`.
- An answer that was stored right before a crash and settled the ask is not entered later.
- The whole journal is read once when a session is opened. One that cannot be read is not written to.
- Blocks that were redacted do not verify, as in the main entry point.
- There is no command of the [CLI](cli.md) that checks a journal yet. Call `verifyRun()`.

**Files**

- On Node 22.13 and 22.14 on macOS and Linux, two threads of one process that open the same file within microseconds of each other can both get it. Later versions do not have this.

Errors with a `SESSION_` code are listed in [Errors](errors.md#session-errors).
