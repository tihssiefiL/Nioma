/* Small stroke icons shared by the component kit. Each is decorative unless a
   caller passes aria-hidden={false}; accessible names live on the control. */

const base = {
  fill: 'none',
  stroke: 'currentColor',
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
} as const

export function ChevronDownIcon({ className }: { className?: string }): React.JSX.Element {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" strokeWidth="2.2" {...base} className={className} aria-hidden="true">
      <path d="m6 9 6 6 6-6" />
    </svg>
  )
}

export function ChevronRightIcon(): React.JSX.Element {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" strokeWidth="2.2" {...base} aria-hidden="true">
      <path d="m9 6 6 6-6 6" />
    </svg>
  )
}

export function CheckIcon({ className }: { className?: string }): React.JSX.Element {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" strokeWidth="3" {...base} className={className} aria-hidden="true">
      <path d="M4.5 12.5 9.5 18 19.5 6.5" />
    </svg>
  )
}

export function MinusIcon(): React.JSX.Element {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" strokeWidth="3" {...base} aria-hidden="true">
      <path d="M5 12h14" />
    </svg>
  )
}

export function CloseIcon({ className }: { className?: string }): React.JSX.Element {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" strokeWidth="2.2" {...base} className={className} aria-hidden="true">
      <path d="m6 6 12 12M18 6 6 18" />
    </svg>
  )
}

export function SearchIcon(): React.JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" strokeWidth="2" {...base} aria-hidden="true">
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.6-3.6" />
    </svg>
  )
}

/** 行尾「更多操作」：竖排三点，比横向省略号更像一个按钮。 */
export function MoreIcon({ className }: { className?: string }): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" strokeWidth="2.4" {...base} className={className} aria-hidden="true">
      <path d="M12 5.5v.1M12 12v.1M12 18.5v.1" />
    </svg>
  )
}

export function InfoIcon({ className }: { className?: string } = {}): React.JSX.Element {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" strokeWidth="2" {...base} className={className} aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5.2" />
      <path d="M12 7.8v.1" />
    </svg>
  )
}

export function SuccessIcon(): React.JSX.Element {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" strokeWidth="2" {...base} aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="m8 12.5 2.7 2.7L16.5 9.5" />
    </svg>
  )
}

export function WarnIcon(): React.JSX.Element {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" strokeWidth="2" {...base} aria-hidden="true">
      <path d="M12 4 2.9 19.5h18.2L12 4Z" />
      <path d="M12 10v4.4" />
      <path d="M12 17.2v.1" />
    </svg>
  )
}

export function ErrorIcon(): React.JSX.Element {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" strokeWidth="2" {...base} aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="m9.2 9.2 5.6 5.6M14.8 9.2l-5.6 5.6" />
    </svg>
  )
}

/** 从列表移除一行：垃圾桶图标。仅表示「不再列在这里」，不代表删磁盘内容。 */
export function TrashIcon({ className }: { className?: string }): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" strokeWidth="1.9" {...base} className={className} aria-hidden="true">
      <path d="M4 6.6h16" />
      <path d="M9.6 6.6V5a1.2 1.2 0 0 1 1.2-1.2h2.4A1.2 1.2 0 0 1 14.4 5v1.6" />
      <path d="M6.6 6.6l.8 12.3A1.6 1.6 0 0 0 9 20.4h6a1.6 1.6 0 0 0 1.6-1.5l.8-12.3" />
      <path d="M10.6 10.4v6M13.4 10.4v6" />
    </svg>
  )
}

/** 归档一行：收纳盒 + 向下的箭头。 */
export function ArchiveIcon({ className }: { className?: string }): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" strokeWidth="1.8" {...base} className={className} aria-hidden="true">
      <path d="M4 5h16v3.2H4z" />
      <path d="M5.6 8.2v9.3A1.5 1.5 0 0 0 7.1 19h9.8a1.5 1.5 0 0 0 1.5-1.5V8.2" />
      <path d="M12 10.8v4.4M9.9 13.1l2.1 2.1 2.1-2.1" />
    </svg>
  )
}

/** 取消归档：同一个收纳盒，箭头朝上。 */
export function UnarchiveIcon({ className }: { className?: string }): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" strokeWidth="1.8" {...base} className={className} aria-hidden="true">
      <path d="M4 5h16v3.2H4z" />
      <path d="M5.6 8.2v9.3A1.5 1.5 0 0 0 7.1 19h9.8a1.5 1.5 0 0 0 1.5-1.5V8.2" />
      <path d="M12 15.2v-4.4M9.9 12.9l2.1-2.1 2.1 2.1" />
    </svg>
  )
}

/** 需求分析：两点微光汇向一张计划卡片，区别于「子会话」的嵌套方框。 */
export function ExpertsIcon({ className }: { className?: string }): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" strokeWidth="1.8" {...base} className={className} aria-hidden="true">
      <path d="M12 3.2l1.5 3.8 3.8 1.5-3.8 1.5L12 13.8l-1.5-3.8L6.7 8.5l3.8-1.5z" />
      <path d="M6 17.5h12" />
      <path d="M8.5 17.5v2.2M15.5 17.5v2.2" />
    </svg>
  )
}

