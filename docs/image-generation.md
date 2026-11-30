# Image generation and editing

`runImage()` makes one image generation or edit call across an ordered chain
of image models. It retries retryable failures on the same model, moves to the
next model on anything else, checks each returned image, and records every
provider call it made. Everything runs on OMA's own `ImageModelAdapter`
interface and plain `fetch`; no third-party SDK is involved.

```ts
import {
  OpenAIImageAdapter,
  SeedreamImageAdapter,
  runImage,
} from '@open-multi-agent/core'

const result = await runImage({
  chain: [
    new OpenAIImageAdapter({ model: 'gpt-image-1' }),
    new SeedreamImageAdapter({ model: 'doubao-seedream-4-0-250828' }),
  ],
  request: {
    prompt: 'Replace the chair with the one in the second image',
    images: [
      { data: roomPng, mediaType: 'image/png' },
      { data: chairJpeg, mediaType: 'image/jpeg' },
    ],
  },
  validate: output =>
    output.width >= 1024 ? { ok: true } : { ok: false, reason: 'too small' },
  onAttempt: record => attemptLog.push(record),
})

if (result.status === 'succeeded') {
  await storage.put(result.output.data, result.output.mediaType)
}
```

`runImage()` is a standalone function. It does not run inside an agent and does
not register a tool; call it from application code, from a custom tool, or from
a task's own code. To let a model decide when to generate, wrap it with
[`createImageTool()`](#letting-the-model-generate). Images do not flow between
tasks as task output.

## Request

| Field | Meaning |
|---|---|
| `prompt` | The instruction. |
| `images` | Optional. Without images the call is text-to-image. With images it is an edit: `images[0]` is the image being edited and the rest are references. |
| `mask` | Optional edit mask. An adapter that cannot use a mask fails the call instead of ignoring it. |
| `size` | Optional output size in the provider's own format, for example `1024x1024` or `2k`. |

Adapters never drop input silently. A request with more images than an
adapter's `maxInputImages`, or a mask the provider does not accept, fails that
attempt as a non-retryable `invalid_request` and the chain moves on.

## Retry and fallback

For each model in `chain`, in order:

1. Call the adapter with a deadline of `attemptTimeoutMs` (default 180000).
2. On success, read the format and dimensions from the returned bytes, then
   run `validate` if one is set. Bytes that are not a PNG, JPEG, or WebP image
   count as a retryable `invalid_output` failure.
3. On a retryable failure, wait and try the same model again, up to
   `maxRetriesPerModel` retries (default 2). The wait is a jittered exponential
   backoff from `backoffBaseMs` (default 2000), and at least the provider's
   Retry-After.
4. On a non-retryable failure, a Retry-After longer than `maxRetryAfterMs`
   (default 60000), or exhausted retries, move to the next model.

When every model fails, `runImage()` resolves with `status: 'failed'` and the
last error; it does not throw. It rejects for invalid options, when the caller's
`signal` aborts, or when `validate` throws a value other than `ImageModelError`.
A non-`ImageModelError` validation exception stops the chain. An
`ImageModelError` thrown by `validate` is handled as an attempt failure and
follows the same retry and model-fallback rules described above.

Adapters must not resubmit a generation internally. Every billable provider
call is one attempt, so the attempt records show the real number of calls and
their cost. An adapter for an asynchronous provider may retry a status poll or
the result download of a task it already submitted, since that costs nothing
and a resubmit would pay for a second task.

When the attempt deadline fires, `runImage()` aborts the adapter's signal with
a `DOMException` named `TimeoutError`, the same convention as
`AbortSignal.timeout()`; a caller cancellation carries the caller's own
reason. `runImage()` normally records a deadline as a retryable `timeout`. An
adapter can make it final by throwing a non-retryable `ImageModelError`, and
`runImage()` keeps that verdict and moves to the next model. The Black Forest
Labs adapter does this once its task is submitted, so an outage past the
deadline never pays for a second task.

## Error types

Adapters throw `ImageModelError` with a normalized `type` and a `retryable`
flag. The built-in adapters classify responses as follows:

| Type | Built-in adapters raise it for | Retryable |
|---|---|---|
| `rate_limit` | HTTP 429, with `retryAfterMs` from Retry-After | Yes |
| `timeout` | HTTP 408, or the attempt deadline firing | Yes, unless the adapter marks it final (see [Retry and fallback](#retry-and-fallback)) |
| `api_error` | HTTP 5xx; any non-`ImageModelError` thrown by an adapter | 5xx yes, other no |
| `network` | A transport failure before a response | Yes |
| `content_policy` | The provider's own safety rejection code (see below) | No |
| `invalid_request` | Other 4xx, a missing API key, an egress policy denial, or input the adapter cannot use | No |
| `invalid_output` | A response without an image, bytes that are not an image, or a `validate` refusal | Usually yes |

Content-policy detection is per provider, because providers signal it
differently. The OpenAI adapter matches the error codes `moderation_blocked`
and `content_policy_violation`. The Seedream adapter matches Ark error codes
ending in `SensitiveContentDetected`, both in an error response and in a
per-image error inside a 200 response. The OpenRouter adapter matches a 403
carrying OpenRouter's moderation metadata (`reasons` or `flagged_input`), and
an upstream error whose code, in `error.metadata.provider_code` or in the
original body in `error.metadata.raw`, one of the two rules above recognizes.
These rules run before the timeout and 5xx rules, so a rejection a gateway
forwards with a 5xx status is not retried. The Black Forest Labs adapter
reports a task whose poll status is `Request Moderated` or
`Content Moderated` as soon as it sees it, instead of polling on until the
attempt deadline. Anything else lands in
`invalid_request`, which is also non-retryable, so an unrecognized rejection
still moves to the next model rather than being retried.

## Validation

`validate(output, request)` sees the decoded format, width, height, and bytes.
Return `{ ok: true }` to accept, or `{ ok: false, reason }` to refuse. A refusal
is recorded as a `rejected` attempt with type `invalid_output`, and the refused
image is kept on the record as `rejectedOutput` so it can be reviewed. Set
`retryable: false` on the refusal to skip the remaining retries of that model.
An exception thrown by `validate` propagates out of `runImage()` unless it is
an `ImageModelError`. That error is recorded as a `failed` attempt and follows
the normal retry and model-fallback rules; it does not necessarily reject the
run.

## Attempt records

`result.attempts` lists every provider call in order, and `onAttempt` receives
each record as soon as the attempt ends. A record carries the provider, model,
start time, duration, status (`succeeded`, `rejected`, or `failed`), error type
and message, the adapter's reported parameters and usage, and the output format
and size. A failed attempt carries parameters only when the adapter attached
them to its `ImageModelError` as `params`, for example the task ID and cost of
work the provider already accepted. Records never contain credentials; only
`rejectedOutput` carries image bytes.

`onAttempt` is not awaited, and a throw or rejection from it is ignored: a
failing or stalled log sink neither changes nor delays the result. Write each
record to durable storage from the callback if you need it to survive a crash;
`result.attempts` holds the same records once `runImage()` settles.

### Tracing image calls

Enable `trace: true` on `createImageTool()` and configure `observability.sinks`
on the agent to place an `image.run` span beneath the tool span and an
`image.attempt` span beneath it for each provider call:

```ts
const imageTool = createImageTool({ chain, trace: true })
```

Image tool tracing is off by default. A custom tool can opt in by passing its
context to `runImage()`:

```ts
const result = await runImage({ chain, request, trace: { context } })
```

For a standalone call, pass v2 sinks and optionally a run ID:

```ts
const result = await runImage({
  chain,
  request,
  trace: { observability: { sinks: [sink] }, runId: 'image-job-1' },
})
```

Traced results include `identity`; it is absent when no trace runtime is
available. The application owns the sink and can flush or shut it down. Spans
record the provider, model, attempt numbers, outcome, error type, and detected
output format and dimensions. They omit prompts, image bytes, adapter params,
and error messages. An attempt span includes time spent in `validate`, as the
attempt record does. The Run Viewer and `@open-multi-agent/otel` accept the
new `image` and `image_attempt` span kinds. Existing `onTrace` callbacks retain
their event types and do not receive image events; use a v2 sink for these spans.

Before enabling image tracing, upgrade every trace store and collector that
reads these records to a version that accepts both new span kinds. The core
1.26.0 store rejects a whole batch containing either kind; older stores that
do not recognize them do the same. Such a `FileTraceStore` cannot reopen a
file after image spans have been written to it, so preserve a backup from
before the upgrade if rollback is required.
Standalone calls and custom tools opt in by passing `trace`; calls without
that option and image tools without `trace: true` keep the existing span kinds.

## Built-in adapters

| Adapter | Endpoint | Credentials | Notes |
|---|---|---|---|
| `OpenAIImageAdapter` | `POST /images/generations` without images, `POST /images/edits` (multipart) with images | `apiKey` or `OPENAI_API_KEY`; `baseURL` or `OPENAI_BASE_URL` | Reads `data[0].b64_json` and never downloads a returned URL, so it targets models that return base64, such as the `gpt-image` family. Works with OpenAI-compatible endpoints through `baseURL`. |
| `BlackForestLabsImageAdapter` | `POST /{model}` on Black Forest Labs, then the returned `polling_url`, then the `result.sample` URL | `apiKey` or `BFL_API_KEY` | Asynchronous: polls every `pollIntervalMs` (default 500) until the task is ready, bounded by the `runImage()` attempt deadline. Transient failures while polling or downloading are retried inside the same attempt, up to the caller's `maxRetryAfterMs`. Every other failure after the submit, including a failed or lost task, an expired result link, and the deadline, ends this model's turn as non-retryable, so a submitted task is never paid for twice; the failed attempt record keeps the task ID and reported cost. A caller that cancels a direct `generate()` call gets its own abort reason back. Sends input images as `input_image`, `input_image_2`, and so on, and `size` as `width` and `height` (other formats are refused; use `providerOptions.aspect_ratio`). The key goes to the configured origin and, only when `baseURL` is itself a BFL host, to other HTTPS hosts under `bfl.ai`, so a proxy's key never follows a forwarded BFL URL. Keyed requests refuse redirects, and the pre-signed image download carries no key. Rejects a mask. Not checked against live responses. |
| `OpenRouterImageAdapter` | `POST /images` on OpenRouter | `apiKey` or `OPENROUTER_API_KEY` | Sends input images as `input_references` data URLs and reads `data[0].b64_json`. OpenRouter's request shape differs from the OpenAI Images API, so `OpenAIImageAdapter` with an OpenRouter `baseURL` does not work. Rejects a mask. Its classification follows OpenRouter's documented error format and has not been checked against live responses. |
| `SeedreamImageAdapter` | `POST /images/generations` on Volcengine Ark | `apiKey` or `ARK_API_KEY` | Same endpoint and key as the Doubao text adapter. Sends input images as data URLs, always requests `b64_json`, and sets `watermark: false` unless configured. Rejects a mask. |

All built-in adapters accept `providerOptions` for extra body fields, such as
`quality` or `moderation` for OpenAI, `aspect_ratio` or a `provider` routing
object for OpenRouter, `seed` for Seedream, and `output_format` or
`safety_tolerance` for Black Forest Labs, and `maxInputImages` to fail
over-long requests before any network call. A `size` in `providerOptions`
(`width` and `height` for Black Forest Labs) is a default that `request.size`
overrides. A key that carries the request itself, such as `model`, `prompt`,
or the field that holds input images, is rejected with a `TypeError` when the
adapter is constructed, so an option can never silently replace the prompt or
the images.

All built-in adapters honor `egressPolicy` the same way the text adapters do:
every request is checked against the policy and redirects are rejected. Black
Forest Labs polls and delivers from hosts other than its API origin, so an
allowlist for it must also include the polling and delivery origins its
responses name. See [LLM egress policy](egress-policy.md).

## Writing an adapter

Implement `ImageModelAdapter`:

```ts
import { ImageModelError, type ImageModelAdapter } from '@open-multi-agent/core'

const myAdapter: ImageModelAdapter = {
  provider: 'my-provider',
  model: 'my-model',
  async generate(request, { signal }) {
    const response = await fetch(url, { method: 'POST', body, signal })
    if (response.status === 429) {
      throw new ImageModelError('rate_limit', 'slow down', true, {
        provider: 'my-provider',
        retryAfterMs: 5_000,
      })
    }
    return { data: bytes, mediaType: 'image/png', params: { model: 'my-model' } }
  },
}
```

Forward `signal` to every request so deadlines and cancellation stop the call.
Throw `ImageModelError` for every failure you can classify; anything else is
recorded as a non-retryable `api_error`. Fail rather than truncate when the
provider cannot use every input image, and do not resubmit a generation inside
the adapter. An adapter that waits internally should not wait longer than
`options.maxRetryAfterMs`, which `runImage()` sets to its own cap. Attach
`params` to an `ImageModelError` when the provider already accepted billable
work, so the failed attempt still shows it.

## Letting the model generate

`createImageTool()` is experimental: its options and result shape may change
in a minor release as real usage shows what the tool needs.

`createImageTool()` returns a tool definition that wraps `runImage()` with a
fixed chain and options, for an agent that decides on its own when to draw or
redraw. Register it like any custom tool:

```ts
import { createImageTool, OpenAIImageAdapter } from '@open-multi-agent/core'

const images = new Map<string, { data: Uint8Array; mediaType: string }>()

const imageTool = createImageTool({
  chain: [new OpenAIImageAdapter({ model: 'gpt-image-1' })],
  sizes: ['1024x1024', '1536x1024'],
  // Full-size bytes go to the application, never through tool input or data.
  onImage: async image => {
    const ref = `img-${images.size + 1}`
    images.set(ref, { data: image.data, mediaType: image.mediaType })
    return ref
  },
  // Enables edits: the model passes back references it was given.
  resolveImage: ref => images.get(ref),
  onAttempt: record => attemptLog.push(record),
})

const agent = {
  name: 'illustrator',
  provider: 'anthropic',
  model: 'claude-sonnet-4-6',
  tools: ['generate_image'],
  customTools: [imageTool],
}
```

The model sends:

| Field | Meaning |
|---|---|
| `prompt` | What to generate, or how to change the input images. |
| `size` | Optional. One of `sizes` when that list is set; otherwise any string, passed to the adapters unchanged. |
| `images` | Only when `resolveImage` is set. References to input images, at most `maxInputImages` (default 4). The first is the image to edit and the rest are references. |

Raw image bytes never pass through tool input. Each reference goes to
`resolveImage(ref, context)`, which returns the bytes or `undefined`. An
unknown reference fails the call before any model is called. Without
`resolveImage` the tool only generates. References are whatever the
application chooses; the simplest scheme is the string `onImage` returns.
Without `resolveImage`, a call that includes `images` fails as a tool error
rather than silently generating from the prompt alone.

On success the model receives a short text summary and the image as a rich
tool result (see [rich tool results](tool-configuration.md#rich-image-and-file-results)).
`ToolResult.data` holds the provider, model, format, dimensions, byte length,
attempt count, and reference, never the bytes, so it is safe to trace.

| Option | Meaning |
|---|---|
| `onImage(image, info)` | Receives the full-size image, the request without bytes, the provider and model, the attempt records, and the tool context. It is awaited. A returned string becomes the image's reference, told to the model when `resolveImage` is set. |
| `modelImage(image)` | Chooses what the model sees. Return a smaller copy to save context, or `null` to send only the summary. By default the model sees the image unchanged, and it stays in the conversation for every later turn, so set this for large outputs. OMA does not resize images itself. |
| `name`, `description` | Default `generate_image` and a description matching the schema. |
| `consequential` | Marks the tool as having side effects; see [tool configuration](tool-configuration.md). |
| `maxRetriesPerModel`, `backoffBaseMs`, `maxRetryAfterMs`, `attemptTimeoutMs`, `validate`, `onAttempt` | Passed to `runImage()` unchanged. |
| `trace` | Opt into image spans under the tool span. Default false; see [tracing image calls](#tracing-image-calls). |

A chain that fails returns an error `ToolResult` with the error type and
message, so the model can react, and the attempt records still reach
`onAttempt`. A throw from `resolveImage`, `onImage`, or `modelImage` becomes an
error result through the tool executor, like any other tool. Cancelling the
agent's run aborts the image call through the tool's abort signal. Tool grants
and `onToolCall` gates apply as for any custom tool, so an application can
require approval before a billable generation.

## What is not covered

- Cost: attempt records carry whatever usage the provider reports, but
  `runImage()` does not price images and they do not count against a run's
  token or cost budget.
- Legacy tracing: `onTrace` does not receive image events; image spans use
  the opt-in v2 tracing described above.
- Storage: `runImage()` returns bytes. Where they go is up to the application.
