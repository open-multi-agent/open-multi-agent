/**
 * A local HTTP server that answers like a provider: one reply, sent whole or as
 * server-sent events depending on what the request asked for.
 */

import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface WireRequest {
  readonly url: string
  readonly headers: IncomingHttpHeaders
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly body: any
}

export type Handler = (request: WireRequest, response: ServerResponse, index: number) => void | Promise<void>

export interface ProviderServer {
  readonly origin: string
  readonly requests: WireRequest[]
  close(): Promise<void>
}

export async function startProviderServer(handler: Handler): Promise<ProviderServer> {
  const requests: WireRequest[] = []
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      const wire = { url: request.url ?? '', headers: request.headers, body: text ? JSON.parse(text) : undefined }
      const index = requests.push(wire) - 1
      void handler(wire, response, index)
    })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    }),
  }
}

export function startEvents(response: ServerResponse): void {
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.flushHeaders()
}

export function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}

// ---------------------------------------------------------------------------
// Replies, as both providers write them
// ---------------------------------------------------------------------------

export interface Reply {
  readonly text?: readonly string[]
  readonly reasoning?: readonly string[]
  /** OpenAI format only. */
  readonly refusal?: readonly string[]
  /** `args` is the JSON text of the arguments, in the pieces it is streamed in. */
  readonly calls?: ReadonlyArray<{ readonly id: string; readonly name: string; readonly args: readonly string[] }>
  /** In the provider's own words. */
  readonly stop: string
  readonly usage?: { readonly input: number; readonly output: number; readonly cached?: number }
}

const USAGE = { input: 500, output: 100 }

export function openAIChunks(reply: Reply): object[] {
  const chunk = (delta: object, finish: string | null = null) => ({
    id: 'cmpl-1', object: 'chat.completion.chunk', created: 1, model: 'wire-model',
    choices: [{ index: 0, delta, finish_reason: finish }],
  })
  const usage = reply.usage ?? USAGE
  return [
    chunk({ role: 'assistant', content: reply.text ? '' : null }),
    ...(reply.reasoning ?? []).map((piece) => chunk({ reasoning_content: piece })),
    ...(reply.text ?? []).map((piece) => chunk({ content: piece })),
    ...(reply.refusal ?? []).map((piece) => chunk({ refusal: piece })),
    ...(reply.calls ?? []).flatMap((call, index) => [
      chunk({ tool_calls: [{ index, id: call.id, type: 'function', function: { name: call.name, arguments: '' } }] }),
      ...call.args.map((piece) => chunk({ tool_calls: [{ index, function: { arguments: piece } }] })),
    ]),
    chunk({}, reply.stop),
    {
      id: 'cmpl-1', object: 'chat.completion.chunk', created: 1, model: 'wire-model', choices: [],
      usage: {
        prompt_tokens: usage.input, completion_tokens: usage.output, total_tokens: usage.input + usage.output,
        ...(usage.cached !== undefined ? { prompt_tokens_details: { cached_tokens: usage.cached } } : {}),
      },
    },
  ]
}

function openAICompletion(reply: Reply): object {
  const usage = reply.usage ?? USAGE
  return {
    id: 'cmpl-1', object: 'chat.completion', created: 1, model: 'wire-model',
    choices: [{
      index: 0,
      finish_reason: reply.stop,
      message: {
        role: 'assistant',
        content: reply.text ? reply.text.join('') : null,
        ...(reply.reasoning ? { reasoning_content: reply.reasoning.join('') } : {}),
        ...(reply.refusal ? { refusal: reply.refusal.join('') } : {}),
        ...(reply.calls ? {
          tool_calls: reply.calls.map((call) => ({
            id: call.id, type: 'function', function: { name: call.name, arguments: call.args.join('') },
          })),
        } : {}),
      },
    }],
    usage: {
      prompt_tokens: usage.input, completion_tokens: usage.output, total_tokens: usage.input + usage.output,
      ...(usage.cached !== undefined ? { prompt_tokens_details: { cached_tokens: usage.cached } } : {}),
    },
  }
}

export function sendOpenAI(request: WireRequest, response: ServerResponse, reply: Reply): void {
  if (request.body.stream !== true) return sendJson(response, 200, openAICompletion(reply))
  startEvents(response)
  for (const chunk of openAIChunks(reply)) response.write(`data: ${JSON.stringify(chunk)}\n\n`)
  response.end('data: [DONE]\n\n')
}

function anthropicUsage(reply: Reply): object {
  const usage = reply.usage ?? USAGE
  return {
    input_tokens: usage.input - (usage.cached ?? 0),
    output_tokens: usage.output,
    cache_read_input_tokens: usage.cached ?? null,
    cache_creation_input_tokens: null,
  }
}

export function anthropicEvents(reply: Reply): Array<{ type: string }> {
  const blocks: Array<{ start: object; deltas: object[] }> = [
    ...(reply.reasoning ? [{
      start: { type: 'thinking', thinking: '', signature: '' },
      deltas: [
        ...reply.reasoning.map((thinking) => ({ type: 'thinking_delta', thinking })),
        { type: 'signature_delta', signature: 'sig-1' },
      ],
    }] : []),
    ...(reply.text ? [{
      start: { type: 'text', text: '' },
      deltas: reply.text.map((text) => ({ type: 'text_delta', text })),
    }] : []),
    ...(reply.calls ?? []).map((call) => ({
      start: { type: 'tool_use', id: call.id, name: call.name, input: {} },
      deltas: call.args.map((partial_json) => ({ type: 'input_json_delta', partial_json })),
    })),
  ]
  return [
    {
      type: 'message_start',
      message: {
        id: 'msg-1', type: 'message', role: 'assistant', model: 'wire-model', content: [],
        stop_reason: null, stop_sequence: null, usage: { ...anthropicUsage(reply), output_tokens: 1 },
      },
    } as { type: string },
    ...blocks.flatMap((block, index) => [
      { type: 'content_block_start', index, content_block: block.start },
      ...block.deltas.map((delta) => ({ type: 'content_block_delta', index, delta })),
      { type: 'content_block_stop', index },
    ]),
    {
      type: 'message_delta',
      delta: { stop_reason: reply.stop, stop_sequence: null },
      usage: { output_tokens: (reply.usage ?? USAGE).output },
    } as { type: string },
    { type: 'message_stop' },
  ]
}

export function writeAnthropicEvent(response: ServerResponse, event: { type: string }): void {
  response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
}

export function sendAnthropic(request: WireRequest, response: ServerResponse, reply: Reply): void {
  if (request.body.stream !== true) {
    return sendJson(response, 200, {
      id: 'msg-1', type: 'message', role: 'assistant', model: 'wire-model',
      stop_reason: reply.stop, stop_sequence: null, usage: anthropicUsage(reply),
      content: [
        ...(reply.reasoning ? [{ type: 'thinking', thinking: reply.reasoning.join(''), signature: 'sig-1' }] : []),
        ...(reply.text ? [{ type: 'text', text: reply.text.join('') }] : []),
        ...(reply.calls ?? []).map((call) => ({
          type: 'tool_use', id: call.id, name: call.name, input: JSON.parse(call.args.join('')),
        })),
      ],
    })
  }
  startEvents(response)
  for (const event of anthropicEvents(reply)) writeAnthropicEvent(response, event)
  response.end()
}