/** 子会话：两个嵌套的方框，表示“在主会话里派生出的独立会话”。 */
export function ChildSessionIcon({ className }: { className?: string }): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" strokeWidth="1.9" {...base} className={className} aria-hidden="true">
      <rect x="4" y="4" width="11" height="11" rx="2" />
      <path d="M11 11h6a3 3 0 0 1 3 3v6h-9z" />
    </svg>
  )
}

/** 重命名：铅笔。悬停行时与归档 / 移除并排。 */
export function PencilIcon({ className }: { className?: string }): React.JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" strokeWidth="1.9" {...base} className={className} aria-hidden="true">
      <path d="M4 20h4.2L19 9.2l-4.2-4.2L4 15.8Z" />
      <path d="m14.8 5 4.2 4.2" />
    </svg>
  )
}

/** 分叉：主干在下、上下两条叉路，用来标记「从另一段对话复制而来」。 */
export function BranchIcon({ className }: { className?: string }): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" strokeWidth="1.9" {...base} className={className} aria-hidden="true">
      <path d="M12 20v-7" />
      <path d="M12 13 6.4 4.8" />
      <path d="M12 13 17.6 4.8" />
    </svg>
  )
}

export function FolderIcon(): React.JSX.Element {  return (
    <svg width="13" height="13" viewBox="0 0 24 24" strokeWidth="1.9" {...base} aria-hidden="true">
      <path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4l1.7 2h9.3A1.5 1.5 0 0 1 21 9.5v8A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5Z" />
    </svg>
  )
}

export function FileIcon(): React.JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" strokeWidth="1.9" {...base} aria-hidden="true">
      <path d="M13.5 3H7a1.5 1.5 0 0 0-1.5 1.5v15A1.5 1.5 0 0 0 7 21h10a1.5 1.5 0 0 0 1.5-1.5V8Z" />
      <path d="M13.5 3v5h5" />
    </svg>
  )
}

/** 星标：实心表示已钉住，描边表示可星标。 */
export function StarIcon({
  filled = false,
  className,
}: {
  filled?: boolean
  className?: string
}): React.JSX.Element {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      strokeWidth="1.7"
      {...base}
      fill={filled ? 'currentColor' : 'none'}
      className={className}
      aria-hidden="true"
    >
      <path d="M12 3.6l2.6 5.4 5.9.9-4.3 4.1 1 5.9-5.2-2.8-5.2 2.8 1-5.9L3.5 9.9l5.9-.9z" />
    </svg>
  )
}

/** 拖动排序手柄：六点竖排，比一整块按钮省宽度。 */
export function GripIcon(): React.JSX.Element {
  return (
    <svg width="10" height="14" viewBox="0 0 10 16" fill="currentColor" aria-hidden="true">
      <circle cx="3" cy="3.4" r="1.15" />
      <circle cx="7" cy="3.4" r="1.15" />
      <circle cx="3" cy="8" r="1.15" />
      <circle cx="7" cy="8" r="1.15" />
      <circle cx="3" cy="12.6" r="1.15" />
      <circle cx="7" cy="12.6" r="1.15" />
    </svg>
  )
}

export function ToolIcon({ name }: { name: string }): React.JSX.Element {
  const tool = name.toLowerCase()
  if (tool === 'grep' || tool === 'search') return <SearchIcon />
  if (tool === 'ls') return <FolderIcon />
  const paths: Record<string, string> = {
    glob: 'M11 19H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2v4 M20 16a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0 M19 19l3 3',
    read: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M8 8h2 M8 12h8 M8 16h6',
    edit: 'M4 16 17 3a2.8 2.8 0 0 1 4 4L8 20l-5 1z M15 5l4 4',
    bash: 'm4 5 7 7-7 7 M13 19h8',
  }
  const key = tool === 'find' ? 'glob' : tool === 'write' ? 'edit' : tool
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" strokeWidth="1.9" {...base} aria-hidden="true">
      <path d={Object.hasOwn(paths, key) ? paths[key] : 'm8 6-6 6 6 6 M16 6l6 6-6 6'} />
    </svg>
  )
}

export function PluginsIcon(): React.JSX.Element {
  return (
    <svg className="plugins-icon"
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 3 3 7.5v9L12 21l9-4.5v-9L12 3Z" />
      <path d="M3 7.5 12 12l9-4.5" />
      <path d="M12 12v9" />
    </svg>
  )
}

export function DownloadIcon(): React.JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" strokeWidth="2" {...base} aria-hidden="true">
      <path className="download-arrow" d="M12 3v12m-5-5 5 5 5-5" />
      <path d="M4 16v4h16v-4" />
    </svg>
  )
}

/** 行尾操作菜单，横线与下箭头共同表示可展开的操作列表。 */
export function ActionMenuIcon(): React.JSX.Element {
  return (
    <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" fill="none"
      stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2 5h10M2 10h7M2 15h7" />
      <path className="action-menu-chevron" d="M12 10l3 3 3-3" />
    </svg>
  )
}
