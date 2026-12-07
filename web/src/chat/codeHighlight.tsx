import { createElement } from 'react'
import type { ReactNode } from 'react'
import rehypeHighlight from 'rehype-highlight'
import { ARTIFACT_BLOCK_LANGUAGE } from '@shared/util/artifactBlocks'

interface HastText {
  type: 'text'
  value: string
}

interface HastElement {
  type: 'element'
  tagName: string
  properties?: { className?: unknown }
  children?: HastNode[]
}

interface HastRoot {
  type: 'root'
  children: HastNode[]
}

type HastNode = HastText | HastElement

const LANGUAGE_LABELS: Record<string, string> = {
  bash: 'Bash',
  sh: 'Shell',
  shell: 'Shell',
  zsh: 'Zsh',
  ps1: 'PowerShell',
  powershell: 'PowerShell',
  js: 'JavaScript',
  javascript: 'JavaScript',
  jsx: 'JSX',
  ts: 'TypeScript',
  typescript: 'TypeScript',
  tsx: 'TSX',
  py: 'Python',
  python: 'Python',
  json: 'JSON',
  html: 'HTML',
  css: 'CSS',
  sql: 'SQL',
  md: 'Markdown',
  markdown: 'Markdown',
  mermaid: 'Mermaid',
  diff: 'Diff',
  [ARTIFACT_BLOCK_LANGUAGE]: 'HTML',
  yml: 'YAML',
  yaml: 'YAML',
}

// rehype-highlight 每次初始化都会注册完整常用语言表（createLowlight）：全应用只初始化一次，
// Markdown 管线与思考链代码执行器共用同一份转换器，零重复开销。
// artifact 代码块内容是 HTML，「查看代码」时按 HTML 高亮（svg 本身已是 highlight.js 的 xml 别名）。
const highlightTransformer = rehypeHighlight({ aliases: { xml: [ARTIFACT_BLOCK_LANGUAGE] } })

/** 未知语言时 rehype-highlight 会在第二个参数上记一条告警；直调时传入空桩即可静默回退纯文本。 */
const SILENT_VFILE = { message() {} }

export function rehypeHighlightShared() {
  return highlightTransformer
}

export function formatCodeLanguageLabel(raw: string | null | undefined, fallback = 'Text'): string {
  const normalized = raw?.trim().toLowerCase()
  if (!normalized) return fallback
  return (
    LANGUAGE_LABELS[normalized] ??
    (normalized.length <= 4
      ? normalized.toUpperCase()
      : normalized[0]!.toUpperCase() + normalized.slice(1))
  )
}

function classNameOf(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    const joined = value.filter((item): item is string => typeof item === 'string').join(' ')
    return joined || undefined
  }
  return typeof value === 'string' && value ? value : undefined
}

function hastNodesToReact(nodes: readonly HastNode[] | undefined): ReactNode {
  if (!nodes || nodes.length === 0) return null
  if (nodes.length === 1 && nodes[0]!.type === 'text') return nodes[0]!.value
  return nodes.map((node, index) => {
    if (node.type === 'text') return node.value
    return createElement(
      node.tagName,
      { key: index, className: classNameOf(node.properties?.className) },
      hastNodesToReact(node.children),
    )
  })
}

/**
 * 直接将源码按指定语言高亮为 React 节点，不经过完整 Markdown 解析管线。
 * 语言缺省或未注册时原样返回纯文本。
 */
export function highlightCodeNodes(source: string, language?: string | null): ReactNode {
  const normalized = language?.trim().toLowerCase()
  if (!source || !normalized) return source
  const codeNode: HastElement = {
    type: 'element',
    tagName: 'code',
    properties: { className: [`language-${normalized}`] },
    children: [{ type: 'text', value: source }],
  }
  const tree: HastRoot = {
    type: 'root',
    children: [{ type: 'element', tagName: 'pre', properties: {}, children: [codeNode] }],
  }
  ;(highlightTransformer as unknown as (root: HastRoot, file: typeof SILENT_VFILE) => void)(
    tree,
    SILENT_VFILE,
  )
  return hastNodesToReact(codeNode.children)
}
