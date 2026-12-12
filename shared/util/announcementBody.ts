import type { Nodes, Root } from 'hast'
import rehypeRaw from 'rehype-raw'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import remarkRehype from 'remark-rehype'
import { unified } from 'unified'

const bodyParser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkRehype, { allowDangerousHtml: true })
  .use(rehypeRaw)

/** 摘要和图片引用共用解析器，Markdown 图片和编辑器写入的 HTML 图片都解析为 img 节点。 */
export function parseAnnouncementBody(body: string): Root {
  return bodyParser.runSync(bodyParser.parse(body))
}

function previewText(node: Nodes): string {
  if (node.type === 'text') return node.value
  if (node.type === 'root') return node.children.map(previewText).join(' ')
  if (node.type !== 'element') return ''
  if (['img', 'br', 'pre', 'script', 'style'].includes(node.tagName)) return ' '
  return node.children.map(previewText).join(node.tagName === 'tr' ? ' ' : '')
}

export function announcementPreview(body: string): string {
  return previewText(parseAnnouncementBody(body)).replace(/\s+/g, ' ').trim()
}
