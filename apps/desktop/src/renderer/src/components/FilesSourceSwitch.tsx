import type { FilesSourceView } from '../atoms/ui-atoms'

/**
 * 文件面板顶部的来源切换：项目文件 / 对话文件。
 *
 * 两个来源不再纵向堆叠（侧栏一窄就被压扁、整列出滚动条），而是同一时间
 * 只显示一块，占满面板高度；这个开关负责在两者之间切换。
 */
export function FilesSourceSwitch({
  value,
  onChange,
}: {
  value: FilesSourceView
  onChange: (next: FilesSourceView) => void
}): React.JSX.Element {
  const activeIndex = value === 'conversation' ? 1 : 0
  return (
    <div
      className="files-source-switch"
      role="tablist"
      aria-label="文件来源"
      style={{ '--files-source-index': activeIndex } as React.CSSProperties}
    >
      {/* 滑块：随选中项平移，切换有过渡动画。 */}
      <span className="files-source-thumb" aria-hidden="true" />
      <button
        type="button"
        role="tab"
        aria-selected={value === 'project'}
        className={value === 'project' ? 'active' : ''}
        onClick={() => onChange('project')}
      >
        项目文件
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={value === 'conversation'}
        className={value === 'conversation' ? 'active' : ''}
        onClick={() => onChange('conversation')}
      >
        对话文件
      </button>
    </div>
  )
}
