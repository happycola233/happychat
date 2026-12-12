import type { LiveProcessStep } from '../sse/eventReducer'
import { useIsDark } from '../lib/useIsDark'
// Google 官方渐变 G，随站点打包，避免额外的第三方请求。
// https://www.gstatic.com/marketing-cms/assets/images/33/52/d31eb4894f69969b24d075e0d33c/favicon.png=s64
import googleLogo from './google-g.png'

const HEAD = `<!doctype html>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
<style>body{margin:0}</style>`

function SearchWidget({ html }: { html: string }) {
  const scheme = useIsDark() ? 'dark' : 'light'
  // srcdoc 内的媒体查询可能跟随操作系统，用户手动切换主题时选用组件自带的对应配色。
  const themedHtml = html.replace(
    /@media\s*\(prefers-color-scheme:\s*(dark|light)\)/gi,
    (_, mode: string) => (mode.toLowerCase() === scheme ? '@media all' : '@media not all'),
  )
  // 官方组件自带图标。只在网关返回纯文字建议时，在组件外补上本地图标。
  const hasIcon = /<(?:svg|img)\b/i.test(html)
  const layout = hasIcon
    ? ''
    : '<style>body{min-height:100vh;display:grid;align-content:center}</style>'
  return (
    <div className="flex w-full items-center gap-3">
      {!hasIcon && <img src={googleLogo} alt="Google" className="h-5 w-5 shrink-0" />}
      <iframe
        title="Google 搜索建议"
        sandbox="allow-popups allow-popups-to-escape-sandbox"
        referrerPolicy="no-referrer"
        srcDoc={HEAD + `<meta name="color-scheme" content="${scheme}">` + layout + themedHtml}
        className="block h-[76px] min-w-0 flex-1 border-0 [color-scheme:light] dark:[color-scheme:dark]"
      />
    </div>
  )
}

/** 保留 Google 返回的样式和直达链接。沙箱没有脚本、同源或顶层导航权限。 */
export function GoogleSearchSuggestions({ steps }: { steps: LiveProcessStep[] }) {
  const widgets = new Set(
    steps.flatMap((step) =>
      step.kind === 'search' ? (step.action?.googleSearchSuggestions ?? []) : [],
    ),
  )
  if (!widgets.size) return null
  return (
    <div className="w-full min-w-0 space-y-1">
      {[...widgets].map((html) => (
        <SearchWidget key={html} html={html} />
      ))}
    </div>
  )
}
