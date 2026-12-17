import { useMemo } from 'react'
import { isGoogleSearchLink } from '@shared/util/url'
import type { LiveProcessStep } from '../sse/eventReducer'
// Google 官方渐变 G，随站点打包，避免额外的第三方请求。
// https://www.gstatic.com/marketing-cms/assets/images/33/52/d31eb4894f69969b24d075e0d33c/favicon.png=s64
import googleLogo from './google-g.png'

function collectSuggestions(steps: LiveProcessStep[]) {
  const links = new Map<string, string>()
  for (const step of steps) {
    if (step.kind !== 'search') continue
    for (const html of step.action?.googleSearchSuggestions ?? []) {
      // 新旧消息都可能带整套样式和图标。只从未挂载的模板读取链接和文字，不把上游节点插入页面。
      const template = document.createElement('template')
      template.innerHTML = html
      for (const anchor of template.content.querySelectorAll('a[href]')) {
        const href = anchor.getAttribute('href')
        const label = anchor.textContent.trim()
        if (href && label && !links.has(href) && isGoogleSearchLink(href)) links.set(href, label)
      }
    }
  }
  return [...links]
}

export function GoogleSearchSuggestions({ steps }: { steps: LiveProcessStep[] }) {
  const suggestions = useMemo(() => collectSuggestions(steps), [steps])
  if (!suggestions.length) return null
  return (
    <div role="group" aria-label="Google 搜索建议" className="flex w-full min-w-0 gap-3 py-1">
      <img src={googleLogo} alt="Google" className="mt-1.5 size-5 shrink-0" />
      <div className="flex min-w-0 flex-wrap gap-2">
        {suggestions.map(([href, label]) => (
          <a
            key={href}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="max-w-full rounded-2xl border border-neutral-300 px-3.5 py-[5px] text-sm leading-5 [overflow-wrap:anywhere] text-neutral-600 transition-colors hover:border-neutral-500 hover:text-neutral-950 focus-visible:outline-2 focus-visible:outline-offset-2 dark:border-neutral-600 dark:text-neutral-300 dark:hover:border-neutral-400 dark:hover:text-white"
          >
            {label}
          </a>
        ))}
      </div>
    </div>
  )
}
