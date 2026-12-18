import { useEffect, useRef, useState } from 'react'
import type { SkillDetail, SkillSource } from '@nioma/protocol'
import { Drawer, notify } from '../ui'
import { formatIpcError } from '../lib/ipc-error'
import { detectLanguage } from '../lib/syntax-highlight'
import { CodeBlock, MarkdownPreview } from './FilePreview'

const SOURCE_LABEL: Record<SkillSource, string> = {
  builtin: '内置',
  user: '用户',
  'project-legacy': '项目遗留',
  plugin: '插件',
}

function formatLastUsed(at: number): string {
  const date = new Date(at)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function formatBytes(size: number): string {
  return size >= 1024 ? `${(size / 1024).toFixed(1)} KB` : `${size} B`
}

/** 详情元信息行（label/value 布局）。 */
function DetailRow({
  label,
  value,
  mono,
}: {
  label: string
  value: string
  mono?: boolean
}): React.JSX.Element {
  return (
    <div className="skill-detail-row">
      <span className="skill-detail-label">{label}</span>
      <span className={`skill-detail-value${mono ? ' mono' : ''}`}>{value}</span>
    </div>
  )
}

export interface SkillDetailDrawerProps {
  /** 要展示详情的技能名；null 表示关闭。 */
  name: string | null
  onClose: () => void
}

/**
 * 技能详情右侧抽屉（设置页技能库与对话页项目技能共用）。
 *
 * 只读审计视图：元信息 + 正文（Markdown / 源码对照）+ 资源清单，
 * 资源内容经宿主 mediated 只读读取，与 Agent 运行时同一条链路。
 */
export function SkillDetailDrawer({ name, onClose }: SkillDetailDrawerProps): React.JSX.Element {
  const [detail, setDetail] = useState<{ name: string; data: SkillDetail | null } | null>(null)
  const [detailTab, setDetailTab] = useState<'body' | 'files'>('body')
  const [resourceView, setResourceView] = useState<{ path: string; content: string } | null>(null)
  const [resourceBusy, setResourceBusy] = useState(false)

  // onClose 通常是父组件的内联函数，不进依赖：否则父组件任意一次
  // 重渲染都会把详情拉回加载态并重新请求。
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    // name 为 null = 关闭：立即清空，Drawer 的 open 才能跟着变 false。
    if (!name) {
      setDetail(null)
      setDetailTab('body')
      setResourceView(null)
      return
    }
    setDetail({ name, data: null })
    setDetailTab('body')
    setResourceView(null)
    let cancelled = false
    void window.nioma.skills
      .detail(name)
      .then((data) => {
        if (!cancelled) setDetail((current) => (current?.name === name ? { name, data } : current))
      })
      .catch((cause) => {
        notify.error({ title: '读取详情失败', description: formatIpcError(cause) })
        if (!cancelled) onCloseRef.current()
      })
    return () => {
      cancelled = true
    }
  }, [name])

  /** 资源内容预览：宿主 mediated 只读，与 Agent 运行时同一条读取链路。 */
  async function openResource(path: string): Promise<void> {
    if (!detail || resourceBusy) return
    setResourceBusy(true)
    try {
      const content = await window.nioma.skills.readResource(detail.name, path)
      setResourceView({ path, content })
    } catch (cause) {
      notify.error({ title: '读取资源失败', description: formatIpcError(cause) })
    } finally {
      setResourceBusy(false)
    }
  }

  /**
   * 二进制资源交给系统默认程序：技能里的 xlsx 模板、压缩包这类东西，
   * 在应用里看不了，但用户往往就是想把它打开。
   */
  async function openResourceExternally(path: string): Promise<void> {
    if (!detail || resourceBusy) return
    setResourceBusy(true)
    try {
      const result = await window.nioma.skills.openResource(detail.name, path)
      if (!result.ok) {
        // 系统里没有能打开它的程序：说清楚，别让它看起来像是我们的 bug。
        notify.warn({
          title: '没有可用的打开方式',
          description: result.message || '系统里没有能打开该类型文件的程序。',
        })
      }
    } catch (cause) {
      notify.error({ title: '打开资源失败', description: formatIpcError(cause) })
    } finally {
      setResourceBusy(false)
    }
  }

  return (
    <Drawer
      open={detail !== null}
      onClose={onClose}
      title={detail ? `技能详情：${detail.name}` : '技能详情'}
      description={detail?.data?.info.description || undefined}
      size="min(640px, 92vw)"
      aria-label="技能详情"
    >
      {detail?.data ? (
        <div className="skill-detail">
          <div className="skill-detail-rows">
            <DetailRow label="来源" value={SOURCE_LABEL[detail.data.info.source]} />
            <DetailRow label="全局启用" value={detail.data.info.global ? '是' : '否'} />
            {detail.data.info.category ? (
              <DetailRow label="分类" value={detail.data.info.category} />
            ) : null}
            {detail.data.info.tags && detail.data.info.tags.length > 0 ? (
              <DetailRow label="标签" value={detail.data.info.tags.join('、')} />
            ) : null}
            {detail.data.info.skillVersion ? (
              <DetailRow label="版本" value={detail.data.info.skillVersion} />
            ) : null}
            <DetailRow
              label="使用"
              value={
                detail.data.info.usage
                  ? `${detail.data.info.usage.count} 次 · 最近 ${formatLastUsed(detail.data.info.usage.lastUsed)}`
                  : '未使用'
              }
            />
            <DetailRow label="位置" value={detail.data.info.location} mono />
          </div>

          <div className="skill-detail-tabs" role="group" aria-label="详情视图">
            <button
              type="button"
              className={`md-view-option${detailTab === 'body' ? ' active' : ''}`}
              aria-pressed={detailTab === 'body'}
              onClick={() => setDetailTab('body')}
            >
              说明
            </button>
            <button
              type="button"
              className={`md-view-option${detailTab === 'files' ? ' active' : ''}`}
              aria-pressed={detailTab === 'files'}
              onClick={() => setDetailTab('files')}
            >
              资源文件{detail.data.resources.length > 0 ? `（${detail.data.resources.length}）` : ''}
            </button>
          </div>

          {detailTab === 'body' ? (
            /* 渲染去 frontmatter 的正文；源码视图展示含 frontmatter 的完整原文（审计）。 */
            <MarkdownPreview
              content={detail.data.body}
              sourceContent={detail.data.content}
              name="SKILL.md"
            />
          ) : resourceView ? (
            <div className="skill-resource-view">
              <button type="button" className="ghost" onClick={() => setResourceView(null)}>
                ← 返回资源列表
              </button>
              <div className="skill-resource-path">
                <code>{resourceView.path}</code>
              </div>
              {detectLanguage(resourceView.path) === 'markdown' ? (
                <MarkdownPreview content={resourceView.content} name={resourceView.path} />
              ) : (
                <CodeBlock content={resourceView.content} name={resourceView.path} />
              )}
            </div>
          ) : detail.data.resources.length === 0 ? (
            <p className="muted">无伴随资源。</p>
          ) : (
            <ul className="skill-resource-list">
              {detail.data.resources.map((resource) => (
                <li key={resource.path}>
                  <code>{resource.path}</code>
                  <span className="muted">{formatBytes(resource.size)}</span>
                  {/* 二进制资源不能当文本预览，但系统往往有程序能打开它（xlsx 模板等）。 */}
                  {resource.binary ? (
                    <button
                      type="button"
                      className="ghost"
                      disabled={resourceBusy}
                      onClick={() => void openResourceExternally(resource.path)}
                    >
                      在应用程序中打开
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="ghost"
                      disabled={resourceBusy}
                      onClick={() => void openResource(resource.path)}
                    >
                      查看
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <p className="muted">加载中…</p>
      )}
    </Drawer>
  )
}
