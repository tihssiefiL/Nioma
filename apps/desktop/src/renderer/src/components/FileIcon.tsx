/**
 * 文件类型图标：项目文件树、对话文件树与改动树共用，三处视觉语言一致。
 *
 * 设计分两层：
 * - kind 决定轮廓（代码用尖括号、样式用井号、JSON 用花括号、表格用网格、
 *   图片用相框、压缩包用纸箱、数据库用圆柱……），先保证「一眼看出是什么类」；
 * - color 只负责族内细分（ts 蓝、scss 粉、svelte 橙），不再靠改颜色硬造差异。
 * 目录保持黄色文件夹，展开时换成开口造型。
 */

/** 图标族：轮廓由它决定。 */
type IconKind =
  | 'code'
  | 'markup'
  | 'style'
  | 'data'
  | 'config'
  | 'shell'
  | 'text'
  | 'doc'
  | 'markdown'
  | 'pdf'
  | 'sheet'
  | 'slides'
  | 'image'
  | 'video'
  | 'audio'
  | 'archive'
  | 'database'
  | 'lock'
  | 'font'
  | 'git'
  | 'docker'
  | 'graphql'
  | 'binary'
  | 'plain'

interface IconSpec {
  kind: IconKind
  color: string
}

const DEFAULT_ICON: IconSpec = { kind: 'plain', color: '#6b7280' }

/** 页形轮廓：只有文档类族（text/doc/pdf/sheet）使用，其余族直接画符号。 */
const PAGE_KINDS = new Set<IconKind>(['text', 'doc', 'pdf', 'plain'])

function group(kind: IconKind, color: string, exts: readonly string[]): Array<[string, IconSpec]> {
  return exts.map((ext) => [ext, { kind, color }])
}

