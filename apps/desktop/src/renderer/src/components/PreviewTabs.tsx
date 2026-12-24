import { useCallback, useEffect, useRef, useState } from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import {
  mediaUrlForAttachment,
  mediaUrlForGenerated,
  mediaUrlForProject,
  type AttachmentPreview,
  type FileMedia,
  type FilePreview,
} from '@nioma/protocol'
import {
  activePreviewIdAtom,
  previewTabsAtom,
  type PreviewTab,
} from '../atoms/preview-atoms'
import { subscribeAgentEvents } from '../lib/agent-events'
import { detectLanguage } from '../lib/syntax-highlight'
import { CodeBlock, MarkdownPreview } from './FilePreview'
import { subscribeAttachmentsChanged } from '../lib/attachments'
import { formatIpcError } from '../lib/ipc-error'
import { centerTabInStrip } from '../lib/tab-strip'
import { openPreviewTabWithSystem, revealPreviewTabInFileManager } from '../lib/preview-actions'
import { Tooltip, notify } from '../ui'

/* ------------------------------------------------------------------ */
/* 标签条：固定 Tab 之后追加的、可关闭的预览标签                        */
/* ------------------------------------------------------------------ */

export function PreviewTabStrip({
  tabs,
  activeId,
  onActivate,
  onClose,
  stripRef,
}: {
  tabs: PreviewTab[]
  activeId: string | null
  onActivate: (id: string) => void
  onClose: (id: string) => void
  /** 标签条滚动容器（固定 Tab 与预览标签共用）。 */
  stripRef?: React.RefObject<HTMLElement | null>
}): React.JSX.Element {
  const activeRef = useRef<HTMLDivElement | null>(null)

  // 标签多了以后条会横向滚动：激活项要滚到条的水平中间，否则切换后
  // 标签贴在边缘，看不出当前在整条里的位置。
  useEffect(() => {
    centerTabInStrip(stripRef?.current, activeRef.current)
  }, [activeId, stripRef])

  return (
    <>
      {tabs.map((tab) => (
        <div
          key={tab.id}
          ref={activeId === tab.id ? activeRef : undefined}
          role="tab"
          aria-selected={activeId === tab.id}
          tabIndex={0}
          data-preview-kind={tab.kind}
          className={`side-preview-tab${activeId === tab.id ? ' active' : ''}`}
          title={tab.label}
          onClick={(event) => {
            // 点击已激活的标签不会触发上面的 effect，这里也要把它带回中间。
            centerTabInStrip(stripRef?.current, event.currentTarget)
            onActivate(tab.id)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              onActivate(tab.id)
            } else if (event.key === 'Delete' || event.key === 'Backspace') {
              event.preventDefault()
              onClose(tab.id)
            }
          }}
          onAuxClick={(event) => {
            // 与浏览器一致：中键关闭。
            if (event.button === 1) {
              event.preventDefault()
              onClose(tab.id)
            }
          }}
        >
          <span className="side-preview-tab-label">{tab.title}</span>
          <button
            type="button"
            className="side-preview-close"
            aria-label={`关闭预览：${tab.title}`}
            title="关闭预览"
            onClick={(event) => {
              event.stopPropagation()
              onClose(tab.id)
            }}
          >
            ×
          </button>
        </div>
      ))}
    </>
  )
}

/* ------------------------------------------------------------------ */
/* 预览正文：按来源读取项目文件、会话附件或生成文件                     */
/* ------------------------------------------------------------------ */

type PreviewContent = FilePreview | AttachmentPreview

type LoadState =
  | { status: 'loading' }
  | { status: 'ready'; content: PreviewContent }
  | { status: 'error'; message: string }

async function readPreview(tab: PreviewTab): Promise<PreviewContent> {
  if (tab.kind === 'attachment') {
    if (!tab.sessionId || !tab.attachmentId) throw new Error('附件信息不完整')
    return window.nioma.attachments.preview(tab.sessionId, tab.attachmentId)
  }
  if (tab.kind === 'reference') {
    if (!tab.sessionId || !tab.referenceId) throw new Error('引用信息不完整')
    return window.nioma.references.preview(tab.sessionId, tab.referenceId, tab.path ?? '')
  }
  if (tab.kind === 'generated') {
    if (!tab.sessionId || !tab.path) throw new Error('文件信息不完整')
    return window.nioma.attachments.readGenerated(tab.sessionId, tab.path)
  }
  if (tab.kind === 'workspace') {
    if (!tab.sessionId || !tab.path) throw new Error('文件信息不完整')
    const file = await window.nioma.session.readWorkspaceFile(tab.sessionId, tab.path)
    if (!file) throw new Error('文件不存在或不可读')
    return { path: tab.path, content: file.text, truncated: false, binary: false }
  }
  if (!tab.projectId || !tab.path) throw new Error('文件信息不完整')
  return window.nioma.files.read(tab.projectId, tab.path)
}

