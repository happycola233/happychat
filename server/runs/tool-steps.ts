import type { CodeExecution, ProcessStep, SearchAction } from '@shared/types/domain'
import type { ToolStepEffect } from '../provider/tool-step-effects'
import type { RunAttemptRuntime } from './execute-run'

type SearchStep = Extract<ProcessStep, { kind: 'search' }>
type CodeStep = Extract<ProcessStep, { kind: 'code' }>
type Tracked<Step> = { step: Step; outputIndex: number }

/** 三种协议共用代码快照事件，只有执行结束才把过程行标为完成。 */
export function emitCodeItem(
  persistEmit: RunAttemptRuntime['persistEmit'],
  call: { id: string; outputIndex: number | null; execution: CodeExecution; done: boolean },
  observedAt?: Date,
): void {
  const { id, outputIndex, execution, done } = call
  const status = done ? 'completed' : 'in_progress'
  persistEmit(
    done ? 'response.output_item.done' : 'response.output_item.added',
    { output_index: outputIndex, item: { type: 'code_execution_call', id, status, execution } },
    observedAt,
  )
}

/**
 * 原生协议（Anthropic / Gemini）服务端工具在过程轨中的生命周期：搜索、读取网页与代码执行
 * 按真实发生顺序写入 processSteps，并以 Responses 形状的 output_item 事件实时下发。
 */
export class ToolStepTracker {
  private readonly searchSteps = new Map<string, Tracked<SearchStep>>()
  private readonly codeSteps = new Map<string, Tracked<CodeStep>>()
  private nextOutputIndex = 0

  constructor(
    private readonly processSteps: ProcessStep[],
    private readonly persistEmit: RunAttemptRuntime['persistEmit'],
  ) {}

  apply(effect: ToolStepEffect): void {
    switch (effect.type) {
      case 'search_start':
      case 'search_update': {
        const entry = this.searchSteps.get(effect.id)
        if (entry) {
          entry.step.action = effect.action
          this.emitSearchItem('response.output_item.added', effect.id, entry, 'in_progress')
          return
        }
        const created = this.track(this.searchSteps, effect.id, {
          kind: 'search',
          action: effect.action,
        })
        this.emitSearchItem('response.output_item.added', effect.id, created, 'in_progress')
        this.persistEmit('response.web_search_call.in_progress', { item_id: effect.id })
        this.persistEmit('response.web_search_call.searching', { item_id: effect.id })
        return
      }
      case 'search_done': {
        const entry =
          this.searchSteps.get(effect.id) ??
          this.track(this.searchSteps, effect.id, { kind: 'search', action: effect.fallback })
        entry.step.action = { ...entry.step.action, ...effect.patch }
        this.emitSearchItem('response.output_item.done', effect.id, entry, 'completed')
        this.persistEmit('response.web_search_call.completed', {
          item_id: effect.id,
          ...(entry.step.action.error ? { error: entry.step.action.error } : {}),
        })
        return
      }
      case 'search_metadata': {
        // generateContent 的引用来源可能在回答末尾才到达。随 run.done 一并下发，
        // 已经完成的搜索不再触发一次开始或结束事件。
        const { step } = this.searchSteps.get(effect.id)!
        step.action = { ...step.action, ...effect.patch }
        return
      }
      case 'code_start':
      case 'code_update':
      case 'code_done': {
        const entry =
          this.codeSteps.get(effect.id) ??
          this.track(this.codeSteps, effect.id, { kind: 'code', execution: { code: '' } })
        const done = effect.type === 'code_done'
        const patch = done ? effect.patch : effect.execution
        entry.step.execution = { ...entry.step.execution, ...patch }
        emitCodeItem(this.persistEmit, {
          id: effect.id,
          outputIndex: entry.outputIndex,
          execution: entry.step.execution,
          done,
        })
        return
      }
    }
  }

  /** 过程轨会补插进展说明，图片只按代码调用的出现顺序关联。 */
  codeIndex(callId: string): number {
    return [...this.codeSteps.keys()].indexOf(callId)
  }

  /** 网页抓取的引用只给出文档标题，按本轮读取过的页面标题还原网址。 */
  fetchedPageUrl(title: string): string | undefined {
    for (const { step } of this.searchSteps.values()) {
      if (step.action.type !== 'open_page') continue
      const source = step.action.sources?.find((page) => page.title === title)
      if (source) return source.url
    }
    return undefined
  }

  private track<Step extends ProcessStep>(
    registry: Map<string, Tracked<Step>>,
    id: string,
    step: Step,
  ): Tracked<Step> {
    const entry = { step, outputIndex: this.nextOutputIndex++ }
    registry.set(id, entry)
    this.processSteps.push(step)
    return entry
  }

  private emitSearchItem(
    type: string,
    id: string,
    entry: Tracked<SearchStep>,
    status: 'in_progress' | 'completed',
  ): void {
    const action: SearchAction = entry.step.action
    // 进行中的搜索还没有查询词时不下发动作，界面以骨架表达「正在检索」。
    const pendingBareSearch =
      status === 'in_progress' && action.type === 'search' && !action.queries?.length
    this.persistEmit(type, {
      output_index: entry.outputIndex,
      item: { type: 'web_search_call', id, status, ...(pendingBareSearch ? {} : { action }) },
    })
  }
}
