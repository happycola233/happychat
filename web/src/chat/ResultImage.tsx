import { Download, Maximize2 } from 'lucide-react'
import { clsx } from 'clsx'
import { ImagePreviewTrigger } from './ImagePreview'

/** 代码运行的中间图和回答插图共用预览器，均按原始比例显示。 */
export function ResultImage({ src, compact = false }: { src: string; compact?: boolean }) {
  const alt = compact ? '代码执行结果图' : '回答中的图片'
  return (
    <figure className="group/result relative my-2 w-fit max-w-full overflow-hidden rounded-xl border border-neutral-200/80 bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900">
      <ImagePreviewTrigger src={src} alt={alt} className="block max-w-full rounded-xl">
        <img
          src={src}
          alt={alt}
          className={clsx(
            'block h-auto max-w-full object-contain',
            compact ? 'max-h-60' : 'max-h-[min(65vh,36rem)]',
          )}
        />
        <span className="absolute bottom-2 left-2 flex items-center gap-1 rounded-full bg-black/60 px-2 py-1 text-xs text-white opacity-0 backdrop-blur transition-opacity group-focus-within/result:opacity-100 group-hover/result:opacity-100">
          <Maximize2 className="h-3 w-3" /> 放大查看
        </span>
      </ImagePreviewTrigger>
      <a
        href={src}
        download
        aria-label="下载原图"
        title="下载原图"
        className="absolute right-2 top-2 inline-flex h-8 w-8 items-center justify-center rounded-full bg-black/55 text-white backdrop-blur transition hover:bg-black/75 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-500 [@media(hover:hover)]:opacity-0 group-focus-within/result:opacity-100 group-hover/result:opacity-100"
      >
        <Download className="h-4 w-4" />
      </a>
    </figure>
  )
}