/** 目标是否还能读出来；用于撤销改动后清理已经消失的标签。 */
export async function previewTargetExists(tab: PreviewTab): Promise<boolean> {
  try {
    await readPreview(tab)
    return true
  } catch {
    return false
  }
}

function isFilePreview(tab: PreviewTab, content: PreviewContent): content is FilePreview {
  return tab.kind !== 'attachment'
}

/**
 * 图片/视频/音频预览。
 *
 * 媒体由 `nioma-media://` 协议流式提供（不是 IPC 内联的 base64）：视频需要
 * Range 请求才能拖动进度条，几十 MB 的 base64 也会把渲染层卡住。
 */
function mediaUrlForTab(tab: PreviewTab): string | null {
  if (tab.kind === 'project') {
    return tab.projectId && tab.path ? mediaUrlForProject(tab.projectId, tab.path) : null
  }
  if (tab.kind === 'generated') {
    return tab.sessionId && tab.path ? mediaUrlForGenerated(tab.sessionId, tab.path) : null
  }
  return tab.sessionId && tab.attachmentId
    ? mediaUrlForAttachment(tab.sessionId, tab.attachmentId)
    : null
}

function MediaPreview({
  media,
  url,
  name,
}: {
  media: FileMedia
  url: string
  name: string
}): React.JSX.Element {
  const [failed, setFailed] = useState(false)
  // 图片原始尺寸：小图（图标、1px 占位图）靠这行说明才看得出加载成功。
  const [size, setSize] = useState<{ width: number; height: number } | null>(null)

  if (failed) {
    return (
      <div className="media-preview-failed">
        <p className="preview-pane-missing-title">无法预览这个文件</p>
        <p className="muted">
          格式可能不受支持（{media.mimeType}），或文件已被删除。可用系统播放器打开原文件。
        </p>
      </div>
    )
  }

  const onError = (): void => setFailed(true)

  if (media.kind === 'image') {
    return (
      <div className="media-preview image">
        {/* 棋盘格底：透明 PNG 与小尺寸图也能看清边界，而不是看起来一片空白。 */}
        <div className="media-stage">
          <img
            src={url}
            alt={name}
            onError={onError}
            onLoad={(event) =>
              setSize({
                width: event.currentTarget.naturalWidth,
                height: event.currentTarget.naturalHeight,
              })
            }
          />
        </div>
        <p className="media-caption">
          {size ? `${size.width} × ${size.height}` : '加载中…'}
          <span className="muted"> · {media.mimeType}</span>
        </p>
      </div>
    )
  }

  if (media.kind === 'video') {
    return (
      <div className="media-preview video">
        <video src={url} controls playsInline preload="metadata" onError={onError} />
      </div>
    )
  }

  return (
    <div className="media-preview audio">
      <audio src={url} controls preload="metadata" onError={onError} />
    </div>
  )
}

/**
 * 只有 .html/.htm 能进页面预览。
 *
 * 不用 `detectLanguage`：它把 .xml/.svg/.vue/.svelte 也归成 html 词法，
 * 那些文件按页面渲染会得到一片空白，源码视图反而才是有用的。
 */
function isHtmlPage(path: string | undefined): boolean {
  return path !== undefined && /\.html?$/i.test(path)
}

type PageState =
  | { status: 'loading' }
  | { status: 'ready'; url: string }
  | { status: 'error'; message: string }

/**
 * HTML 页面预览。
 *
 * 页面由 `nioma-page://` 协议提供（主进程把文件所在目录换成一次性 token），
 * 所以相对 CSS/JS 能正常解析，而不是把它当字符串塞进 srcDoc。
 *
 * iframe 是 sandbox 的：里面的脚本与主页不同源，拿不到 `window.nioma`，
 * 也拿不到父窗口 DOM；保留 `allow-same-origin` 只为让页面内的相对请求
 * （fetch 同目录 JSON、读 localStorage）仍可用，这是本地页面最常见的依赖。
 */
