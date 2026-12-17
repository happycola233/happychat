import type { GeminiModelKind } from '@shared/types/domain'
import { SegmentedControl } from '../../components/ui/SegmentedControl'

export function GeminiApiPicker({
  value,
  onChange,
}: {
  value: GeminiModelKind
  onChange: (kind: GeminiModelKind) => void
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
      <span className="text-sm font-medium text-neutral-700 dark:text-neutral-300">
        Gemini 接口
      </span>
      <SegmentedControl<GeminiModelKind>
        label="Gemini 接口"
        value={value}
        onChange={onChange}
        options={[
          { value: 'gemini', label: 'Interactions' },
          { value: 'gemini_generate_content', label: 'generateContent' },
        ]}
      />
    </div>
  )
}
