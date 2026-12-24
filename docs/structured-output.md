# Structured output

`AgentConfig.outputSchema` makes an agent's final answer typed data: the reply is
parsed as JSON and validated against a Zod schema, and the validated value is
returned as `AgentRunResult.structured`. This page covers how the schema is
enforced, the two enforcement modes, and what happens when a provider refuses a
schema.

For the coordinator's task-list schema, see
[coordinator](coordinator.md#validating-the-plan). For `outputSchema` on a tool,
which validates `ToolResult.data`, see
[tool configuration](tool-configuration.md).

## The prompt path

Every agent with an `outputSchema` uses this path, in both modes:

1. The schema is converted to JSON Schema and appended to the system prompt,
   with an instruction to reply with JSON only.
2. The reply is parsed. A bare JSON value, a fenced code block, and a JSON
   object or array embedded in prose are all accepted. When the reply is not
   bare JSON, `<think>…</think>` blocks at its start, which some local
   reasoning models leave in the message content, are skipped before the
   search, so braces or a draft fenced block in the reasoning do not stand in
   for the answer. A `<think>` block later in the reply is not skipped. When
   prose around the JSON has braces of its own, such as a `{name}`
   placeholder, the reply's one parseable object is used. Two separate
   parseable objects fail the parse, and so does a JSON-shaped part that is
   malformed or cut off, so a broken answer is never swapped for an example
   object quoted in the prose.
3. The parsed value is validated against `outputSchema`, including its
   refinements and transforms.
4. When parsing or validation fails, the agent asks once more with the error
   message appended to the conversation. A second failure returns a failed
   result with `StructuredOutputValidationError`; see
   [errors](errors.md#structuredoutputvalidationerror). The model may call tools
   again before it answers. If one of those calls has to wait for
   [approval](durable-approvals.md), the run suspends, and the reply after
   `restore()` is checked like a first reply.

`stream()` checks the reply the same way once the first attempt ends, but the
corrective call is not streamed, so the `text` events a caller has seen may be
the reply that failed. Take the answer from `structured` and `output` on the
`done` event's result; see [streaming](streaming.md#with-outputschema).

## Enforcement modes

`AgentConfig.outputSchemaMode` picks how much of the enforcement is asked of
the provider.

| Mode | What is sent to the provider |
|---|---|
| `'prompt'` (default) | Nothing beyond the system prompt above. |
| `'auto'` | The system prompt above, plus a provider-side response format that constrains the reply to the schema, when every condition below holds. Otherwise exactly what `'prompt'` sends. |

`CoordinatorConfig.outputSchemaMode` sets the same option for the coordinator's
decomposition pass and also defaults to `'prompt'`.

Under `'auto'`, the provider is asked to constrain the reply only when all of
these hold. Each is a fixed check on configuration; nothing is probed at run
time.

- The adapter declares support for the model through
  `LLMAdapter.supportsNativeStructuredOutput(model)`. Among the built-in
  adapters only the `openai` provider does, and only when requests go to
  `https://api.openai.com/v1` (no `baseURL`, no `OPENAI_BASE_URL`) and the model
  is `gpt-4o-mini`, `gpt-4o` (except the `2024-05-13` snapshot), `gpt-4.1*`,
  `gpt-5*`, `gpt-6*`, `o3*`, or `o4-mini*`. Adapters built on the OpenAI
  adapter for other providers (`deepseek`, `doubao`, `grok`, and the rest),
  `azure-openai`, and custom adapters that do not implement the method never
  get a response format.
- The agent has no tools for that run.
- `extraBody` has no `response_format` of its own.
- The schema can be expressed in the strict subset described below.
- The call is `run()` or `prompt()`. `stream()` always uses the prompt path.

The system prompt is identical in both modes, so a run that does not qualify,
or one that falls back after a refusal, sends exactly what `'prompt'` sends.

## The strict subset

The response format carries a JSON Schema rewritten into the subset that
OpenAI's structured outputs accept in strict mode:

- Every object lists all of its properties as `required` and sets
  `additionalProperties: false`.
- A property that `outputSchema` lets the model leave out is written as a
  union with `null`. When the constrained reply sets such a property to
  `null`, the property is removed before validation. A property that
  `outputSchema` itself declares nullable keeps its `null`.
- A schema whose root is not an object (an array, a union, a primitive) is
  wrapped as `{ "value": <schema> }`, and the value is taken back out before
  validation.
- `const` becomes a one-value `enum`; `default` and string formats outside
  OpenAI's list are dropped. These rewrites only loosen what the provider
  checks: the reply is still validated against `outputSchema`.
- `z.any()`, `z.unknown()`, records, tuples, intersections, and `not` cannot
  be expressed. A schema containing any of them uses the prompt path.

The reply is always parsed and validated against `outputSchema` afterwards, and
a validation failure gets the same single corrective retry, which still carries
the response format.

## When the provider refuses the format

The OpenAI adapter treats any HTTP 400 or 422 on a request that carried a
response format as a refusal of that format and throws
`StructuredOutputRejectedError`. The agent runner then:

1. stops sending a response format for the rest of that agent's life,
2. calls `onWarning` with the provider's message, and
3. sends the same call once more without the format.

That second call is the call `'prompt'` mode makes, so its result, or its
error, is what `'prompt'` mode would have returned. The refusal costs one extra
request. A 400 that has nothing to do with the format, such as an oversized
context, fails the same way on the second call and is reported unchanged.

Custom adapters can throw `StructuredOutputRejectedError` from `chat()` to get
the same fallback.

## Observability

A model call that carried a response format has the span attribute
`oma.llm.structured_output: 'native'`. A refused call ends with an error status
and is followed by a span for the resent call without the attribute. The schema
itself is not recorded.

## Implementing `responseFormat` in an adapter

`LLMChatOptions.responseFormat` is
`{ type: 'json_schema', name, schema, strict: true }`, with `schema` already in
the strict subset above. An adapter that implements
`supportsNativeStructuredOutput()` maps it onto its provider's request field and
ignores it for any model it does not support. Decide support from
configuration and a model table rather than by sending a request.

## Not yet covered

`'auto'` is opt-in for both agents and the coordinator. Making it the default,
or adding providers, waits on evidence from real provider calls: an end-to-end
run against the provider, and for the coordinator a comparison of corrective
retries and `COORDINATOR_PLAN_INVALID` failures with and without it. Anthropic,
Gemini, Bedrock, and Azure OpenAI each accept a different schema subset (limits
on optional and union-typed properties, schema passed as a string, nesting
caps), so each needs its own rewrite. Agents with tools stay on the prompt
path.