function HtmlPageFrame({
  tab,
  reloadAt,
}: {
  tab: PreviewTab
  reloadAt: number
}): React.JSX.Element {
  const [state, setState] = useState<PageState>({ status: 'loading' })

  useEffect(() => {
    let cancelled = false
    // 每次切换文件、点「重读」都重新取地址：token 一次性且 1 小时过期，
    // 沿用旧 URL 会在过期后变成 404。
    setState({ status: 'loading' })
    const request =
      tab.kind === 'project' && tab.projectId && tab.path
        ? window.nioma.files.pageUrl(tab.projectId, tab.path)
        : tab.kind === 'generated' && tab.sessionId && tab.path
          ? window.nioma.attachments.pageUrl(tab.sessionId, tab.path)
          : Promise.reject(new Error('缺少页面路径'))
    request
      .then((url) => {
        if (!cancelled) setState({ status: 'ready', url })
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setState({ status: 'error', message: formatIpcError(cause, '无法生成预览地址') })
        }
      })
    return () => {
      cancelled = true
    }
  }, [tab, reloadAt])

  if (state.status === 'error') {
    return (
      <div className="preview-pane-missing">
        <p className="preview-pane-missing-title">页面打不开</p>
        <p className="muted">{state.message}</p>
      </div>
    )
  }
  if (state.status === 'loading') return <p className="muted file-hint">准备页面…</p>

  return (
    <iframe
      // 换地址时重建：只改 src 不一定会重新加载，也不该把上一版页面的滚动位置带过来。
      key={state.url}
      className="preview-page-frame"
      title={tab.label}
      src={state.url}
      sandbox="allow-scripts allow-same-origin allow-forms allow-modals"
      referrerPolicy="no-referrer"
    />
  )
}

