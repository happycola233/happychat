import type { PluggableList } from 'unified'
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly'
import remarkCjkFriendlyGfmStrikethrough from 'remark-cjk-friendly-gfm-strikethrough/parseOnly'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkFlexibleMarkers from 'remark-flexible-markers'

/**
 * 删除线只认 `~~`：GFM 默认单个 `~` 也算删除线，「15~20℃，明天 18~25℃」这类范围写法会被配成一对。
 * CJK 删除线扩展会替换 GFM 的删除线解析，两处须同时关闭。服务端 HTML 导出使用同一选项。
 */
const STRIKETHROUGH_OPTIONS = { singleTilde: false }

/** Markdown 渲染与流式分块共用的语法配置：两边必须一致，切出的块边界才与整篇解析相同。 */
export const MARKDOWN_REMARK_PLUGINS: PluggableList = [
  [remarkGfm, STRIKETHROUGH_OPTIONS],
  // CommonMark 会把 CJK 句末标点视为 punctuation，导致 `**文字。**文字` 无法闭合。
  // 解析期扩展保留标准 AST，并覆盖同类的强调、粗体与 GFM 删除线；删除线扩展须位于 GFM 之后。
  remarkCjkFriendly,
  [remarkCjkFriendlyGfmStrikethrough, STRIKETHROUGH_OPTIONS],
  [remarkFlexibleMarkers, { actionForEmptyContent: 'keep' }],
  [remarkMath, { singleDollarTextMath: false }],
]
