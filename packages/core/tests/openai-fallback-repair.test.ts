import { describe, it, expect } from 'vitest'
import { fromOpenAICompletion } from '../src/llm/openai-common.js'

describe('fromOpenAICompletion - JSON Parse Fallback', () => {
  it('safely parses standard JSON', () => {
    const raw = {
      choices: [{
        message: {
          role: 'assistant' as const,
          content: null,
          tool_calls: [
            {
              id: 'call_1',
              type: 'function' as const,
              function: {
                name: 'bash',
                arguments: '{"command": "echo \"hello\""}'
              }
            }
          ]
        }
      }]
    }
    const result = fromOpenAICompletion(raw as any)
    expect((result.content[0] as any).input).toEqual({ command: 'echo "hello"' })
  })

  it('falls back to regex for python triple double quotes', () => {
    const raw = {
      choices: [{
        message: {
          role: 'assistant' as const,
          content: null,
          tool_calls: [
            {
              id: 'call_2',
              type: 'function' as const,
              function: {
                name: 'generic_tool',
                arguments: '{"generic_param": """print("Unescaped JSON!")\nx=2"""}'
              }
            }
          ]
        }
      }]
    }
    const result = fromOpenAICompletion(raw as any)
    expect((result.content[0] as any).input).toEqual({ generic_param: 'print("Unescaped JSON!")\nx=2' })
  })

  it('falls back to regex for python triple single quotes', () => {
    const raw = {
      choices: [{
        message: {
          role: 'assistant' as const,
          content: null,
          tool_calls: [
            {
              id: 'call_3',
              type: 'function' as const,
              function: {
                name: 'generic_tool',
                arguments: "{\"generic_param\": '''print(\"Unescaped JSON!\")\nx=2'''}"
              }
            }
          ]
        }
      }]
    }
    const result = fromOpenAICompletion(raw as any)
    expect((result.content[0] as any).input).toEqual({ generic_param: 'print("Unescaped JSON!")\nx=2' })
  })

  it('falls back to regex for standard quotes with unescaped content', () => {
    const raw = {
      choices: [{
        message: {
          role: 'assistant' as const,
          content: null,
          tool_calls: [
            {
              id: 'call_4',
              type: 'function' as const,
              function: {
                name: 'generic_tool',
                arguments: '{"generic_param": "echo \"unescaped\"\nnewline"}'
              }
            }
          ]
        }
      }]
    }
    const result = fromOpenAICompletion(raw as any)
    expect((result.content[0] as any).input).toEqual({ generic_param: 'echo "unescaped"\nnewline' })
  })

  it('fails gracefully when regex does not match', () => {
    const raw = {
      choices: [{
        message: {
          role: 'assistant' as const,
          content: null,
          tool_calls: [
            {
              id: 'call_5',
              type: 'function' as const,
              function: {
                name: 'bash',
                arguments: '{"command": echo hello'
              }
            }
          ]
        }
      }]
    }
    const result = fromOpenAICompletion(raw as any)
    expect((result.content[0] as any).input).toEqual({})
  })

  // String.raw below shows the arguments exactly as the model sent them.
  function inputFor(args: string): unknown {
    const raw = {
      choices: [{
        message: {
          role: 'assistant' as const,
          content: null,
          tool_calls: [{ id: 'call', type: 'function' as const, function: { name: 'tool', arguments: args } }],
        },
      }],
    }
    return (fromOpenAICompletion(raw as any).content[0] as any).input
  }

  it.each([
    ['a Windows path', String.raw`{"path": "C:\\new\\table.txt"}`, { path: String.raw`C:\new\table.txt` }],
    ['an under-escaped Windows path', String.raw`{"path": "C:\new"}`, { path: 'C:\new' }],
    ['a regex', String.raw`{"pattern": "\\d+\\.\"x\""}`, { pattern: String.raw`\d+\."x"` }],
    ['a Unicode escape', String.raw`{"text": "caf\u00e9"}`, { text: 'café' }],
    ['nested JSON', String.raw`{"content": "{\"a\": \"x\", \"b\": 1}"}`, { content: '{"a": "x", "b": 1}' }],
  ])('leaves valid JSON alone: %s', (_name, args, expected) => {
    expect(inputFor(args)).toEqual(expected)
  })

  it.each([
    [
      'in one of several arguments',
      '{"path": "a.py",\n "content": "print(1)\n\tprint(2)\r\n", "mode": 5}',
      { path: 'a.py', content: 'print(1)\n\tprint(2)\r\n', mode: 5 },
    ],
    [
      'next to proper escapes',
      '{"command": "echo \\"one\\"\necho \\"two\\\\n\\" \\u00e9"}',
      { command: 'echo "one"\necho "two\\n" é' },
    ],
  ])('accepts raw line breaks and tabs %s', (_name, args, expected) => {
    expect(inputFor(args)).toEqual(expected)
  })

  it.each([
    ['unescaped quotes', '{"command": "echo "one""}', { command: 'echo "one"' }],
    ['a backslash that is not a JSON escape', String.raw`{"command": "grep -P "\d+\.x" C:\users"}`, { command: String.raw`grep -P "\d+\.x" C:\users` }],
    ['a shell line continuation', '{"command": "curl \\\n  "http://127.0.0.1""}', { command: 'curl \\\n  "http://127.0.0.1"' }],
    ['a one-key object in the text', '{"content": "{"a": 1}"}', { content: '{"a": 1}' }],
    ['several keys inside triple quotes', '{"code": """d = {"a": "x", "b": 1}"""}', { code: 'd = {"a": "x", "b": 1}' }],
    ['triple-quoted code over several lines', '{"code": """print("a\\n")\nx = 1"""}', { code: 'print("a\\n")\nx = 1' }],
  ])('repairs a single argument with %s', (_name, args, expected) => {
    expect(inputFor(args)).toEqual(expected)
  })

  it.each([
    ['a line break escape', String.raw`{"command": "echo "one"\necho "two""}`],
    ['a line break escape in one-line triple quotes', String.raw`{"command": """echo "one"\necho "two""""}`],
    ['a path that may hold an escape', String.raw`{"command": "dir "C:\new""}`],
    ['a Unicode escape', String.raw`{"command": "echo "caf\u00e9""}`],
    ['partly escaped quotes', String.raw`{"command": "echo "say \"hi\"""}`],
    ['a second string argument', '{"path": "a.py", "content": "print("hi")"}'],
    ['a second number argument', '{"command": "echo "hi"", "timeout": 5000}'],
    ['a second triple-quoted argument', '{"path": "a.py", "content": """print("hi")"""}'],
    ['a triple-quoted first argument', '{"content": """print("hi")""", "path": "a.py"}'],
    ['several keys that may be arguments', '{"content": "{"a": "x", "b": "y"}"}'],
    ['two calls run together', '{"command": "ls"}{"command": "pwd"}'],
    ['two calls with a comma between them', '{"command": "ls"}, {"command": "pwd"}'],
    ['a second argument without a comma', '{"command": "echo hi" "cwd": "src"}'],
    ['a second argument with a bare key', '{"command": "ls", cwd: "src"}'],
    ['a second argument with a single-quoted key', `{"command": "ls", 'cwd': "src"}`],
    ['a trailing comma', '{"command": "ls",}'],
    ['an unquoted value', '{"command": ls, "timeout": 5}'],
    ['unmatched triple quotes', '{"code": """x = 1"}'],
    ['a cut-off value', '{"command": "echo "hi'],
  ])('refuses instead of guessing: %s', (_name, args) => {
    expect(inputFor(args)).toEqual({})
  })
})
