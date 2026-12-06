import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { detectLocale, LOCALES, messages, translate } from '../web/src/i18n/index.js'

const webSrc = fileURLToPath(new URL('../web/src/', import.meta.url))

describe('string tables', () => {
  it('have the same keys in every language, and no empty string', () => {
    const [first, ...rest] = LOCALES
    const keys = Object.keys(messages[first]).sort()
    for (const locale of rest) expect(Object.keys(messages[locale]).sort(), locale).toEqual(keys)
    for (const locale of LOCALES) {
      for (const [key, value] of Object.entries(messages[locale])) expect(value.trim(), `${locale} ${key}`).not.toBe('')
    }
  })

  it('use the same placeholders in every language', () => {
    const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
    for (const key of Object.keys(messages.en) as (keyof typeof messages.en)[]) {
      for (const locale of LOCALES) expect(placeholders(messages[locale][key]), `${locale} ${key}`).toEqual(placeholders(messages.en[key]))
    }
  })

  it('name each language in that language', () => {
    expect(translate('zh-CN', 'language.name')).toBe('简体中文')
    expect(translate('en', 'language.name')).toBe('English')
  })
})

describe('translate', () => {
  it('returns the string for the locale', () => {
    expect(translate('en', 'home.service')).toBe('Local service')
    expect(translate('zh-CN', 'home.service')).toBe('本机服务')
  })
})

describe('detectLocale', () => {
  it('picks Chinese for any Chinese variant and English otherwise', () => {
    expect(detectLocale(['zh-CN'])).toBe('zh-CN')
    expect(detectLocale(['zh-TW', 'en-US'])).toBe('zh-CN')
    expect(detectLocale(['zh'])).toBe('zh-CN')
    expect(detectLocale(['en-GB', 'zh-CN'])).toBe('en')
    expect(detectLocale(['fr-FR', 'zh-CN'])).toBe('zh-CN')
    expect(detectLocale(['fr-FR'])).toBe('en')
    expect(detectLocale([])).toBe('en')
  })
})

/**
 * UI text must come from the string tables. This walks every component and
 * flags text that would render as written: JSX text, string children, and
 * string literals in attributes a reader sees or hears.
 */
describe('components', () => {
  const visibleAttributes = new Set(['title', 'alt', 'placeholder', 'label', 'desc', 'aria-label', 'aria-description', 'aria-placeholder'])
  const hasLetters = (text: string) => /\p{L}/u.test(text)

  function tsxFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) return tsxFiles(path)
      return entry.name.endsWith('.tsx') ? [path] : []
    })
  }

  function inlineText(file: string, text = readFileSync(file, 'utf8')): string[] {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
    const found: string[] = []
    const report = (node: ts.Node, text: string) => {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart())
      found.push(`${relative(webSrc, file)}:${line + 1} ${JSON.stringify(text.trim())}`)
    }
    // The text parts of an expression that renders as written: a string, either
    // branch of a ternary, either side of ?? || &&, and a template's fixed parts.
    const literalTexts = (expr: ts.Expression): string[] => {
      if (ts.isStringLiteralLike(expr)) return [expr.text]
      if (ts.isTemplateExpression(expr)) return [expr.head.text, ...expr.templateSpans.map((span) => span.literal.text)]
      if (ts.isParenthesizedExpression(expr)) return literalTexts(expr.expression)
      if (ts.isConditionalExpression(expr)) return [...literalTexts(expr.whenTrue), ...literalTexts(expr.whenFalse)]
      if (
        ts.isBinaryExpression(expr) &&
        [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(expr.operatorToken.kind)
      ) {
        return [...literalTexts(expr.left), ...literalTexts(expr.right)]
      }
      return []
    }
    const reportLiterals = (node: ts.Node, expr: ts.Expression) => {
      const text = literalTexts(expr).join(' ')
      if (hasLetters(text)) report(node, text)
    }
    const visit = (node: ts.Node) => {
      if (ts.isJsxText(node) && hasLetters(node.text)) report(node, node.text)
      if (ts.isJsxExpression(node) && node.expression !== undefined && (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))) {
        reportLiterals(node, node.expression)
      }
      if (ts.isJsxAttribute(node) && visibleAttributes.has(node.name.getText(source)) && node.initializer !== undefined) {
        const value = ts.isJsxExpression(node.initializer) ? node.initializer.expression : node.initializer
        if (value !== undefined) reportLiterals(node, value)
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    return found
  }

  it('exist, so the scan below covers something', () => {
    expect(tsxFiles(webSrc).length).toBeGreaterThan(0)
  })

  it('do not write UI text inline', () => {
    expect(tsxFiles(webSrc).flatMap((file) => inlineText(file))).toEqual([])
  })

  it('the scan catches inline text', () => {
    const sample = [
      'export const Sample = ({ t }: { t: (key: string) => string }) => (',
      '  <div title={t("ok")} className="layout-only">',
      '    <p>Hello</p>',
      '    <p>{"你好"}</p>',
      '    <button aria-label="Close" type="button" />',
      '    <input placeholder={"Search"} />',
      '    <span>{t("fine")} · 42</span>',
      '    <span>{ok ? "Done" : t("failed")}</span>',
      '    <span>{`${count} projects`}</span>',
      '    <Row desc={name ?? "Untitled"} label={t("row")} />',
      '    <span>{ok && `${count}`}</span>',
      '  </div>',
      ')',
    ].join('\n')
    expect(inlineText(join(webSrc, 'Sample.tsx'), sample)).toEqual([
      expect.stringContaining('"Hello"'),
      expect.stringContaining('"你好"'),
      expect.stringContaining('"Close"'),
      expect.stringContaining('"Search"'),
      expect.stringContaining('"Done"'),
      expect.stringContaining('"projects"'),
      expect.stringContaining('"Untitled"'),
    ])
  })
})
