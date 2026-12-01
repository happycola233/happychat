import { useCallback, useState } from 'react'
import { clsx } from 'clsx'
import type { SiteProfileDTO } from '@shared/types/api'

/**
 * 网站图标；还没取到或网站没有可用图标时，显示主机名首字母。
 * 图标经服务端缓存同源提供，不直接请求第三方网站。
 * 首字母始终垫在底下，图标加载完成后淡入覆盖，不会从字母突变成图标。
 */
export function SiteIcon({
  host,
  profile,
  className,
}: {
  host: string
  profile: SiteProfileDTO | undefined
  className?: string
}) {
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null)
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  const iconUrl = profile?.iconUrl && profile.iconUrl !== failedUrl ? profile.iconUrl : null
  const loaded = iconUrl !== null && loadedUrl === iconUrl
  // 浏览器缓存里已有的图标在挂载时就已加载完成，直接显示，不再播放淡入。
  const markCachedIcon = useCallback((image: HTMLImageElement | null) => {
    if (image?.complete && image.naturalWidth > 0) setLoadedUrl(image.getAttribute('src'))
  }, [])

  return (
    <span
      aria-hidden="true"
      className={clsx('relative inline-block shrink-0 overflow-hidden rounded-full', className)}
    >
      {/* SVG 文字按字形中心排版，不受各字体行高与基线差异影响，字母在圆内居中。 */}
      <svg
        viewBox="0 0 20 20"
        className={clsx(
          'absolute inset-0 h-full w-full bg-neutral-200 text-neutral-600 transition-opacity duration-200 dark:bg-neutral-600 dark:text-neutral-100',
          loaded && 'opacity-0',
        )}
      >
        <text
          x="10"
          y="10"
          dy="0.35em"
          textAnchor="middle"
          fontSize="11"
          fontWeight="600"
          fill="currentColor"
        >
          {host.charAt(0).toUpperCase()}
        </text>
      </svg>
      {iconUrl && (
        <img
          ref={markCachedIcon}
          src={iconUrl}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          onLoad={() => setLoadedUrl(iconUrl)}
          onError={() => setFailedUrl(iconUrl)}
          // 透明图标在深色底上可能看不清，统一垫一层白底。
          className={clsx(
            'absolute inset-0 h-full w-full bg-white object-contain transition-opacity duration-200',
            loaded ? 'opacity-100' : 'opacity-0',
          )}
        />
      )}
      {/* 细描边单独一层，图标与字母共用同一个圆形轮廓。 */}
      <span className="pointer-events-none absolute inset-0 rounded-full ring-1 ring-black/5 ring-inset dark:ring-white/10" />
    </span>
  )
}