export function PreviewPane({
  tab,
  onClose,
}: {
  tab: PreviewTab
  onClose: () => void
}): React.JSX.Element {
  const [state, setState] = useState<LoadState>({ status: 'loading' })
  const [reloadAt, setReloadAt] = useState(0)
  // 页面视图只在用户主动切过去时才加载：大多数时候点开 .html 是为了读源码。
  const [pageView, setPageView] = useState(false)

  // 文件在磁盘上可能被 Agent 改写或删除：运行结束、附件变化时重读当前预览，
  // 这样编辑器里看到的始终是最新内容，而不是点开那一刻的快照。
  useEffect(() => {
    const unsubscribeEvents = subscribeAgentEvents((event) => {
      if (event.type === 'run.finished') setReloadAt(Date.now())
    })
    const unsubscribeAttachments = subscribeAttachmentsChanged(null, () => {
      setReloadAt(Date.now())
    })
    return () => {
      unsubscribeEvents()
      unsubscribeAttachments()
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    // 后台重读（Agent 改动、附件变化）时保留当前内容，避免正文闪烁与滚回顶部。
    setState((previous) => (previous.status === 'ready' ? previous : { status: 'loading' }))
    void readPreview(tab)
      .then((content) => {
        if (!cancelled) setState({ status: 'ready', content })
      })
      .catch((cause) => {
        if (!cancelled) setState({ status: 'error', message: formatIpcError(cause, '读取失败') })
      })
    return () => {
      cancelled = true
    }
  }, [tab, reloadAt])

  // 把预览目标交给系统：与改动行共用同一套按来源分流的 IPC（lib/preview-actions）。

  // 复制当前加载的文本内容；图片/二进制没有可复制的正文，菜单项禁用并说明。
  function loadedText(): string | null {
    if (state.status !== 'ready') return null
    const content = state.content
    if (isFilePreview(tab, content)) {
      return content.binary || content.media ? null : content.content
    }
    return typeof content.text === 'string' ? content.text : null
  }

  async function copyContent(): Promise<void> {
    const text = loadedText()
    if (!text) return
    try {
      await window.nioma.clipboard.write(text)
      notify.success({ title: '已复制内容' })
    } catch (cause) {
      notify.error({ title: '复制失败', description: formatIpcError(cause) })
    }
  }

  const canOpenWithSystem =
    (tab.kind === 'project' && Boolean(tab.projectId && tab.path)) ||
    (tab.kind === 'generated' && Boolean(tab.sessionId && tab.path)) ||
    (tab.kind === 'attachment' && Boolean(tab.sessionId && tab.attachmentId))
  const copyText = loadedText()
  // 页面预览只对项目文件与生成文件开放：附件是上传的副本，没有可供相对路径解析的目录。
  const htmlPage =
    (tab.kind === 'project' || tab.kind === 'generated') && isHtmlPage(tab.path)

  return (
    <section className="preview-pane" data-kind={tab.kind}>
      <header className="file-preview-header" title={tab.label}>
        <span className="preview-pane-label">{tab.label}</span>
        <span className="preview-pane-actions">
          {canOpenWithSystem ? (
            <Tooltip label="用系统默认程序打开这个文件">
              <button
                type="button"
                className="ghost preview-pane-action"
                onClick={() => void openPreviewTabWithSystem(tab)}
              >
                系统打开
              </button>
            </Tooltip>
          ) : null}
          <Tooltip label="在系统文件管理器里定位这个文件">
            <button
              type="button"
              className="ghost preview-pane-action"
              onClick={() => void revealPreviewTabInFileManager(tab)}
            >
              定位
            </button>
          </Tooltip>
          <Tooltip
            label={
              copyText
                ? '复制这个文件的全部文本内容'
                : state.status === 'ready'
                  ? '该文件没有可复制的文本内容'
                  : '内容还没加载完成'
            }
          >
            <button
              type="button"
              className="ghost preview-pane-action"
              disabled={!copyText}
              onClick={() => void copyContent()}
            >
              复制
            </button>
          </Tooltip>
          <button
            type="button"
            className="ghost preview-pane-action"
            onClick={() => setReloadAt(Date.now())}
          >
            重读
          </button>
          <button type="button" className="ghost preview-pane-action" onClick={onClose}>
            关闭
          </button>
        </span>
      </header>

      {state.status === 'loading' ? (
        <p className="muted file-hint">读取中…</p>
      ) : state.status === 'error' ? (
        <div className="preview-pane-missing">
          <p className="preview-pane-missing-title">{state.message}</p>
          <p className="muted">
            文件可能已被删除，或对应的上传附件、Agent 改动已经被撤销。关闭这个标签即可。
          </p>
        </div>
      ) : isFilePreview(tab, state.content) ? (
        <>
          {state.content.media ? (
            (() => {
              const url = mediaUrlForTab(tab)
              return url ? (
                <MediaPreview
                  key={url}
                  media={state.content.media}
                  url={url}
                  name={tab.title}
                />
              ) : (
                <p className="muted file-hint">无法定位该文件的媒体地址。</p>
              )
            })()
          ) : state.content.binary ? (
            <p className="muted file-hint">二进制文件，暂不预览。</p>
          ) : htmlPage ? (
            <>
              <div className="pane-view-toggle" role="group" aria-label="HTML 查看方式">
                <button
                  type="button"
                  className={`pane-view-option${pageView ? '' : ' active'}`}
                  aria-pressed={!pageView}
                  onClick={() => setPageView(false)}
                >
                  源码
                </button>
                <button
                  type="button"
                  className={`pane-view-option${pageView ? ' active' : ''}`}
                  aria-pressed={pageView}
                  onClick={() => setPageView(true)}
                >
                  页面
                </button>
              </div>
              {pageView ? (
                <HtmlPageFrame tab={tab} reloadAt={reloadAt} />
              ) : (
                <CodeBlock content={state.content.content} name={tab.path ?? tab.label} />
              )}
            </>
          ) : detectLanguage(tab.path ?? tab.label) === 'markdown' ? (
            <MarkdownPreview content={state.content.content} name={tab.path ?? tab.label} />
          ) : (
            <CodeBlock content={state.content.content} name={tab.path ?? tab.label} />
          )}
          {state.content.truncated ? (
            <p className="muted file-hint">内容过大，仅显示前 1MB。</p>
          ) : null}
        </>
      ) : (
        <>
          {state.content.media ? (
            (() => {
              const url = mediaUrlForTab(tab)
              return url ? (
                <MediaPreview
                  key={url}
                  media={state.content.media}
                  url={url}
                  name={tab.title}
                />
              ) : (
                <p className="muted file-hint">无法定位该附件的媒体地址。</p>
              )
            })()
          ) : typeof state.content.text === 'string' ? (
            detectLanguage(tab.label) === 'markdown' ? (
              <MarkdownPreview content={state.content.text} name={tab.label} />
            ) : (
              <CodeBlock content={state.content.text} name={tab.label} />
            )
          ) : (
            <p className="muted file-hint">该文件不可内联预览，Agent 可通过受控路径读取。</p>
          )}
          {state.content.truncated ? (
            <p className="muted file-hint">内容过大，仅显示前 64KB。</p>
          ) : null}
        </>
      )}
    </section>
  )
}

/* ------------------------------------------------------------------ */
/* 失效重校验：撤销改动后立刻收掉已经读不到的标签                       */
/* ------------------------------------------------------------------ */

export function useRevalidatePreviews(): () => Promise<void> {
  const tabs = useAtomValue(previewTabsAtom)
  const setTabs = useSetAtom(previewTabsAtom)
  const setActiveId = useSetAtom(activePreviewIdAtom)

  return useCallback(async () => {
    // 附件失效由 remove/list 路径负责；引用失效由会话引用列表的刷新负责。
    // 这里只重校验磁盘上的项目文件与生成文件，避免多读大附件与大引用。
    const targets = tabs.filter(
      (tab) => tab.kind === 'project' || tab.kind === 'generated' || tab.kind === 'workspace',
    )
    if (targets.length === 0) return
    const alive = await Promise.all(targets.map((tab) => previewTargetExists(tab)))
    const dead = new Set(targets.filter((_, index) => !alive[index]).map((tab) => tab.id))
    if (dead.size === 0) return
    const remaining = tabs.filter((tab) => !dead.has(tab.id))
    setTabs(remaining)
    setActiveId((current) =>
      current && remaining.some((tab) => tab.id === current)
        ? current
        : (remaining.at(-1)?.id ?? null),
    )
  }, [tabs, setTabs, setActiveId])
}