const EXT_ICONS: Record<string, IconSpec> = Object.fromEntries([
  // 代码
  ...group('code', '#3178c6', ['ts', 'tsx', 'mts', 'cts']),
  ...group('code', '#f7df1e', ['js', 'jsx', 'mjs', 'cjs']),
  ...group('code', '#f89820', ['java']),
  ...group('code', '#3776ab', ['py', 'pyi', 'pyw']),
  ...group('code', '#a97bff', ['kt', 'kts']),
  ...group('code', '#00add8', ['go']),
  ...group('code', '#dea584', ['rs']),
  ...group('code', '#6f8fd8', ['c', 'h']),
  ...group('code', '#4f8fd6', ['cpp', 'cc', 'cxx', 'hpp', 'hh', 'hxx']),
  ...group('code', '#a179d8', ['cs']),
  ...group('code', '#8892bf', ['php']),
  ...group('code', '#e05a4f', ['rb']),
  ...group('code', '#f05138', ['swift']),
  ...group('code', '#00b4ab', ['dart']),
  ...group('code', '#e04b45', ['scala', 'sc']),
  ...group('code', '#5b8dd6', ['lua']),
  ...group('code', '#4f9fe0', ['r']),
  ...group('code', '#a97bff', ['jl']),
  ...group('code', '#6a7dd6', ['pl', 'pm']),
  ...group('code', '#a06fb0', ['ex', 'exs']),
  ...group('code', '#c2456b', ['erl', 'hrl']),
  ...group('code', '#92c34a', ['clj', 'cljs', 'cljc']),
  ...group('code', '#5aa9d6', ['fs', 'fsx']),
  ...group('code', '#a179d8', ['vb']),
  ...group('code', '#f7a41d', ['zig']),
  ...group('code', '#f3c247', ['nim']),
  ...group('code', '#63b3d6', ['groovy', 'gvy']),
  ...group('code', '#b0a6ff', ['sol']),
  ...group('code', '#4285f4', ['proto']),
  ...group('code', '#f37726', ['ipynb']),
  ...group('code', '#6b7280', ['asm', 's']),
  // 标记语言
  ...group('markup', '#e34c26', ['html', 'htm', 'xhtml']),
  ...group('markup', '#cf7a3e', ['xml', 'xsl', 'xslt', 'plist', 'resx']),
  ...group('markup', '#42b883', ['vue']),
  ...group('markup', '#ff3e00', ['svelte']),
  ...group('markup', '#f0772b', ['hbs', 'handlebars', 'mustache']),
  ...group('markup', '#a86454', ['pug', 'jade']),
  ...group('markup', '#b07bb0', ['ejs']),
  ...group('markup', '#7cb342', ['twig']),
  ...group('markup', '#ff5d01', ['astro']),
  ...group('markup', '#4ec9b0', ['liquid']),
  // 样式
  ...group('style', '#3b7bdb', ['css']),
  ...group('style', '#cf6492', ['scss', 'sass']),
  ...group('style', '#8fb4ff', ['less']),
  ...group('style', '#a3cc00', ['styl', 'stylus']),
  ...group('style', '#e0653a', ['pcss', 'postcss']),
  // 数据 / 配置
  ...group('data', '#e8b339', ['json', 'jsonc', 'json5', 'ndjson', 'geojson', 'webmanifest', 'har']),
  ...group('data', '#c9d05a', ['ipynb-checkpoint']),
  ...group('data', '#e8b339', ['jsonl', 'parquet', 'avro', 'h5', 'hdf5', 'npy', 'npz', 'pkl', 'mat']),
  ...group('config', '#cb171e', ['yml', 'yaml']),
  ...group('config', '#c98a5a', ['toml']),
  ...group('config', '#9aa4b2', ['ini', 'cfg', 'conf', 'properties', 'env']),
  ...group('config', '#d0d6de', ['editorconfig']),
  ...group('config', '#7b42bc', ['tf', 'tfvars', 'hcl']),
  ...group('config', '#a179d8', ['csproj', 'sln', 'vbproj', 'fsproj']),
  // 文档
  ...group('text', '#9aa4b2', ['txt', 'log', 'out', 'err', 'nfo', 'text']),
  ...group('text', '#a9b2be', ['rst', 'org', 'adoc', 'asciidoc', 'wiki']),
  ...group('doc', '#2b579a', ['doc', 'docx', 'odt', 'rtf', 'pages']),
  ...group('markdown', '#5a9bd4', ['md', 'markdown', 'mdx']),
  ...group('pdf', '#e53935', ['pdf']),
  ...group('sheet', '#217346', ['xls', 'xlsx', 'xlsm', 'csv', 'tsv', 'ods', 'numbers']),
  ...group('slides', '#d24726', ['ppt', 'pptx', 'pps', 'ppsx', 'odp', 'key']),
  // 媒体
  ...group('image', '#a855f7', ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif', 'tiff', 'tif', 'heic', 'ico', 'icns']),
  ...group('image', '#ffb13b', ['svg']),
  ...group('image', '#8b6fd6', ['psd', 'ai', 'sketch', 'fig', 'xd', 'afdesign']),
  ...group('video', '#ff7849', ['mp4', 'mov', 'mkv', 'webm', 'avi', 'wmv', 'flv', 'm4v', 'mpeg', 'mpg']),
  ...group('audio', '#14b8a6', ['mp3', 'wav', 'flac', 'm4a', 'ogg', 'aac', 'opus', 'aiff', 'mid', 'midi']),
  // 归档 / 二进制 / 数据库 / 字体
  ...group('archive', '#f59e0b', ['zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst', 'rar', '7z', 'dmg', 'iso']),
  ...group('binary', '#8b94a1', ['exe', 'dll', 'so', 'dylib', 'o', 'a', 'bin', 'class', 'jar']),
  ...group('binary', '#654ff0', ['wasm']),
  ...group('database', '#e38c00', ['sql', 'psql', 'pgsql', 'plsql']),
  ...group('database', '#0f80cc', ['sqlite', 'sqlite3', 'db', 'db3', 'duckdb', 'mdb']),
  ...group('database', '#5b8dd6', ['prisma']),
  ...group('font', '#ffa94d', ['ttf', 'otf', 'woff', 'woff2', 'eot']),
  ...group('lock', '#d4a72c', ['pem', 'crt', 'cer', 'key', 'p12', 'pfx', 'asc', 'gpg']),
  ...group('graphql', '#e10098', ['graphql', 'gql']),
  // 脚本
  ...group('shell', '#4eaa25', ['sh', 'bash', 'zsh', 'fish', 'ksh', 'ash']),
  ...group('shell', '#5391fe', ['ps1', 'psm1']),
  ...group('shell', '#9aa4b2', ['bat', 'cmd']),
])

/** 特殊文件名：扩展名不足以判断的常见文件。 */
const SPECIAL_ICONS: Record<string, IconSpec> = {
  dockerfile: { kind: 'docker', color: '#2496ed' },
  'docker-compose.yml': { kind: 'docker', color: '#2496ed' },
  'docker-compose.yaml': { kind: 'docker', color: '#2496ed' },
  'compose.yml': { kind: 'docker', color: '#2496ed' },
  'compose.yaml': { kind: 'docker', color: '#2496ed' },
  '.dockerignore': { kind: 'docker', color: '#2496ed' },

  '.gitignore': { kind: 'git', color: '#f14e32' },
  '.gitattributes': { kind: 'git', color: '#f14e32' },
  '.gitmodules': { kind: 'git', color: '#f14e32' },
  '.gitkeep': { kind: 'git', color: '#f14e32' },

  makefile: { kind: 'config', color: '#c58a4a' },
  gnumakefile: { kind: 'config', color: '#c58a4a' },
  'cmakelists.txt': { kind: 'config', color: '#c58a4a' },
  justfile: { kind: 'config', color: '#c58a4a' },
  'taskfile.yml': { kind: 'config', color: '#c58a4a' },
  procfile: { kind: 'config', color: '#c58a4a' },
  'nginx.conf': { kind: 'config', color: '#4eaa25' },
  caddyfile: { kind: 'config', color: '#22b638' },
  '.npmrc': { kind: 'config', color: '#cb3837' },
  '.nvmrc': { kind: 'config', color: '#4eaa25' },
  '.prettierrc': { kind: 'config', color: '#56b3b4' },
  '.prettierignore': { kind: 'config', color: '#56b3b4' },
  '.eslintrc': { kind: 'config', color: '#8080f2' },
  '.eslintignore': { kind: 'config', color: '#8080f2' },
  '.babelrc': { kind: 'config', color: '#f5da55' },
  '.browserslistrc': { kind: 'config', color: '#ffb13b' },

  'package.json': { kind: 'data', color: '#cb3837' },
  'package-lock.json': { kind: 'lock', color: '#c2a04a' },
  'pnpm-lock.yaml': { kind: 'lock', color: '#c2a04a' },
  'yarn.lock': { kind: 'lock', color: '#c2a04a' },
  'bun.lock': { kind: 'lock', color: '#c2a04a' },
  'bun.lockb': { kind: 'lock', color: '#c2a04a' },
  'deno.lock': { kind: 'lock', color: '#c2a04a' },
  'cargo.lock': { kind: 'lock', color: '#c2a04a' },
  'poetry.lock': { kind: 'lock', color: '#c2a04a' },
  'uv.lock': { kind: 'lock', color: '#c2a04a' },
  'pipfile.lock': { kind: 'lock', color: '#c2a04a' },
  'composer.lock': { kind: 'lock', color: '#c2a04a' },
  'gemfile.lock': { kind: 'lock', color: '#c2a04a' },
  'mix.lock': { kind: 'lock', color: '#c2a04a' },
  'pubspec.lock': { kind: 'lock', color: '#c2a04a' },

  'tsconfig.json': { kind: 'data', color: '#3178c6' },
  'jsconfig.json': { kind: 'data', color: '#3178c6' },
  'deno.json': { kind: 'data', color: '#3178c6' },
  'composer.json': { kind: 'data', color: '#885630' },
  'go.mod': { kind: 'config', color: '#00add8' },
  'go.sum': { kind: 'lock', color: '#00add8' },
  'cargo.toml': { kind: 'config', color: '#dea584' },
  'pyproject.toml': { kind: 'config', color: '#3776ab' },
  'requirements.txt': { kind: 'config', color: '#3776ab' },
  'pipfile': { kind: 'config', color: '#3776ab' },
  'gemfile': { kind: 'config', color: '#e05a4f' },
  'pom.xml': { kind: 'config', color: '#c76a2c' },
  'build.gradle': { kind: 'config', color: '#4ea88a' },
  'build.gradle.kts': { kind: 'config', color: '#4ea88a' },
  'settings.gradle': { kind: 'config', color: '#4ea88a' },

  readme: { kind: 'markdown', color: '#5a9bd4' },
  changelog: { kind: 'markdown', color: '#5a9bd4' },
  contributing: { kind: 'markdown', color: '#5a9bd4' },
  license: { kind: 'doc', color: '#2b579a' },
  licence: { kind: 'doc', color: '#2b579a' },
  copying: { kind: 'doc', color: '#2b579a' },
  notice: { kind: 'doc', color: '#2b579a' },
  authors: { kind: 'doc', color: '#2b579a' },
}

/** 从文件名取小写扩展名；无扩展名返回空串。 */
export function extOf(name: string): string {
  const lastDot = name.lastIndexOf('.')
  return lastDot > 0 ? name.slice(lastDot + 1).toLowerCase() : ''
}

/** 文件名 → 图标族 + 颜色，先看特殊名，再看前缀约定，最后落到扩展名。 */
export function iconSpecOf(name: string): IconSpec {
  const lower = name.toLowerCase()
  const special = SPECIAL_ICONS[lower]
  if (special) return special
  if (lower.startsWith('.env')) return { kind: 'config', color: '#9aa4b2' }
  if (lower.endsWith('.lock')) return { kind: 'lock', color: '#c2a04a' }
  return EXT_ICONS[extOf(lower)] ?? DEFAULT_ICON
}

const PAGE_PATH =
  'M4.15 1.9a1 1 0 0 1 1-1h3.5l3.2 3.2v9.9a1 1 0 0 1-1 1H5.15a1 1 0 0 1-1-1z'
const PAGE_FOLD = 'M8.65 0.9v3.2h3.2'

function PageShell({ color }: { color: string }): React.JSX.Element {
  return (
    <>
      <path d={PAGE_PATH} fill={color} opacity="0.18" />
      <path d={PAGE_PATH} stroke={color} strokeWidth="1" strokeLinejoin="round" />
      <path d={PAGE_FOLD} stroke={color} strokeWidth="0.9" opacity="0.6" strokeLinejoin="round" />
    </>
  )
}

/** 页形族内部的标记：文本横线 / 加粗段落 / PDF 盖章色块；plain 只留空白页。 */
function PageGlyph({ kind, color }: IconSpec): React.JSX.Element | null {
  if (kind === 'text') {
    return (
      <>
        <rect x="5.5" y="6" width="4.8" height="1.1" rx="0.5" fill={color} opacity="0.75" />
        <rect x="5.5" y="8.3" width="3.4" height="1.1" rx="0.5" fill={color} opacity="0.75" />
        <rect x="5.5" y="10.6" width="4.2" height="1.1" rx="0.5" fill={color} opacity="0.75" />
      </>
    )
  }
  if (kind === 'doc') {
    return (
      <>
        <rect x="5.5" y="5.8" width="4.9" height="1.5" rx="0.7" fill={color} opacity="0.85" />
        <rect x="5.5" y="8.3" width="4.9" height="1.5" rx="0.7" fill={color} opacity="0.85" />
        <rect x="5.5" y="10.8" width="3.3" height="1.5" rx="0.7" fill={color} opacity="0.85" />
      </>
    )
  }
  if (kind === 'pdf') {
    return (
      <>
        <rect x="5.5" y="5.9" width="4.9" height="1.1" rx="0.5" fill={color} opacity="0.55" />
        <rect x="5.5" y="9.1" width="4.9" height="2.7" rx="0.7" fill={color} opacity="0.9" />
      </>
    )
  }
  return null
}

/** 符号族：整块空间画轮廓，先分清类型再谈配色。 */
function SymbolGlyph({ kind, color }: IconSpec): React.JSX.Element | null {
  const stroke = { stroke: color, fill: 'none' as const, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const }
  switch (kind) {
    case 'code':
      return (
        <>
          <path d="M6.2 4.9 3.4 8l2.8 3.1" {...stroke} strokeWidth="1.35" />
          <path d="M9.8 4.9 12.6 8l-2.8 3.1" {...stroke} strokeWidth="1.35" />
          <path d="M9.2 4.2 6.8 11.8" {...stroke} strokeWidth="1.25" />
        </>
      )
    case 'markup':
      return (
        <>
          <path d="M6.4 4.4 3.2 8l3.2 3.6" {...stroke} strokeWidth="1.4" />
          <path d="M9.6 4.4 12.8 8l-3.2 3.6" {...stroke} strokeWidth="1.4" />
        </>
      )
    case 'data':
      return (
        <>
          <path
            d="M6.5 3.3c-1.2 0-1.7.7-1.7 1.9v1.2c0 .9-.4 1.5-1.3 1.6.9.1 1.3.7 1.3 1.6v1.2c0 1.2.5 1.9 1.7 1.9"
            {...stroke}
            strokeWidth="1.25"
          />
          <path
            d="M9.5 3.3c1.2 0 1.7.7 1.7 1.9v1.2c0 .9.4 1.5 1.3 1.6-.9.1-1.3.7-1.3 1.6v1.2c0 1.2-.5 1.9-1.7 1.9"
            {...stroke}
            strokeWidth="1.25"
          />
        </>
      )
    case 'style':
      return (
        <>
          <path d="M6.9 3.6 6.1 12.4M10.1 3.6 9.3 12.4" {...stroke} strokeWidth="1.2" />
          <path d="M3.6 6.4h8.8M3.4 9.6h8.8" {...stroke} strokeWidth="1.2" />
        </>
      )
    case 'config':
      return (
        <>
          <path d="M2.8 6.1h1.8M7.7 6.1h5.5" {...stroke} strokeWidth="1.25" />
          <circle cx="6.2" cy="6.1" r="1.5" {...stroke} strokeWidth="1.25" />
          <path d="M2.8 9.9h4.9M10.7 9.9h2.5" {...stroke} strokeWidth="1.25" />
          <circle cx="9.2" cy="9.9" r="1.5" {...stroke} strokeWidth="1.25" />
        </>
      )
    case 'shell':
      return (
        <>
          <rect x="2.6" y="3.2" width="10.8" height="9.6" rx="1.6" {...stroke} strokeWidth="1.2" />
          <path d="M5.4 6.6 6.9 8.2 5.4 9.8M8.4 9.9h2.4" {...stroke} strokeWidth="1.2" />
        </>
      )
    case 'markdown':
      return <path d="M3.4 11.8V4.4h1.7L8 8.4l2.9-4h1.7v7.4" {...stroke} strokeWidth="1.35" />
    case 'sheet':
      return (
        <>
          <rect x="2.6" y="3.4" width="10.8" height="9.2" rx="1.3" {...stroke} strokeWidth="1.2" />
          <path d="M2.6 6.4h10.8M2.6 9.5h10.8M8 6.4v6.2" {...stroke} strokeWidth="1" opacity="0.85" />
        </>
      )
    case 'slides':
      return (
        <>
          <rect x="2.5" y="3.2" width="11" height="7.6" rx="1.3" {...stroke} strokeWidth="1.2" />
          <path d="M5.3 8.9V7.4M8 8.9V5.7M10.7 8.9V6.6" {...stroke} strokeWidth="1.1" />
          <path d="M8 10.8v2.2M6.2 13.2h3.6" {...stroke} strokeWidth="1.2" />
        </>
      )
    case 'image':
      return (
        <>
          <rect x="2.4" y="3.8" width="11.2" height="8.4" rx="1.4" {...stroke} strokeWidth="1.2" />
          <circle cx="10.5" cy="6.4" r="1" fill={color} opacity="0.9" />
          <path d="M4.1 10.9 6.7 7.7l1.9 2.3 1.8-2 2 2.9" {...stroke} strokeWidth="1.2" />
        </>
      )
    case 'video':
      return (
        <>
          <rect x="2.4" y="4.2" width="11.2" height="7.6" rx="1.4" {...stroke} strokeWidth="1.2" />
          <path d="M6.6 6.4 10 8l-3.4 1.6z" fill={color} opacity="0.9" />
        </>
      )
    case 'audio':
      return (
        <>
          <circle cx="8.2" cy="10.3" r="1.5" fill={color} opacity="0.9" />
          <path d="M9.7 10.3V3.9M9.7 4c1.6.4 2.6 1.5 2.6 3" {...stroke} strokeWidth="1.3" />
        </>
      )
    case 'archive':
      return (
        <>
          <rect x="2.7" y="4.3" width="10.6" height="9.4" rx="1.2" {...stroke} strokeWidth="1.2" />
          <path d="M2.7 7.5h10.6M8 4.3v3.2" {...stroke} strokeWidth="1.2" />
          <path d="M6.9 9.4h2.2" {...stroke} strokeWidth="1.2" opacity="0.8" />
        </>
      )
    case 'database':
      return (
        <>
          <ellipse cx="8" cy="4.7" rx="4" ry="1.9" {...stroke} strokeWidth="1.2" />
          <path d="M4 4.7v6.6c0 1.05 1.79 1.9 4 1.9s4-.85 4-1.9V4.7" {...stroke} strokeWidth="1.2" />
          <path d="M4 7.9c0 1.05 1.79 1.9 4 1.9s4-.85 4-1.9" {...stroke} strokeWidth="1.1" opacity="0.8" />
        </>
      )
    case 'lock':
      return (
        <>
          <rect x="4.3" y="7" width="7.4" height="6.2" rx="1.3" {...stroke} strokeWidth="1.2" />
          <path d="M6.3 7V5.5a1.7 1.7 0 0 1 3.4 0V7" {...stroke} strokeWidth="1.2" />
          <circle cx="8" cy="10" r="0.85" fill={color} />
        </>
      )
    case 'font':
      return (
        <>
          <path d="M4.9 12.9 8 3.4l3.1 9.5" {...stroke} strokeWidth="1.35" />
          <path d="M6.3 9.6h3.4" {...stroke} strokeWidth="1.2" />
        </>
      )
    case 'git':
      return (
        <>
          <circle cx="4.6" cy="3.9" r="1.4" {...stroke} strokeWidth="1.2" />
          <circle cx="4.6" cy="12.1" r="1.4" {...stroke} strokeWidth="1.2" />
          <circle cx="10.6" cy="6.4" r="1.4" {...stroke} strokeWidth="1.2" />
          <path d="M4.6 5.3v5.4M4.6 9.2h2.6c1.2 0 2-.8 2-2V7.8" {...stroke} strokeWidth="1.2" />
        </>
      )
    case 'docker':
      return (
        <>
          <rect x="2.6" y="6.4" width="10.8" height="5.8" rx="0.9" {...stroke} strokeWidth="1.2" />
          <path d="M6.2 6.4v5.8M9.8 6.4v5.8M2.6 9.3h10.8" {...stroke} strokeWidth="1" opacity="0.75" />
          <rect x="6.2" y="3.2" width="3.6" height="3.2" rx="0.6" {...stroke} strokeWidth="1.2" />
        </>
      )
    case 'graphql':
      return (
        <>
          <path d="M8 2.4 12.9 5.2v5.6L8 13.6 3.1 10.8V5.2z" {...stroke} strokeWidth="1.2" />
          <circle cx="8" cy="8" r="1.4" fill={color} opacity="0.85" />
        </>
      )
    case 'binary':
      return (
        <>
          <rect x="4.7" y="4.7" width="6.6" height="6.6" rx="1.1" {...stroke} strokeWidth="1.2" />
          <path
            d="M6.6 3.1v1.6M9.4 3.1v1.6M6.6 11.3v1.6M9.4 11.3v1.6M3.1 6.6h1.6M3.1 9.4h1.6M11.3 6.6h1.6M11.3 9.4h1.6"
            {...stroke}
            strokeWidth="1.15"
          />
        </>
      )
    default:
      return null
  }
}

export function FileIcon({
  name,
  isDir,
  open,
}: {
  /** 文件或目录名（basename），目录只用 isDir 分支，名字可传。 */
  name: string
  isDir: boolean
  open?: boolean
}): React.JSX.Element {
  if (isDir) {
    return (
      <svg className="tree-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d="M1.5 3.5C1.5 2.94772 1.94772 2.5 2.5 2.5h3.086a1 1 0 0 1 .66.253l.934.934A1 1 0 0 0 8.5 3.5H13.5c.552 0 1 .448 1 1v8c0 .552-.448 1-1 1h-10c-.552 0-1-.448-1-1v-8z"
          fill={open ? '#e8b339' : '#f0c040'}
        />
        {open ? <path d="M1.5 6.5h13l-.5 6.5h-12l.5-6.5z" fill="#d4a017" opacity="0.5" /> : null}
      </svg>
    )
  }

  const spec = iconSpecOf(name)
  return (
    <svg className="tree-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      {PAGE_KINDS.has(spec.kind) ? <PageShell color={spec.color} /> : null}
      {PAGE_KINDS.has(spec.kind) ? <PageGlyph {...spec} /> : <SymbolGlyph {...spec} />}
    </svg>
  )
}
