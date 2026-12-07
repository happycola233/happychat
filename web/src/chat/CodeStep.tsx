import { SquareTerminal } from 'lucide-react'
import { fencedBlock } from '@shared/util/markdownFence'
import type { LiveCodeStep } from '../sse/eventReducer'
import { Markdown } from './Markdown'

/** 过程轨中的一次代码执行：代码与输出复用正文的代码块（高亮、复制、长代码折叠）。 */

export function CodeStepIcon() {
  return <SquareTerminal className="h-3.5 w-3.5" />
}

export function CodeStepContent({ step }: { step: LiveCodeStep }) {
  const { execution } = step
  // 代码随调用参数稍后到达，进行中先以骨架占位。
  if (!execution.code) {
    return step.status === 'running' ? (
      <span className="hc-search-skeleton" role="status" aria-label="正在运行代码">
        <span className="sr-only">正在运行代码</span>
      </span>
    ) : (
      <span className="block text-[13px] leading-6 text-neutral-500 dark:text-neutral-400">
        运行代码
      </span>
    )
  }
  const failure = execution.error
    ? `运行失败（${execution.error}）`
    : execution.failed
      ? '运行失败'
      : null
  return (
    <div className="min-w-0">
      <Markdown text={fencedBlock(execution.code, execution.language)} variant="reasoning" />
      {failure && (
        <span className="block text-[13px] leading-6 text-red-500 dark:text-red-400">
          {failure}
        </span>
      )}
      {execution.output && (
        <>
          <span className="block text-[13px] leading-6 text-neutral-500 dark:text-neutral-400">
            输出
          </span>
          <Markdown text={fencedBlock(execution.output)} variant="reasoning" />
        </>
      )}
    </div>
  )
}
